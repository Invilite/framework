# Session channels and socket revocation events - implementation plan (`docs/specs/2026-11-29-session-channels-plan.md`)

> **What this is:** the task plan for two designs released together. **Contains:** tasks with files, interfaces,
> tests and commands. **Dated and closed:** only a note that it is outdated may be added. Keep it short.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** one session issuer for several channels (browser cookies, native client tokens in the body), `sid` in every
token, blacklist entries that live as long as the tokens they block, Bearer zones with JSON errors, and sockets
closed at the moment their token is revoked.

**Architecture:** `SessionIssuer` holds what channels share; `SessionService` stays the browser channel over it. The
blacklist keeps account and session entries with their own expiry, broadcasts both over the transport and announces
both on `EventBus`; `SocketServer`, through which every socket passes, closes matching connections on the event.
`AuthorizationMiddleware` resolves a Bearer zone by path prefix.

**Tech Stack:** TypeScript ~5.5, jest + ts-jest, `@invilite/eventbus`, `ws`, fake `PgClient` (`fakeDb` as in
`test/unit/PostgresOAuthStores.test.ts`).

**Specs:** `docs/specs/2026-11-29-session-channels-design.md` (below "SC"),
`docs/specs/2026-11-29-socket-revocation-events-design.md` (below "SR").

## Global Constraints

- Nothing application-specific: neutral names in code, tests and docs (`web`, `mobile`, `/app/api/`, `example.com`).
- No new comments in any file, JSDoc included; explicit types, also on `const`; `public` keyword; no `any` in new code.
- Values: browser channel `{name: 'web', audience: ['web'], accessTtlSeconds: 3600, refreshTtlSeconds: 2592000,
  refreshRotateAfterSeconds: null}`; `AuthService.CLOCK_TOLERANCE_SECONDS = 30`; close code `4401` `'Unauthorized'`;
  events `token.account.revoked`, `token.session.revoked`; NATS subject `token.revocation` unchanged.
- Release: the next minor release. `CHANGELOG.md` already has an unreleased `0.4.0` entry from another session
  (`authenticatedMiddlewares`); if it is still unreleased, this work joins that entry.
- **Shared tree:** `src/infrastructure/Server/WebServer.ts`, `WebServerOptions.ts`, `CHANGELOG.md`, `README.md`,
  `REVIEW.md`, `package.json` carry another session's uncommitted changes. Before Task 1 run `git status`: if they
  are still uncommitted, stop and ask Marek. Never stage or commit someone else's hunks.
- Commits: each task ends with its files staged and a proposed message; the commit itself only with Marek's consent
  (GPG signing). No AI attribution in messages.
- Verification per task: the named jest files, then `npx tsc --noEmit`. Before release: `npm run build && npm test`.

## Review Focus

1. A browser token sent as Bearer under a zone (`aud: ['web']`) gets 401 `token_invalid`, never `request.auth`.
2. Two parallel refreshes of one mobile token never log the client out (the `touch` after a rotation keeps the
   previous token accepted).
3. `endAll` while a refresh waits in `identify()`: the token it then signs is refused.
4. A NATS account message without `expiresAt` (old instance) still creates an entry; a session message is ignored by
   the old account handler.
5. A revocation recorded during a socket upgrade closes the socket before any `connection` listener runs.

Each has a named test in Tasks 2, 5, 7 or 8.

---

### Task 1: `ApiResponse` error code and `hasErrors`

**Files:** Modify `src/models/response/ApiResponse.ts`. Test `test/unit/ApiResponse.test.ts` (create).

**Interfaces:** Produces `ApiErrorResponse.errorCode?: string`.

- [ ] **Step 1:** tests `it("hasErrors is false for an empty response")`, `it("hasErrors is true with a field
  error")`, `it("keeps a string errorCode")` (`addError({message: 'x', details: null, errorCode: 'not_found'})` →
  serialized `errors[0].errorCode === 'not_found'`).
