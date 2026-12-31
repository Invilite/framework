# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). During 0.x a new feature or a breaking change bumps the minor version, a fix bumps the patch.

## [0.7.4] - 2026-12-31

### Added

- `PushMessage.android.priority` (`'high' | 'normal'`, type `AndroidPushPriority`): `FcmPushSender` sends it as `android.priority` with the REST enum value `HIGH` or `NORMAL`. Without it the field is left out and the FCM default applies.
- `PushMessage.ios.priority` (`10 | 5 | 1`, type `IosPushPriority`) and `PushMessage.ios.interruptionLevel` (`'passive' | 'active' | 'time-sensitive' | 'critical'`, type `IosInterruptionLevel`): `ApnsPushSender` sends them as `apns-priority` and `aps.interruption-level` for an alert push. Without `ios.priority` an alert keeps priority 10; a background or badge-only push always stays at priority 5 and carries no interruption level.

## [0.7.3] - 2026-12-31

### Added

- `utils/ContentCredentialsReader`: `ContentCredentialsReader.manifests(store)` parses a C2PA manifest store (JUMBF boxes and CBOR) into a compact manifest history with generator, actions and ingredients. The input is hostile: malformed data never throws, and depth, element count, manifest count and total size limits apply.
- `ImageMetadata.readExif` `C2PA.manifests`: the manifest history as `{label, generator, actions, ingredients}` objects, oldest first with the active manifest last. `C2PA.digitalSourceTypes` and `C2PA.claimGenerator` keep their previous behavior.

## [0.7.2] - 2026-12-31

### Fixed

- `StoredFileResponse.send` destroys the source stream when the client disconnected before the file was opened or when a response header is rejected. The stream used to stay open without an `error` listener, so the storage closing the idle connection later ended the process with an uncaught `TypeError: terminated`. A client that left early is no longer an error for the caller.

## [0.7.1] - 2026-12-29

### Added

- `PushMessage.ios.badge`: the number on the app icon. A message without a title and a body that carries it only updates the number, without an alert or a sound; `FcmPushSender` ignores it.
- `PushMessage.ios.expiration`: the `apns-expiration` header; `0` keeps the push from being stored for an offline device.

## [0.7.0] - 2026-12-24

### Added

- `services/Push/ApnsPushSender` with `ApnsKey` and `ApnsConnection`: sends pushes to iOS devices straight through APNs (HTTP/2, provider token), without a new dependency. `dataKey` places `data` under one payload key for client libraries that read only that key.
- `services/Push/PlatformPushSender`: routes each target to the sender of its platform.
- `PushMessage.ios`: `{threadId?, collapseId?, sound?}`; `FcmPushSender` ignores it.

## [0.6.0] - 2026-12-23

### Added

- `@WebSocketListener(path, {maxPayload})`: the largest frame in bytes the socket accepts; a larger one closes the connection with 1009. Without it the `ws` default (100 MiB) still applies.
- `ImageMetadata.readExif` reads WebP (the `EXIF` and `XMP ` chunks) instead of throwing "Unknown file format".
- `ImageMetadata.readExif` returns the text of PNG `zTXt` and `iTXt` chunks under their keyword (compressed text up to 1 MiB per chunk, at most 16 compressed chunks per file) and the JPEG comment segment under `Comment`; a key that is already set is never overwritten.
- `ImageMetadata.readExif` sets `C2PA` to `{digitalSourceTypes: string[], claimGenerator: string | null}` when a JPEG, PNG or WebP file carries a C2PA manifest. The manifest signature is not verified.
- `utils/ImageEmbeddedData`: `ImageEmbeddedData.read` and `ImageEmbeddedData.decodeUserComment`, the block walker behind the three points above.

### Changed

- `ImageMetadata.readExif` returns `userComment` as text decoded by its character code instead of the raw bytes; an empty comment leaves the key out.

### Fixed

- `HeartbeatService` recovers after a broker restart. The heartbeat bucket lives in broker memory, so a restart removes it while the service kept the old handle: every `beat` failed before the heartbeat was published and all keys looked dead until the process restarted. `beat` now publishes first, and any failed operation on the bucket drops the handle, so the next one opens a new bucket.

## [0.5.1] - 2026-12-01

### Added

- `RequestRateLimiter`: options `{pruneIntervalMs, maxKeys}` as the fourth constructor argument (a `maxKeys` that is not an integer of at least 1, or a negative `pruneIntervalMs`, throws `RangeError`), and `allows(key)` (whether one more hit fits, without recording it), `reserve(key)` (records one hit and returns its time, `null` when the key is full), `release(key, timestamp)` (gives back that one hit), `reset(key)` and `retryAfterMs(key)` (`0` while a hit fits, otherwise the time until the hit that makes room leaves the window; infinite when `limit` is 0). With `maxKeys`, a new key over the cap evicts the oldest inserted keys, at constant cost per request; keys whose hits all left the window go at the periodic pruning. Without it the number of keys is not capped.
- `@SocketEndpoint(path, {browserClient})`: `false` stops that endpoint from serving `GET <path>/session` and `GET <path>/client/:file`, so both answer like an unknown route; the default `true` keeps the browser client. `readSocketEndpoint` returns `browserClient` in the definition.

