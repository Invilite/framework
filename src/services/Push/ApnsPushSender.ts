import {sign} from 'node:crypto';
import {AbstractLogger} from '../../types/interfaces/AbstractLogger';
import {ApnsConnection, ApnsResponse, ApnsTimeoutError, ApnsTransport} from './ApnsConnection';
import {ApnsKey} from './ApnsKey';
import {PushSender} from './PushSender';
import {PushMessage, PushOutcome, PushResult, PushTarget} from './PushTypes';

export type ApnsEnvironment = 'production' | 'sandbox';

export interface ApnsPushSenderOptions {
    key: ApnsKey;
    topic: string;
    environment?: ApnsEnvironment;
    dataKey?: string;
    maxAttempts?: number;
    concurrency?: number;
    timeoutMs?: number;
    logger?: AbstractLogger;
}

type AttemptDecision = PushOutcome | 'retry' | 'reauthenticate';

interface ProviderToken {
    value: string;
    issuedAtMs: number;
}

interface AttemptResult {
    decision: AttemptDecision;
    error: string;
}

const ORIGINS: Record<ApnsEnvironment, string> = {
    production: 'https://api.push.apple.com',
    sandbox: 'https://api.sandbox.push.apple.com',
};
const DEVICE_TOKEN_PATTERN: RegExp = /^(?:[0-9a-f]{2})+$/i;
const COLLAPSE_ID_PATTERN: RegExp = /^[\x21-\x7e]{1,64}$/;
const REASON_PATTERN: RegExp = /^[A-Za-z]{1,64}$/;
const DEAD_TOKEN_REASONS: ReadonlySet<string> = new Set<string>(['Unregistered', 'ExpiredToken']);
const TOKEN_REUSE_MS: number = 50 * 60_000;
const TOKEN_MINIMUM_AGE_MS: number = 20 * 60_000;
const BASE_BACKOFF_MS: number = 1000;
const JITTER_SPREAD: number = 0.4;
const JITTER_FLOOR: number = 0.8;

export class ApnsPushSender implements PushSender {
    private readonly key: ApnsKey;
    private readonly topic: string;
    private readonly dataKey: string | undefined;
    private readonly maxAttempts: number;
    private readonly concurrency: number;
    private readonly logger: AbstractLogger | undefined;
    private readonly transport: ApnsTransport;
    private readonly clock: () => number;
    private readonly sleep: (milliseconds: number) => Promise<void>;
    private readonly random: () => number;
    private providerToken: ProviderToken | null = null;

    public constructor(
        options: ApnsPushSenderOptions,
        transport?: ApnsTransport,
        clock: () => number = Date.now,
        sleep: (milliseconds: number) => Promise<void> = ApnsPushSender.defaultSleep,
        random: () => number = Math.random,
    ) {
        if (options.dataKey === 'aps' || options.dataKey === '') {
            throw new Error('ApnsPushSender: dataKey must be a non-empty key other than "aps"');
        }
        this.key = options.key;
        this.topic = options.topic;
        this.dataKey = options.dataKey;
        this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
        this.concurrency = Math.max(1, options.concurrency ?? 10);
        this.logger = options.logger;
        this.transport = transport ?? new ApnsConnection(ORIGINS[options.environment ?? 'production'], options.timeoutMs ?? 10_000);
        this.clock = clock;
        this.sleep = sleep;
        this.random = random;
    }

    public async send(targets: PushTarget[], message: PushMessage): Promise<PushResult[]> {
        const results: PushResult[] = new Array<PushResult>(targets.length);
        const body: string = this.buildBody(message);
        let nextIndex: number = 0;
        const work: () => Promise<void> = async (): Promise<void> => {
            while (nextIndex < targets.length) {
                const index: number = nextIndex;
                nextIndex += 1;
                results[index] = await this.deliver(targets[index], message, body);
            }
        };
        const workerCount: number = Math.min(this.concurrency, targets.length);
        await Promise.all(Array.from({length: workerCount}, work));
        return results;
    }

    public close(): void {
        this.transport.close();
    }

