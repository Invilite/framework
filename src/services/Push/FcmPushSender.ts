import {createSign} from 'node:crypto';
import {AbstractLogger} from '../../types/interfaces/AbstractLogger';
import {FcmServiceAccount} from './FcmServiceAccount';
import {PushSender} from './PushSender';
import {PushMessage, PushOutcome, PushResult, PushTarget} from './PushTypes';

export interface FcmPushSenderOptions {
    account: FcmServiceAccount;
    maxAttempts?: number;
    concurrency?: number;
    timeoutMs?: number;
    logger?: AbstractLogger;
}

type AttemptDecision = PushOutcome | 'retry' | 'reauthenticate';

interface CachedAccessToken {
    value: string;
    reusableUntilMs: number;
}

interface BatchState {
    tokenUnavailable: boolean;
}

interface AttemptResult {
    decision: AttemptDecision;
    error?: string;
    status: number | null;
    retryAfterMs: number | null;
}

const TOKEN_URL: string = 'https://oauth2.googleapis.com/token';
const TOKEN_SCOPE: string = 'https://www.googleapis.com/auth/firebase.messaging';
const FCM_ERROR_TYPE: string = 'type.googleapis.com/google.firebase.fcm.v1.FcmError';
const TOKEN_LIFETIME_SECONDS: number = 3600;
const TOKEN_REFRESH_MARGIN_MS: number = 300_000;
const BASE_BACKOFF_MS: number = 1000;
const JITTER_SPREAD: number = 0.4;
const JITTER_FLOOR: number = 0.8;
const MINIMUM_QUOTA_DELAY_MS: number = 60_000;
const MAXIMUM_ERROR_LENGTH: number = 300;
const MAXIMUM_RETRY_DELAY_MS: number = 300_000;

export class FcmPushSender implements PushSender {
    private readonly account: FcmServiceAccount;
    private readonly maxAttempts: number;
    private readonly concurrency: number;
    private readonly timeoutMs: number;
    private readonly logger: AbstractLogger | undefined;
    private readonly fetchFunction: typeof fetch;
    private readonly clock: () => number;
    private readonly sleep: (milliseconds: number) => Promise<void>;
    private readonly random: () => number;
    private cachedToken: CachedAccessToken | null = null;
    private pendingToken: Promise<string> | null = null;
    private pausedUntilMs: number = 0;

    public constructor(
        options: FcmPushSenderOptions,
        fetchFunction: typeof fetch = fetch,
        clock: () => number = Date.now,
        sleep: (milliseconds: number) => Promise<void> = FcmPushSender.defaultSleep,
        random: () => number = Math.random,
    ) {
        this.account = options.account;
        this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
        this.concurrency = Math.max(1, options.concurrency ?? 10);
        this.timeoutMs = options.timeoutMs ?? 10_000;
        this.logger = options.logger;
        this.fetchFunction = fetchFunction;
        this.clock = clock;
        this.sleep = sleep;
        this.random = random;
    }

    public async send(targets: PushTarget[], message: PushMessage): Promise<PushResult[]> {
        if (targets.length === 0) {
            return [];
        }
        await this.accessToken();
        const results: PushResult[] = new Array<PushResult>(targets.length);
        const batch: BatchState = {tokenUnavailable: false};
        let nextIndex: number = 0;
        const work: () => Promise<void> = async (): Promise<void> => {
            while (nextIndex < targets.length) {
                const index: number = nextIndex;
                nextIndex += 1;
                results[index] = await this.deliver(targets[index], message, batch);
            }
        };
        const workerCount: number = Math.min(this.concurrency, targets.length);
        await Promise.all(Array.from({length: workerCount}, work));
        return results;
    }

