import {createVerify, generateKeyPairSync, KeyObject, Verify} from 'node:crypto';
import {FcmPushSender} from '../../src/services/Push/FcmPushSender';
import {AbstractLogger} from '../../src/types/interfaces/AbstractLogger';
import {FcmServiceAccount} from '../../src/services/Push/FcmServiceAccount';
import {PushMessage, PushResult, PushTarget} from '../../src/services/Push/PushTypes';

const TOKEN_URL: string = 'https://oauth2.googleapis.com/token';
const SEND_URL: string = 'https://fcm.googleapis.com/v1/projects/demo-project/messages:send';
const FCM_ERROR_TYPE: string = 'type.googleapis.com/google.firebase.fcm.v1.FcmError';

interface RecordedCall {
    url: string;
    headers: Record<string, string>;
    body: string;
}

type Responder = (call: RecordedCall, callIndex: number) => Response | Promise<Response>;

const keyPair: {publicKey: KeyObject; privateKey: KeyObject} = generateKeyPairSync('rsa', {modulusLength: 2048});

function buildAccount(): FcmServiceAccount {
    return FcmServiceAccount.parse(JSON.stringify({
        project_id: 'demo-project',
        client_email: 'sender@demo-project.example.com',
        private_key: keyPair.privateKey.export({type: 'pkcs8', format: 'pem'}).toString(),
    }));
}

function tokenResponse(accessToken: string = 'access-1', expiresIn: number = 3600): Response {
    return new Response(JSON.stringify({access_token: accessToken, expires_in: expiresIn, token_type: 'Bearer'}), {status: 200});
}

function okResponse(): Response {
    return new Response(JSON.stringify({name: 'projects/demo-project/messages/1'}), {status: 200});
}

function errorResponse(status: number, fcmCode: string | null, message: string = 'problem', headers: Record<string, string> = {}): Response {
    const details: unknown[] = fcmCode === null ? [] : [{'@type': FCM_ERROR_TYPE, errorCode: fcmCode}];
    return new Response(JSON.stringify({error: {code: status, message, status: fcmCode ?? 'UNKNOWN', details}}), {status, headers});
}

class Harness {
    public readonly calls: RecordedCall[] = [];
    public readonly sleeps: number[] = [];
    public nowMs: number = 1_700_000_000_000;
    public tokenResponder: Responder = (): Response => tokenResponse();
    public sendResponder: Responder = (): Response => okResponse();
    public randomValue: number = 0.5;

    public fetchFunction: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const call: RecordedCall = {
            url: String(input),
            headers: (init?.headers ?? {}) as Record<string, string>,
            body: String(init?.body ?? ''),
        };
        this.calls.push(call);
        if (call.url === TOKEN_URL) {
            return this.tokenResponder(call, this.tokenCalls().length - 1);
        }
        return this.sendResponder(call, this.sendCalls().length - 1);
    }) as typeof fetch;

    public tokenCalls(): RecordedCall[] {
        return this.calls.filter((call: RecordedCall): boolean => call.url === TOKEN_URL);
    }

    public sendCalls(): RecordedCall[] {
        return this.calls.filter((call: RecordedCall): boolean => call.url !== TOKEN_URL);
    }

    public sender(options: {maxAttempts?: number; concurrency?: number; timeoutMs?: number} = {}): FcmPushSender {
        return new FcmPushSender(
            {account: buildAccount(), ...options},
            this.fetchFunction,
            (): number => this.nowMs,
            async (milliseconds: number): Promise<void> => {
                this.sleeps.push(milliseconds);
            },
            (): number => this.randomValue,
        );
    }
}

const target: PushTarget = {token: 'device-token-1', platform: 'android'};
const message: PushMessage = {title: 'Hello', body: 'World', data: {kind: 'news'}};

