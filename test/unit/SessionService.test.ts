import EventBus from "@invilite/eventbus";
import {Request, Response} from "express";
import {JwtPayload} from "jsonwebtoken";
import {AuthService} from "../../src/services/AuthService";
import TokenBlacklistService from "../../src/services/TokenBlacklistService";
import {SessionService} from "../../src/services/Session/SessionService";
import {
    DEFAULT_SESSION_CONFIG,
    NewRefreshToken,
    RefreshTokenRecord,
    RefreshTokenStore,
    SessionIdentity,
    SessionIdentityProvider,
} from "../../src/services/Session/SessionTypes";
import {AbstractLogger} from "../../src/types/interfaces/AbstractLogger";

const ISSUER: string = 'https://example.com';
const REFRESH_TOKEN: string = 'refresh-token-value';

const loggerStub: AbstractLogger & {error: jest.Mock} = {
    trace: jest.fn(), debug: jest.fn(), info: jest.fn(), notice: jest.fn(), warning: jest.fn(),
    error: jest.fn(), critical: jest.fn(), alert: jest.fn(), emergency: jest.fn(),
};

interface StoredRecord {
    record: RefreshTokenRecord;
    tokenHash: string;
}

class MemoryStore implements RefreshTokenStore {
    public readonly records: StoredRecord[] = [];
    public readonly inserted: NewRefreshToken[] = [];
    public readonly touched: number[] = [];
    private nextId: number = 41;

    public async find(tokenHash: string): Promise<RefreshTokenRecord | null> {
        return this.records.find((stored: StoredRecord): boolean => stored.tokenHash === tokenHash)?.record ?? null;
    }

    public async insert(token: NewRefreshToken): Promise<number> {
        this.inserted.push(token);
        const sessionId: number = this.nextId++;
        this.add(token.tokenHash, {sessionId, userId: token.userId, channel: token.channel, expiresAt: new Date(Date.now() + token.refreshTtlSeconds * 1000), revokedAt: null});

        return sessionId;
    }

    public async touch(sessionId: number): Promise<boolean> {
        this.touched.push(sessionId);
        return this.records.some((stored: StoredRecord): boolean => stored.record.sessionId === sessionId && stored.record.revokedAt === null);
    }

    public async rotate(): Promise<boolean> {
        return false;
    }

    public async revoke(sessionId: number): Promise<void> {
        for (const stored of this.records) {
            if (stored.record.sessionId === sessionId) {
                stored.record.revokedAt = new Date();
            }
        }
    }

    public async revokeAllForUser(userId: number): Promise<number[]> {
        const revoked: number[] = [];
        for (const stored of this.records) {
            if (stored.record.userId === userId && stored.record.revokedAt === null) {
                stored.record.revokedAt = new Date();
                revoked.push(stored.record.sessionId);
            }
        }

        return revoked;
    }

    public add(tokenHash: string, values: {sessionId: number; userId: number; channel: string; expiresAt: Date; revokedAt: Date | null}): void {
        this.records.push({tokenHash, record: {...values, matched: 'current', previousAccepted: false}});
    }
}

function identityOf(identity: SessionIdentity | null): SessionIdentityProvider & {identify: jest.Mock} {
    return {identify: jest.fn().mockResolvedValue(identity)};
}

const ALICE: SessionIdentity = {subject: 'alice', role: 'user', locale: 'pl-PL', metadata: {avatarUrl: '/a.jpg'}};

interface FakeResponse {
    cookie: jest.Mock;
}

function createRequest(refreshToken?: string): Request {
    return {
        headers: {'user-agent': 'jest'},
        signedCookies: refreshToken ? {refreshToken} : {},
        ip: '127.0.0.1',
    } as unknown as Request;
}

function createResponse(): FakeResponse {
    return {cookie: jest.fn()};
}

function asResponse(response: FakeResponse): Response {
    return response as unknown as Response;
}

function cookieCall(response: FakeResponse, name: string): unknown[] | undefined {
    return response.cookie.mock.calls.find((call: unknown[]): boolean => call[0] === name);
}

