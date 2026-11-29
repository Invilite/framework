# Session channels - design (`docs/specs/2026-11-29-session-channels-design.md`)

> **What this is:** the design of sessions held by more than one kind of client (a browser with cookies, a native
> client with tokens in the response body) over one issuing mechanism.
> **Contains:** the goal, channels, the access token, the issuer, the browser session, the refresh token store and
> its schema, the blacklist, Bearer zones, error responses, compatibility, tests and documentation.
> **Dated and closed:** only a note that it is outdated may be added; the current state goes to `docs/sessions.md`.
> Keep it short.

> **Implementation note (2026-11-29), differences from this design [B]:** without `options.session` and
> `options.audience`, `WebServer` and `SocketServer` verify with `DEFAULT_WEB_CHANNEL.audience` instead of failing to
> start (§3, §8). The store reads `expires_at` and `revoked_at` as `::timestamptz`, so SQL-written times compare
> correctly when the database and Node.js run in different time zones (§6). A zone matches the path whatever its
> letter case, as Express routes do, and the `Bearer` scheme is read whatever its case; another scheme in a zone is
> `token_invalid` (§8). `SessionService.end` keeps returning `void` and logs an unconfirmed broadcast (§5). After the
> security review: `touch` updates only a live row and returns `boolean`, so a session revoked between reading and
> touching refuses the refresh (§4.2, §6.1); a failed source reload after a reconnect is retried from 5 s, doubling up
> to 5 min, until it succeeds (§7.3); a 403 in a zone is `forbidden` (§9).

Marks: **[M]** maintainer's decision, **[B]** designer's decision.

## 1. Why

Today the framework knows one way to hold a session: a browser with two signed cookies. `SessionService` mints the
access token with the default audience of `AuthService.createToken`, `['api', 'web', 'mobile']`, so a browser
token passes verification for any of those audiences. A native client cannot keep cookies and needs its tokens in the
response body. It also needs an access token that lives longer than an hour. That is impossible today:
`TokenBlacklistService` drops an entry after a fixed `ACCESS_TOKEN_MAX_TTL_SECONDS` (one hour), so a longer token
would come back to life after a revocation.

**Goals:**
- one issuing mechanism for every kind of client: the same payload, the same identity provider, the same refresh
  token table and the same blacklist [M];
- a channel differs only by its audience, its lifetimes and how the tokens reach the client [M];
- every access token carries the session id `sid`, in every channel [M];
- one authorization method for every channel: a stateless JWT plus the blacklist, no store lookup per request [M];
- a blacklist entry lives as long as the tokens it blocks, not a fixed hour [M];
- ending one session (one device) takes effect at once, not when its access token expires [M].

**Non-goals:** changes to OAuth; a session list for users; a client library for native apps; a synchronisation
channel to clients; changes to cookie names or flags.

**Anti-goals:** a second verification path that reads the store on every request [M]; a token of one channel
accepted by another; application names or domain rules in the framework.

## 2. Channels

A channel is configuration, not a class:

```ts
export interface SessionChannelConfig {
    name: string;
    audience: string[];
    accessTtlSeconds: number;
    refreshTtlSeconds: number;
    refreshRotateAfterSeconds: number | null;
}
```

- `name` is stored with every refresh token (`refresh_tokens.channel`). A refresh token works only in the channel
  that issued it, so a browser refresh token cannot mint tokens of the native channel and the reverse.
- `audience` goes into the `aud` claim of every access token of the channel [M].
- `refreshRotateAfterSeconds`: `null` = the refresh token is never replaced; a number = a refresh request replaces
  it once it is older than that (section 4.3) [M].
- `DEFAULT_WEB_CHANNEL` (`src/services/Session/SessionTypes.ts`): `{name: 'web', audience: ['web'],
  accessTtlSeconds: 3600, refreshTtlSeconds: 2592000, refreshRotateAfterSeconds: null}`, the values of today [B].

Example of a native channel in an application: `{name: 'mobile', audience: ['mobile'], accessTtlSeconds: 86400,
refreshTtlSeconds: 2592000, refreshRotateAfterSeconds: 604800}`.

## 3. Access token

- `AuthService.createToken(payload, subject, expiresIn, audience)`: `audience` becomes required, the default
  `['api', 'web', 'mobile']` is removed [M]. No production caller relies on `api`; tests that call `createToken`
  without an audience pass one explicitly.
- `AuthService.verifyToken(token, audience)`: the default `['web']` is removed as well, so every caller states what
  it accepts [B].
