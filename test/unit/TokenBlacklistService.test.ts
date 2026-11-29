import EventBus from "@invilite/eventbus";
import TokenBlacklistService, {
    TokenRevocation,
    TokenRevocationSource,
    TokenRevocationTransport,
} from "../../src/services/TokenBlacklistService";
import {TOKEN_ACCOUNT_REVOKED_EVENT, TokenAccountRevokedEvent} from "../../src/types/interfaces/TokenAccountRevokedEvent";
import {TOKEN_SESSION_REVOKED_EVENT, TokenSessionRevokedEvent} from "../../src/types/interfaces/TokenSessionRevokedEvent";

class FakeLogger {
    public error(): void {}
    public notice(): void {}
    public info(): void {}
    public debug(): void {}
    public warning(): void {}
}

type AccountHandler = (userIds: number[], revokedAt: Date, expiresAt: Date | null) => void | Promise<void>;
type SessionHandler = (sessionIds: number[], expiresAt: Date | null) => void | Promise<void>;

class RecordingTransport implements TokenRevocationTransport {
    public accounts: Array<{userIds: number[]; revokedAt: Date; expiresAt: Date; sessionIds: number[]}> = [];
    public sessions: Array<{sessionIds: number[]; expiresAt: Date}> = [];
    public accountHandler: AccountHandler | null = null;
    public sessionHandler: SessionHandler | null = null;
    public reconnectHandler: (() => void | Promise<void>) | null = null;

    public async publishAccountRevocation(userIds: number[], revokedAt: Date, expiresAt: Date, sessionIds: number[]): Promise<void> {
        this.accounts.push({userIds, revokedAt, expiresAt, sessionIds});
    }

    public async publishSessionRevocation(sessionIds: number[], expiresAt: Date): Promise<void> {
        this.sessions.push({sessionIds, expiresAt});
    }

    public async subscribeToRevocations(handler: AccountHandler): Promise<void> {
        this.accountHandler = handler;
    }

    public async subscribeToSessionRevocations(handler: SessionHandler): Promise<void> {
        this.sessionHandler = handler;
    }

    public subscribeToReconnects(handler: () => void | Promise<void>): void {
        this.reconnectHandler = handler;
    }
}

class StaticSource implements TokenRevocationSource {
    public windows: number[] = [];

    public constructor(public revocations: TokenRevocation[], public failure: Error | null = null) {
    }

    public async listRevocations(windowSeconds: number): Promise<TokenRevocation[]> {
        this.windows.push(windowSeconds);
        if (this.failure) {
            throw this.failure;
        }
        return this.revocations;
    }
}

const DAY_SECONDS: number = 86_400;
const TOLERANCE_SECONDS: number = 30;
const NOW: Date = new Date();

function epochSeconds(date: Date): number {
    return Math.floor(date.getTime() / 1000);
}

function blacklist(transport: TokenRevocationTransport | null = null, sources: TokenRevocationSource[] = [], eventBus: EventBus = new EventBus()): TokenBlacklistService {
    return new TokenBlacklistService(new FakeLogger() as never, transport, sources, {maxTokenTtlSeconds: DAY_SECONDS, eventBus});
}

function account(userId: number, issuedAt: number): {userId: number; issuedAt: number; sessionId: number | null} {
    return {userId, issuedAt, sessionId: null};
}

