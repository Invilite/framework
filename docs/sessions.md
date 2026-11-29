# Sessions

> **What this is:** the current state of sessions in the framework: one issuing mechanism for a browser with cookies
> and for a native client with tokens in the response body.
> **Contains:** channels, the access token, `SessionIssuer`, `SessionService`, the refresh token store and its schema,
> `TokenBlacklistService`, the revocation events, Bearer zones and a wiring example.
> **Living document:** describes the code as it stands; update it with the code. Keep it short.

One session is one refresh token row and the access tokens minted from it. The browser receives the tokens in signed
cookies; a native client receives them in a response body and sends the access token as `Authorization: Bearer`. Both
paths share the same payload, identity provider, store and blacklist.

- Sources: `src/services/Session/` (`SessionTypes`, `SessionIssuer`, `SessionService`, `SessionCookies`,
  `PostgresRefreshTokenStore`), `src/services/TokenBlacklistService.ts`, `src/services/NatsTokenRevocationTransport.ts`,
  `src/types/interfaces/TokenAccountRevokedEvent.ts`, `src/types/interfaces/TokenSessionRevokedEvent.ts`,
  `src/infrastructure/Server/SocketServer.ts`, `src/infrastructure/Server/http/BearerZone.ts`
- Implementation traps: `REVIEW.md`

## 1. Channels

A channel is configuration (`SessionChannelConfig` in `src/services/Session/SessionTypes.ts`):

```ts
export interface SessionChannelConfig {
    name: string;
    audience: string[];
    accessTtlSeconds: number;
    refreshTtlSeconds: number;
    refreshRotateAfterSeconds: number | null;
}
```

- `name` goes into `refresh_tokens.channel`. A refresh token is accepted only by the channel that issued it.
- `audience` is the `aud` claim of every access token of the channel; `AuthService.verifyToken` checks it.
- `accessTtlSeconds` is the life of the access token and of its cookie. It must not exceed the blacklist's
  `maxTokenTtlSeconds`.
- `refreshTtlSeconds` is the life of a new refresh token row. It moves only when the token is replaced.
- `refreshRotateAfterSeconds`: `null` never replaces the refresh token; a number replaces it on a refresh once it is
  older than that.

`DEFAULT_WEB_CHANNEL` is `{name: 'web', audience: ['web'], accessTtlSeconds: 3600, refreshTtlSeconds: 2592000,
refreshRotateAfterSeconds: null}`. `DEFAULT_SESSION_CONFIG` adds the cookie settings: `accessToken` and
`refreshToken`, `sameSite: 'lax'`, `secure: true`, `path: '/'`.

A native channel is application configuration, for example `{name: 'mobile', audience: ['mobile'],
accessTtlSeconds: 86400, refreshTtlSeconds: 2592000, refreshRotateAfterSeconds: 604800}`.

## 2. Access token

The access token has `role`, `locale` and `metadata` (`{...identity.metadata, userId, username}`), plus `sub`, `iat`,
`exp`, `iss`, `jti` and `aud`. The framework adds `sid`, the session id, after the application's metadata, so an
identity provider cannot override it.

The application implements `SessionIdentityProvider.identify(userId)` and returns `SessionIdentity` (`subject`,
`role`, `locale`, `metadata`), or `null` when the account may not hold a session. `AuthService.CLOCK_TOLERANCE_SECONDS`
is 30 and `verifyToken` uses it.

`createToken` and `verifyToken` have no default audience: every caller passes one, and the issuer passes the audience of
its channel. Outside a Bearer zone `WebServer` and `SocketServer` verify with the session channel's audience, else
`WebServerOptions.audience`, else `DEFAULT_WEB_CHANNEL.audience`; section 8 describes zones.

## 3. SessionIssuer

`SessionIssuer` in `src/services/Session/SessionIssuer.ts` holds what every channel shares. One instance serves one
channel; delivery stays with the caller.

```ts
const issuer: SessionIssuer = new SessionIssuer(authService, store, identity, blacklist, channel, logger);

issuer.start(userId, {ipAddress, userAgent}); // Promise<IssuedSession | null>
issuer.refresh(refreshToken);                // Promise<RefreshOutcome>
issuer.end(refreshToken);                    // Promise<boolean>
issuer.endAll(userId);                       // Promise<boolean>
```

- The constructor throws when `channel.accessTtlSeconds` is longer than `blacklist.maxTokenTtlSeconds`: such a token
  would outlive its blacklist entry.
- `start` asks `identify(userId)`. `null` gives `null` and stores nothing. Otherwise it stores a refresh token row with
  `channel`, mints the access token with `sid` and returns `IssuedSession = {sessionId, accessToken,
  accessExpiresIn, refreshToken, payload}`.