- `AuthService.CLOCK_TOLERANCE_SECONDS = 30` is exported and used by `verifyToken`; the blacklist adds it to every
  entry (section 7) [B].
- The payload stays as today: `role`, `locale`, `metadata` (`{...identity.metadata, userId, username}`), plus a new
  top-level claim `sid` (number, `refresh_tokens.id`) [M]. `sid` is set by the framework after the application's
  metadata, like `userId`, so an identity provider cannot override it. `sub`, `iat`, `exp`, `iss`, `jti` and `aud`
  as today, `aud` = the channel audience.

## 4. `SessionIssuer`

`src/services/Session/SessionIssuer.ts`, one instance per channel. It holds everything both channels share;
delivery (cookies or response body) stays with the caller.

```ts
new SessionIssuer(authService, store, identityProvider, blacklist, channel, logger);

start(userId: number, client: {ipAddress: string; userAgent: string}): Promise<IssuedSession | null>;
refresh(refreshToken: string): Promise<RefreshOutcome>;
end(refreshToken: string): Promise<void>;
endAll(userId: number): Promise<boolean>;
```

- `IssuedSession = {sessionId, accessToken, accessExpiresIn, refreshToken, payload}`.
- `RefreshOutcome = {issued: true, accessToken, accessExpiresIn, refreshToken: string | null, payload} |
  {issued: false}`. `refreshToken` is `null` when the refresh token was not replaced; the client keeps the one it
  has.
- A storage failure is thrown, never mapped to `{issued: false}`: the caller must not end the session on a
  transient error (the browser keeps its cookies, a native client must not log out on a 5xx).
- The constructor throws when `channel.accessTtlSeconds` is longer than the blacklist's `maxTokenTtlSeconds`:
  such a token would outlive its blacklist entry [B].

### 4.1 `start`

`identify(userId)` = `null` → `null`, nothing stored. Otherwise a new row with `channel = channel.name`, the access
token with `sid` = the row id. Same order and rules as `SessionService.start` today.

### 4.2 `refresh`

1. `store.find(hash)` matches the presented hash against the current token or the previous one (4.3). No row, a
   revoked or expired row, another channel or `identify` = `null` → `{issued: false}`.
2. Matched the **current** token: `store.touch(sessionId, presentedHash)` sets `last_used_at` and stops accepting
   the previous token only when the presented hash is still the current one at the time of the `UPDATE`, because the
   client has evidently stored it. A parallel refresh that rotated in between leaves the previous token accepted [B].
   In a rotating channel then `store.rotate(...)`; `true` = a new refresh token goes back to the client.
3. Matched the **previous** token while it is still accepted: an access token is issued, no rotation, `refreshToken:
   null`. This is the tolerance window docs and traps ask for: a response with a new refresh token was lost, or two
   requests refreshed in parallel.
4. Matched the **previous** token after it stopped being accepted: someone used a refresh token the client had
   already replaced. The session ends (`store.revoke(sessionId)` and the blacklist entry of 4.4), the result is
   `{issued: false}` and a warning is logged without the token [B].

### 4.3 Rotation [M] (rules), [B] (storage)

- A refresh request replaces the refresh token only when the current one is older than
  `refreshRotateAfterSeconds` [M]. The replacement gets a fresh `refreshTtlSeconds` term; a refresh without a
  replacement does not move the term. With `30 d` and `7 d` a client that refreshes at least once between day 7 and
  day 30 of its token stays logged in; after 23 to 30 days without use the session expires.
- `store.rotate(sessionId, currentHash, newHash, rotateAfterSeconds, refreshTtlSeconds): Promise<boolean>` is one
  conditional `UPDATE`: it moves `token_hash` to `previous_token_hash`, sets `previous_accepted = true`,
  `token_issued_at = now()`, `expires_at = now() + refreshTtl`, `WHERE id = $1 AND token_hash = $2 AND revoked_at IS
  NULL AND token_issued_at <= now() - rotateAfter`. Age and term are computed by SQL, not by Node (the columns are
  `timestamp without time zone`). Two parallel refreshes cannot both rotate: the loser gets `false` and answers as
  in 4.2 step 3 [B].
- Only one previous token is kept. A token two generations old is unknown and refused like any unknown token.
- A client that never received the new token keeps working with the previous one; it is not rotated from the
  previous token, so such a session ends at the term set by the last rotation.

### 4.4 `end` and `endAll`