### Changed

- `RequestRateLimiter.consume` and `reserve` call `prune` on their own once `pruneIntervalMs` (default 60 s) has passed since the first use or the last pruning, so a long-lived limiter no longer needs its own timer or counter to bound memory; a clock that goes back restarts that interval. Calling `prune` directly still works. The constructor no longer reads the clock, and a new key whose first hit is refused is no longer stored.
- A channel type belongs to one endpoint. Two `@SocketChannel` classes with the same type on different endpoints stop the start, naming the class and both paths; before, the check covered presence channels only, so both endpoints received the same broker subject. Two channels of one type on the same endpoint are refused as before.

### Fixed

- `@Upload` and `UploadArray` rejections answer with the framework `ApiResponse`: `status.code` is the HTTP status, `data` is `null`, `meta` carries `apiVersion` and the request id, and `errors[0]` is `{message, details: <multer code>, errorCode}` with `payload_too_large` for every 413 and `bad_request` for every 400. The old body (`{status: {success: false, code: 1}, errors: [...]}`) made an oversized upload unparseable for API clients that read error codes. Messages and `Cache-Control: private, no-store` are unchanged.

## [0.5.0] - 2026-11-30

### Added

- `SendEmailOptions.headers` (`Record<string, string>`, optional) and the same optional field on `SendMailOptions`: `HbsEmailService.send` passes the headers to the transporter and leaves the field out when absent, so an application can add `List-Unsubscribe` and `List-Unsubscribe-Post`.
- Push sender: `services/Push/PushTypes` (`PushTarget`, `PushMessage`, `PushResult`, `PushOutcome`), the `PushSender` interface, `FcmServiceAccount.parse` and `FcmPushSender` for Firebase Cloud Messaging (HTTP v1, no new dependency). It returns one result per token (`delivered`, `unregistered`, `invalid`, `failed`), retries `429`, `5xx`, timeouts and network errors in memory with a pause shared by the whole sender, and never removes a token. See `docs/push.md`.

## [0.4.0] - 2026-11-29

### Added

- `WebServerOptions.authenticatedMiddlewares`: Express middlewares registered in array order immediately after `AuthorizationMiddleware`, before body parsers and controllers, so each one sees `request.auth` set from the access token. `next(error)` from one reaches the terminal error handler and answers 500.
- Session channels: `SessionChannelConfig`, `DEFAULT_WEB_CHANNEL`, `SessionConfig` (`{channel, cookies}`) and `DEFAULT_SESSION_CONFIG` in `services/Session/SessionTypes`; a refresh token is accepted only by the channel that issued it, with its own audience and lifetimes.
- `SessionIssuer` (`services/Session/SessionIssuer`): `start`, `refresh`, `end` and `endAll` shared by every channel, with `IssuedSession`, `RefreshOutcome` and optional rotation of the refresh token (`refreshRotateAfterSeconds`); the browser `SessionService` runs on it.
- Every access token carries `sid`, the numeric id of its refresh token row.
- `TokenBlacklistService` session entries: `revokeSession(sessionId, expiresAt)`, `revokeAllForUser(userId, sessionIds, revokedAt?)` and `isRevoked({userId, issuedAt, sessionId})`; an entry expires with the life of the tokens it blocks plus `AuthService.CLOCK_TOLERANCE_SECONDS` and is pruned on read and on every write.
- Revocation events `TOKEN_ACCOUNT_REVOKED_EVENT` (`token.account.revoked`) and `TOKEN_SESSION_REVOKED_EVENT` (`token.session.revoked`) with `TokenAccountRevokedEvent` and `TokenSessionRevokedEvent`, emitted on the blacklist's `eventBus` on every change, also from a transport message or a source reload.
- Bearer zones: `WebServerOptions.bearerZones` (`BearerZone[]`, `{pathPrefix, audience}`) and the `BearerZone` helpers; inside a zone only an `Authorization: Bearer` token of the zone audience with a numeric `sid` counts, a failed token is 401 `ApiResponse` (`token_expired`, `token_invalid`, `token_revoked`), `@RequiresAuth()` answers 401 `authentication_required`, 404/405/4xx/500 are `ApiResponse` with `errorCode`, a `@Render` route under a zone stops the start and an upgrade gets 401.
- `SocketServer` closes with `4401` a socket whose account or session was revoked (`SocketServer.CLOSE_REVOKED`), on the blacklist's events, also when the revocation lands between the authentication middleware and `accept`.
- The browser socket client stops in `idle` after `4401` when the session URL answers without a user, instead of retrying a revoked session.

