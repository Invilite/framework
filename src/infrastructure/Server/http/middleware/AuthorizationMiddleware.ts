import {NextFunction, Request, Response} from "express";
import {JsonWebTokenError, Jwt, JwtPayload, TokenExpiredError} from "jsonwebtoken";
import {AuthService} from "../../../../services/AuthService";
import {ExtendedRequest} from "../../../../models/ExtendedRequest";
import TokenBlacklistService, {TokenClaims} from "../../../../services/TokenBlacklistService";
import {SessionService} from "../../../../services/Session/SessionService";
import {SessionCookies} from "../../../../services/Session/SessionCookies";
import {UnauthorizedError} from "../../../../errors/ApplicationError/HttpError";
import {BearerTokenFailure, BearerZone, bearerTokenOf, matchBearerZone, sendBearerZoneError} from "../BearerZone";

export interface AuthorizationOptions {
    audience: string[];
    tokenBlacklist?: TokenBlacklistService;
    session?: SessionService;
    bearerZones?: BearerZone[];
}

/**
 * Authorizes the request from the access token (Bearer header or signed cookie). With a SessionService, a missing,
 * expired, invalid or revoked cookie token is refreshed from the refresh cookie within the same request - the page
 * renders for the logged-in user at once, without a redirect. Without one, the legacy redirect to
 * `/user/get-token` stays (deprecated: it assumes an application route and only fires while the cookie still exists).
 */
export function AuthorizationMiddleware(authService: AuthService, options: AuthorizationOptions) {
    const zones: BearerZone[] = options.bearerZones ?? [];

    return async (request: Request, response: Response, next: NextFunction): Promise<void> => {
        (request as ExtendedRequest).authService = authService;
        const extendedRequest: ExtendedRequest = request as ExtendedRequest;

        const zone: BearerZone | null = matchBearerZone(zones, pathOf(request));
        if (zone) {
            return authorizeInZone(authService, options, zone, extendedRequest, response, next);
        }

        let accessToken: string | undefined;
        let fromHeader: boolean = false;

        const authHeader: string | undefined = request.headers['authorization'];
        if (authHeader && authHeader.startsWith('Bearer ')) {
            accessToken = authHeader.substring('Bearer '.length);
            fromHeader = true;
        }

        if (!accessToken) {
            accessToken = options.session ? options.session.cookies.readAccess(request) : request.signedCookies?.accessToken || undefined;
        }

        // The returned promise lets callers that await this middleware (the WebSocket
        // upgrade adapter) wait for auth to be settled; Express ignores it and only
        // relies on next().
        let payload: JwtPayload | null = null;
        if (accessToken) {
            try {
                const jwt: Jwt = await authService.verifyToken(accessToken, options.audience);
                payload = jwt.payload as JwtPayload;
            } catch (e: unknown) {
                // A token minted for another resource is anonymous here; only an audience mismatch is silenced.
                const foreignAudience: boolean = e instanceof JsonWebTokenError && e.message.startsWith('jwt audience invalid');
                if (e instanceof TokenExpiredError) {
                    extendedRequest.logger?.debug('Access token expired.');
                } else if (!foreignAudience) {
                    extendedRequest.logger?.warning('Authorization error:', (e as {message?: string} | null)?.message || e);
                }

                // Token is valid but expired: redirect to the refresh endpoint. Only HTTP
                // requests can follow a redirect - WebSocket upgrades carry a raw
                // IncomingMessage (no request.query) and a response without redirect().
                if (!options.session && e instanceof TokenExpiredError && typeof response.redirect === 'function' && !request.query?.redirect) {
                    // Przekierowanie niesie osobisty parametr `redirect` — żadnemu cache (zwłaszcza współdzielonemu CDN) nie wolno go zapamiętać.
                    response.setHeader('Cache-Control', 'private, no-store');
                    return response.redirect(`/user/get-token?redirect=${encodeURIComponent(request.originalUrl)}`);
                }
            }
        }

        const claims: TokenClaims | null = TokenBlacklistService.claimsOf(payload);
        if (claims && options.tokenBlacklist && options.tokenBlacklist.isRevoked(claims)) {
            extendedRequest.logger?.debug(`Request carries a revoked token for user "${claims.userId}" - treated as anonymous.`);
            payload = null;
        }

        // A Bearer client manages its own tokens; a WebSocket upgrade cannot receive a cookie.
        if (!payload && options.session && !fromHeader && SessionCookies.canWrite(response)) {
            try {
                payload = await options.session.refresh(request, response);
            } catch (e: unknown) {
                extendedRequest.logger?.error('Session refresh error:', (e as {message?: string} | null)?.message || e);
                payload = null;
            }
        }

        if (payload) {
            applyAuth(extendedRequest, response, payload);
        }

        next();
    }
}

async function authorizeInZone(
    authService: AuthService,
    options: AuthorizationOptions,
    zone: BearerZone,
    request: ExtendedRequest,
    response: Response,
    next: NextFunction,
): Promise<void> {
    const authHeader: string | undefined = request.headers['authorization'];
    if (!authHeader) {
        next();
        return;
    }

    const bearerToken: string | null = bearerTokenOf(authHeader);
    let payload: JwtPayload | null = null;
    let failure: BearerTokenFailure | null = null;
    if (bearerToken === null) {
        failure = 'token_invalid';
    } else {
        try {
            const jwt: Jwt = await authService.verifyToken(bearerToken, zone.audience);
            payload = jwt.payload as JwtPayload;
        } catch (e: unknown) {
            failure = e instanceof TokenExpiredError ? 'token_expired' : 'token_invalid';
        }
    }

    const claims: TokenClaims | null = TokenBlacklistService.claimsOf(payload);
    if (!failure && (!claims || claims.sessionId === null)) {
        failure = 'token_invalid';
    }
    if (!failure && claims && options.tokenBlacklist && options.tokenBlacklist.isRevoked(claims)) {
        failure = 'token_revoked';
    }

    if (failure) {
        request.logger?.debug(`Bearer zone "${zone.pathPrefix}": ${failure}.`);
        if (typeof response.status !== 'function') {
            throw new UnauthorizedError(failure);
        }
        sendBearerZoneError(response, 401, failure, request.requestId);
        return;
    }

    applyAuth(request, response, payload as JwtPayload);
    next();
}

function pathOf(request: Request): string {
    if (typeof request.path === 'string') {
        return request.path;
    }

    return new URL(request.url ?? '/', 'http://localhost').pathname;
}

function applyAuth(request: ExtendedRequest, response: Response, payload: JwtPayload): void {
    request.auth = payload;

    response.locals.username = payload.metadata?.username;
    response.locals.userId = payload.metadata?.userId;
    response.locals.role = payload.role ?? null;
    response.locals.locale = payload.locale;
    response.locals.account = payload.metadata ?? null;
}