describe("TokenBlacklistService - account entries", () => {
    afterEach((): void => {
        jest.useRealTimers();
    });

    it("revokes tokens of the account issued up to revokedAt and keeps later ones", async () => {
        const service: TokenBlacklistService = blacklist();
        await service.revokeAllForUser(7, [], NOW);

        expect(service.isRevoked(account(7, epochSeconds(NOW) - 60))).toBe(true);
        expect(service.isRevoked(account(7, epochSeconds(NOW)))).toBe(true);
        expect(service.isRevoked(account(7, epochSeconds(NOW) + 1))).toBe(false);
        expect(service.isRevoked(account(8, epochSeconds(NOW)))).toBe(false);
    });

    it("compares seconds, not milliseconds", async () => {
        const service: TokenBlacklistService = blacklist();
        await service.revokeAllForUser(7, [], NOW);

        expect(service.isRevoked(account(7, NOW.getTime() - 60_000))).toBe(false);
        expect(service.isRevoked(account(7, epochSeconds(NOW) - 60))).toBe(true);
    });

    it("keeps an account entry until revokedAt + maxTokenTtlSeconds + 30 s", async () => {
        jest.useFakeTimers({now: NOW});
        const service: TokenBlacklistService = blacklist();
        await service.revokeAllForUser(7, [], NOW);
        const issuedAt: number = epochSeconds(NOW) - 10;

        jest.setSystemTime(NOW.getTime() + (DAY_SECONDS + TOLERANCE_SECONDS - 1) * 1000);
        expect(service.isRevoked(account(7, issuedAt))).toBe(true);

        jest.setSystemTime(NOW.getTime() + (DAY_SECONDS + TOLERANCE_SECONDS + 1) * 1000);
        expect(service.isRevoked(account(7, issuedAt))).toBe(false);
    });

    it("a later revocation widens the range and an earlier one does not narrow it", async () => {
        const service: TokenBlacklistService = blacklist();
        const earlier: Date = new Date(NOW.getTime() - 60_000);
        await service.revokeAllForUser(7, [], NOW);
        await service.revokeAllForUser(7, [], earlier);

        expect(service.isRevoked(account(7, epochSeconds(NOW) - 30))).toBe(true);
    });

    it("updates the local map before publishing and reports a failed broadcast", async () => {
        const transport: RecordingTransport = new RecordingTransport();
        transport.publishAccountRevocation = async (): Promise<void> => {
            throw new Error('NATS down');
        };
        const service: TokenBlacklistService = blacklist(transport);

        await expect(service.revokeAllForUser(7, [], NOW)).resolves.toBe(false);
        expect(service.isRevoked(account(7, epochSeconds(NOW)))).toBe(true);
    });

    it("publishes the account with its expiry and the sessions it ended", async () => {
        const transport: RecordingTransport = new RecordingTransport();
        const service: TokenBlacklistService = blacklist(transport);

        await expect(service.revokeAllForUser(7, [41, 42], NOW)).resolves.toBe(true);

        expect(transport.accounts).toHaveLength(1);
        expect(transport.accounts[0].userIds).toEqual([7]);
        expect(transport.accounts[0].sessionIds).toEqual([41, 42]);
        expect(transport.accounts[0].expiresAt.getTime()).toBe(NOW.getTime() + (DAY_SECONDS + TOLERANCE_SECONDS) * 1000);
    });

    it("endAll sessions: account plus session entries from one call", async () => {
        const service: TokenBlacklistService = blacklist();
        await service.revokeAllForUser(7, [41, 42], NOW);

        expect(service.isRevoked({userId: 7, issuedAt: epochSeconds(NOW) + 5, sessionId: 41})).toBe(true);
        expect(service.isRevoked({userId: 7, issuedAt: epochSeconds(NOW) + 5, sessionId: 43})).toBe(false);
    });
});

describe("TokenBlacklistService - session entries", () => {
    afterEach((): void => {
        jest.useRealTimers();
    });

    it("revokes every token of a session whatever its iat", async () => {
        const service: TokenBlacklistService = blacklist();
        await service.revokeSession(41, new Date(NOW.getTime() + 3_600_000));

        expect(service.isRevoked({userId: 7, issuedAt: epochSeconds(NOW) + 100, sessionId: 41})).toBe(true);
        expect(service.isRevoked({userId: 7, issuedAt: epochSeconds(NOW) + 100, sessionId: 42})).toBe(false);
        expect(service.isRevoked({userId: 7, issuedAt: epochSeconds(NOW) + 100, sessionId: null})).toBe(false);
    });

    it("publishes a session revocation", async () => {
        const transport: RecordingTransport = new RecordingTransport();
        const service: TokenBlacklistService = blacklist(transport);
        const expiresAt: Date = new Date(NOW.getTime() + 3_600_000);

        await expect(service.revokeSession(41, expiresAt)).resolves.toBe(true);

        expect(transport.sessions).toEqual([{sessionIds: [41], expiresAt}]);
    });

    it("drops a session entry once its expiresAt passed", async () => {
        jest.useFakeTimers({now: NOW});
        const service: TokenBlacklistService = blacklist();
        await service.revokeSession(41, new Date(NOW.getTime() + 60_000));

        jest.setSystemTime(NOW.getTime() + 61_000);

        expect(service.isRevoked({userId: 7, issuedAt: epochSeconds(NOW), sessionId: 41})).toBe(false);
    });

    it("prunes expired entries on every write", async () => {
        jest.useFakeTimers({now: NOW});
        const service: TokenBlacklistService = blacklist();
        await service.revokeSession(41, new Date(NOW.getTime() + 60_000));
        await service.revokeAllForUser(7, [], NOW);

        jest.setSystemTime(NOW.getTime() + 61_000);
        await service.revokeSession(50, new Date(NOW.getTime() + 3_600_000));

        expect(service.entryCount()).toEqual({accounts: 1, sessions: 1});
    });
});