### Changed

- **Breaking:** `AuthService.createToken` and `verifyToken` require an explicit `audience`; the defaults `['api', 'web', 'mobile']` and `['web']` are gone. `AuthorizationMiddleware(authService, {audience, tokenBlacklist?, session?, bearerZones?})` replaces the positional arguments. Outside zones `WebServer` and `SocketServer` verify with `options.session.channel.audience`, else `WebServerOptions.audience` (required when there is no `session`), else `DEFAULT_WEB_CHANNEL.audience`; an application passes the audience it mints and gives API clients a Bearer zone with their own audience.
- **Breaking:** `SessionConfig` is `{channel: SessionChannelConfig, cookies: SessionCookieConfig}` instead of `{accessTtlSeconds, refreshTtlSeconds, cookies}`, and `DEFAULT_SESSION_CONFIG` follows. An application moves `accessTtlSeconds` and `refreshTtlSeconds` into `channel` and adds its audience, or spreads `DEFAULT_SESSION_CONFIG` and overrides `channel`.
- **Breaking:** `RefreshTokenStore.find` returns `RefreshTokenRecord` (`sessionId`, `channel`, `matched`, `previousAccepted`), `insert` returns the session id as a number, `touch(sessionId, presentedHash)`, new `rotate(...)`, `revoke(sessionId)` and `revokeAllForUser` returning the revoked ids; `NewRefreshToken` carries `channel` and `refreshTtlSeconds`. An application with its own store implements the interface; `PostgresRefreshTokenStore` is updated.
- **Breaking:** `TokenBlacklistService` takes `(logger, transport, sources, {maxTokenTtlSeconds, eventBus?})` and checks `TokenClaims` (`isRevoked({userId, issuedAt, sessionId})`). An application passes the longest channel TTL and keeps a `TokenRevocationSource` for account revocations.
- **Breaking:** `TokenRevocationSource.listRevocations(windowSeconds)` and `TokenRevocation` with an optional `sessionId`.
- **Breaking:** `TokenRevocationTransport` publishes `publishAccountRevocation(userIds, revokedAt, expiresAt, sessionIds)` and `publishSessionRevocation(sessionIds, expiresAt)` and has `subscribeToSessionRevocations`; `subscribeToRevocations` stays account-only. An application implementing the interface updates it; `NatsTokenRevocationTransport` does.
- **Breaking:** `SocketHub.attach(socket, connection, role)` no longer takes `stillValid`, `SocketSessionCheck` is removed and `SocketHub.sweep` closes idle connections only. An application can drop its own revocation timer.
- **Breaking:** `ApiErrorResponse.errorCode` is a `string` `snake_case` code (was `number`). An application that reads or sets it as a number updates.
- **Breaking:** the application migrates `public.refresh_tokens`: `channel`, `token_issued_at`, `previous_token_hash`, `previous_accepted` and the unique index on `previous_token_hash`; the SQL and the `DEFAULT 'web'` note are in `docs/sessions.md` (section 5).

### Removed

- **Breaking:** `SessionService.reissue`; call `refresh(request, response)` to mint a token that carries the stored session (`sid`).
- **Breaking:** `ACCESS_TOKEN_MAX_TTL_SECONDS`; `TokenBlacklistService` requires `maxTokenTtlSeconds` instead.

### Fixed

- `ApiResponse.hasErrors()` threw because it called `fields.size()` as a function; it reads `fields.size`.

## [0.3.1] - 2026-11-27

### Fixed

- The browser socket client recovers after the access token expired: a connection closed before `hello` (an upgrade refused with 401) is followed by `GET <path>/session` before the next retry, so the application can refresh the session cookies over HTTP. Before, the client retried forever with the expired cookies. A connection that had said `hello` reconnects as before, and a failed session request does not stop the retry.
- A session request of the browser socket client that never answers (also the identity check after a `hello` as someone else) gives up after 10 s and the client retries the connection; before, a stalled `<path>/session` left it offline until a network or visibility change.

## [0.3.0] - 2026-11-26

### Added

