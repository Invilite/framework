import {generateKeyPairSync, KeyObject, verify} from 'node:crypto';
import {ApnsRequest, ApnsResponse, ApnsTimeoutError, ApnsTransport} from '../../src/services/Push/ApnsConnection';
import {ApnsKey} from '../../src/services/Push/ApnsKey';
import {ApnsPushSender} from '../../src/services/Push/ApnsPushSender';
import {PushMessage, PushResult, PushTarget} from '../../src/services/Push/PushTypes';

type Responder = (request: ApnsRequest, index: number) => ApnsResponse | Promise<ApnsResponse>;

const keyPair: {publicKey: KeyObject; privateKey: KeyObject} = generateKeyPairSync('ec', {namedCurve: 'P-256'});
const key: ApnsKey = ApnsKey.parse(keyPair.privateKey.export({type: 'pkcs8', format: 'pem'}) as string, 'ABCDE12345', 'TEAM123456');
const target: PushTarget = {token: 'aa11', platform: 'ios'};
const message: PushMessage = {title: 'Hello', body: 'World', data: {kind: 'news'}};
const MINUTE_MS: number = 60_000;

function refusal(status: number, reason: string): ApnsResponse {
    return {status, body: JSON.stringify({reason})};
}

function decodeSegment(segment: string): Record<string, unknown> {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;
}

class Harness implements ApnsTransport {
    public readonly requests: ApnsRequest[] = [];
    public readonly sleeps: number[] = [];
    public nowMs: number = 1_700_000_000_000;
    public responder: Responder = (): ApnsResponse => ({status: 200, body: ''});

    public async post(request: ApnsRequest): Promise<ApnsResponse> {
        this.requests.push(request);
        return this.responder(request, this.requests.length - 1);
    }

    public close(): void {
        return;
    }

    public sender(options: {dataKey?: string; maxAttempts?: number; concurrency?: number} = {}): ApnsPushSender {
        return new ApnsPushSender(
            {key, topic: 'com.example.app', ...options},
            this,
            (): number => this.nowMs,
            async (milliseconds: number): Promise<void> => {
                this.sleeps.push(milliseconds);
            },
            (): number => 0.5,
        );
    }

    public payload(index: number = 0): Record<string, unknown> {
        return JSON.parse(this.requests[index].body) as Record<string, unknown>;
    }

    public authorization(index: number): string {
        return this.requests[index].headers.authorization;
    }
}