- `end(refreshToken): Promise<boolean>`: finds the row, `store.revoke(sessionId)`, then
  `blacklist.revokeSession(sessionId)`, so the access tokens of that session stop working at once. This holds in
  every channel: `sid` is in every token [M], and browser logout uses the session entry as well [B]. `false` = the
  broadcast was not confirmed; the durable revocation stands and the caller logs it.
- `endAll(userId): Promise<boolean>`: `store.revokeAllForUser(userId)` returns the ids of the sessions it revoked,
  then `blacklist.revokeAllForUser(userId, sessionIds)` adds the account entry and a session entry per id. The
  session entries close a race the account entry alone leaves open [B]: a refresh that read its row before the
  revocation and signs after it gets `iat > revokedAt`, but its `sid` is blocked. It ends the sessions of every
  channel.

## 5. `SessionService` (browser channel)

Keeps the cookie API applications use today; inside it delegates to a `SessionIssuer` built with the browser
channel.

- Constructor: `new SessionService(authService, store, identityProvider, blacklist, config, logger)`, `config =
  {channel: SessionChannelConfig, cookies: SessionCookieConfig}`. `DEFAULT_SESSION_CONFIG` = `{channel:
  DEFAULT_WEB_CHANNEL, cookies: <today's cookies>}`.
- `start(request, response, userId)`, `refresh(request, response)`, `end(request, response)`, `endAll(userId)`,
  `clearCookies(response)`, `cookies`: behaviour of today, plus `sid` in the token and the blacklist entry on `end`.
  `refresh` keeps the cookies on a thrown storage failure and clears them on `{issued: false}`, as today.
- `reissue(response, userId)` is removed [B]. It has no session id to put into the token. Callers that changed what
  the token carries call `refresh(request, response)`: it mints a new token from the refresh cookie, carries the
  right `sid`, and checks again that the session is alive. One store read on a rare action.

## 6. Refresh token store

### 6.1 Interface (breaking)

```ts
interface RefreshTokenRecord {
    sessionId: number; userId: number; channel: string;
    matched: 'current' | 'previous'; previousAccepted: boolean;
    expiresAt: Date | null; revokedAt: Date | null;
}
interface NewRefreshToken { userId: number; channel: string; tokenHash: string; ipAddress: string; userAgent: string; refreshTtlSeconds: number; }
interface RefreshTokenStore {
    find(tokenHash: string): Promise<RefreshTokenRecord | null>;
    insert(token: NewRefreshToken): Promise<number>;
    touch(sessionId: number, presentedHash: string): Promise<void>;
    rotate(sessionId: number, currentHash: string, newHash: string, rotateAfterSeconds: number, refreshTtlSeconds: number): Promise<boolean>;
    revoke(sessionId: number): Promise<void>;
    revokeAllForUser(userId: number): Promise<number[]>;
}
```

- `sessionId` is a JavaScript number at this boundary, whatever the driver returns for `bigint`; an id above
  `Number.MAX_SAFE_INTEGER` throws. A string id would silently miss every blacklist lookup.
- `touch` is one `UPDATE ... SET last_used_at = now(), previous_accepted = CASE WHEN token_hash = $2 THEN false
  ELSE previous_accepted END WHERE id = $1`.
- `PostgresRefreshTokenStore` implements it and also `TokenRevocationSource` (section 7.3).

### 6.2 Schema (the migration lives in the application)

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

The `DEFAULT 'web'` keeps existing rows in the browser channel; an application with another browser channel name
uses that name. `replaced_by` stays as it is, unused (out of scope).

## 7. `TokenBlacklistService`

### 7.1 Entries

- **Account entry** (password change, blocking, deletion): `userId → {revokedAt, expiresAt}`. A token is revoked
  when `metadata.userId` matches and `iat <= revokedAt`, the rule of today. `expiresAt = revokedAt +
  maxTokenTtlSeconds + CLOCK_TOLERANCE_SECONDS`: it must outlive the longest token issued before `revokedAt` [M].
  A repeated revocation keeps the later `revokedAt` and the later `expiresAt`.
- **Session entry** (end of one session): `sessionId → expiresAt`, `expiresAt = now + channel.accessTtlSeconds +
  CLOCK_TOLERANCE_SECONDS`, the life of the newest access token of that session [M]. Any token with that `sid` is
  revoked, whatever its `iat`: a session id is never reused.
- Every entry is dropped once `expiresAt` passed: on read, as today, and on every write, for all entries [B]. A
  session entry of a device that never comes back is never read again, so pruning on read alone would grow the map
  until a restart.

### 7.2 API (breaking)

