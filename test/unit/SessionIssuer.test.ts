import EventBus from "@invilite/eventbus";
import {JwtPayload} from "jsonwebtoken";
import {AuthService} from "../../src/services/AuthService";
import TokenBlacklistService from "../../src/services/TokenBlacklistService";
import {IssuedSession, RefreshOutcome, SessionIssuer} from "../../src/services/Session/SessionIssuer";
import {
    NewRefreshToken,
    RefreshTokenRecord,
    RefreshTokenStore,
    SessionChannelConfig,
    SessionIdentity,
    SessionIdentityProvider,
} from "../../src/services/Session/SessionTypes";
import {AbstractLogger} from "../../src/types/interfaces/AbstractLogger";

const ISSUER: string = 'https://example.com';
const DAY_SECONDS: number = 86_400;

const MOBILE_CHANNEL: SessionChannelConfig = {
    name: 'mobile',
    audience: ['mobile'],
    accessTtlSeconds: DAY_SECONDS,
    refreshTtlSeconds: 30 * DAY_SECONDS,
    refreshRotateAfterSeconds: 7 * DAY_SECONDS,
};

const WEB_CHANNEL: SessionChannelConfig = {
    name: 'web',
    audience: ['web'],
    accessTtlSeconds: 3600,
    refreshTtlSeconds: 30 * DAY_SECONDS,
    refreshRotateAfterSeconds: null,
};

interface StoredRow {
    id: number;
    userId: number;
    channel: string;
    tokenHash: string;
    previousTokenHash: string | null;
    previousAccepted: boolean;
    tokenIssuedAt: number;
    expiresAt: number;
    revokedAt: number | null;
}

class MemoryStore implements RefreshTokenStore {
    public rows: StoredRow[] = [];
    public failure: Error | null = null;
    public beforeTouch: (() => void) | null = null;
    private nextId: number = 41;

    public async find(tokenHash: string): Promise<RefreshTokenRecord | null> {
        if (this.failure) {
            throw this.failure;
        }
        const row: StoredRow | undefined = this.rows.find((candidate: StoredRow): boolean => candidate.tokenHash === tokenHash || candidate.previousTokenHash === tokenHash);
        if (!row) {
            return null;
        }

        return {
            sessionId: row.id,
            userId: row.userId,
            channel: row.channel,
            matched: row.tokenHash === tokenHash ? 'current' : 'previous',
            previousAccepted: row.previousAccepted,
            expiresAt: new Date(row.expiresAt),
            revokedAt: row.revokedAt === null ? null : new Date(row.revokedAt),
        };
    }

    public async insert(token: NewRefreshToken): Promise<number> {
        const id: number = this.nextId++;
        this.rows.push({
            id,
            userId: token.userId,
            channel: token.channel,
            tokenHash: token.tokenHash,
            previousTokenHash: null,
            previousAccepted: false,
            tokenIssuedAt: Date.now(),
            expiresAt: Date.now() + token.refreshTtlSeconds * 1000,
            revokedAt: null,
        });

        return id;
    }

    public async touch(sessionId: number, presentedHash: string): Promise<boolean> {
        this.beforeTouch?.();
        const row: StoredRow = this.row(sessionId);
        if (row.revokedAt !== null) {
            return false;
        }
        if (row.tokenHash === presentedHash) {
            row.previousAccepted = false;
        }

        return true;
    }

    public async rotate(sessionId: number, currentHash: string, newHash: string, rotateAfterSeconds: number, refreshTtlSeconds: number): Promise<boolean> {
        const row: StoredRow = this.row(sessionId);
        if (row.tokenHash !== currentHash || row.revokedAt !== null || row.tokenIssuedAt > Date.now() - rotateAfterSeconds * 1000) {
            return false;
        }
        row.previousTokenHash = row.tokenHash;
        row.previousAccepted = true;
        row.tokenHash = newHash;
        row.tokenIssuedAt = Date.now();
        row.expiresAt = Date.now() + refreshTtlSeconds * 1000;

        return true;
    }

    public async revoke(sessionId: number): Promise<void> {
        const row: StoredRow = this.row(sessionId);
        row.revokedAt = row.revokedAt ?? Date.now();
    }