- `refresh` hashes the presented token and calls `store.find`. An unknown, expired or revoked row, another channel or
  a refused identity gives `{issued: false}`.
- When the presented hash is the current token, `store.touch` records the use and stops accepting the previous token
  only if the presented hash is still current, so a parallel refresh that rotated in between leaves the previous
  token accepted. A session revoked after it was read makes `touch` return `false` and the refresh is refused, so no
  token is minted for it. In a rotating channel `store.rotate` then runs; `true` returns a new refresh token, `false` returns
  `refreshToken: null`.
- When the presented hash is the previous token and it is still accepted, an access token is issued without a rotation
  and `refreshToken` is `null`. This covers a lost response and two refreshes in parallel.
- When the previous token is no longer accepted, a token the client had already replaced was reused: the session ends
  (`store.revoke` and a blacklist session entry), the result is `{issued: false}` and a warning without the token is
  logged.
- Rotation replaces the refresh token only when it is older than `refreshRotateAfterSeconds`, in one conditional
  `UPDATE` computed by SQL. Only one previous token is kept; a token two generations old is unknown and refused.
- `end` finds the row of this channel, revokes it and adds the blacklist session entry. It resolves `true` when there
  is nothing to end or the revocation was recorded; `false` means the transport did not confirm the broadcast, while
  the durable revocation stands.
- `endAll` revokes every row of the user, then adds one account entry and one session entry per revoked session. The
  session entries close the race where a refresh signs a token after `revokedAt`.
- Storage failures are thrown, never turned into `{issued: false}`: a caller must not end a session on a transient
  error.

## 4. SessionService

`SessionService` is the browser channel over one `SessionIssuer`. It owns the cookies; the application never touches
them or the refresh token storage.

```ts
const sessions: SessionService = new SessionService(authService, store, identity, blacklist, config, logger);

sessions.start(request, response, userId);
sessions.refresh(request, response);
sessions.end(request, response);
sessions.endAll(userId);
sessions.clearCookies(response);
```

- `config` is `SessionConfig = {channel: SessionChannelConfig, cookies: SessionCookieConfig}`; `DEFAULT_SESSION_CONFIG`
  is the browser default. `cookies` exposes `SessionCookies` (`accessMaxAge()` included), `channel` exposes the
  channel configuration.
- `start` requires the client address and sets both cookies. `null` means the identity provider refused; no cookie is
  set.
- `refresh` reads the refresh cookie and mints a new access token from it. A new refresh token is stored when the
  issuer rotated; otherwise the existing cookie stays. A storage failure keeps the cookies and the request goes on as
  anonymous. A refusal clears them, so later requests do not query the store again.
- `end` revokes the session, logs an unconfirmed broadcast and clears the cookies.
- `endAll` delegates to the issuer and ends the sessions of every channel.
- `reissue` no longer exists. A caller that changed what the token carries calls `refresh`: it mints a token from the
  refresh cookie with the right `sid` and checks again that the session is alive.

## 5. Refresh token store

`RefreshTokenStore` in `SessionTypes.ts` is the durable source of truth for refresh tokens and session revocations.
Refresh tokens are stored only as SHA-256 hashes.

```ts
interface RefreshTokenRecord {
    sessionId: number;
    userId: number;
    channel: string;
    matched: 'current' | 'previous';
    previousAccepted: boolean;
    expiresAt: Date | null;
    revokedAt: Date | null;
}

interface RefreshTokenStore {
    find(tokenHash: string): Promise<RefreshTokenRecord | null>;
    insert(token: NewRefreshToken): Promise<number>;
    touch(sessionId: number, presentedHash: string): Promise<boolean>;
    rotate(sessionId: number, currentHash: string, newHash: string, rotateAfterSeconds: number, refreshTtlSeconds: number): Promise<boolean>;
    revoke(sessionId: number): Promise<void>;
    revokeAllForUser(userId: number): Promise<number[]>;
}
```

- `find` matches the current hash or the previous one and says which in `matched`.
- `insert` returns the new session id as a number. An id above `Number.MAX_SAFE_INTEGER` throws, because a string id
  would silently miss every blacklist lookup.
- `touch` is one `UPDATE` on a live row (`revoked_at IS NULL`) that sets `last_used_at` and clears `previous_accepted`
  only when the presented hash is still the current one; `false` means the row was revoked.
- `rotate` is one conditional `UPDATE`: it moves the current hash to `previous_token_hash`, sets `previous_accepted =
  true`, `token_issued_at = now()` and `expires_at = now() + refreshTtl`, and matches only an unrevoked row older than
  `rotateAfterSeconds`. `false` means another refresh won.
- `revokeAllForUser` returns the ids it revoked.