```ts
new TokenBlacklistService(logger, transport, sources: TokenRevocationSource[], {maxTokenTtlSeconds: number});
revokeAllForUser(userId: number, sessionIds: number[], revokedAt?: Date): Promise<boolean>;
revokeSession(sessionId: number, expiresAt: Date): Promise<boolean>;
isRevoked(claims: {userId: number; issuedAt: number; sessionId: number | null}): boolean;
```

- `maxTokenTtlSeconds` is required, there is no default: only the application knows its channels.
  `ACCESS_TOKEN_MAX_TTL_SECONDS` is removed.
- `isRevoked` checks the account entry and, when `sessionId` is not `null`, the session entry. Tokens issued before
  this release have no `sid` and are checked by account only, until they expire.
- Both revoke methods update the local map first, then broadcast, and resolve `false` when the broadcast was not
  confirmed, as `revokeAllForUser` does today.

### 7.3 Restoring after a restart or reconnect

- `TokenRevocationSource.listRevocations(windowSeconds: number): Promise<TokenRevocation[]>`, `TokenRevocation =
  {userId: number; revokedAt: Date; sessionId?: number}`. The blacklist passes `maxTokenTtlSeconds +
  CLOCK_TOLERANCE_SECONDS` and loads every source on start and after every transport reconnect.
- With `sessionId` the record is a session entry; its `expiresAt` is `revokedAt + maxTokenTtlSeconds + tolerance`,
  because the channel of a restored row is not known here [B]. The bound is safe; the entry lives longer than
  needed in the browser channel.
- `PostgresRefreshTokenStore.listRevocations(window)` returns session records: rows with `revoked_at > now() -
  window`. The application's own source (accounts) stays the application's.

### 7.4 Transport (`NatsTokenRevocationTransport`)

Same subject `token.revocation`, two message shapes:

- account: `{userIds, revokedAt, expiresAt, sessionIds}`; a message without `expiresAt` (an instance on the old
  release) gets `revokedAt + maxTokenTtlSeconds + tolerance`; `sessionIds` are the sessions `endAll` revoked
  (session entries of section 4.4) and are expired with the account's `expiresAt`;
- session: `{sessionIds, expiresAt}`.

`TokenRevocationTransport` (breaking):

```ts
publishAccountRevocation(userIds: number[], revokedAt: Date, expiresAt: Date, sessionIds: number[]): Promise<void>;
publishSessionRevocation(sessionIds: number[], expiresAt: Date): Promise<void>;
subscribeToRevocations(handler: (userIds: number[], revokedAt: Date, expiresAt: Date) => void | Promise<void>): Promise<void>;
subscribeToSessionRevocations(handler: (sessionIds: number[], expiresAt: Date) => void | Promise<void>): Promise<void>;
```

`subscribeToRevocations` stays account-only, so subscribers outside the blacklist that react to the end of all of
an account's sessions (for example revoking OAuth grants) keep their meaning and never see a single logout.
`subscribeToSessionRevocations` receives the session ids of both shapes.

**Mixed versions during a rolling deploy:** an old instance reads `userIds` and ignores a message without them. It
does not know `sid`, so for the minutes of the deploy it accepts a token of a session that was just ended until that
token expires. Tokens minted before the release have no `sid` and are covered only by account entries until they
expire, at most the browser access TTL. Both are what logout does today, accepted for the transition [B]. A token of
another channel never passes an old instance: it verifies with `['web']`.

## 8. Bearer zones

A Bearer zone is a path prefix where only `Authorization: Bearer` with a given audience counts [M]:

```ts
new WebServer(logger, {..., bearerZones: [{pathPrefix: '/app/api/', audience: ['mobile']}]}, authService, blacklist);
```

Inside a zone `AuthorizationMiddleware`:

- reads the token only from the header; cookies are ignored and never refreshed or written;
- verifies with the zone audience and requires a numeric `sid` and `metadata.userId`;
- no header → anonymous request; a valid token → `request.auth` as today;
- a header with an expired, invalid, foreign-audience or revoked token → `401` before routing, with an error code
  `token_expired`, `token_invalid` or `token_revoked`, and `WWW-Authenticate: Bearer error="invalid_token"` [B]. It
  is never served as a guest: a client with a stale token must learn it instead of receiving guest data.

Inside a zone `WebServer`:

- `@RequiresAuth()` without a token → `401` with `authentication_required`, not the redirect to `loginPath`;
- 404, 405, 4xx `HttpError` (body parser errors included) and 500 are `ApiResponse` JSON (section 9);
- a `@Render` route under a zone prefix stops the start with an error [B];
- `Cache-Control: private, no-store` as for every non-`@Render` response.