function decodeSegment(segment: string): Record<string, unknown> {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('FcmPushSender access token', () => {
    it('signs the token request', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], message);

        const tokenCall: RecordedCall = harness.tokenCalls()[0];
        const params: URLSearchParams = new URLSearchParams(tokenCall.body);
        expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
        expect(tokenCall.body.startsWith('grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=')).toBe(true);
        const assertion: string = params.get('assertion') as string;
        const [headerSegment, claimsSegment, signatureSegment]: string[] = assertion.split('.');
        expect(decodeSegment(headerSegment)).toEqual({alg: 'RS256', typ: 'JWT'});
        const claims: Record<string, unknown> = decodeSegment(claimsSegment);
        expect(claims.iss).toBe('sender@demo-project.example.com');
        expect(claims.scope).toBe('https://www.googleapis.com/auth/firebase.messaging');
        expect(claims.aud).toBe(TOKEN_URL);
        expect(claims.iat).toBe(Math.floor(harness.nowMs / 1000));
        expect((claims.exp as number) - (claims.iat as number)).toBe(3600);
        const verifier: Verify = createVerify('RSA-SHA256');
        verifier.update(`${headerSegment}.${claimsSegment}`);
        expect(verifier.verify(keyPair.publicKey, Buffer.from(signatureSegment, 'base64url'))).toBe(true);
        expect(tokenCall.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    });

    it('reuses the token until five minutes before expiry', async () => {
        const harness: Harness = new Harness();
        const sender: FcmPushSender = harness.sender();
        await sender.send([target], message);
        expect(harness.tokenCalls()).toHaveLength(1);

        harness.nowMs += 3299 * 1000;
        await sender.send([target], message);
        expect(harness.tokenCalls()).toHaveLength(1);

        harness.nowMs += 2 * 1000;
        await sender.send([target], message);
        expect(harness.tokenCalls()).toHaveLength(2);
    });

    it('shares one pending token request', async () => {
        const harness: Harness = new Harness();
        harness.tokenResponder = async (): Promise<Response> => {
            await new Promise<void>((resolve: () => void): void => {
                setImmediate(resolve);
            });
            return tokenResponse();
        };
        const sender: FcmPushSender = harness.sender();
        const outcomes: PushResult[][] = await Promise.all(
            Array.from({length: 100}, (): Promise<PushResult[]> => sender.send([target], message)),
        );
        expect(harness.tokenCalls()).toHaveLength(1);
        expect(outcomes.every((results: PushResult[]): boolean => results[0].outcome === 'delivered')).toBe(true);
    });

    it('rejects send when the token request fails', async () => {
        const harness: Harness = new Harness();
        harness.tokenResponder = (): Response => new Response(JSON.stringify({error: 'invalid_grant'}), {status: 400});
        const failure: Error = await harness.sender().send([target], message).then(
            (): Error => new Error('resolved'),
            (error: Error): Error => error,
        );
        expect(failure.message).not.toBe('resolved');
        const assertion: string = new URLSearchParams(harness.tokenCalls()[0].body).get('assertion') as string;
        expect(failure.message).not.toContain(assertion);
        expect(failure.message).not.toContain('Bearer');
        expect(harness.sendCalls()).toHaveLength(0);
    });

    it('names the token endpoint error and description without the assertion', async () => {
        const harness: Harness = new Harness();
        const logged: unknown[][] = [];
        const record: (...entry: unknown[]) => void = (...entry: unknown[]): void => {
            logged.push(entry);
        };
        const logger: AbstractLogger = {
            trace: record, debug: record, info: record, notice: record, warning: record,
            error: record, critical: record, alert: record, emergency: record,
        };
        harness.tokenResponder = (): Response =>
            new Response(JSON.stringify({error: 'invalid_grant', error_description: 'Invalid JWT Signature.'}), {status: 400});
        const sender: FcmPushSender = new FcmPushSender({account: buildAccount(), logger}, harness.fetchFunction, (): number => harness.nowMs);
        const failure: Error = await sender.send([target], message).then(
            (): Error => new Error('resolved'),
            (error: Error): Error => error,
        );
        expect(failure.message).toBe('FcmPushSender: access token request failed (HTTP 400 invalid_grant: Invalid JWT Signature.)');
        expect(logged).toHaveLength(1);
        expect(String(logged[0][0])).toBe(failure.message);
        const assertion: string = new URLSearchParams(harness.tokenCalls()[0].body).get('assertion') as string;
        expect(JSON.stringify(logged)).not.toContain(assertion);
    });

    it('cancels the token response body on failure', async () => {
        const harness: Harness = new Harness();
        const cancel: jest.Mock = jest.fn(async (): Promise<void> => undefined);
        harness.tokenResponder = (): Response => {
            const response: Response = new Response('{}', {status: 500});
            Object.defineProperty(response, 'body', {value: {cancel}});
            return response;
        };
        await expect(harness.sender().send([target], message)).rejects.toThrow();
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    it('stops requesting tokens for the rest of a batch once the token is unavailable', async () => {
        const harness: Harness = new Harness();
        harness.tokenResponder = (call: RecordedCall, callIndex: number): Response =>
            callIndex === 0 ? tokenResponse('access-1', 3600) : new Response('{}', {status: 500});
        harness.sendResponder = (): Response => {
            harness.nowMs += 3400 * 1000;
            return okResponse();
        };
        const targets: PushTarget[] = Array.from({length: 20}, (value: unknown, index: number): PushTarget => ({token: `t${index}`, platform: 'android'}));
        const results: PushResult[] = await harness.sender({concurrency: 1}).send(targets, message);
        expect(results[0].outcome).toBe('delivered');
        expect(results.slice(1).every((result: PushResult): boolean => result.outcome === 'failed' && result.error === 'access token unavailable')).toBe(true);
        expect(harness.tokenCalls()).toHaveLength(2);
    });

    it('does not cache a failed token request', async () => {
        const harness: Harness = new Harness();
        harness.tokenResponder = (call: RecordedCall, callIndex: number): Response =>
            callIndex === 0 ? new Response('{}', {status: 500}) : tokenResponse();
        const sender: FcmPushSender = harness.sender();
        await expect(sender.send([target], message)).rejects.toThrow();
        const results: PushResult[] = await sender.send([target], message);
        expect(results[0].outcome).toBe('delivered');
        expect(harness.tokenCalls()).toHaveLength(2);
    });

    it('returns no results without a token request for no targets', async () => {
        const harness: Harness = new Harness();
        expect(await harness.sender().send([], message)).toEqual([]);
        expect(harness.calls).toHaveLength(0);
    });
});

describe('FcmPushSender request', () => {
    it('builds the message body', async () => {
        const harness: Harness = new Harness();
        const fullMessage: PushMessage = {
            title: 'Hello',
            body: 'World',
            data: {kind: 'news', id: '7'},
            android: {channelId: 'updates', tag: 'thread-1', collapseKey: 'thread-1'},
        };
        await harness.sender().send([target], fullMessage);

        const sendCall: RecordedCall = harness.sendCalls()[0];
        expect(sendCall.url).toBe(SEND_URL);
        expect(sendCall.headers.Authorization).toBe('Bearer access-1');
        expect(sendCall.headers['Content-Type']).toBe('application/json');
        expect(JSON.parse(sendCall.body)).toEqual({
            message: {
                token: 'device-token-1',
                notification: {title: 'Hello', body: 'World'},
                data: {kind: 'news', id: '7'},
                android: {collapse_key: 'thread-1', notification: {channel_id: 'updates', tag: 'thread-1'}},
            },
        });
    });

    it('leaves out the android part without message.android', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], message);
        const body: {message: Record<string, unknown>} = JSON.parse(harness.sendCalls()[0].body);
        expect(Object.keys(body.message)).not.toContain('android');
    });

    it('sends the chosen android priority in upper case and keeps an android object holding only priority', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], {...message, android: {priority: 'high'}});
        await harness.sender().send([target], {...message, android: {priority: 'normal'}});
        const high: {message: {android: Record<string, unknown>}} = JSON.parse(harness.sendCalls()[0].body);
        const normal: {message: {android: Record<string, unknown>}} = JSON.parse(harness.sendCalls()[1].body);
        expect(high.message.android).toEqual({priority: 'HIGH'});
        expect(normal.message.android).toEqual({priority: 'NORMAL'});
    });

    it('leaves out an empty tag and empty android parts', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], {...message, android: {channelId: 'updates', tag: ''}});
        await harness.sender().send([target], {...message, android: {tag: '', collapseKey: ''}});
        const first: {message: {android: Record<string, unknown>}} = JSON.parse(harness.sendCalls()[0].body);
        const second: {message: Record<string, unknown>} = JSON.parse(harness.sendCalls()[1].body);
        expect(first.message.android).toEqual({notification: {channel_id: 'updates'}});
        expect(Object.keys(second.message)).not.toContain('android');
    });

    it('leaves out empty data', async () => {
        const harness: Harness = new Harness();
        await harness.sender().send([target], {...message, data: {}});
        const body: {message: Record<string, unknown>} = JSON.parse(harness.sendCalls()[0].body);
        expect(Object.keys(body.message)).not.toContain('data');
    });

    it('passes a timeout signal to every request', async () => {
        const seen: Array<AbortSignal | null | undefined> = [];
        const timeoutSpy: jest.SpyInstance = jest.spyOn(AbortSignal, 'timeout');
        const harness: Harness = new Harness();
        const original: typeof fetch = harness.fetchFunction;
        harness.fetchFunction = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            seen.push(init?.signal);
            return original(input, init);
        }) as typeof fetch;
        await harness.sender({timeoutMs: 2500}).send([target], message);
        expect(timeoutSpy).toHaveBeenCalledTimes(2);
        expect(timeoutSpy.mock.calls.every((callArguments: unknown[]): boolean => callArguments[0] === 2500)).toBe(true);
        timeoutSpy.mockRestore();
        expect(seen).toHaveLength(2);
        expect(seen.every((signal: AbortSignal | null | undefined): boolean => signal instanceof AbortSignal)).toBe(true);
    });
});

