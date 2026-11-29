import {Logger} from "@invilite/logger";
import EventBus from "@invilite/eventbus";
import {JwtPayload} from "jsonwebtoken";
import {AuthService} from "./AuthService";
import {TOKEN_ACCOUNT_REVOKED_EVENT, TokenAccountRevokedEvent} from "../types/interfaces/TokenAccountRevokedEvent";
import {TOKEN_SESSION_REVOKED_EVENT, TokenSessionRevokedEvent} from "../types/interfaces/TokenSessionRevokedEvent";

export type AccountRevocationHandler = (userIds: number[], revokedAt: Date, expiresAt: Date | null) => void | Promise<void>;
export type SessionRevocationHandler = (sessionIds: number[], expiresAt: Date | null) => void | Promise<void>;

export interface TokenRevocationTransport {
    publishAccountRevocation(userIds: number[], revokedAt: Date, expiresAt: Date, sessionIds: number[]): Promise<void>;
    publishSessionRevocation(sessionIds: number[], expiresAt: Date): Promise<void>;
    subscribeToRevocations(handler: AccountRevocationHandler): Promise<void>;
    subscribeToSessionRevocations(handler: SessionRevocationHandler): Promise<void>;
    subscribeToReconnects(handler: () => void | Promise<void>): void;
}

export interface TokenRevocation {
    userId: number;
    revokedAt: Date;
    sessionId?: number;
}

export interface TokenRevocationSource {
    listRevocations(windowSeconds: number): Promise<TokenRevocation[]>;
}

export interface TokenClaims {
    userId: number;
    issuedAt: number;
    sessionId: number | null;
}

export interface TokenBlacklistOptions {
    maxTokenTtlSeconds: number;
    eventBus?: EventBus;
}

interface AccountEntry {
    revokedAtEpoch: number;
    expiresAtEpoch: number;
}

export default class TokenBlacklistService {
    public static readonly RELOAD_RETRY_FIRST_MS: number = 5_000;
    public static readonly RELOAD_RETRY_MAX_MS: number = 5 * 60_000;

    public readonly eventBus: EventBus;
    public readonly maxTokenTtlSeconds: number;
    private readonly accounts: Map<number, AccountEntry> = new Map<number, AccountEntry>();
    private readonly sessions: Map<number, number> = new Map<number, number>();
    private subscriptionActive: boolean = false;
    private reloadRetry: NodeJS.Timeout | null = null;

    public constructor(
        private readonly logger: Logger,
        private readonly transport: TokenRevocationTransport | null,
        private readonly sources: TokenRevocationSource[],
        options: TokenBlacklistOptions,
    ) {
        this.maxTokenTtlSeconds = options.maxTokenTtlSeconds;
        this.eventBus = options.eventBus ?? EventBus.getChannel();
    }

    public async start(): Promise<void> {
        if (this.subscriptionActive) {
            return;
        }

        if (!this.transport) {
            await this.loadSources();
            return;
        }

        await this.transport.subscribeToRevocations((userIds: number[], revokedAt: Date, expiresAt: Date | null): void => {
            const effectiveExpiry: Date = expiresAt ?? this.defaultExpiry(revokedAt);
            for (const userId of userIds) {
                this.rememberAccount(userId, revokedAt, effectiveExpiry);
            }
            this.logger.debug(`[TokenBlacklist] received an account revocation for ${userIds.length} user(s) from the transport`);
        });
        await this.transport.subscribeToSessionRevocations((sessionIds: number[], expiresAt: Date | null): void => {
            this.rememberSessions(sessionIds, expiresAt ?? this.defaultExpiry(new Date()));
            this.logger.debug(`[TokenBlacklist] received a revocation of ${sessionIds.length} session(s) from the transport`);
        });
        this.transport.subscribeToReconnects(async (): Promise<void> => {
            this.cancelReloadRetry();
            await this.reloadUntilLoaded(0);
        });
        await this.loadSources();
        this.subscriptionActive = true;
        this.logger.notice('[TokenBlacklist] started (transport connected)');
    }