    public async revokeAllForUser(userId: number): Promise<number[]> {
        const revoked: number[] = [];
        for (const row of this.rows) {
            if (row.userId === userId && row.revokedAt === null) {
                row.revokedAt = Date.now();
                revoked.push(row.id);
            }
        }

        return revoked;
    }

    public row(sessionId: number): StoredRow {
        const row: StoredRow | undefined = this.rows.find((candidate: StoredRow): boolean => candidate.id === sessionId);
        if (!row) {
            throw new Error(`no row ${sessionId}`);
        }

        return row;
    }
}

const IDENTITY: SessionIdentity = {subject: 'anna.foto', role: null, locale: 'pl', metadata: {avatarUrl: 'https://example.com/a.jpg'}};

function loggerStub(): AbstractLogger & {warning: jest.Mock} {
    return {
        trace: jest.fn(), debug: jest.fn(), info: jest.fn(), notice: jest.fn(), warning: jest.fn(),
        error: jest.fn(), critical: jest.fn(), alert: jest.fn(), emergency: jest.fn(),
    } as AbstractLogger & {warning: jest.Mock};
}

function identityOf(identity: SessionIdentity | null): SessionIdentityProvider {
    return {identify: async (): Promise<SessionIdentity | null> => identity};
}

function claimsOf(payload: JwtPayload): {userId: number; issuedAt: number; sessionId: number | null} {
    return {userId: payload.metadata.userId, issuedAt: payload.iat ?? 0, sessionId: typeof payload.sid === 'number' ? payload.sid : null};
}