describe('FcmPushSender outcome mapping', () => {
    async function sendOne(harness: Harness, options: {maxAttempts?: number} = {}): Promise<PushResult> {
        return (await harness.sender(options).send([target], message))[0];
    }

    it('maps 200 to delivered', async () => {
        const harness: Harness = new Harness();
        expect(await sendOne(harness)).toEqual({token: 'device-token-1', outcome: 'delivered'});
    });

    it('maps 404 UNREGISTERED to unregistered', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => errorResponse(404, 'UNREGISTERED', 'Requested entity was not found.');
        const result: PushResult = await sendOne(harness);
        expect(result.outcome).toBe('unregistered');
        expect(result.error).toContain('UNREGISTERED');
        expect(result.error).toContain('Requested entity was not found.');
        expect(harness.sendCalls()).toHaveLength(1);
    });

    it('maps 400 INVALID_ARGUMENT to invalid', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => errorResponse(400, 'INVALID_ARGUMENT');
        const result: PushResult = await sendOne(harness);
        expect(result.outcome).toBe('invalid');
        expect(result.error).toContain('INVALID_ARGUMENT');
    });

    it('maps 403 SENDER_ID_MISMATCH to invalid', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => errorResponse(403, 'SENDER_ID_MISMATCH');
        expect((await sendOne(harness)).outcome).toBe('invalid');
    });

    it('maps 401 THIRD_PARTY_AUTH_ERROR to invalid without refreshing the token', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => errorResponse(401, 'THIRD_PARTY_AUTH_ERROR');
        expect((await sendOne(harness)).outcome).toBe('invalid');
        expect(harness.tokenCalls()).toHaveLength(1);
        expect(harness.sendCalls()).toHaveLength(1);
    });

    it('maps a 404 without an FcmError detail to invalid', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => errorResponse(404, null, 'Project not found');
        expect((await sendOne(harness)).outcome).toBe('invalid');
    });

    it('maps a 400 without an FcmError detail to invalid', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => new Response('not json', {status: 400});
        expect((await sendOne(harness)).outcome).toBe('invalid');
    });

    it('refreshes the access token once on 401 UNAUTHENTICATED and retries', async () => {
        const harness: Harness = new Harness();
        harness.tokenResponder = (call: RecordedCall, callIndex: number): Response => tokenResponse(`access-${callIndex + 1}`);
        harness.sendResponder = (call: RecordedCall): Response =>
            call.headers.Authorization === 'Bearer access-1' ? errorResponse(401, 'UNAUTHENTICATED') : okResponse();
        expect((await sendOne(harness)).outcome).toBe('delivered');
        expect(harness.tokenCalls()).toHaveLength(2);
        expect(harness.sendCalls().map((call: RecordedCall): string => call.headers.Authorization)).toEqual([
            'Bearer access-1',
            'Bearer access-2',
        ]);
        expect(harness.sleeps).toEqual([]);
    });

    it('refreshes only once when 401 persists', async () => {
        const harness: Harness = new Harness();
        harness.tokenResponder = (call: RecordedCall, callIndex: number): Response => tokenResponse(`access-${callIndex + 1}`);
        harness.sendResponder = (): Response => errorResponse(401, 'UNAUTHENTICATED', 'bad credentials');
        const result: PushResult = await sendOne(harness);
        expect(result.outcome).toBe('failed');
        expect(harness.tokenCalls()).toHaveLength(2);
        expect(harness.sendCalls()).toHaveLength(2);
    });

    it('treats a 401 without an FcmError detail as an access token problem', async () => {
        const harness: Harness = new Harness();
        harness.tokenResponder = (call: RecordedCall, callIndex: number): Response => tokenResponse(`access-${callIndex + 1}`);
        harness.sendResponder = (call: RecordedCall): Response =>
            call.headers.Authorization === 'Bearer access-1' ? errorResponse(401, null) : okResponse();
        expect((await sendOne(harness)).outcome).toBe('delivered');
    });

    it('shares one token refresh between parallel 401 answers', async () => {
        const harness: Harness = new Harness();
        harness.tokenResponder = async (call: RecordedCall, callIndex: number): Promise<Response> => {
            if (callIndex > 0) {
                await new Promise<void>((resolve: () => void): void => {
                    setImmediate(resolve);
                });
            }
            return tokenResponse(`access-${callIndex + 1}`);
        };
        harness.sendResponder = (call: RecordedCall): Response =>
            call.headers.Authorization === 'Bearer access-1' ? errorResponse(401, 'UNAUTHENTICATED') : okResponse();
        const targets: PushTarget[] = Array.from({length: 8}, (value: unknown, index: number): PushTarget => ({token: `t${index}`, platform: 'android'}));
        const results: PushResult[] = await harness.sender({concurrency: 8}).send(targets, message);
        expect(results.every((result: PushResult): boolean => result.outcome === 'delivered')).toBe(true);
        expect(harness.tokenCalls()).toHaveLength(2);
    });

    it.each([
        [503, 'UNAVAILABLE'],
        [500, 'INTERNAL'],
        [429, 'QUOTA_EXCEEDED'],
    ])('retries %i %s and then fails after maxAttempts', async (status: number, fcmCode: string) => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => errorResponse(status, fcmCode, 'try later');
        const result: PushResult = await sendOne(harness, {maxAttempts: 3});
        expect(result.outcome).toBe('failed');
        expect(result.error).toContain(fcmCode);
        expect(harness.sendCalls()).toHaveLength(3);
        expect(harness.sleeps).toHaveLength(2);
    });

    it('retries on the status alone when there is no FcmError detail', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => new Response('upstream down', {status: 503});
        const result: PushResult = await sendOne(harness, {maxAttempts: 2});
        expect(result.outcome).toBe('failed');
        expect(harness.sendCalls()).toHaveLength(2);
    });

    it('recovers when a retry succeeds', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (call: RecordedCall, callIndex: number): Response =>
            callIndex < 2 ? errorResponse(503, 'UNAVAILABLE') : okResponse();
        expect((await sendOne(harness, {maxAttempts: 3})).outcome).toBe('delivered');
    });

    it('retries a timeout and then fails', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Promise<Response> =>
            Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
        const result: PushResult = await sendOne(harness, {maxAttempts: 2});
        expect(result.outcome).toBe('failed');
        expect(result.error).toContain('timeout');
        expect(harness.sendCalls()).toHaveLength(2);
    });

    it('retries a network error and then fails', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Promise<Response> => Promise.reject(new TypeError('fetch failed'));
        const result: PushResult = await sendOne(harness, {maxAttempts: 3});
        expect(result.outcome).toBe('failed');
        expect(harness.sendCalls()).toHaveLength(3);
    });

    it('makes a single attempt with maxAttempts 1', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => errorResponse(503, 'UNAVAILABLE');
        expect((await sendOne(harness, {maxAttempts: 1})).outcome).toBe('failed');
        expect(harness.sendCalls()).toHaveLength(1);
        expect(harness.sleeps).toEqual([]);
    });
});