Routes that authenticate by something else (credentials, a refresh token in the body) are called without the
header; the framework has no per-route exception [B]. Outside every zone nothing changes: cookies, inline refresh,
and Bearer, which tests and sockets use today. Both are verified with the audience of the browser channel of
`options.session` (`['web']` in `DEFAULT_WEB_CHANNEL`). Without a `SessionService`, `WebServerOptions.audience` is
required, because `verifyToken` has no default any more [B]. `SocketServer` uses the same audience outside zones.

**Sockets:** `SocketServer` passes the same zones to its `AuthorizationMiddleware`, so an upgrade under a zone
prefix needs a Bearer token of that zone, and a failed token gets `401` before the upgrade. During an upgrade the
middleware writes no response (the adapter's response is a stub, `MiddlewareAdapter.ts`); it throws
`UnauthorizedError`, which `SocketServer.upgrade` already turns into a rejected handshake with `401`. Open sockets of
a revoked account or session are closed at once, on an event, by
`docs/specs/2026-11-29-socket-revocation-events-design.md`; the hub's `stillValid` sweep goes away there.

## 9. `ApiResponse`

- `ApiErrorResponse.errorCode` becomes `string` (stable, `snake_case`); nothing sets the numeric one today [B].
- `hasErrors()` uses `fields.size`; today it calls `fields.size()` and throws.
- Zone errors made by the framework: `status.success = false`, `status.code` = HTTP status, one error
  `{message, details: null, errorCode}`. `message` is a short English text; clients act on `errorCode`. Codes:
  `authentication_required`, `token_expired`, `token_invalid`, `token_revoked` (401), `not_found` (404),
  `method_not_allowed` (405), `payload_too_large` (413), `bad_request` for any other 4xx, `internal_error` (500).

## 10. Compatibility and release

- Breaking: `createToken`/`verifyToken` without defaults, `SessionConfig`, `RefreshTokenStore`,
  `TokenBlacklistService` constructor and `isRevoked`, `TokenRevocationSource.listRevocations`, removed
  `SessionService.reissue` and `ACCESS_TOKEN_MAX_TTL_SECONDS`, `errorCode` type, the application migration of 6.2.
  The next minor release (new feature with breaking changes; `0.4.0` if it is still unreleased, it then shares the
  entry with `authenticatedMiddlewares` already written there); `CHANGELOG.md` lists every item with what an
  application changes. `TokenRevocationTransport` and `RefreshTokenStore` signatures are in the list too.
- Rolling deploy: an old instance keeps minting tokens without `sid` and with three audiences for the duration of
  the deploy; they pass outside zones and fail inside zones (no `sid`), and expire within the browser access TTL.
  Revocations across versions: section 7.4.
- Sockets of `@WebSocketListener` are not checked against the blacklist after the upgrade today. They are closed on
  revocation by `docs/specs/2026-11-29-socket-revocation-events-design.md`, released together with this design.

## 11. Tests

- `SessionIssuer`: start, refresh of current and previous token, rotation due and not due, parallel rotation (one
  winner), a `touch` that runs after a parallel rotation keeps the previous token accepted, reuse after confirmation
  ends the session, channel mismatch, storage failure thrown, TTL above the
  blacklist maximum throws, `endAll` while a refresh is paused inside `identify()` (the token it then signs is
  refused).
- `TokenBlacklistService`: account and session entries, `expiresAt` with tolerance, pruning on write, restore with
  a window, both message shapes and the old one without `expiresAt`, seconds versus milliseconds (existing test).
- `AuthorizationMiddleware`: zone with no header, valid, expired, foreign audience, revoked, no `sid`; cookie
  ignored inside a zone; behaviour outside zones unchanged (existing regressions).
- `WebServer`: 401 instead of redirect, JSON 404/405/400/500 inside a zone, `@Render` under a zone fails the start.
- `PostgresRefreshTokenStore`: `rotate` condition, `find` by previous hash, `listRevocations` window.

## 12. Documentation

- New `docs/sessions.md` (current state): channels, issuer, browser session, rotation, blacklist entries, zones.
- `docs/socket-channels.md`: authorization under a zone.
- `REVIEW.md`: traps of this design (sid as a number, rotation in one conditional update, tolerance in
  `expiresAt`, a zone route that must not take the header).

## 13. Left to the builder

File layout inside `src/services/Session/`, the names of private helpers, how the middleware matches a zone prefix
(on the path without the query), the exact English messages of section 9.