- [ ] **Step 2:** `npx jest test/unit/ApiResponse.test.ts` - FAIL (`fields.size is not a function`).
- [ ] **Step 3:** `errorCode?: string`; `hasErrors()` uses `this.data.fields.size`.
- [ ] **Step 4:** same command PASS; `npx tsc --noEmit`.
- [ ] **Step 5:** stage; message `ApiResponse: string error codes and a working hasErrors`.

### Task 2: Blacklist entries, sources, events and transport (SC §7, SR §2)

**Files:** Modify `src/services/TokenBlacklistService.ts`, `src/services/NatsTokenRevocationTransport.ts`,
`src/infrastructure/Server/http/middleware/AuthorizationMiddleware.ts` (call site only),
`src/infrastructure/Server/SocketRegistry.ts` (call site only), `src/services/Session/SessionService.ts` (call site
only). Create `src/types/interfaces/TokenAccountRevokedEvent.ts`, `src/types/interfaces/TokenSessionRevokedEvent.ts`.
Test `test/unit/TokenBlacklistService.test.ts`, `test/unit/NatsTokenRevocationTransport.test.ts`.

**Interfaces:**
- Produces:
  ```ts
  export interface TokenClaims {userId: number; issuedAt: number; sessionId: number | null}
  export interface TokenRevocation {userId: number; revokedAt: Date; sessionId?: number}
  export interface TokenRevocationSource {listRevocations(windowSeconds: number): Promise<TokenRevocation[]>}
  export interface TokenBlacklistOptions {maxTokenTtlSeconds: number; eventBus?: EventBus}
  export interface TokenRevocationTransport {
      publishAccountRevocation(userIds: number[], revokedAt: Date, expiresAt: Date, sessionIds: number[]): Promise<void>;
      publishSessionRevocation(sessionIds: number[], expiresAt: Date): Promise<void>;
      subscribeToRevocations(handler: (userIds: number[], revokedAt: Date, expiresAt: Date | null) => void | Promise<void>): Promise<void>;
      subscribeToSessionRevocations(handler: (sessionIds: number[], expiresAt: Date | null) => void | Promise<void>): Promise<void>;
      subscribeToReconnects(handler: () => void | Promise<void>): void;
  }
  class TokenBlacklistService {
      public readonly eventBus: EventBus; public readonly maxTokenTtlSeconds: number;
      public constructor(logger: Logger, transport: TokenRevocationTransport | null, sources: TokenRevocationSource[], options: TokenBlacklistOptions);
      public revokeAllForUser(userId: number, sessionIds: number[], revokedAt?: Date): Promise<boolean>;
      public revokeSession(sessionId: number, expiresAt: Date): Promise<boolean>;
      public isRevoked(claims: TokenClaims): boolean;
  }
  export const TOKEN_ACCOUNT_REVOKED_EVENT: string = 'token.account.revoked'; // {userId, revokedAt}
  export const TOKEN_SESSION_REVOKED_EVENT: string = 'token.session.revoked'; // {sessionIds}
  ```
- `ACCESS_TOKEN_MAX_TTL_SECONDS` removed. Account `expiresAt` = `revokedAt + maxTokenTtlSeconds + 30 s` when not
  given; the restore window passed to sources = `maxTokenTtlSeconds + 30`. A restored record with `sessionId` is a
  session entry expiring at `revokedAt + maxTokenTtlSeconds + 30 s`.
- Call sites: the middleware and `SocketRegistry.attach` build `{userId, issuedAt: iat ?? 0, sessionId: numeric sid
  or null}`; `SessionService.endAll` passes `[]` until Task 6.

- [ ] **Step 1:** blacklist tests (keep the existing seconds and idempotence tests, adapted):
  - `it("revokes tokens of the account issued up to revokedAt and keeps later ones")`;
  - `it("keeps an account entry until revokedAt + maxTokenTtlSeconds + 30 s")` (fake clock: true at +86429 s with
    `maxTokenTtlSeconds: 86400`, false and pruned at +86431 s);
  - `it("revokes every token of a session whatever its iat")`;
  - `it("prunes expired entries on every write")` (a session entry never read again is gone after an unrelated
    revocation past its `expiresAt`);
  - `it("asks every source with the window and restores session records")` (two fake sources called with `86430`);
  - `it("emits token.account.revoked once per change, after the map update")` (listener sees `isRevoked` true; a
    repeated identical revocation emits nothing);
  - `it("emits token.session.revoked for revokeSession, transport messages and source reloads")`;
  - `it("endAll sessions: account plus session entries from one call")` (`revokeAllForUser(7, [41, 42])` → tokens with
    `sid` 41 issued after `revokedAt` are revoked);
  - `it("uses a non-default eventBus")` (`new EventBus()` in options; events arrive there).