describe('SessionService', () => {
    let authService: AuthService;
    let store: MemoryStore;

    beforeEach((): void => {
        jest.clearAllMocks();
        authService = new AuthService('HS256', 'unit-test-secret', 'unit-test-secret', ISSUER);
        store = new MemoryStore();
    });

    function createSession(identity: SessionIdentityProvider, blacklist: TokenBlacklistService | null = null): SessionService {
        return new SessionService(authService, store, identity, blacklist, DEFAULT_SESSION_CONFIG, loggerStub);
    }

    function realBlacklist(): TokenBlacklistService {
        return new TokenBlacklistService(loggerStub as never, null, [], {maxTokenTtlSeconds: 3600, eventBus: new EventBus()});
    }

    function storeValidToken(userId: number = 7, channel: string = 'web'): void {
        store.add(authService.calculateTokenHash(REFRESH_TOKEN), {sessionId: 41, userId, channel, expiresAt: new Date(Date.now() + 60_000), revokedAt: null});
    }

    it('exposes the browser channel', (): void => {
        expect(createSession(identityOf(ALICE)).channel).toEqual(DEFAULT_SESSION_CONFIG.channel);
    });

    describe('refresh', () => {
        it('valid refresh token -> verified payload with sid, access cookie set, token touched', async (): Promise<void> => {
            storeValidToken();
            const session: SessionService = createSession(identityOf(ALICE));
            const response: FakeResponse = createResponse();

            const payload: JwtPayload | null = await session.refresh(createRequest(REFRESH_TOKEN), asResponse(response));

            expect(payload?.metadata).toEqual({avatarUrl: '/a.jpg', userId: 7, username: 'alice'});
            expect(payload?.sub).toBe('alice');
            expect(payload?.role).toBe('user');
            expect(payload?.sid).toBe(41);
            expect(payload?.aud).toEqual(['web']);
            expect(cookieCall(response, 'accessToken')?.[2]).toMatchObject({maxAge: 3600 * 1000, signed: true, httpOnly: true, sameSite: 'lax'});
            expect(cookieCall(response, 'refreshToken')).toBeUndefined();
            expect(store.touched).toEqual([41]);
        });

        it('identity metadata cannot override userId or username', async (): Promise<void> => {
            storeValidToken();
            const session: SessionService = createSession(identityOf({...ALICE, metadata: {userId: 1, username: 'admin'}}));

            const payload: JwtPayload | null = await session.refresh(createRequest(REFRESH_TOKEN), asResponse(createResponse()));

            expect(payload?.metadata).toEqual({userId: 7, username: 'alice'});
        });

        it('no refresh cookie -> null, no cookie written, store not queried', async (): Promise<void> => {
            const session: SessionService = createSession(identityOf(ALICE));
            const response: FakeResponse = createResponse();
            const find: jest.SpyInstance = jest.spyOn(store, 'find');

            expect(await session.refresh(createRequest(), asResponse(response))).toBeNull();
            expect(response.cookie).not.toHaveBeenCalled();
            expect(find).not.toHaveBeenCalled();
        });

        it.each([
            ['unknown', (): void => undefined],
            ['expired', (): void => {
                store.add(authService.calculateTokenHash(REFRESH_TOKEN), {sessionId: 41, userId: 7, channel: 'web', expiresAt: new Date(Date.now() - 1000), revokedAt: null});
            }],
            ['revoked', (): void => {
                store.add(authService.calculateTokenHash(REFRESH_TOKEN), {sessionId: 41, userId: 7, channel: 'web', expiresAt: new Date(Date.now() + 60_000), revokedAt: new Date()});
            }],
            ['of another channel', (): void => {
                storeValidToken(7, 'mobile');
            }],
        ])('%s refresh token -> null and both session cookies cleared', async (_label: string, arrange: () => void): Promise<void> => {
            arrange();
            const session: SessionService = createSession(identityOf(ALICE));
            const response: FakeResponse = createResponse();

            expect(await session.refresh(createRequest(REFRESH_TOKEN), asResponse(response))).toBeNull();
            expect(cookieCall(response, 'accessToken')?.[2]).toMatchObject({maxAge: 0});
            expect(cookieCall(response, 'refreshToken')?.[2]).toMatchObject({maxAge: 0});
            expect(store.touched).toHaveLength(0);
        });

        it('identity refused (blocked account) -> null and cookies cleared', async (): Promise<void> => {
            storeValidToken();
            const session: SessionService = createSession(identityOf(null));
            const response: FakeResponse = createResponse();

            expect(await session.refresh(createRequest(REFRESH_TOKEN), asResponse(response))).toBeNull();
            expect(cookieCall(response, 'refreshToken')?.[2]).toMatchObject({maxAge: 0});
        });

        it('refresh keeps cookies on a storage failure and logs the error', async (): Promise<void> => {
            jest.spyOn(store, 'find').mockRejectedValue(new Error('connection refused'));
            const session: SessionService = createSession(identityOf(ALICE));
            const response: FakeResponse = createResponse();

            expect(await session.refresh(createRequest(REFRESH_TOKEN), asResponse(response))).toBeNull();
            expect(response.cookie).not.toHaveBeenCalled();
            expect(loggerStub.error).toHaveBeenCalled();
        });
    });

    describe('start', () => {
        it('stores the hash (never the token), sets both cookies with lifetimes from the channel', async (): Promise<void> => {
            const session: SessionService = createSession(identityOf(ALICE));
            const response: FakeResponse = createResponse();

            const payload: JwtPayload | null = await session.start(createRequest(), asResponse(response), 7);

            expect(payload?.metadata?.userId).toBe(7);
            expect(payload?.sid).toBe(41);
            expect(store.inserted).toHaveLength(1);
            const refreshToken: string = String(cookieCall(response, 'refreshToken')?.[1]);
            expect(store.inserted[0].tokenHash).toBe(authService.calculateTokenHash(refreshToken));
            expect(store.inserted[0].tokenHash).not.toBe(refreshToken);
            expect(store.inserted[0]).toMatchObject({userId: 7, channel: 'web', ipAddress: '127.0.0.1', userAgent: 'jest', refreshTtlSeconds: 30 * 24 * 3600});
            expect(cookieCall(response, 'refreshToken')?.[2]).toMatchObject({maxAge: 30 * 24 * 3600 * 1000});
            expect(cookieCall(response, 'accessToken')?.[2]).toMatchObject({maxAge: 3600 * 1000});
        });

        it('identity refused -> null, nothing stored, no cookie', async (): Promise<void> => {
            const session: SessionService = createSession(identityOf(null));
            const response: FakeResponse = createResponse();

            expect(await session.start(createRequest(), asResponse(response), 7)).toBeNull();
            expect(store.inserted).toHaveLength(0);
            expect(response.cookie).not.toHaveBeenCalled();
        });

        it('unknown client address -> throws before storing (inet NOT NULL)', async (): Promise<void> => {
            const session: SessionService = createSession(identityOf(ALICE));
            const request: Request = {...createRequest(), ip: undefined} as unknown as Request;

            await expect(session.start(request, asResponse(createResponse()), 7)).rejects.toThrow(/client address/);
            expect(store.inserted).toHaveLength(0);
        });
    });

    it('end -> revokes the current refresh token and clears cookies', async (): Promise<void> => {
        storeValidToken();
        const session: SessionService = createSession(identityOf(ALICE));
        const response: FakeResponse = createResponse();

        await session.end(createRequest(REFRESH_TOKEN), asResponse(response));

        expect(store.records[0].record.revokedAt).not.toBeNull();
        expect(cookieCall(response, 'refreshToken')?.[2]).toMatchObject({maxAge: 0});
    });

    it('end blacklists the session so its access cookie stops working at once', async (): Promise<void> => {
        const blacklist: TokenBlacklistService = realBlacklist();
        const session: SessionService = createSession(identityOf(ALICE), blacklist);
        const loginResponse: FakeResponse = createResponse();
        const payload: JwtPayload | null = await session.start(createRequest(), asResponse(loginResponse), 7);
        const refreshToken: string = String(cookieCall(loginResponse, 'refreshToken')?.[1]);

        await session.end(createRequest(refreshToken), asResponse(createResponse()));

        expect(blacklist.isRevoked({userId: 7, issuedAt: payload?.iat ?? 0, sessionId: payload?.sid ?? null})).toBe(true);
    });

    it('endAll -> durable revocation first, then the blacklist broadcast with the revoked sessions', async (): Promise<void> => {
        const order: string[] = [];
        storeValidToken();
        const revokeAllInStore: (userId: number) => Promise<number[]> = store.revokeAllForUser.bind(store);
        jest.spyOn(store, 'revokeAllForUser').mockImplementation(async (userId: number): Promise<number[]> => {
            order.push('store');
            return revokeAllInStore(userId);
        });
        const blacklist: TokenBlacklistService = realBlacklist();
        const broadcast: jest.SpyInstance = jest.spyOn(blacklist, 'revokeAllForUser').mockImplementation(async (): Promise<boolean> => {
            order.push('blacklist');
            return true;
        });
        const session: SessionService = createSession(identityOf(ALICE), blacklist);

        await session.endAll(7);

        expect(order).toEqual(['store', 'blacklist']);
        expect(broadcast).toHaveBeenCalledWith(7, [41]);
    });

    it('endAll returns the blacklist broadcast result', async (): Promise<void> => {
        const blacklist: TokenBlacklistService = realBlacklist();
        jest.spyOn(blacklist, 'revokeAllForUser').mockResolvedValue(false);
        const session: SessionService = createSession(identityOf(ALICE), blacklist);

        await expect(session.endAll(7)).resolves.toBe(false);
    });

    it('endAll returns true without a blacklist', async (): Promise<void> => {
        const session: SessionService = createSession(identityOf(ALICE));

        await expect(session.endAll(7)).resolves.toBe(true);
    });
});