    private static defaultSleep(milliseconds: number): Promise<void> {
        return new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, milliseconds);
        });
    }

    private static encodeSegment(value: object): string {
        return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    }

    private static hasAlert(message: PushMessage): boolean {
        return message.title !== '' || message.body !== '';
    }

    private static readReason(body: string): string | null {
        try {
            const reason: unknown = (JSON.parse(body) as {reason?: unknown} | null)?.reason;
            return typeof reason === 'string' && REASON_PATTERN.test(reason) ? reason : null;
        } catch {
            return null;
        }
    }

    private static decisionFor(status: number, reason: string | null): AttemptDecision {
        if (status === 200) {
            return 'delivered';
        }
        if (status === 410 && reason !== null && DEAD_TOKEN_REASONS.has(reason)) {
            return 'unregistered';
        }
        if (status === 403 && reason === 'ExpiredProviderToken') {
            return 'reauthenticate';
        }
        if (status === 429) {
            return 'failed';
        }
        if (status >= 500 || reason === 'IdleTimeout') {
            return 'retry';
        }
        return 'invalid';
    }

    private buildBody(message: PushMessage): string {
        const aps: Record<string, unknown> = {};
        if (ApnsPushSender.hasAlert(message)) {
            aps.alert = {title: message.title, body: message.body};
            if (message.ios?.sound) {
                aps.sound = message.ios.sound;
            }
            if (message.ios?.threadId) {
                aps['thread-id'] = message.ios.threadId;
            }
            if (message.ios?.interruptionLevel) {
                aps['interruption-level'] = message.ios.interruptionLevel;
            }
        } else if (message.ios?.badge === undefined) {
            aps['content-available'] = 1;
        }
        if (message.ios?.badge !== undefined) {
            aps.badge = message.ios.badge;
        }
        const custom: Record<string, unknown> = this.dataKey === undefined || Object.keys(message.data).length === 0
            ? message.data
            : {[this.dataKey]: message.data};
        return JSON.stringify({...custom, aps});
    }

    private buildHeaders(message: PushMessage, providerToken: ProviderToken): Record<string, string> {
        const alert: boolean = ApnsPushSender.hasAlert(message);
        const visible: boolean = alert || message.ios?.badge !== undefined;
        const headers: Record<string, string> = {
            'authorization': `bearer ${providerToken.value}`,
            'apns-topic': this.topic,
            'apns-push-type': visible ? 'alert' : 'background',
            'apns-priority': alert ? String(message.ios?.priority ?? 10) : '5',
        };
        if (message.ios?.collapseId) {
            headers['apns-collapse-id'] = message.ios.collapseId;
        }
        if (message.ios?.expiration !== undefined) {
            headers['apns-expiration'] = String(message.ios.expiration);
        }
        return headers;
    }

    private currentToken(): ProviderToken {
        const nowMs: number = this.clock();
        if (this.providerToken === null || nowMs < this.providerToken.issuedAtMs || nowMs - this.providerToken.issuedAtMs >= TOKEN_REUSE_MS) {
            const signingInput: string = `${ApnsPushSender.encodeSegment({alg: 'ES256', kid: this.key.keyId})}.${ApnsPushSender.encodeSegment({
                iss: this.key.teamId,
                iat: Math.floor(nowMs / 1000),
            })}`;
            const signature: string = sign('sha256', Buffer.from(signingInput), {
                key: this.key.privateKey,
                dsaEncoding: 'ieee-p1363',
            }).toString('base64url');
            this.providerToken = {value: `${signingInput}.${signature}`, issuedAtMs: nowMs};
        }
        return this.providerToken;
    }

    private replaceToken(rejected: ProviderToken): boolean {
        if (this.providerToken !== rejected) {
            return true;
        }
        if (this.clock() - rejected.issuedAtMs < TOKEN_MINIMUM_AGE_MS) {
            return false;
        }
        this.providerToken = null;
        return true;
    }

    private async deliver(target: PushTarget, message: PushMessage, body: string): Promise<PushResult> {
        if (!DEVICE_TOKEN_PATTERN.test(target.token)) {
            return this.finish(target, 'invalid', 'malformed device token');
        }
        if (message.ios?.collapseId && !COLLAPSE_ID_PATTERN.test(message.ios.collapseId)) {
            return this.finish(target, 'invalid', 'malformed collapse id');
        }
        let attempt: number = 1;
        let reauthenticated: boolean = false;
        for (;;) {
            const providerToken: ProviderToken = this.currentToken();
            const result: AttemptResult = await this.post(target, message, body, providerToken);
            if (result.decision === 'reauthenticate') {
                if (reauthenticated || !this.replaceToken(providerToken)) {
                    return this.finish(target, 'failed', result.error);
                }
                reauthenticated = true;
                continue;
            }
            if (result.decision !== 'retry') {
                return this.finish(target, result.decision, result.error);
            }
            if (attempt >= this.maxAttempts) {
                return this.finish(target, 'failed', result.error);
            }
            await this.sleep(BASE_BACKOFF_MS * 2 ** (attempt - 1) * (JITTER_FLOOR + JITTER_SPREAD * this.random()));
            attempt += 1;
        }
    }

    private finish(target: PushTarget, outcome: PushOutcome, error: string): PushResult {
        if (outcome === 'delivered') {
            return {token: target.token, outcome};
        }
        if (outcome === 'unregistered') {
            this.logger?.debug(`ApnsPushSender: unregistered: ${error}`);
        } else {
            this.logger?.warning(`ApnsPushSender: ${outcome}: ${error}`);
        }
        return {token: target.token, outcome, error};
    }

    private async post(target: PushTarget, message: PushMessage, body: string, providerToken: ProviderToken): Promise<AttemptResult> {
        let response: ApnsResponse;
        try {
            response = await this.transport.post({
                path: `/3/device/${target.token}`,
                headers: this.buildHeaders(message, providerToken),
                body,
            });
        } catch (error: unknown) {
            return {decision: 'retry', error: error instanceof ApnsTimeoutError ? 'timeout' : 'network error'};
        }
        const reason: string | null = ApnsPushSender.readReason(response.body);
        return {
            decision: ApnsPushSender.decisionFor(response.status, reason),
            error: reason ?? `HTTP ${response.status}`,
        };
    }
}