- `SocketPresence` (`services/Socket/SocketPresence`): which accounts are in a channel across instances, over the socket broker on `<prefix>.presence`. Methods `SocketPresence.register(type, handler)`, `start(log)`, `stop()`, `enter(channel, userId)`, `exit(channel, userId)` and `members(channel)` (resolves with `[]` after `stop()`, rejects for a channel it cannot track); a grace period for reloads and reconnects, heartbeats, hand-off of a departed instance's accounts to the lowest live candidate (the survivor itself and the live instances it first heard no later than the departed instance's last message; a newcomer racing that message within broker latency can cost one `left`, healed by the next `members()` read), `joined` again after a partition longer than `expireMs` heals. Options `graceMs`, `heartbeatMs`, `expireMs`, `syncWaitMs` and `instanceId` (unique per process, a random UUID by default).
- `presence` option of `@SocketChannel(type, {presence: true})`: the hub tracks the accounts of channels of this type (guests are skipped).
- `AbstractSocketController.presenceChanged?(channel, change)` and `SocketPresenceChange` (`types/interfaces/SocketPresenceChange`): called once per cluster with the accounts that joined or left.
- `WebServerSocketOptions.presence`: required when a channel sets `presence: true`; a missing one, or one presence channel type on two endpoints, stops the start.

## [0.2.2] - 2026-11-24

### Added

- `StreamingStorage` and `StorageStream` in `types/interfaces/Storage`, and `S3Storage.getWithInfo` returning the response size and `Content-Range`, with 416 as an empty stream.

### Changed

- `StorageStream` is defined in `types/interfaces/Storage`; `SeaweedStorage` re-exports it.

## [0.2.1] - 2026-11-13

### Fixed

- `request.ip` is the client address resolved by `clientAddressOf` (`CF-Connecting-IP` when `trustCloudflare`, otherwise the `trust proxy` chain, never a non-address): `CoreMiddleware` overwrites Express's getter once per request. Behind a CDN Express alone gave the edge address there.

### Removed

- `ExtendedRequest.clientAddress`: read `request.ip`, the single client address. `SessionService` and `LoggerMiddleware` read `request.ip`. The `clientAddress` field of the request events is unchanged and carries the same value.

## [0.2.0] - 2026-11-13

### Added

- `TokenRevocationSource` and `TokenRevocation` in `services/TokenBlacklistService`: an optional third constructor argument of `TokenBlacklistService`. On `start()` the service subscribes to the transport first and then loads the source (a revocation broadcast during the load is not lost), and it reloads the source after every transport reconnect, so revocations survive an instance restart and missed NATS messages; a failing source makes `start()` reject.
- `REVOCATION_CONFIRM_TIMEOUT_MS` in `services/NatsTokenRevocationTransport`.

### Changed

- **Breaking:** `TokenRevocationTransport` requires `subscribeToReconnects(handler)`; `NatsTokenRevocationTransport` implements it with the connection status stream.
- `NatsTokenRevocationTransport.publishRevocation` waits for the server confirmation (`flush`) up to `REVOCATION_CONFIRM_TIMEOUT_MS` and rejects otherwise.
- **Breaking:** `TokenBlacklistService.revokeAllForUser` and `SessionService.endAll` resolve `true` when the revocation was broadcast (or there is no transport) and `false` when the broadcast failed; the local revocation stands either way. An application interface that declares `endAll(userId): Promise<void>` and receives a `SessionService` no longer type-checks: declare `Promise<boolean>` (or `Promise<unknown>`).

## [0.1.0] - 2026-11-08

### Added

- First public release.
- Decorator routing: `@Controller`, `@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options`, `@All`, `@Render`, `@RequiresAuth`, `@Upload`, `@WebSocketListener`.
- `WebServer` with middleware, static files, Handlebars views, 404/405/500 handling and Express 5.
- PostgreSQL client `PgClient` with query logging and slow-operation events, `PgTransaction` and `AdvisoryLock`.
- Repository and model layer: `AbstractRepository`, `PostgresRepository`, `AbstractModel`, response objects.
- JWT auth and sessions: `AuthService`, `SessionService`, refresh-token store, `TokenBlacklistService`.
- Background tasks: `TaskService`, `AbstractTask`, worker threads with cron schedules.
- Service registry: `@Service`, `AbstractService`, `ServiceRegistry`, `ServiceContainer`.
- Domain module registry: `@Module`, `ModuleRegistry`.
- WebSocket channels: `@SocketEndpoint`, `@SocketChannel`, `@SocketMessage`, socket brokers (in-memory, NATS) and the browser client.
- Storage adapters: SeaweedFS (`SeaweedStorage`, `LazySeaweedStorage`, `SeaweedService`), S3 (`S3Client`, `S3Storage`) and file storage.
- E-mail: `HbsEmailService` with Handlebars templates over a pluggable transporter.
- HTTP threat detection: `HttpThreatDetector` with rules, user-agent classification and consistency tracking.
- OAuth authorization server with PKCE, client metadata fetching and PostgreSQL stores.
- AI connectors: OpenAI-protocol (`OpenAiConnector`) and Ollama (`OllamaConnector`).
- AMQP queue plumbing (`AmqpConnection`, `@QueueConsumer`, `AbstractQueueConsumer`).
- Utilities: `Env`, `DateTime`, `CronExpression`, caches, rate limiter, `SecretPaths`/`SecretValues` redaction and more.