describe('ApnsPushSender request', () => {
    it('signs a provider token APNs can verify', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], message);

        const [scheme, token]: string[] = harness.authorization(0).split(' ');
        const [header, claims, signature]: string[] = token.split('.');
        expect(scheme).toBe('bearer');
        expect(decodeSegment(header)).toEqual({alg: 'ES256', kid: 'ABCDE12345'});
        expect(decodeSegment(claims)).toEqual({iss: 'TEAM123456', iat: 1_700_000_000});
        expect(verify(
            'sha256',
            Buffer.from(`${header}.${claims}`),
            {key: keyPair.publicKey, dsaEncoding: 'ieee-p1363'},
            Buffer.from(signature, 'base64url'),
        )).toBe(true);
    });

    it('sends the badge together with the alert, zero included', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], {...message, ios: {badge: 0}});

        expect(harness.payload()).toEqual({aps: {alert: {title: 'Hello', body: 'World'}, badge: 0}, kind: 'news'});
    });

    it('sends a badge without text as a visible push, because APNs refuses a badge in a background push', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], {title: '', body: '', data: {}, ios: {badge: 3, collapseId: 'badge', expiration: 0}});

        expect(harness.payload()).toEqual({aps: {badge: 3}});
        expect(harness.requests[0].headers).toMatchObject({'apns-push-type': 'alert', 'apns-priority': '5', 'apns-expiration': '0'});
    });

    it('sends the alert with sound, thread and collapse id', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], {...message, ios: {sound: 'default', threadId: 'thread-1', collapseId: 'collapse-1'}});

        expect(harness.requests[0].path).toBe('/3/device/aa11');
        expect(harness.requests[0].headers).toMatchObject({
            'apns-topic': 'com.example.app',
            'apns-push-type': 'alert',
            'apns-priority': '10',
            'apns-collapse-id': 'collapse-1',
        });
        expect(harness.payload()).toEqual({
            aps: {alert: {title: 'Hello', body: 'World'}, sound: 'default', 'thread-id': 'thread-1'},
            kind: 'news',
        });
    });

    it('sends the chosen alert priority and interruption level', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], {...message, ios: {priority: 5, interruptionLevel: 'time-sensitive'}});

        expect(harness.requests[0].headers).toMatchObject({'apns-priority': '5'});
        expect(harness.payload()).toEqual({
            aps: {alert: {title: 'Hello', body: 'World'}, 'interruption-level': 'time-sensitive'},
            kind: 'news',
        });
    });

    it('keeps background and badge-only pushes at priority 5 without an interruption level even when the message asks for 10 and active', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], {
            title: '',
            body: '',
            data: {kind: 'sync'},
            ios: {priority: 10, interruptionLevel: 'active'},
        });
        await harness.sender().send([target], {
            title: '',
            body: '',
            data: {},
            ios: {badge: 3, priority: 10, interruptionLevel: 'active'},
        });

        expect(harness.requests[0].headers).toMatchObject({'apns-push-type': 'background', 'apns-priority': '5'});
        expect(harness.payload(0)).toEqual({aps: {'content-available': 1}, kind: 'sync'});
        expect(harness.requests[1].headers).toMatchObject({'apns-push-type': 'alert', 'apns-priority': '5'});
        expect(harness.payload(1)).toEqual({aps: {badge: 3}});
    });

    it('puts data under dataKey for clients that read only that key', async () => {
        const harness: Harness = new Harness();
        await harness.sender({dataKey: 'body'}).send([target], message);

        expect(harness.payload().body).toEqual({kind: 'news'});
        expect(harness.payload().kind).toBeUndefined();
    });

    it('does not let data replace the aps section', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], {...message, data: {aps: 'broken'}});

        expect(harness.payload().aps).toEqual({alert: {title: 'Hello', body: 'World'}});
        expect(() => harness.sender({dataKey: 'aps'})).toThrow('dataKey');
    });

    it('sends a message without text as a background push, never with priority 10', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], {title: '', body: '', data: {kind: 'sync'}});

        expect(harness.requests[0].headers).toMatchObject({'apns-push-type': 'background', 'apns-priority': '5'});
        expect(harness.payload()).toEqual({aps: {'content-available': 1}, kind: 'sync'});
    });

    it('does not send a token that could change the request path', async () => {
        const harness: Harness = new Harness();
        const results: PushResult[] = await harness.sender().send([{token: 'aa/../bb', platform: 'ios'}], message);

        expect(harness.requests).toHaveLength(0);
        expect(results[0].outcome).toBe('invalid');
    });
});

describe('ApnsPushSender collapse id', () => {
    it.each(['a'.repeat(65), 'zażółć', 'two words', 'line\nbreak'])('refuses %j without sending', async (collapseId: string) => {
        const harness: Harness = new Harness();
        const results: PushResult[] = await harness.sender().send([target], {...message, ios: {collapseId}});

        expect(results).toEqual([{token: 'aa11', outcome: 'invalid', error: 'malformed collapse id'}]);
        expect(harness.requests).toHaveLength(0);
    });
});