`PostgresRefreshTokenStore` implements the interface and also `TokenRevocationSource`: `listRevocations(windowSeconds)`
returns the sessions with `revoked_at > now() - window`.

The package ships no migration. The application migrates `public.refresh_tokens`:

```sql
ALTER TABLE public.refresh_tokens
    ADD COLUMN channel varchar(32) NOT NULL DEFAULT 'web',
    ADD COLUMN token_issued_at timestamp without time zone NOT NULL DEFAULT now(),
    ADD COLUMN previous_token_hash character(64),
    ADD COLUMN previous_accepted boolean NOT NULL DEFAULT false;
UPDATE public.refresh_tokens SET token_issued_at = created_at;
CREATE UNIQUE INDEX refresh_tokens_previous_token_hash_key ON public.refresh_tokens (previous_token_hash)
    WHERE previous_token_hash IS NOT NULL;
```

`DEFAULT 'web'` keeps existing rows in the browser channel; an application with another browser channel name uses that
name. `replaced_by` stays unused.

## 6. TokenBlacklistService

The blacklist answers one question: is this token revoked? It keeps two kinds of in-memory entries and announces every
change.

```ts
const blacklist: TokenBlacklistService = new TokenBlacklistService(
    logger,
    new NatsTokenRevocationTransport(nats),
    [store],
    {maxTokenTtlSeconds: 86400},
);
await blacklist.start();
```

- `maxTokenTtlSeconds` is required and has no default: only the application knows its channels.
  `ACCESS_TOKEN_MAX_TTL_SECONDS` is gone. `eventBus` defaults to `EventBus.getChannel()`.
- `start` subscribes to the transport and reloads every source; with a transport a second call does nothing.
- An **account entry** stores a user id, `revokedAt` and `expiresAt`. A token is revoked when `metadata.userId` matches
  and `iat <= revokedAt`. `expiresAt` is `revokedAt + maxTokenTtlSeconds + 30 s`. A repeated revocation keeps the
  later `revokedAt` and the later `expiresAt`.
- A **session entry** stores a session id and `expiresAt`. Any token with that `sid` is revoked, whatever its `iat`,
  because a session id is never reused. `end` sets `expiresAt = now + channel.accessTtlSeconds + 30 s`; `endAll` uses
  the account expiry, and so does the session list of an account message from the transport.
- An entry is dropped once `expiresAt` passed: on read, and on every write, which prunes all entries. A session entry
  never read again would otherwise grow the map until a restart.

```ts
blacklist.revokeAllForUser(userId, sessionIds, revokedAt?);
blacklist.revokeSession(sessionId, expiresAt);
blacklist.isRevoked(claims);
TokenBlacklistService.claimsOf(payload);
```

- `revokeAllForUser` records the account entry and one session entry per id, then publishes; `revokeSession` records
  one session entry, then publishes. Both resolve `false` when the transport did not confirm the broadcast; the local
  entry stands.
- `isRevoked` takes `TokenClaims = {userId, issuedAt, sessionId: number | null}` and checks the account entry, then the
  session entry when `sessionId` is not `null`. A token minted before `sid` is checked by account only until it
  expires.
- `claimsOf(payload)` builds those claims from a JWT: `null` without a numeric `metadata.userId`, `issuedAt = iat ??
  0`, `sessionId` a numeric `sid` or `null`. The HTTP middleware and `SocketServer` both use it, so the rule lives in
  one place.
- `entryCount()` reports the map sizes, for tests and monitoring.

Sources (`TokenRevocationSource`) restore the map after a start and after every transport reconnect. The window passed
to `listRevocations` is `maxTokenTtlSeconds + 30`. A record with `sessionId` becomes a session entry with `expiresAt =
revokedAt + maxTokenTtlSeconds + 30 s`: the channel of a restored row is not known there, so the bound is safe but
longer than the browser needs. `PostgresRefreshTokenStore` is the session source; account revocations come from the
application's own source. A reload that fails after a reconnect is retried with a growing delay
(`RELOAD_RETRY_FIRST_MS` 5 s, doubling up to `RELOAD_RETRY_MAX_MS` 5 min) until it succeeds; a new reconnect or `stop()`
cancels the pending retry.

The transport (`NatsTokenRevocationTransport`) uses the subject `token.revocation` and two message shapes:

- account: `{userIds, revokedAt, expiresAt, sessionIds}`. `sessionIds` are the sessions `endAll` revoked and expire
  with the account's `expiresAt`. A message without `expiresAt`, from an instance on the old release, gets `revokedAt +
  maxTokenTtlSeconds + 30 s`.
- session: `{sessionIds, expiresAt}`.

`subscribeToRevocations` receives account messages only, so subscribers that react to the end of all of an account's
sessions never see a single logout. `subscribeToSessionRevocations` receives the session ids of both shapes. A publish
resolves after a flush confirms delivery, or fails after 5 s. An old instance reads `userIds` and ignores a session
message; for the minutes of a rolling deploy it accepts access tokens of a session that was just ended until they
expire.

## 7. Revocation events

`TokenBlacklistService` emits on its `eventBus`:

```ts
export const TOKEN_ACCOUNT_REVOKED_EVENT: string = 'token.account.revoked';  // {userId, revokedAt}
export const TOKEN_SESSION_REVOKED_EVENT: string = 'token.session.revoked';  // {sessionIds}
```

An event is emitted only when the entry is new or wider than before, after the map update, so `isRevoked` already
answers `true` inside a listener. The source of the change does not matter: a local call, a transport message or a
source reload. `endAll` gives one account event and one session event with the sessions it revoked. `SocketServer`
subscribes on `tokenBlacklist.eventBus` and closes the matching sockets with 4401; `docs/socket-channels.md` describes
that.

## 8. Bearer zones

A zone is a path prefix where only `Authorization: Bearer` counts (`BearerZone` in
`src/infrastructure/Server/http/BearerZone.ts`):

```ts
const server: WebServer = new WebServer(logger, {
    trustProxy: 'loopback',
    controllersPath: 'src/controllers',
    session: web,
    bearerZones: [{pathPrefix: '/app/api/', audience: ['mobile']}],
}, authService, blacklist);
```

- Outside every zone `WebServer` and `SocketServer` verify with the session channel's audience, else
  `WebServerOptions.audience`, else `DEFAULT_WEB_CHANNEL.audience`. Cookies, the inline refresh and Bearer all work
  there.
- Inside a zone the middleware reads only the header: cookies are ignored, never refreshed and never written. The token
  must verify with the zone audience and carry a numeric `sid` and `metadata.userId`.
- No header is an anonymous request. A header with an expired, invalid, foreign-audience or revoked token is a 401
  `ApiResponse` with `token_expired`, `token_invalid` or `token_revoked` and `WWW-Authenticate: Bearer
  error="invalid_token"`; such a request is never served as a guest.
- `@RequiresAuth()` without a token answers 401 `authentication_required`, not the redirect to `loginPath`.
- 404, 405, 413, any other 4xx (a malformed JSON body included) and 500 inside a zone are `ApiResponse` with
  `errorCode` `not_found`, `method_not_allowed`, `payload_too_large`, `bad_request` or `internal_error`.
- A `@Render` route under a zone prefix stops the start with `BearerZoneRouteError`.
- A WebSocket upgrade under a zone needs a zone token; a failure throws `UnauthorizedError` and the handshake is
  rejected with 401. After a connection closed with `4401` the browser client asks `<path>/session` and stops in
  `idle` when the answer has no numeric `user`, so a revoked session is not retried.
- A route that authenticates by something else (credentials, a refresh token in the body) is called without the
  header; the framework has no per-route exception, so login, refresh and logout routes stay outside every zone.

## 9. Wiring

```ts
const store: PostgresRefreshTokenStore = new PostgresRefreshTokenStore(db);
const blacklist: TokenBlacklistService = new TokenBlacklistService(
    logger,
    new NatsTokenRevocationTransport(nats),
    [store],
    {maxTokenTtlSeconds: 86400},
);
await blacklist.start();

const web: SessionService = new SessionService(authService, store, identity, blacklist, {
    ...DEFAULT_SESSION_CONFIG,
    channel: {...DEFAULT_WEB_CHANNEL, audience: ['web']},
}, logger);

const mobile: SessionIssuer = new SessionIssuer(authService, store, identity, blacklist, {
    name: 'mobile',
    audience: ['mobile'],
    accessTtlSeconds: 86400,
    refreshTtlSeconds: 2592000,
    refreshRotateAfterSeconds: 604800,
}, logger);

const server: WebServer = new WebServer(logger, {
    trustProxy: 'loopback',
    controllersPath: 'src/controllers',
    session: web,
}, authService, blacklist);
```

- `maxTokenTtlSeconds` must cover the longest channel: 86400 here. The blacklist keeps an account entry until
  `revokedAt + maxTokenTtlSeconds + 30 s`.
- `session: web` makes `AuthorizationMiddleware` refresh an expired or missing access token from the refresh cookie
  in the same request.
- The mobile routes at `example.com` call `mobile.start(userId, {ipAddress, userAgent})`, `mobile.refresh(token)` and
  `mobile.end(token)` and put the tokens in the response body. They do not use the session middleware; native API
  routes get a Bearer zone with the `mobile` audience (section 8).
- `WebServer` passes the blacklist to every `SocketServer`, which closes a socket when its account or session is
  revoked.