describe('FcmPushSender retry delays', () => {
    it('honours Retry-After', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (call: RecordedCall, callIndex: number): Response =>
            callIndex === 0 ? errorResponse(503, 'UNAVAILABLE', 'busy', {'Retry-After': '7'}) : okResponse();
        await harness.sender().send([target], message);
        expect(harness.sleeps).toEqual([7000]);
    });

    it('honours a Retry-After date', async () => {
        const harness: Harness = new Harness();
        const retryAt: string = new Date(harness.nowMs + 12_000).toUTCString();
        harness.sendResponder = (call: RecordedCall, callIndex: number): Response =>
            callIndex === 0 ? errorResponse(503, 'UNAVAILABLE', 'busy', {'Retry-After': retryAt}) : okResponse();
        await harness.sender().send([target], message);
        expect(harness.sleeps).toHaveLength(1);
        expect(harness.sleeps[0]).toBeGreaterThan(10_000);
        expect(harness.sleeps[0]).toBeLessThanOrEqual(12_000);
    });

    it('stops retrying when the delay exceeds the cap', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => errorResponse(503, 'UNAVAILABLE', 'busy', {'Retry-After': '3600'});
        const results: PushResult[] = await harness.sender({maxAttempts: 3}).send([target], message);
        expect(results[0].outcome).toBe('failed');
        expect(harness.sendCalls()).toHaveLength(1);
        expect(harness.sleeps).toEqual([]);
    });

    it('still retries at the cap', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (call: RecordedCall, callIndex: number): Response =>
            callIndex === 0 ? errorResponse(503, 'UNAVAILABLE', 'busy', {'Retry-After': '300'}) : okResponse();
        const results: PushResult[] = await harness.sender().send([target], message);
        expect(results[0].outcome).toBe('delivered');
        expect(harness.sleeps).toEqual([300_000]);
    });

    it('applies the 429 floor by status even without an FcmError detail', async () => {
        const harness: Harness = new Harness();
        harness.randomValue = 0;
        harness.sendResponder = (): Response => new Response('slow down', {status: 429});
        await harness.sender({maxAttempts: 2}).send([target], message);
        expect(harness.sleeps).toEqual([60_000]);
    });

    it('logs unregistered at debug, invalid at warning and unexpected errors at error', async () => {
        const harness: Harness = new Harness();
        const levels: string[] = [];
        const record: (level: string) => () => void = (level: string): (() => void) => (): void => {
            levels.push(level);
        };
        const logger: AbstractLogger = {
            trace: record('trace'), debug: record('debug'), info: record('info'), notice: record('notice'), warning: record('warning'),
            error: record('error'), critical: record('critical'), alert: record('alert'), emergency: record('emergency'),
        };
        const sender: FcmPushSender = new FcmPushSender({account: buildAccount(), logger}, harness.fetchFunction, (): number => harness.nowMs);
        harness.sendResponder = (): Response => errorResponse(404, 'UNREGISTERED');
        await sender.send([target], message);
        harness.sendResponder = (): Response => errorResponse(400, 'INVALID_ARGUMENT');
        await sender.send([target], message);
        expect(levels).toEqual(['debug', 'warning']);
        const brokenMessage: PushMessage = {title: 'Hello', body: 'World', data: null as unknown as Record<string, string>};
        const results: PushResult[] = await sender.send([target], brokenMessage);
        expect(results[0].outcome).toBe('failed');
        expect(levels.slice(2)).toContain('error');
    });

    it('backs off 1, 2, 4 seconds for 503', async () => {
        const harness: Harness = new Harness();
        harness.randomValue = 0.5;
        harness.sendResponder = (): Response => errorResponse(503, 'UNAVAILABLE');
        await harness.sender({maxAttempts: 4}).send([target], message);
        expect(harness.sleeps).toEqual([1000, 2000, 4000]);
    });

    it('applies plus or minus twenty percent jitter', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => errorResponse(500, 'INTERNAL');
        harness.randomValue = 0;
        await harness.sender({maxAttempts: 2}).send([target], message);
        harness.randomValue = 0.999999;
        await harness.sender({maxAttempts: 2}).send([target], message);
        expect(harness.sleeps[0]).toBeCloseTo(800, 5);
        expect(harness.sleeps[1]).toBeGreaterThan(1199);
        expect(harness.sleeps[1]).toBeLessThanOrEqual(1200);
    });

    it('waits at least 60 seconds after 429 without Retry-After', async () => {
        const harness: Harness = new Harness();
        harness.randomValue = 0;
        harness.sendResponder = (): Response => errorResponse(429, 'QUOTA_EXCEEDED');
        await harness.sender({maxAttempts: 3}).send([target], message);
        expect(harness.sleeps).toHaveLength(2);
        expect(harness.sleeps.every((milliseconds: number): boolean => milliseconds >= 60_000)).toBe(true);
    });

    it('backs off after a network error like after 503', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Promise<Response> => Promise.reject(new TypeError('fetch failed'));
        await harness.sender({maxAttempts: 3}).send([target], message);
        expect(harness.sleeps).toEqual([1000, 2000]);
    });
});