    private static defaultSleep(milliseconds: number): Promise<void> {
        return new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, milliseconds);
        });
    }

    private static outcomeFor(status: number, fcmCode: string | null): AttemptDecision {
        if (status >= 200 && status < 300) {
            return 'delivered';
        }
        if (fcmCode === 'UNREGISTERED') {
            return 'unregistered';
        }
        if (status === 401 && fcmCode !== 'THIRD_PARTY_AUTH_ERROR') {
            return 'reauthenticate';
        }
        if (status === 429 || status >= 500) {
            return 'retry';
        }
        return 'invalid';
    }

    private static async discardBody(response: Response): Promise<void> {
        try {
            await response.body?.cancel();
        } catch {
            return;
        }
    }

    private static encodeSegment(value: object): string {
        return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    }

    private static buildBody(target: PushTarget, message: PushMessage): string {
        const payload: Record<string, unknown> = {token: target.token};
        if (message.title !== '' || message.body !== '') {
            payload.notification = {title: message.title, body: message.body};
        }
        if (Object.keys(message.data).length > 0) {
            payload.data = message.data;
        }
        const android: Record<string, unknown> = {};
        if (message.android?.collapseKey) {
            android.collapse_key = message.android.collapseKey;
        }
        if (message.android?.priority) {
            android.priority = message.android.priority === 'high' ? 'HIGH' : 'NORMAL';
        }
        const androidNotification: Record<string, string> = {};
        if (message.android?.channelId) {
            androidNotification.channel_id = message.android.channelId;
        }
        if (message.android?.tag) {
            androidNotification.tag = message.android.tag;
        }
        if (Object.keys(androidNotification).length > 0) {
            android.notification = androidNotification;
        }
        if (Object.keys(android).length > 0) {
            payload.android = android;
        }
        return JSON.stringify({message: payload});
    }

    private static readFcmCode(body: unknown): string | null {
        const details: unknown = (body as {error?: {details?: unknown}} | null)?.error?.details;
        if (!Array.isArray(details)) {
            return null;
        }
        for (const detail of details as Array<Record<string, unknown> | null>) {
            if (detail?.['@type'] === FCM_ERROR_TYPE && typeof detail.errorCode === 'string') {
                return detail.errorCode;
            }
        }
        return null;
    }

    private static readMessage(body: unknown): string {
        const message: unknown = (body as {error?: {message?: unknown}} | null)?.error?.message;
        return typeof message === 'string' ? message : '';
    }

    private async accessToken(): Promise<string> {
        if (this.cachedToken !== null && this.clock() < this.cachedToken.reusableUntilMs) {
            return this.cachedToken.value;
        }
        return this.sharedTokenRequest();
    }

    private async refreshedAccessToken(rejectedToken: string): Promise<string> {
        if (this.pendingToken !== null) {
            return this.pendingToken;
        }
        if (this.cachedToken !== null && this.cachedToken.value !== rejectedToken && this.clock() < this.cachedToken.reusableUntilMs) {
            return this.cachedToken.value;
        }
        this.cachedToken = null;
        return this.sharedTokenRequest();
    }

    private sharedTokenRequest(): Promise<string> {
        if (this.pendingToken === null) {
            const pending: Promise<string> = this.requestAccessToken().finally((): void => {
                if (this.pendingToken === pending) {
                    this.pendingToken = null;
                }
            });
            this.pendingToken = pending;
        }
        return this.pendingToken;
    }

    private async requestAccessToken(): Promise<string> {
        const issuedAtSeconds: number = Math.floor(this.clock() / 1000);
        const signingInput: string = `${FcmPushSender.encodeSegment({alg: 'RS256', typ: 'JWT'})}.${FcmPushSender.encodeSegment({
            iss: this.account.clientEmail,
            scope: TOKEN_SCOPE,
            aud: TOKEN_URL,
            iat: issuedAtSeconds,
            exp: issuedAtSeconds + TOKEN_LIFETIME_SECONDS,
        })}`;
        const signature: string = createSign('RSA-SHA256').update(signingInput).sign(this.account.privateKey).toString('base64url');
        const assertion: string = `${signingInput}.${signature}`;
        const body: string = `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${assertion}`;
        let response: Response;
        try {
            response = await this.fetchFunction(TOKEN_URL, {
                method: 'POST',
                headers: {'Content-Type': 'application/x-www-form-urlencoded'},
                body,
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch {
            throw new Error('FcmPushSender: access token request failed (network error)');
        }
        if (!response.ok) {
            let errorBody: {error?: unknown; error_description?: unknown} | null = null;
            try {
                errorBody = await response.json() as {error?: unknown; error_description?: unknown} | null;
            } catch {
                errorBody = null;
            }
            await FcmPushSender.discardBody(response);
            const errorCode: string = typeof errorBody?.error === 'string' ? errorBody.error : '';
            const errorDescription: string = typeof errorBody?.error_description === 'string' ? errorBody.error_description : '';
            let reason: string = `HTTP ${response.status}`;
            if (errorCode !== '') {
                reason += ` ${errorCode}`;
            }
            if (errorDescription !== '') {
                reason += `: ${errorDescription}`;
            }
            const failureMessage: string = `FcmPushSender: access token request failed (${this.scrub(reason, [assertion, signature])})`;
            this.logger?.error(failureMessage);
            throw new Error(failureMessage);
        }
        let parsed: {access_token?: unknown; expires_in?: unknown};
        try {
            parsed = await response.json() as {access_token?: unknown; expires_in?: unknown};
        } catch {
            throw new Error('FcmPushSender: access token response is not JSON');
        }
        if (typeof parsed.access_token !== 'string' || parsed.access_token === '' || typeof parsed.expires_in !== 'number') {
            throw new Error('FcmPushSender: access token response is incomplete');
        }
        this.cachedToken = {
            value: parsed.access_token,
            reusableUntilMs: this.clock() + parsed.expires_in * 1000 - TOKEN_REFRESH_MARGIN_MS,
        };
        return parsed.access_token;
    }

    private async deliver(target: PushTarget, message: PushMessage, batch: BatchState): Promise<PushResult> {
        try {
            return await this.deliverWithRetries(target, message, batch);
        } catch (error: unknown) {
            const errorName: string = (error as {name?: unknown} | null)?.name === undefined ? 'Error' : String((error as {name: unknown}).name);
            const errorMessage: string = error instanceof Error ? error.message : String(error);
            this.logger?.error(`FcmPushSender: unexpected error: ${this.scrub(`${errorName}: ${errorMessage}`, [target.token, this.cachedToken?.value ?? ''])}`);
            return {token: target.token, outcome: 'failed', error: 'unexpected error while sending'};
        }
    }

    private async deliverWithRetries(target: PushTarget, message: PushMessage, batch: BatchState): Promise<PushResult> {
        const body: string = FcmPushSender.buildBody(target, message);
        let attempt: number = 1;
        let reauthenticated: boolean = false;
        for (;;) {
            const pauseMs: number = this.pausedUntilMs - this.clock();
            if (pauseMs > MAXIMUM_RETRY_DELAY_MS) {
                return this.failure(target, 'quota pause exceeds the maximum retry delay');
            }
            if (pauseMs > 0) {
                await this.sleep(pauseMs);
            }
            if (batch.tokenUnavailable) {
                return {token: target.token, outcome: 'failed', error: 'access token unavailable'};
            }
            let accessToken: string;
            try {
                accessToken = await this.accessToken();
            } catch {
                batch.tokenUnavailable = true;
                return {token: target.token, outcome: 'failed', error: 'access token unavailable'};
            }
            const result: AttemptResult = await this.post(target, body, accessToken);
            if (result.decision === 'retry' && (result.status === 429 || result.retryAfterMs !== null)) {
                this.pausedUntilMs = Math.max(this.pausedUntilMs, this.clock() + this.delayBeforeRetry(attempt, result));
            }
            if (result.decision === 'delivered') {
                return {token: target.token, outcome: 'delivered'};
            }
            if (result.decision === 'unregistered' || result.decision === 'invalid') {
                if (result.decision === 'unregistered') {
                    this.logger?.debug(`FcmPushSender: unregistered: ${result.error}`);
                } else {
                    this.logger?.warning(`FcmPushSender: invalid: ${result.error}`);
                }
                return {token: target.token, outcome: result.decision, error: result.error};
            }
            if (result.decision === 'reauthenticate') {
                if (reauthenticated) {
                    return this.failure(target, result.error);
                }
                reauthenticated = true;
                try {
                    await this.refreshedAccessToken(accessToken);
                } catch {
                    batch.tokenUnavailable = true;
                    return {token: target.token, outcome: 'failed', error: 'access token refresh failed'};
                }
                continue;
            }
            if (attempt >= this.maxAttempts) {
                return this.failure(target, result.error);
            }
            const delayMs: number = this.delayBeforeRetry(attempt, result);
            if (delayMs > MAXIMUM_RETRY_DELAY_MS) {
                return this.failure(target, result.error);
            }
            if (result.status !== 429 && result.retryAfterMs === null) {
                await this.sleep(delayMs);
            }
            attempt += 1;
        }
    }

    private failure(target: PushTarget, error: string | undefined): PushResult {
        this.logger?.warning(`FcmPushSender: failed: ${error}`);
        return {token: target.token, outcome: 'failed', error};
    }

    private delayBeforeRetry(attempt: number, result: AttemptResult): number {
        if (result.retryAfterMs !== null) {
            return result.retryAfterMs;
        }
        const jitter: number = JITTER_FLOOR + JITTER_SPREAD * this.random();
        const backoff: number = BASE_BACKOFF_MS * 2 ** (attempt - 1) * jitter;
        return result.status === 429
            ? Math.max(MINIMUM_QUOTA_DELAY_MS, backoff)
            : backoff;
    }

    private async post(target: PushTarget, body: string, accessToken: string): Promise<AttemptResult> {
        let response: Response;
        try {
            response = await this.fetchFunction(`https://fcm.googleapis.com/v1/projects/${this.account.projectId}/messages:send`, {
                method: 'POST',
                headers: {Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json'},
                body,
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch (error: unknown) {
            const errorName: unknown = (error as {name?: unknown} | null)?.name;
            const timedOut: boolean = errorName === 'TimeoutError' || errorName === 'AbortError';
            return {decision: 'retry', error: timedOut ? 'timeout' : 'network error', status: null, retryAfterMs: null};
        }
        if (response.ok) {
            await FcmPushSender.discardBody(response);
            return {decision: 'delivered', status: response.status, retryAfterMs: null};
        }
        let parsedBody: unknown = null;
        try {
            parsedBody = await response.json();
        } catch {
            parsedBody = null;
        }
        const fcmCode: string | null = FcmPushSender.readFcmCode(parsedBody);
        const label: string = fcmCode ?? `HTTP ${response.status}`;
        const detail: string = FcmPushSender.readMessage(parsedBody);
        const error: string = this.scrub(detail === '' ? label : `${label}: ${detail}`, [target.token, accessToken]);
        return {
            decision: FcmPushSender.outcomeFor(response.status, fcmCode),
            error,
            status: response.status,
            retryAfterMs: this.parseRetryAfter(response.headers.get('Retry-After')),
        };
    }

    private scrub(text: string, secrets: string[]): string {
        let cleaned: string = text;
        for (const secret of secrets) {
            if (secret !== '') {
                cleaned = cleaned.split(secret).join('[redacted]');
            }
        }
        cleaned = cleaned.replace(/Bearer\s+\S+/g, '[redacted]');
        return cleaned.length > MAXIMUM_ERROR_LENGTH ? `${cleaned.slice(0, MAXIMUM_ERROR_LENGTH)}...` : cleaned;
    }

    private parseRetryAfter(headerValue: string | null): number | null {
        if (headerValue === null) {
            return null;
        }
        const trimmed: string = headerValue.trim();
        if (/^\d+$/.test(trimmed)) {
            return Number(trimmed) * 1000;
        }
        const dateMs: number = Date.parse(trimmed);
        return Number.isNaN(dateMs) ? null : Math.max(0, dateMs - this.clock());
    }
}