- [ ] **Step 2:** transport tests:
  - `it("publishes account messages with expiresAt and sessionIds")`;
  - `it("publishes session messages without userIds")`;
  - `it("passes expiresAt null for an account message of an old instance")` (`{userIds, revokedAt}`);
  - `it("delivers sessionIds of account messages to session subscribers")`;
  - `it("never calls the account handler for a session message")`.
- [ ] **Step 3:** `npx jest test/unit/TokenBlacklistService.test.ts test/unit/NatsTokenRevocationTransport.test.ts` -
  FAIL.
- [ ] **Step 4:** implement. One NATS subscription in the transport dispatches to both handler lists.
  `rememberAccount`/`rememberSession` return whether the map changed; only then emit. Listener errors are not the
  blacklist's concern (`EventBus` semantics). Update the three call sites.
- [ ] **Step 5:** same command PASS, plus `npx jest test/unit/AuthorizationMiddleware.test.ts
  test/unit/SessionService.test.ts`; `npx tsc --noEmit`.
- [ ] **Step 6:** stage; message `Blacklist: account and session entries live as long as the tokens, events on
  every revocation`.

### Task 3: Refresh token store (SC §6)

**Files:** Modify `src/services/Session/SessionTypes.ts` (store types only),
`src/services/Session/PostgresRefreshTokenStore.ts`, `src/models/RefreshTokenModel.ts`. Test
`test/unit/PostgresRefreshTokenStore.test.ts` (create, `fakeDb` pattern).

**Interfaces:** Produces `RefreshTokenRecord`, `NewRefreshToken` and `RefreshTokenStore` exactly as SC §6.1;
`PostgresRefreshTokenStore implements RefreshTokenStore, TokenRevocationSource`.

- [ ] **Step 1:** tests:
  - `it("finds by the current or the previous hash and says which")`: SQL has `token_hash = $1 OR
    previous_token_hash = $1`, record `matched` follows the row;
  - `it("returns the inserted session id as a number")` (driver gives `'41'` → `41`);
  - `it("throws for an id above Number.MAX_SAFE_INTEGER")`;
  - `it("touch confirms the current token only when the presented hash is still current")`: SQL contains `CASE WHEN
    token_hash = $2 THEN false ELSE previous_accepted END`;
  - `it("rotates in one conditional update")`: `WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL AND
    token_issued_at <= now() - make_interval(secs => $4)`, sets `previous_token_hash = token_hash`,
    `previous_accepted = true`, `token_issued_at = now()`, `expires_at = now() + make_interval(secs => $5)`; rowCount
    0 → `false`;
  - `it("revokeAllForUser returns the revoked session ids")` (`RETURNING id`);
  - `it("lists revoked sessions inside the window")` (`revoked_at > now() - make_interval(secs => $1)`, records carry
    `sessionId`).
- [ ] **Step 2:** `npx jest test/unit/PostgresRefreshTokenStore.test.ts` - FAIL.
- [ ] **Step 3:** implement; model gets `channel`, `token_issued_at`, `previous_token_hash`, `previous_accepted`.
- [ ] **Step 4:** PASS; `npx tsc --noEmit` (session code fails to compile until Task 5: finish Tasks 3-5 before
  running the whole suite).
- [ ] **Step 5:** stage; message `Sessions: refresh token store with channels, rotation and revoked session ids`.

### Task 4: `AuthService` audiences and channel configuration (SC §2-3)