    public stop(): void {
        this.subscriptionActive = false;
        this.cancelReloadRetry();
    }

    public async revokeAllForUser(userId: number, sessionIds: number[], revokedAt: Date = new Date()): Promise<boolean> {
        const expiresAt: Date = this.defaultExpiry(revokedAt);
        this.rememberAccount(userId, revokedAt, expiresAt);
        this.rememberSessions(sessionIds, expiresAt);

        if (!this.transport) {
            return true;
        }

        try {
            await this.transport.publishAccountRevocation([userId], revokedAt, expiresAt, sessionIds);
            return true;
        } catch (e: unknown) {
            this.logger.error(`[TokenBlacklist] failed to publish the revocation of user ${userId}: ${(e as {message?: string} | null)?.message || e}`);
            return false;
        }
    }

    public async revokeSession(sessionId: number, expiresAt: Date): Promise<boolean> {
        this.rememberSessions([sessionId], expiresAt);

        if (!this.transport) {
            return true;
        }

        try {
            await this.transport.publishSessionRevocation([sessionId], expiresAt);
            return true;
        } catch (e: unknown) {
            this.logger.error(`[TokenBlacklist] failed to publish the revocation of session ${sessionId}: ${(e as {message?: string} | null)?.message || e}`);
            return false;
        }
    }

    public isRevoked(claims: TokenClaims): boolean {
        const nowEpochSeconds: number = TokenBlacklistService.nowEpochSeconds();

        const accountEntry: AccountEntry | undefined = this.accounts.get(claims.userId);
        if (accountEntry !== undefined) {
            if (nowEpochSeconds > accountEntry.expiresAtEpoch) {
                this.accounts.delete(claims.userId);
            } else if (claims.issuedAt <= accountEntry.revokedAtEpoch) {
                return true;
            }
        }

        if (claims.sessionId === null) {
            return false;
        }

        const sessionExpiresAtEpoch: number | undefined = this.sessions.get(claims.sessionId);
        if (sessionExpiresAtEpoch === undefined) {
            return false;
        }
        if (nowEpochSeconds > sessionExpiresAtEpoch) {
            this.sessions.delete(claims.sessionId);
            return false;
        }

        return true;
    }

    public static claimsOf(payload: JwtPayload | null | undefined): TokenClaims | null {
        const userId: unknown = payload?.metadata?.userId;
        if (!payload || typeof userId !== 'number') {
            return null;
        }

        return {
            userId,
            issuedAt: payload.iat ?? 0,
            sessionId: typeof payload.sid === 'number' ? payload.sid : null,
        };
    }

    public entryCount(): {accounts: number; sessions: number} {
        return {accounts: this.accounts.size, sessions: this.sessions.size};
    }

    private async reloadUntilLoaded(failedAttempts: number): Promise<void> {
        try {
            await this.loadSources();
        } catch (e: unknown) {
            const delayMs: number = Math.min(TokenBlacklistService.RELOAD_RETRY_FIRST_MS * 2 ** failedAttempts, TokenBlacklistService.RELOAD_RETRY_MAX_MS);
            this.logger.error(`[TokenBlacklist] reloading revocations after a reconnect failed, next try in ${Math.round(delayMs / 1000)} s: ${(e as {message?: string} | null)?.message || e}`);
            this.reloadRetry = setTimeout((): void => {
                this.reloadRetry = null;
                void this.reloadUntilLoaded(failedAttempts + 1);
            }, delayMs);
            this.reloadRetry.unref();
        }
    }

    private cancelReloadRetry(): void {
        if (this.reloadRetry !== null) {
            clearTimeout(this.reloadRetry);
            this.reloadRetry = null;
        }
    }