describe("TokenBlacklistService - transport and sources", () => {
    it("start() subscribes to both shapes and applies them", async () => {
        const transport: RecordingTransport = new RecordingTransport();
        const service: TokenBlacklistService = blacklist(transport);
        await service.start();

        await transport.accountHandler!([99], NOW, null);
        await transport.sessionHandler!([41], new Date(NOW.getTime() + 3_600_000));

        expect(service.isRevoked(account(99, epochSeconds(NOW)))).toBe(true);
        expect(service.isRevoked({userId: 1, issuedAt: epochSeconds(NOW), sessionId: 41})).toBe(true);
    });

    it("an account message of an old instance without expiresAt still creates an entry", async () => {
        jest.useFakeTimers({now: NOW});
        const transport: RecordingTransport = new RecordingTransport();
        const service: TokenBlacklistService = blacklist(transport);
        await service.start();

        await transport.accountHandler!([99], NOW, null);
        jest.setSystemTime(NOW.getTime() + (DAY_SECONDS + TOLERANCE_SECONDS - 1) * 1000);

        expect(service.isRevoked(account(99, epochSeconds(NOW)))).toBe(true);
        jest.useRealTimers();
    });

    it("asks every source with the window and restores session records", async () => {
        const accounts: StaticSource = new StaticSource([{userId: 7, revokedAt: NOW}]);
        const sessions: StaticSource = new StaticSource([{userId: 8, revokedAt: NOW, sessionId: 41}]);
        const service: TokenBlacklistService = blacklist(null, [accounts, sessions]);

        await service.start();

        expect(accounts.windows).toEqual([DAY_SECONDS + TOLERANCE_SECONDS]);
        expect(sessions.windows).toEqual([DAY_SECONDS + TOLERANCE_SECONDS]);
        expect(service.isRevoked(account(7, epochSeconds(NOW)))).toBe(true);
        expect(service.isRevoked(account(8, epochSeconds(NOW)))).toBe(false);
        expect(service.isRevoked({userId: 8, issuedAt: epochSeconds(NOW) + 60, sessionId: 41})).toBe(true);
    });

    it("start() subscribes before loading the sources, so a broadcast during the load is not lost", async () => {
        const transport: RecordingTransport = new RecordingTransport();
        const subscribedAtLoad: boolean[] = [];
        const source: TokenRevocationSource = {
            listRevocations: async (): Promise<TokenRevocation[]> => {
                subscribedAtLoad.push(transport.accountHandler !== null && transport.sessionHandler !== null && transport.reconnectHandler !== null);
                await transport.accountHandler!([11], NOW, null);
                return [];
            },
        };
        const service: TokenBlacklistService = blacklist(transport, [source]);

        await service.start();

        expect(subscribedAtLoad).toEqual([true]);
        expect(service.isRevoked(account(11, epochSeconds(NOW)))).toBe(true);
    });

    it("start() rejects when a source fails", async () => {
        const service: TokenBlacklistService = blacklist(new RecordingTransport(), [new StaticSource([], new Error('database down'))]);

        await expect(service.start()).rejects.toThrow('database down');
    });

    it("a transport reconnect reloads the sources", async () => {
        const transport: RecordingTransport = new RecordingTransport();
        const source: StaticSource = new StaticSource([]);
        const service: TokenBlacklistService = blacklist(transport, [source]);
        await service.start();
        source.revocations = [{userId: 9, revokedAt: NOW}];

        await transport.reconnectHandler!();

        expect(source.windows).toHaveLength(2);
        expect(service.isRevoked(account(9, epochSeconds(NOW)))).toBe(true);
    });

    it("a source failure after a reconnect is logged and keeps the existing entries", async () => {
        const transport: RecordingTransport = new RecordingTransport();
        const logger: FakeLogger = new FakeLogger();
        const errorSpy: jest.SpyInstance = jest.spyOn(logger, 'error');
        const source: StaticSource = new StaticSource([{userId: 7, revokedAt: NOW}]);
        const service: TokenBlacklistService = new TokenBlacklistService(logger as never, transport, [source], {maxTokenTtlSeconds: DAY_SECONDS, eventBus: new EventBus()});
        await service.start();
        source.failure = new Error('database down');

        await expect(Promise.resolve(transport.reconnectHandler!())).resolves.toBeUndefined();

        expect(errorSpy).toHaveBeenCalled();
        expect(service.isRevoked(account(7, epochSeconds(NOW)))).toBe(true);
    });

    it("a failed reload after a reconnect is retried with a growing delay until it succeeds", async () => {
        jest.useFakeTimers({doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask']});
        const transport: RecordingTransport = new RecordingTransport();
        const source: StaticSource = new StaticSource([]);
        const service: TokenBlacklistService = blacklist(transport, [source]);
        await service.start();
        source.failure = new Error('database down');

        await transport.reconnectHandler!();
        expect(source.windows).toHaveLength(2);
        await jest.advanceTimersByTimeAsync(TokenBlacklistService.RELOAD_RETRY_FIRST_MS);
        expect(source.windows).toHaveLength(3);
        source.failure = null;
        const revokedAt: Date = new Date();
        source.revocations = [{userId: 9, revokedAt}];
        await jest.advanceTimersByTimeAsync(TokenBlacklistService.RELOAD_RETRY_FIRST_MS * 2);

        expect(source.windows).toHaveLength(4);
        expect(service.isRevoked(account(9, epochSeconds(revokedAt)))).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
        jest.useRealTimers();
    });

    it("stop() cancels a pending reload retry", async () => {
        jest.useFakeTimers({doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask']});
        const transport: RecordingTransport = new RecordingTransport();
        const source: StaticSource = new StaticSource([]);
        const service: TokenBlacklistService = blacklist(transport, [source]);
        await service.start();
        source.failure = new Error('database down');
        await transport.reconnectHandler!();

        service.stop();

        expect(jest.getTimerCount()).toBe(0);
        jest.useRealTimers();
    });

    it("a restored revocation older than the window has already expired", async () => {
        const revokedAt: Date = new Date(Date.now() - (DAY_SECONDS + TOLERANCE_SECONDS + 5) * 1000);
        const service: TokenBlacklistService = blacklist(null, [new StaticSource([{userId: 7, revokedAt}])]);

        await service.start();

        expect(service.isRevoked(account(7, epochSeconds(revokedAt)))).toBe(false);
    });

    it("works without a transport and without sources", async () => {
        const service: TokenBlacklistService = blacklist();
        await service.start();

        await expect(service.revokeAllForUser(42, [], NOW)).resolves.toBe(true);
        await expect(service.revokeSession(41, new Date(NOW.getTime() + 60_000))).resolves.toBe(true);
        expect(service.isRevoked(account(42, epochSeconds(NOW)))).toBe(true);
    });
});

describe("TokenBlacklistService.claimsOf", () => {
    it("reads userId, iat and sid, with 0 for a missing iat and null for a missing sid", () => {
        expect(TokenBlacklistService.claimsOf({metadata: {userId: 7}, iat: 100, sid: 41})).toEqual({userId: 7, issuedAt: 100, sessionId: 41});
        expect(TokenBlacklistService.claimsOf({metadata: {userId: 7}})).toEqual({userId: 7, issuedAt: 0, sessionId: null});
        expect(TokenBlacklistService.claimsOf({metadata: {userId: 7}, sid: '41'})).toEqual({userId: 7, issuedAt: 0, sessionId: null});
    });

    it("gives no claims without a numeric userId", () => {
        expect(TokenBlacklistService.claimsOf(null)).toBeNull();
        expect(TokenBlacklistService.claimsOf({metadata: {userId: '7'}})).toBeNull();
        expect(TokenBlacklistService.claimsOf({})).toBeNull();
    });
});

describe("TokenBlacklistService - events", () => {
    it("emits token.account.revoked once per change, after the map update", async () => {
        const eventBus: EventBus = new EventBus();
        const service: TokenBlacklistService = blacklist(null, [], eventBus);
        const seen: Array<{event: TokenAccountRevokedEvent; revokedInside: boolean}> = [];
        eventBus.on(TOKEN_ACCOUNT_REVOKED_EVENT, (event: TokenAccountRevokedEvent): void => {
            seen.push({event, revokedInside: service.isRevoked(account(event.userId, epochSeconds(NOW)))});
        });

        await service.revokeAllForUser(7, [], NOW);
        await service.revokeAllForUser(7, [], NOW);

        expect(seen).toHaveLength(1);
        expect(seen[0].event.userId).toBe(7);
        expect(seen[0].event.revokedAt.getTime()).toBe(epochSeconds(NOW) * 1000);
        expect(seen[0].revokedInside).toBe(true);
    });

    it("emits token.session.revoked for revokeSession, transport messages and source reloads", async () => {
        const eventBus: EventBus = new EventBus();
        const transport: RecordingTransport = new RecordingTransport();
        const source: StaticSource = new StaticSource([]);
        const service: TokenBlacklistService = blacklist(transport, [source], eventBus);
        const seen: number[][] = [];
        eventBus.on(TOKEN_SESSION_REVOKED_EVENT, (event: TokenSessionRevokedEvent): void => {
            seen.push(event.sessionIds);
        });
        await service.start();
        const expiresAt: Date = new Date(NOW.getTime() + 3_600_000);

        await service.revokeSession(41, expiresAt);
        await transport.sessionHandler!([42], expiresAt);
        source.revocations = [{userId: 1, revokedAt: NOW, sessionId: 43}];
        await transport.reconnectHandler!();
        await service.revokeAllForUser(7, [44, 45], NOW);

        expect(seen).toEqual([[41], [42], [43], [44, 45]]);
    });

    it("does not emit when a session entry does not change", async () => {
        const eventBus: EventBus = new EventBus();
        const service: TokenBlacklistService = blacklist(null, [], eventBus);
        const listener: jest.Mock = jest.fn();
        eventBus.on(TOKEN_SESSION_REVOKED_EVENT, listener);
        const expiresAt: Date = new Date(NOW.getTime() + 3_600_000);

        await service.revokeSession(41, expiresAt);
        await service.revokeSession(41, expiresAt);

        expect(listener).toHaveBeenCalledTimes(1);
    });

    it("a throwing listener is logged and the revocation is still broadcast", async () => {
        const eventBus: EventBus = new EventBus();
        const transport: RecordingTransport = new RecordingTransport();
        const logger: FakeLogger = new FakeLogger();
        const errorSpy: jest.SpyInstance = jest.spyOn(logger, 'error');
        const service: TokenBlacklistService = new TokenBlacklistService(logger as never, transport, [], {maxTokenTtlSeconds: DAY_SECONDS, eventBus});
        eventBus.on(TOKEN_ACCOUNT_REVOKED_EVENT, (): void => {
            throw new Error('listener failed');
        });

        await expect(service.revokeAllForUser(7, [], NOW)).resolves.toBe(true);

        expect(errorSpy).toHaveBeenCalled();
        expect(transport.accounts).toHaveLength(1);
    });

    it("uses a non-default eventBus and exposes it", async () => {
        const eventBus: EventBus = new EventBus();
        const service: TokenBlacklistService = blacklist(null, [], eventBus);
        const listener: jest.Mock = jest.fn();
        eventBus.on(TOKEN_ACCOUNT_REVOKED_EVENT, listener);

        await service.revokeAllForUser(7, [], NOW);

        expect(service.eventBus).toBe(eventBus);
        expect(listener).toHaveBeenCalledTimes(1);
    });
});