describe('ApnsPushSender outcomes', () => {
    it.each([
        [410, 'Unregistered', 'unregistered'],
        [410, 'ExpiredToken', 'unregistered'],
        [400, 'BadDeviceToken', 'invalid'],
        [400, 'DeviceTokenNotForTopic', 'invalid'],
        [403, 'InvalidProviderToken', 'invalid'],
        [413, 'PayloadTooLarge', 'invalid'],
        [429, 'TooManyRequests', 'failed'],
    ])('maps %i %s to %s after one request', async (status: number, reason: string, outcome: string) => {
        const harness: Harness = new Harness();
        harness.responder = (): ApnsResponse => refusal(status, reason);

        expect(await harness.sender().send([target], message)).toEqual([{token: 'aa11', outcome, error: reason}]);
        expect(harness.requests).toHaveLength(1);
    });

    it('reports only the status when the answer is not a known reason', async () => {
        const harness: Harness = new Harness();
        harness.responder = (request: ApnsRequest): ApnsResponse => refusal(400, `echo ${request.headers.authorization}`);

        expect((await harness.sender().send([target], message))[0].error).toBe('HTTP 400');
    });

    it('retries a server error and a lost connection with growing delays', async () => {
        const harness: Harness = new Harness();
        harness.responder = (_request: ApnsRequest, index: number): ApnsResponse => {
            if (index === 0) {
                return refusal(503, 'Shutdown');
            }
            if (index === 1) {
                throw new Error('socket hang up');
            }
            return {status: 200, body: ''};
        };

        expect((await harness.sender().send([target], message))[0].outcome).toBe('delivered');
        expect(harness.sleeps).toEqual([1000, 2000]);
    });

    it('sends again when APNs closed an idle connection instead of dropping the push', async () => {
        const harness: Harness = new Harness();
        harness.responder = (_request: ApnsRequest, index: number): ApnsResponse => index === 0 ? refusal(400, 'IdleTimeout') : {status: 200, body: ''};

        expect((await harness.sender().send([target], message))[0].outcome).toBe('delivered');
    });

    it('gives up after maxAttempts and names the timeout', async () => {
        const harness: Harness = new Harness();
        harness.responder = (): ApnsResponse => {
            throw new ApnsTimeoutError();
        };

        expect(await harness.sender({maxAttempts: 2}).send([target], message)).toEqual([{token: 'aa11', outcome: 'failed', error: 'timeout'}]);
        expect(harness.requests).toHaveLength(2);
    });

    it('returns results in the order of targets when the first answer comes last', async () => {
        const harness: Harness = new Harness();
        let releaseFirst: () => void = (): void => undefined;
        const lastAnswered: Promise<void> = new Promise<void>((resolve: () => void): void => {
            releaseFirst = resolve;
        });
        harness.responder = async (request: ApnsRequest): Promise<ApnsResponse> => {
            if (request.path.endsWith('aa')) {
                await lastAnswered;
                return refusal(410, 'Unregistered');
            }
            releaseFirst();
            return {status: 200, body: ''};
        };
        const results: PushResult[] = await harness.sender().send([
            {token: 'aa', platform: 'ios'},
            {token: 'bb', platform: 'ios'},
        ], message);

        expect(results.map((result: PushResult): string => `${result.token}:${result.outcome}`)).toEqual(['aa:unregistered', 'bb:delivered']);
    });
});

describe('ApnsPushSender provider token', () => {
    it('reuses the token for 50 minutes and replaces it before APNs rejects it at 60', async () => {
        const harness: Harness = new Harness();
        const sender: ApnsPushSender = harness.sender();
        await sender.send([target], message);
        harness.nowMs += 49 * MINUTE_MS;
        await sender.send([target], message);
        harness.nowMs += 2 * MINUTE_MS;
        await sender.send([target], message);

        expect(harness.authorization(1)).toBe(harness.authorization(0));
        expect(harness.authorization(2)).not.toBe(harness.authorization(0));
    });

    it('replaces a token issued in the future after the clock was set back', async () => {
        const harness: Harness = new Harness();
        const sender: ApnsPushSender = harness.sender();
        await sender.send([target], message);
        harness.nowMs -= 90 * MINUTE_MS;
        await sender.send([target], message);

        expect(harness.authorization(1)).not.toBe(harness.authorization(0));
    });

    it('replaces a rejected token once', async () => {
        const harness: Harness = new Harness();
        const sender: ApnsPushSender = harness.sender();
        await sender.send([target], message);
        harness.nowMs += 21 * MINUTE_MS;
        harness.responder = (): ApnsResponse => refusal(403, 'ExpiredProviderToken');

        expect((await sender.send([target], message))[0].outcome).toBe('failed');
        expect(harness.requests).toHaveLength(3);
        expect(harness.authorization(2)).not.toBe(harness.authorization(1));
    });

    it('does not replace a token younger than 20 minutes, which APNs punishes with 429', async () => {
        const harness: Harness = new Harness();
        harness.responder = (): ApnsResponse => refusal(403, 'ExpiredProviderToken');

        expect((await harness.sender().send([target], message))[0].outcome).toBe('failed');
        expect(harness.requests).toHaveLength(1);
    });

    it('issues one new token when many parallel pushes are rejected at once', async () => {
        const harness: Harness = new Harness();
        const sender: ApnsPushSender = harness.sender();
        await sender.send([target], message);
        const oldAuthorization: string = harness.authorization(0);
        harness.nowMs += 21 * MINUTE_MS;
        harness.responder = (request: ApnsRequest): ApnsResponse => request.headers.authorization === oldAuthorization
            ? refusal(403, 'ExpiredProviderToken')
            : {status: 200, body: ''};
        const results: PushResult[] = await sender.send([target, target, target], message);

        expect(results.every((result: PushResult): boolean => result.outcome === 'delivered')).toBe(true);
        expect(new Set<string>(harness.requests.map((request: ApnsRequest): string => request.headers.authorization)).size).toBe(2);
    });
});