describe("SessionIssuer", () => {
    let authService: AuthService;
    let store: MemoryStore;
    let blacklist: TokenBlacklistService;
    let logger: AbstractLogger & {warning: jest.Mock};
    const client: {ipAddress: string; userAgent: string} = {ipAddress: '192.0.2.10', userAgent: 'Example/1.0'};

    beforeEach((): void => {
        authService = new AuthService('HS256', 'unit-test-secret', 'unit-test-secret', ISSUER);
        store = new MemoryStore();
        blacklist = new TokenBlacklistService(loggerStub() as never, null, [], {maxTokenTtlSeconds: DAY_SECONDS, eventBus: new EventBus()});
        logger = loggerStub();
    });

    afterEach((): void => {
        jest.useRealTimers();
    });

    function issuer(channel: SessionChannelConfig = MOBILE_CHANNEL, identity: SessionIdentityProvider = identityOf(IDENTITY)): SessionIssuer {
        return new SessionIssuer(authService, store, identity, blacklist, channel, logger);
    }

    async function started(sessionIssuer: SessionIssuer): Promise<IssuedSession> {
        const session: IssuedSession | null = await sessionIssuer.start(7, client);
        if (!session) {
            throw new Error('session not started');
        }

        return session;
    }

    it("starts a session whose token carries sid and the channel audience", async () => {
        const session: IssuedSession = await started(issuer());

        expect(session.sessionId).toBe(41);
        expect(session.accessExpiresIn).toBe(DAY_SECONDS);
        expect(session.payload.sid).toBe(41);
        expect(session.payload.metadata).toEqual({avatarUrl: 'https://example.com/a.jpg', userId: 7, username: 'anna.foto'});
        await expect(authService.verifyToken(session.accessToken, ['mobile'])).resolves.toBeDefined();
        await expect(authService.verifyToken(session.accessToken, ['web'])).rejects.toThrow('audience');
        expect(store.rows[0].channel).toBe('mobile');
        expect(store.rows[0].tokenHash).toBe(authService.calculateTokenHash(session.refreshToken));
    });

    it("refuses to start when the identity provider refuses", async () => {
        await expect(issuer(MOBILE_CHANNEL, identityOf(null)).start(7, client)).resolves.toBeNull();
        expect(store.rows).toHaveLength(0);
    });

    it("refuses another channel's refresh token", async () => {
        const webSession: IssuedSession = await started(issuer(WEB_CHANNEL));

        await expect(issuer(MOBILE_CHANNEL).refresh(webSession.refreshToken)).resolves.toEqual({issued: false});
    });

    it("refreshes without replacing a young refresh token", async () => {
        const sessionIssuer: SessionIssuer = issuer();
        const session: IssuedSession = await started(sessionIssuer);

        const outcome: RefreshOutcome = await sessionIssuer.refresh(session.refreshToken);

        expect(outcome.issued).toBe(true);
        expect(outcome.issued && outcome.refreshToken).toBeNull();
        expect(outcome.issued && outcome.payload.sid).toBe(41);
    });

    it("replaces a refresh token older than refreshRotateAfterSeconds", async () => {
        jest.useFakeTimers({now: new Date('2026-11-29T10:00:00.000Z'), doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask']});
        const sessionIssuer: SessionIssuer = issuer();
        const session: IssuedSession = await started(sessionIssuer);
        jest.setSystemTime(new Date('2026-12-06T10:00:01.000Z'));

        const outcome: RefreshOutcome = await sessionIssuer.refresh(session.refreshToken);

        expect(outcome.issued).toBe(true);
        const replacement: string | null = outcome.issued ? outcome.refreshToken : null;
        expect(replacement).not.toBeNull();
        expect(store.rows[0].tokenHash).toBe(authService.calculateTokenHash(replacement as string));
        expect(store.rows[0].id).toBe(41);
    });

    it("never rotates when refreshRotateAfterSeconds is null", async () => {
        jest.useFakeTimers({now: new Date('2026-11-29T10:00:00.000Z'), doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask']});
        const sessionIssuer: SessionIssuer = issuer(WEB_CHANNEL);
        const session: IssuedSession = await started(sessionIssuer);
        jest.setSystemTime(new Date('2026-12-20T10:00:00.000Z'));

        const outcome: RefreshOutcome = await sessionIssuer.refresh(session.refreshToken);

        expect(outcome.issued && outcome.refreshToken).toBeNull();
    });

    it("accepts the previous token until the current one is used", async () => {
        jest.useFakeTimers({now: new Date('2026-11-29T10:00:00.000Z'), doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask']});
        const sessionIssuer: SessionIssuer = issuer();
        const session: IssuedSession = await started(sessionIssuer);
        jest.setSystemTime(new Date('2026-12-06T10:00:01.000Z'));
        const rotated: RefreshOutcome = await sessionIssuer.refresh(session.refreshToken);

        const lostResponseRetry: RefreshOutcome = await sessionIssuer.refresh(session.refreshToken);

        expect(lostResponseRetry.issued).toBe(true);
        expect(lostResponseRetry.issued && lostResponseRetry.refreshToken).toBeNull();
        await sessionIssuer.refresh(rotated.issued ? rotated.refreshToken as string : '');
        await expect(sessionIssuer.refresh(session.refreshToken)).resolves.toEqual({issued: false});
    });

    it("parallel refreshes of a due token rotate once and keep the session", async () => {
        jest.useFakeTimers({now: new Date('2026-11-29T10:00:00.000Z'), doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask']});
        const sessionIssuer: SessionIssuer = issuer();
        const session: IssuedSession = await started(sessionIssuer);
        jest.setSystemTime(new Date('2026-12-06T10:00:01.000Z'));

        const outcomes: RefreshOutcome[] = await Promise.all([
            sessionIssuer.refresh(session.refreshToken),
            sessionIssuer.refresh(session.refreshToken),
        ]);

        const replacements: (string | null)[] = outcomes.map((outcome: RefreshOutcome): string | null => outcome.issued ? outcome.refreshToken : null);
        expect(outcomes.every((outcome: RefreshOutcome): boolean => outcome.issued)).toBe(true);
        expect(replacements.filter((replacement: string | null): boolean => replacement !== null)).toHaveLength(1);
        expect(store.row(41).previousAccepted).toBe(true);
        await expect(sessionIssuer.refresh(session.refreshToken)).resolves.toMatchObject({issued: true});
    });

    it("keeps the previous token accepted when touch runs after a rotation made in between", async () => {
        jest.useFakeTimers({now: new Date('2026-11-29T10:00:00.000Z'), doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask']});
        const sessionIssuer: SessionIssuer = issuer();
        const session: IssuedSession = await started(sessionIssuer);
        jest.setSystemTime(new Date('2026-12-06T10:00:01.000Z'));
        store.beforeTouch = (): void => {
            store.beforeTouch = null;
            const row: StoredRow = store.row(41);
            row.previousTokenHash = row.tokenHash;
            row.previousAccepted = true;
            row.tokenHash = 'c'.repeat(64);
            row.tokenIssuedAt = Date.now();
        };

        const late: RefreshOutcome = await sessionIssuer.refresh(session.refreshToken);

        expect(late.issued).toBe(true);
        expect(late.issued && late.refreshToken).toBeNull();
        expect(store.row(41).previousAccepted).toBe(true);
        await expect(sessionIssuer.refresh(session.refreshToken)).resolves.toMatchObject({issued: true});
    });

    it("ends the session on reuse of a replaced token", async () => {
        jest.useFakeTimers({now: new Date('2026-11-29T10:00:00.000Z'), doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask']});
        const sessionIssuer: SessionIssuer = issuer();
        const session: IssuedSession = await started(sessionIssuer);
        jest.setSystemTime(new Date('2026-12-06T10:00:01.000Z'));
        const rotated: RefreshOutcome = await sessionIssuer.refresh(session.refreshToken);
        const confirmed: RefreshOutcome = await sessionIssuer.refresh(rotated.issued ? rotated.refreshToken as string : '');

        await expect(sessionIssuer.refresh(session.refreshToken)).resolves.toEqual({issued: false});

        expect(store.row(41).revokedAt).not.toBeNull();
        expect(blacklist.isRevoked(claimsOf(confirmed.issued ? confirmed.payload : {}))).toBe(true);
        expect(logger.warning).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(logger.warning.mock.calls)).not.toContain(session.refreshToken);
    });

    it("refuses a refresh whose session was ended between reading and touching it", async () => {
        const sessionIssuer: SessionIssuer = issuer();
        const session: IssuedSession = await started(sessionIssuer);
        store.beforeTouch = (): void => {
            store.beforeTouch = null;
            store.row(41).revokedAt = Date.now();
        };

        await expect(sessionIssuer.refresh(session.refreshToken)).resolves.toEqual({issued: false});
    });

    it("end revokes the row and the sid at once", async () => {
        const sessionIssuer: SessionIssuer = issuer();
        const session: IssuedSession = await started(sessionIssuer);

        await expect(sessionIssuer.end(session.refreshToken)).resolves.toBe(true);

        expect(store.row(41).revokedAt).not.toBeNull();
        expect(blacklist.isRevoked(claimsOf(session.payload))).toBe(true);
        await expect(sessionIssuer.refresh(session.refreshToken)).resolves.toEqual({issued: false});
    });

    it("end of an unknown token is a no-op", async () => {
        await expect(issuer().end('unknown')).resolves.toBe(true);
    });

    it("endAll during a refresh paused in identify() refuses that refresh", async () => {
        jest.useFakeTimers({now: new Date('2026-11-29T10:00:00.000Z'), doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask']});
        let release: (identity: SessionIdentity | null) => void = (): void => undefined;
        const calls: number[] = [];
        const pausedIdentity: SessionIdentityProvider = {
            identify: (userId: number): Promise<SessionIdentity | null> => {
                calls.push(userId);
                if (calls.length === 1) {
                    return Promise.resolve(IDENTITY);
                }
                return new Promise<SessionIdentity | null>((resolve: (identity: SessionIdentity | null) => void): void => {
                    release = resolve;
                });
            },
        };
        const sessionIssuer: SessionIssuer = issuer(MOBILE_CHANNEL, pausedIdentity);
        const session: IssuedSession = await started(sessionIssuer);

        const pending: Promise<RefreshOutcome> = sessionIssuer.refresh(session.refreshToken);
        await new Promise<void>((resolve: () => void): void => {
            setImmediate(resolve);
        });
        await sessionIssuer.endAll(7);
        jest.setSystemTime(new Date('2026-11-29T10:00:05.000Z'));
        release(IDENTITY);
        const outcome: RefreshOutcome = await pending;

        expect(outcome).toEqual({issued: false});
        expect(blacklist.isRevoked({userId: 7, issuedAt: Math.floor(Date.now() / 1000), sessionId: 41})).toBe(true);
    });

    it("throws storage failures instead of refusing", async () => {
        const sessionIssuer: SessionIssuer = issuer();
        store.failure = new Error('database down');

        await expect(sessionIssuer.refresh('anything')).rejects.toThrow('database down');
    });

    it("refuses a channel whose access TTL exceeds the blacklist maximum", () => {
        const longChannel: SessionChannelConfig = {...MOBILE_CHANNEL, accessTtlSeconds: DAY_SECONDS + 1};

        expect((): SessionIssuer => issuer(longChannel)).toThrow('blacklist');
    });
});