describe('FcmPushSender shared quota pause', () => {
    function buildTargets(count: number): PushTarget[] {
        return Array.from({length: count}, (value: unknown, index: number): PushTarget => ({token: `t${index}`, platform: 'android'}));
    }

    it('lets one 429 slow every target without per-target sleeping', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (call: RecordedCall, callIndex: number): Response =>
            callIndex === 0 ? errorResponse(429, 'QUOTA_EXCEEDED', 'quota', {'Retry-After': '60'}) : okResponse();
        const results: PushResult[] = await harness.sender({concurrency: 10, maxAttempts: 3}).send(buildTargets(50), message);
        expect(results.every((result: PushResult): boolean => result.outcome === 'delivered')).toBe(true);
        expect(Math.max(...harness.sleeps)).toBeLessThanOrEqual(60_000);
        expect(harness.sleeps.every((milliseconds: number): boolean => milliseconds > 0)).toBe(true);
        expect(harness.sendCalls().length).toBeLessThanOrEqual(50 + 1);
    });

    it('keeps retries bounded by maxAttempts while the quota stays exhausted', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => errorResponse(429, 'QUOTA_EXCEEDED', 'quota', {'Retry-After': '60'});
        const results: PushResult[] = await harness.sender({concurrency: 10, maxAttempts: 3}).send(buildTargets(50), message);
        expect(results.every((result: PushResult): boolean => result.outcome === 'failed')).toBe(true);
        expect(harness.sendCalls().length).toBeLessThanOrEqual(50 * 3);
        expect(Math.max(...harness.sleeps)).toBeLessThanOrEqual(60_000);
    });

    it('fails the remaining targets at once when the pause exceeds the cap', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (call: RecordedCall, callIndex: number): Response =>
            callIndex === 0 ? errorResponse(429, 'QUOTA_EXCEEDED', 'quota', {'Retry-After': '400'}) : okResponse();
        const results: PushResult[] = await harness.sender({concurrency: 1, maxAttempts: 3}).send(buildTargets(20), message);
        expect(results.every((result: PushResult): boolean => result.outcome === 'failed')).toBe(true);
        expect(harness.sleeps).toEqual([]);
        expect(harness.sendCalls()).toHaveLength(1);
    });
});