**Files:** Modify `src/services/AuthService.ts`, `src/services/Session/SessionTypes.ts`,
`src/infrastructure/Server/http/middleware/AuthorizationMiddleware.ts`, `src/infrastructure/Server/WebServer.ts`,
`src/infrastructure/Server/WebServerOptions.ts`, `src/infrastructure/Server/SocketServer.ts`, every test calling
`createToken`/`verifyToken` without an audience (12 call sites, `grep -rn "createToken(" test`). Test
`test/unit/AuthService.test.ts`, `test/unit/AuthorizationMiddleware.test.ts`.

**Interfaces:**
- Produces: `createToken(payload: object, subject: string, expiresIn: number, audience: string[])`,
  `verifyToken(token: string, audience: string[])`, `AuthService.CLOCK_TOLERANCE_SECONDS: number = 30`;
  `SessionChannelConfig`, `DEFAULT_WEB_CHANNEL`, `SessionConfig = {channel: SessionChannelConfig; cookies:
  SessionCookieConfig}`, `DEFAULT_SESSION_CONFIG`; `WebServerOptions.audience?: string[]`;
  `AuthorizationMiddleware(authService: AuthService, options: AuthorizationOptions)` with `AuthorizationOptions =
  {audience: string[]; tokenBlacklist?: TokenBlacklistService; session?: SessionService; bearerZones?: BearerZone[]}`
  (zones are used from Task 7).
- `WebServer` and `SocketServer` pass `audience = options.session?.channel.audience ?? options.audience`; neither
  present → the constructor throws `'WebServer needs options.session or options.audience'`.

- [ ] **Step 1:** tests `it("signs with the given audience only")` (a `['web']` token fails `verifyToken(t,
  ['mobile'])`), `it("verifies with the tolerance constant")`, middleware `it("verifies outside zones with the
  session channel audience")`, `it("a mobile token outside zones is anonymous without a warning")`.
- [ ] **Step 2:** `npx jest test/unit/AuthService.test.ts test/unit/AuthorizationMiddleware.test.ts` - FAIL.
- [ ] **Step 3:** implement; `SessionService` takes the new `SessionConfig` and exposes `public readonly channel:
  SessionChannelConfig` from `config.channel` (it starts using the issuer in Task 6).
- [ ] **Step 4:** PASS for these files.
- [ ] **Step 5:** stage; message `Auth: explicit token audiences and session channel configuration`.

### Task 5: `SessionIssuer` (SC §4)