    private async loadSources(): Promise<void> {
        const windowSeconds: number = this.maxTokenTtlSeconds + AuthService.CLOCK_TOLERANCE_SECONDS;
        let loaded: number = 0;
        for (const source of this.sources) {
            const revocations: TokenRevocation[] = await source.listRevocations(windowSeconds);
            for (const revocation of revocations) {
                const expiresAt: Date = this.defaultExpiry(revocation.revokedAt);
                if (revocation.sessionId !== undefined) {
                    this.rememberSessions([revocation.sessionId], expiresAt);
                } else {
                    this.rememberAccount(revocation.userId, revocation.revokedAt, expiresAt);
                }
            }
            loaded += revocations.length;
        }
        if (this.sources.length > 0) {
            this.logger.info(`[TokenBlacklist] loaded ${loaded} revocation(s) from ${this.sources.length} source(s)`);
        }
    }

    private defaultExpiry(revokedAt: Date): Date {
        return new Date(revokedAt.getTime() + (this.maxTokenTtlSeconds + AuthService.CLOCK_TOLERANCE_SECONDS) * 1000);
    }

    private rememberAccount(userId: number, revokedAt: Date, expiresAt: Date): void {
        const nowEpochSeconds: number = TokenBlacklistService.nowEpochSeconds();
        this.pruneExpired(nowEpochSeconds);

        const revokedAtEpoch: number = Math.floor(revokedAt.getTime() / 1000);
        const expiresAtEpoch: number = Math.floor(expiresAt.getTime() / 1000);
        if (expiresAtEpoch < nowEpochSeconds) {
            return;
        }

        const existing: AccountEntry | undefined = this.accounts.get(userId);
        const nextEntry: AccountEntry = {
            revokedAtEpoch: existing ? Math.max(existing.revokedAtEpoch, revokedAtEpoch) : revokedAtEpoch,
            expiresAtEpoch: existing ? Math.max(existing.expiresAtEpoch, expiresAtEpoch) : expiresAtEpoch,
        };
        if (existing && existing.revokedAtEpoch === nextEntry.revokedAtEpoch && existing.expiresAtEpoch === nextEntry.expiresAtEpoch) {
            return;
        }

        this.accounts.set(userId, nextEntry);
        const event: TokenAccountRevokedEvent = {userId, revokedAt: new Date(nextEntry.revokedAtEpoch * 1000)};
        this.announce(TOKEN_ACCOUNT_REVOKED_EVENT, event);
    }

    private rememberSessions(sessionIds: number[], expiresAt: Date): void {
        const nowEpochSeconds: number = TokenBlacklistService.nowEpochSeconds();
        this.pruneExpired(nowEpochSeconds);

        const expiresAtEpoch: number = Math.floor(expiresAt.getTime() / 1000);
        if (expiresAtEpoch < nowEpochSeconds) {
            return;
        }

        const changed: number[] = [];
        for (const sessionId of sessionIds) {
            const existing: number | undefined = this.sessions.get(sessionId);
            if (existing !== undefined && existing >= expiresAtEpoch) {
                continue;
            }
            this.sessions.set(sessionId, expiresAtEpoch);
            changed.push(sessionId);
        }

        if (changed.length > 0) {
            const event: TokenSessionRevokedEvent = {sessionIds: changed};
            this.announce(TOKEN_SESSION_REVOKED_EVENT, event);
        }
    }

    private pruneExpired(nowEpochSeconds: number): void {
        for (const [userId, entry] of this.accounts) {
            if (nowEpochSeconds > entry.expiresAtEpoch) {
                this.accounts.delete(userId);
            }
        }
        for (const [sessionId, expiresAtEpoch] of this.sessions) {
            if (nowEpochSeconds > expiresAtEpoch) {
                this.sessions.delete(sessionId);
            }
        }
    }

    private announce(eventName: string, event: TokenAccountRevokedEvent | TokenSessionRevokedEvent): void {
        try {
            this.eventBus.emit(eventName, event);
        } catch (e: unknown) {
            this.logger.error(`[TokenBlacklist] a listener of ${eventName} failed: ${(e as {message?: string} | null)?.message || e}`);
        }
    }

    private static nowEpochSeconds(): number {
        return Math.floor(Date.now() / 1000);
    }
}