describe('FcmPushSender response bodies', () => {
    it('cancels the body of a successful send response', async () => {
        const harness: Harness = new Harness();
        const cancel: jest.Mock = jest.fn(async (): Promise<void> => undefined);
        harness.sendResponder = (): Response => {
            const response: Response = okResponse();
            Object.defineProperty(response, 'body', {value: {cancel}});
            return response;
        };
        const results: PushResult[] = await harness.sender().send([target], message);
        expect(results[0].outcome).toBe('delivered');
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    it('ignores an error thrown while cancelling the body', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response => {
            const response: Response = okResponse();
            Object.defineProperty(response, 'body', {value: {cancel: async (): Promise<void> => {
                throw new Error('cancel failed');
            }}});
            return response;
        };
        const results: PushResult[] = await harness.sender().send([target], message);
        expect(results[0].outcome).toBe('delivered');
    });
});

describe('FcmPushSender batches', () => {
    it('keeps results in target order', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = async (call: RecordedCall): Promise<Response> => {
            const token: string = JSON.parse(call.body).message.token;
            if (token === 't0') {
                await new Promise<void>((resolve: () => void): void => {
                    setTimeout(resolve, 20);
                });
            }
            if (token === 't1') {
                return errorResponse(404, 'UNREGISTERED');
            }
            if (token === 't2') {
                return errorResponse(400, 'INVALID_ARGUMENT');
            }
            if (token === 't3') {
                return errorResponse(503, 'UNAVAILABLE');
            }
            return okResponse();
        };
        const targets: PushTarget[] = ['t0', 't1', 't2', 't3', 't4'].map((token: string): PushTarget => ({token, platform: 'android'}));
        const results: PushResult[] = await harness.sender({concurrency: 3, maxAttempts: 2}).send(targets, message);
        expect(results.map((result: PushResult): string => result.token)).toEqual(['t0', 't1', 't2', 't3', 't4']);
        expect(results.map((result: PushResult): string => result.outcome)).toEqual([
            'delivered',
            'unregistered',
            'invalid',
            'failed',
            'delivered',
        ]);
    });

    it('respects concurrency', async () => {
        const harness: Harness = new Harness();
        let inFlight: number = 0;
        let peak: number = 0;
        harness.sendResponder = async (): Promise<Response> => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise<void>((resolve: () => void): void => {
                setTimeout(resolve, 2);
            });
            inFlight -= 1;
            return okResponse();
        };
        const targets: PushTarget[] = Array.from({length: 12}, (value: unknown, index: number): PushTarget => ({token: `t${index}`, platform: 'ios'}));
        const results: PushResult[] = await harness.sender({concurrency: 3}).send(targets, message);
        expect(results).toHaveLength(12);
        expect(peak).toBe(3);
    });

    it('never puts the device token or the access token into error', async () => {
        const harness: Harness = new Harness();
        harness.sendResponder = (): Response =>
            errorResponse(503, 'UNAVAILABLE', 'device-token-1 rejected with Bearer access-1');
        const result: PushResult = await harness.sender({maxAttempts: 1}).send([target], message).then((results: PushResult[]): PushResult => results[0]);
        expect(result.error).toContain('UNAVAILABLE');
        expect(result.error).not.toContain('device-token-1');
        expect(result.error).not.toContain('access-1');
        expect(result.error).not.toContain('Bearer');
    });

    it('never logs a token', async () => {
        const harness: Harness = new Harness();
        const logged: unknown[][] = [];
        const record: (...entry: unknown[]) => void = (...entry: unknown[]): void => {
            logged.push(entry);
        };
        const logger: AbstractLogger = {
            trace: record, debug: record, info: record, notice: record, warning: record,
            error: record, critical: record, alert: record, emergency: record,
        };
        harness.sendResponder = (): Response => errorResponse(503, 'UNAVAILABLE', 'device-token-1 busy');
        const sender: FcmPushSender = new FcmPushSender(
            {account: buildAccount(), maxAttempts: 2, logger},
            harness.fetchFunction,
            (): number => harness.nowMs,
            async (): Promise<void> => undefined,
            (): number => 0.5,
        );
        await sender.send([target], message);
        expect(logged.length).toBeGreaterThan(0);
        const serialized: string = JSON.stringify(logged);
        expect(serialized).not.toContain('device-token-1');
        expect(serialized).not.toContain('access-1');
        expect(serialized).not.toContain('Bearer');
    });

    it('turns a failed token refresh during a 401 retry into a failed result', async () => {
        const harness: Harness = new Harness();
        harness.tokenResponder = (call: RecordedCall, callIndex: number): Response =>
            callIndex === 0 ? tokenResponse('access-1') : new Response('{}', {status: 500});
        harness.sendResponder = (): Response => errorResponse(401, 'UNAUTHENTICATED');
        const results: PushResult[] = await harness.sender().send([target], message);
        expect(results[0].outcome).toBe('failed');
    });
});