**Files:** Create `src/services/Session/SessionIssuer.ts`. Test `test/unit/SessionIssuer.test.ts` (in-memory store
implementing Task 3's interface, real `TokenBlacklistService` without transport, real `AuthService` with a test key).

**Interfaces:**
- Consumes: Tasks 2-4.
- Produces:
  ```ts
  export interface SessionClient {ipAddress: string; userAgent: string}
  export interface IssuedSession {sessionId: number; accessToken: string; accessExpiresIn: number; refreshToken: string; payload: JwtPayload}
  export type RefreshOutcome = {issued: true; accessToken: string; accessExpiresIn: number; refreshToken: string | null; payload: JwtPayload} | {issued: false};
  export class SessionIssuer {
      public readonly channel: SessionChannelConfig;
      public constructor(authService: AuthService, store: RefreshTokenStore, identity: SessionIdentityProvider, blacklist: TokenBlacklistService | null, channel: SessionChannelConfig, logger: AbstractLogger);
      public start(userId: number, client: SessionClient): Promise<IssuedSession | null>;
      public refresh(refreshToken: string): Promise<RefreshOutcome>;
      public end(refreshToken: string): Promise<boolean>;
      public endAll(userId: number): Promise<boolean>;
  }
  ```
- Token payload: `{role, locale, metadata: {...identity.metadata, userId, username}, sid}` with `sid` set last.
  Session entry on `end` and on detected reuse: `expiresAt = now + channel.accessTtlSeconds + 30 s`.

- [ ] **Step 1:** tests:
  - `it("starts a session whose token carries sid and the channel audience")`;
  - `it("refuses another channel's refresh token")`;
  - `it("refreshes without replacing a young refresh token")` (`refreshToken: null`);
  - `it("replaces a refresh token older than refreshRotateAfterSeconds")`;
  - `it("never rotates when refreshRotateAfterSeconds is null")`;
  - `it("accepts the previous token until the current one is used")`;
  - `it("keeps the previous token accepted when touch runs after a parallel rotation")`;
  - `it("ends the session on reuse of a replaced token")` (warning logged without the token, `sid` revoked);
  - `it("end revokes the row and the sid at once")`;
  - `it("endAll blocks a token signed by a refresh paused in identify()")`;
  - `it("throws storage failures instead of refusing")`;
  - `it("refuses a channel whose access TTL exceeds the blacklist maximum")` (constructor throws).
- [ ] **Step 2:** `npx jest test/unit/SessionIssuer.test.ts` - FAIL.
- [ ] **Step 3:** implement per SC §4.1-4.4.
- [ ] **Step 4:** PASS; `npx tsc --noEmit`.
- [ ] **Step 5:** stage; message `Sessions: one issuer for every channel, with sid and rotation`.

### Task 6: `SessionService` over the issuer (SC §5)

**Files:** Modify `src/services/Session/SessionService.ts`. Test `test/unit/SessionService.test.ts`.

**Interfaces:** Consumes `SessionIssuer`. Produces the cookie API of today minus `reissue`; `end` returns `Promise<void>`
as today (logs an unconfirmed broadcast); `endAll` delegates to the issuer.

- [ ] **Step 1:** tests: existing ones adapted (token carries `sid`), plus `it("end blacklists the session so its
  access cookie stops working at once")`, `it("refresh keeps cookies on a storage failure and clears them on a
  refusal")`, `it("has no reissue")` (type-level: remove the old reissue tests).
- [ ] **Step 2:** FAIL; **Step 3:** implement; **Step 4:** `npx jest` (whole suite) PASS, `npx tsc --noEmit`.
- [ ] **Step 5:** stage; message `Sessions: the browser session runs on the shared issuer`.

### Task 7: Bearer zones (SC §8-9)

**Files:** Create `src/infrastructure/Server/http/BearerZone.ts`. Modify `AuthorizationMiddleware.ts`, `WebServer.ts`
(request handler catch, `respondNotFound`, the 405 handler, the terminal error handler, route registration),
`WebServerOptions.ts` (`bearerZones?: BearerZone[]`), `SocketServer.ts`, `src/models/ExtendedRequest.ts`
(`bearerZone?: BearerZone`). Test `test/unit/WebServerBearerZones.test.ts` (create, supertest-style like
`WebServerErrorHandler.test.ts`), `test/unit/AuthorizationMiddleware.test.ts`, `test/unit/SocketServerUpgrade.test.ts`.

**Interfaces:**
- Produces: `export interface BearerZone {pathPrefix: string; audience: string[]}`; `BearerZone` helpers
  `matchBearerZone(zones: BearerZone[], path: string): BearerZone | null` (path without query) and
  `bearerZoneErrorCode(status: number): string` (404 `not_found`, 405 `method_not_allowed`, 413 `payload_too_large`,
  other 4xx `bad_request`, 500 `internal_error`).
- Middleware in a zone: header only; numeric `sid` and `metadata.userId` required; failure → HTTP: 401 `ApiResponse`
  with `token_expired`/`token_invalid`/`token_revoked` and `WWW-Authenticate: Bearer error="invalid_token"`; upgrade
  (response without `status`): throw `UnauthorizedError`.

- [ ] **Step 1:** tests:
  - `it("a browser token under a zone is 401 token_invalid")`;
  - `it("an expired token on a public zone route is 401 token_expired")`;
  - `it("a revoked session token is 401 token_revoked")`;
  - `it("a token without sid is 401 token_invalid")`;
  - `it("ignores cookies inside a zone")` (valid access cookie, no header → anonymous);
  - `it("@RequiresAuth without a token answers 401 authentication_required instead of a redirect")`;
  - `it("404, 405, a broken JSON body and a 500 inside a zone are ApiResponse with errorCode")`;
  - `it("a @Render route under a zone prefix fails the start")`;
  - `it("outside zones the redirect and HTML 404 stay")`;
  - socket: `it("an upgrade under a zone with a browser token is rejected with 401")`.
- [ ] **Step 2:** FAIL; **Step 3:** implement; **Step 4:** PASS (whole suite), `npx tsc --noEmit`.
- [ ] **Step 5:** stage; message `WebServer: Bearer zones with JSON errors`.

### Task 8: Sockets closed on revocation events (SR §3-5)

**Files:** Modify `src/infrastructure/Server/SocketServer.ts`, `src/infrastructure/Server/socket/SocketHub.ts`,
`src/infrastructure/Server/SocketRegistry.ts`. Test `test/unit/SocketServerRevocation.test.ts` (create),
`test/unit/SocketHub.test.ts`.

**Interfaces:**
- Consumes: Task 2 events and `tokenBlacklist.eventBus`.
- Produces: `SocketClaims = TokenClaims`; `SocketHub.attach(socket, connection, role)` without `stillValid`;
  `SocketSessionCheck` removed.

- [ ] **Step 1:** tests:
  - `it("closes a listener socket of the account with 4401 on token.account.revoked")`;
  - `it("keeps a socket whose token was issued after the revocation")`;
  - `it("closes only the socket of the revoked sid")`;
  - `it("never closes a guest socket")`;
  - `it("closes a socket whose revocation was recorded between the middleware and accept, before any connection
    listener")` (listener spy not called);
  - `it("closes tokens without sid or iat on account events")`;
  - `it("listens on the blacklist's eventBus")` (`new EventBus()`);
  - `it("stops listening in closeAllConnections")`;
  - `it("closes a @SocketEndpoint socket and the hub forgets the member")`;
  - hub: `it("sweep closes idle members only")`.
- [ ] **Step 2:** FAIL; **Step 3:** implement (`connections: Map<WebSocket, SocketClaims | null>`, claims read as SR
  §3); **Step 4:** PASS (whole suite), `npx tsc --noEmit`.
- [ ] **Step 5:** stage; message `Sockets: close connections when their token is revoked`.

### Task 9: Browser client stops after `4401` without a session (SR §5a)

**Files:** Modify `src/client/socket/websocket-events-connection.js`. Test `test/unit/SocketClientConnection.test.ts`.

- [ ] **Step 1:** tests `it("stops in idle after 4401 when the session has no user")` (no timer scheduled),
  `it("reconnects after 4401 when the session has a user")`.
- [ ] **Step 2:** FAIL; **Step 3:** in `refreshSessionThenConnect`, a body without a numeric `user` after a `4401`
  sets state `idle` and returns; **Step 4:** PASS.
- [ ] **Step 5:** stage; message `Socket client: no reconnect loop after a revoked session`.

### Task 10: Documentation and release preparation

**Files:** Create `docs/sessions.md` (header as other `docs/*.md`). Modify `docs/socket-channels.md`, `REVIEW.md`,
`CHANGELOG.md`, `README.md` (index of docs, if it lists them).

- [ ] **Step 1:** `docs/sessions.md`: channels, issuer, browser session, rotation, blacklist entries and events, zones,
  required application migration (SC §6.2). `docs/socket-channels.md`: closing on revocation, idle-only sweep.
- [ ] **Step 2:** `REVIEW.md` traps: sid as a number at the store boundary; rotation in one conditional update and the
  conditional `touch`; tolerance in `expiresAt`; zone routes called without the header; a revocation path outside
  `TokenBlacklistService` closes no socket; a socket accepted outside `SocketServer` is never closed.
- [ ] **Step 3:** `CHANGELOG.md`: every breaking item of SC §10 and SR §6 with what an application changes.
- [ ] **Step 4:** release gate of `AGENTS.md`: `npm run build && npm test`, `npm pack ./build --dry-run`, private
  data scan. Report the result to Marek; version, tag and publish are his.
- [ ] **Step 5:** stage; message `Docs: sessions over channels and socket revocation events`.
