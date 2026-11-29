/** What the application puts into the access token for a user. */
export interface SessionIdentity {
    /** JWT `sub`; also exposed as `metadata.username`. */
    subject: string;
    role: string | null;
    locale: string;
    /** Extra claims the application shows on every page (avatar...). `userId`/`username` are set by the framework. */
    metadata: Record<string, unknown>;
}

/**
 * Application side of the session: who the user is and whether they may hold a session at all.
 * `null` = refuse (no account, blocked) - the refresh token is then treated as dead.
 */
export interface SessionIdentityProvider {
    identify(userId: number): Promise<SessionIdentity | null>;
}

export interface RefreshTokenRecord {
    sessionId: number;
    userId: number;
    channel: string;
    matched: 'current' | 'previous';
    previousAccepted: boolean;
    expiresAt: Date | null;
    revokedAt: Date | null;
}

export interface NewRefreshToken {
    userId: number;
    channel: string;
    tokenHash: string;
    ipAddress: string;
    userAgent: string;
    refreshTtlSeconds: number;
}

/** Durable storage of refresh tokens (hashes only) - the source of truth for revocation. */
export interface RefreshTokenStore {
    find(tokenHash: string): Promise<RefreshTokenRecord | null>;
    insert(token: NewRefreshToken): Promise<number>;
    touch(sessionId: number, presentedHash: string): Promise<boolean>;
    rotate(sessionId: number, currentHash: string, newHash: string, rotateAfterSeconds: number, refreshTtlSeconds: number): Promise<boolean>;
    revoke(sessionId: number): Promise<void>;
    revokeAllForUser(userId: number): Promise<number[]>;
}

export interface SessionChannelConfig {
    name: string;
    audience: string[];
    accessTtlSeconds: number;
    refreshTtlSeconds: number;
    refreshRotateAfterSeconds: number | null;
}

export interface SessionCookieConfig {
    accessName: string;
    refreshName: string;
    /** 'lax' lets the session survive entering the site from an external link; GET routes must then have no side effects. */
    sameSite: 'lax' | 'strict';
    secure: boolean;
    path: string;
}

export interface SessionConfig {
    channel: SessionChannelConfig;
    cookies: SessionCookieConfig;
}

export const DEFAULT_WEB_CHANNEL: SessionChannelConfig = {
    name: 'web',
    audience: ['web'],
    accessTtlSeconds: 60 * 60,
    refreshTtlSeconds: 30 * 24 * 60 * 60,
    refreshRotateAfterSeconds: null,
};

export const DEFAULT_SESSION_CONFIG: SessionConfig = {
    channel: DEFAULT_WEB_CHANNEL,
    cookies: {
        accessName: 'accessToken',
        refreshName: 'refreshToken',
        sameSite: 'lax',
        secure: true,
        path: '/',
    },
};
