import {Jwt, JwtPayload} from "jsonwebtoken";
import {AuthService} from "../AuthService";
import TokenBlacklistService from "../TokenBlacklistService";
import {AbstractLogger} from "../../types/interfaces/AbstractLogger";
import {RefreshTokenRecord, RefreshTokenStore, SessionChannelConfig, SessionIdentity, SessionIdentityProvider} from "./SessionTypes";

export interface SessionClient {
    ipAddress: string;
    userAgent: string;
}

export interface IssuedAccess {
    accessToken: string;
    accessExpiresIn: number;
    payload: JwtPayload;
}

export interface IssuedSession extends IssuedAccess {
    sessionId: number;
    refreshToken: string;
}

export type RefreshOutcome = ({issued: true; refreshToken: string | null} & IssuedAccess) | {issued: false};

export class SessionIssuer {
    public constructor(
        private readonly authService: AuthService,
        private readonly store: RefreshTokenStore,
        private readonly identity: SessionIdentityProvider,
        private readonly blacklist: TokenBlacklistService | null,
        public readonly channel: SessionChannelConfig,
        private readonly logger: AbstractLogger,
    ) {
        if (blacklist && channel.accessTtlSeconds > blacklist.maxTokenTtlSeconds) {
            throw new Error(`Session channel "${channel.name}" issues access tokens for ${channel.accessTtlSeconds} s, longer than the blacklist keeps its entries (${blacklist.maxTokenTtlSeconds} s).`);
        }
    }

    public async start(userId: number, client: SessionClient): Promise<IssuedSession | null> {
        const identity: SessionIdentity | null = await this.identity.identify(userId);
        if (!identity) {
            return null;
        }

        const refreshToken: string = this.authService.generateRefreshToken();
        const sessionId: number = await this.store.insert({
            userId,
            channel: this.channel.name,
            tokenHash: this.authService.calculateTokenHash(refreshToken),
            ipAddress: client.ipAddress,
            userAgent: client.userAgent,
            refreshTtlSeconds: this.channel.refreshTtlSeconds,
        });

        const access: IssuedAccess = await this.issueAccess(userId, sessionId, identity);
        return {...access, sessionId, refreshToken};
    }

    public async refresh(refreshToken: string): Promise<RefreshOutcome> {
        const tokenHash: string = this.authService.calculateTokenHash(refreshToken);
        const record: RefreshTokenRecord | null = await this.store.find(tokenHash);
        if (!record || record.channel !== this.channel.name || !SessionIssuer.isUsable(record)) {
            return {issued: false};
        }

        if (record.matched === 'previous' && !record.previousAccepted) {
            this.logger.warning(`Session ${record.sessionId} of user ${record.userId}: a replaced refresh token was used again, the session is ended.`);
            await this.endSession(record.sessionId);
            return {issued: false};
        }

        const identity: SessionIdentity | null = await this.identity.identify(record.userId);
        if (!identity) {
            return {issued: false};
        }

        if (!await this.store.touch(record.sessionId, tokenHash)) {
            return {issued: false};
        }

        let replacement: string | null = null;
        if (record.matched === 'current' && this.channel.refreshRotateAfterSeconds !== null) {
            const candidate: string = this.authService.generateRefreshToken();
            const rotated: boolean = await this.store.rotate(
                record.sessionId,
                tokenHash,
                this.authService.calculateTokenHash(candidate),
                this.channel.refreshRotateAfterSeconds,
                this.channel.refreshTtlSeconds,
            );
            replacement = rotated ? candidate : null;
        }

        const access: IssuedAccess = await this.issueAccess(record.userId, record.sessionId, identity);
        return {issued: true, ...access, refreshToken: replacement};
    }

    public async end(refreshToken: string): Promise<boolean> {
        const record: RefreshTokenRecord | null = await this.store.find(this.authService.calculateTokenHash(refreshToken));
        if (!record || record.channel !== this.channel.name) {
            return true;
        }

        return this.endSession(record.sessionId);
    }

    public async endAll(userId: number): Promise<boolean> {
        const sessionIds: number[] = await this.store.revokeAllForUser(userId);
        return this.blacklist ? this.blacklist.revokeAllForUser(userId, sessionIds) : true;
    }

    private async endSession(sessionId: number): Promise<boolean> {
        await this.store.revoke(sessionId);
        if (!this.blacklist) {
            return true;
        }

        const expiresAt: Date = new Date(Date.now() + (this.channel.accessTtlSeconds + AuthService.CLOCK_TOLERANCE_SECONDS) * 1000);
        return this.blacklist.revokeSession(sessionId, expiresAt);
    }

    private async issueAccess(userId: number, sessionId: number, identity: SessionIdentity): Promise<IssuedAccess> {
        const accessToken: string = await this.authService.createToken({
            role: identity.role,
            locale: identity.locale,
            metadata: {...identity.metadata, userId, username: identity.subject},
            sid: sessionId,
        }, identity.subject, this.channel.accessTtlSeconds, this.channel.audience);

        const jwt: Jwt = await this.authService.verifyToken(accessToken, this.channel.audience);
        return {accessToken, accessExpiresIn: this.channel.accessTtlSeconds, payload: jwt.payload as JwtPayload};
    }

    private static isUsable(record: RefreshTokenRecord): boolean {
        return record.revokedAt === null && record.expiresAt !== null && record.expiresAt.getTime() > Date.now();
    }
}
