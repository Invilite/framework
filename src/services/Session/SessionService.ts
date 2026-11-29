import {Request, Response} from "express";
import {JwtPayload} from "jsonwebtoken";
import {AuthService} from "../AuthService";
import TokenBlacklistService from "../TokenBlacklistService";
import {AbstractLogger} from "../../types/interfaces/AbstractLogger";
import {SessionCookies} from "./SessionCookies";
import {IssuedSession, RefreshOutcome, SessionIssuer} from "./SessionIssuer";
import {RefreshTokenStore, SessionChannelConfig, SessionConfig, SessionIdentityProvider} from "./SessionTypes";

/**
 * Browser session over the shared SessionIssuer: login, access token refresh (also inline, from
 * AuthorizationMiddleware - the page renders for the logged-in user on the first request), logout
 * and killing all sessions of a user. The application only says who the user is (SessionIdentityProvider);
 * it never touches the session cookies or the refresh token storage directly.
 */
export class SessionService {
    public readonly cookies: SessionCookies;
    public readonly channel: SessionChannelConfig;
    private readonly issuer: SessionIssuer;

    public constructor(
        authService: AuthService,
        store: RefreshTokenStore,
        identity: SessionIdentityProvider,
        blacklist: TokenBlacklistService | null,
        config: SessionConfig,
        private readonly logger: AbstractLogger,
    ) {
        this.cookies = new SessionCookies(config);
        this.channel = config.channel;
        this.issuer = new SessionIssuer(authService, store, identity, blacklist, config.channel, logger);
    }

    /**
     * New session after the application verified the credentials and its own gates. `null` = the identity
     * provider refused (e.g. blocked) - no cookie is set.
     */
    public async start(request: Request, response: Response, userId: number): Promise<JwtPayload | null> {
        const ipAddress: string | undefined = request.ip;
        if (!ipAddress) {
            throw new Error('Cannot start a session: the client address is unknown.');
        }

        const session: IssuedSession | null = await this.issuer.start(userId, {ipAddress, userAgent: request.headers['user-agent'] ?? ''});
        if (!session) {
            return null;
        }

        this.cookies.setRefresh(response, session.refreshToken);
        this.cookies.setAccess(response, session.accessToken);
        return session.payload;
    }

    /**
     * Mints an access token from the refresh cookie, also when what the token carries changed (e.g. the avatar).
     * A certain refusal (unknown, expired or revoked token, identity refused) clears the session cookies, so
     * later requests do not query the store again. A storage failure keeps them - it is transient, the request
     * just goes on as anonymous.
     */
    public async refresh(request: Request, response: Response): Promise<JwtPayload | null> {
        const refreshToken: string | undefined = this.cookies.readRefresh(request);
        if (!refreshToken) {
            return null;
        }

        let outcome: RefreshOutcome;
        try {
            outcome = await this.issuer.refresh(refreshToken);
        } catch (e: unknown) {
            this.logger.error(`Session refresh failed: ${(e as {message?: string} | null)?.message || e}`);
            return null;
        }

        if (!outcome.issued) {
            this.logger.debug('Refresh token is unknown, expired or revoked, or the account may not hold a session - session cookies cleared.');
            this.cookies.clear(response);
            return null;
        }

        if (outcome.refreshToken !== null) {
            this.cookies.setRefresh(response, outcome.refreshToken);
        }
        this.cookies.setAccess(response, outcome.accessToken);
        return outcome.payload;
    }

    public async end(request: Request, response: Response): Promise<void> {
        const refreshToken: string | undefined = this.cookies.readRefresh(request);
        if (refreshToken && !await this.issuer.end(refreshToken)) {
            this.logger.error('Session ended, but the blacklist broadcast was not confirmed.');
        }
        this.cookies.clear(response);
    }

    /**
     * Kills every session of the user. Order matters: the durable revocation first, then the in-memory
     * blacklist broadcast - a refresh between the two would otherwise mint a token the blacklist never sees.
     */
    public async endAll(userId: number): Promise<boolean> {
        return this.issuer.endAll(userId);
    }

    public clearCookies(response: Response): void {
        this.cookies.clear(response);
    }
}
