# Socket revocation events - design (`docs/specs/2026-11-29-socket-revocation-events-design.md`)

> **What this is:** the design of closing WebSocket connections at the moment their token is revoked, driven by an
> event instead of a periodic check.
> **Contains:** the goal, the state today, the events, the reaction in `SocketServer`, what leaves `SocketHub`,
> races, compatibility, tests and documentation.
> **Dated and closed:** only a note that it is outdated may be added; the current state goes to
> `docs/socket-channels.md` and `docs/sessions.md`. Keep it short.

> **Implementation note (2026-11-29), difference from this design [B]:** `ws` keeps emitting `message` after
> `close()` until the closing handshake ends (up to 30 s). A revoked socket is therefore closed with `4401`, its
> reading is paused at once and it is terminated after `SocketServer.REVOKED_CLOSE_GRACE_MS` (1 s) unless the client
> completed the close first (§3, §5).

Marks: **[M]** maintainer's decision, **[B]** designer's decision. Builds on
`docs/specs/2026-11-29-session-channels-design.md` (session id `sid`, session entries of the blacklist).

## 1. Why

A WebSocket is authorized once, at the upgrade. After that:

- a `@WebSocketListener` socket is never checked again: `SocketServer` has no check after `accept`, so a socket
  stays open after logout, blocking, a password change or deletion of the account;
- a `@SocketEndpoint` socket is checked by `SocketHub.sweep` every 30 s: `stillValid` asks the blacklist for every
  connection, all the time, for an event that happens a few times a day.

An application that needs it today checks by itself on its own timer.

**Goal:** a socket whose token was revoked is closed with `4401` when the revocation reaches the instance, on every
instance, for both kinds of sockets [M].

**Anti-goals:** any timer or periodic pass over connections to detect a revocation [M]; a second transport next to
the blacklist's; a revocation rule written twice.

## 2. Events [M] (event-driven), [B] (shape)

`TokenBlacklistService` announces on the application's `EventBus` every revocation it records, whatever the way it
arrived: a local call (`revokeAllForUser`, `revokeSession`), a message from another instance, or a source reload
after a transport reconnect. Every instance hears its own events, because each records the revocation in its own
memory.

```ts
export const TOKEN_ACCOUNT_REVOKED_EVENT: string = 'token.account.revoked';
export interface TokenAccountRevokedEvent { userId: number; revokedAt: Date; }

export const TOKEN_SESSION_REVOKED_EVENT: string = 'token.session.revoked';
export interface TokenSessionRevokedEvent { sessionIds: number[]; }
```

- Files: `src/types/interfaces/TokenAccountRevokedEvent.ts`, `src/types/interfaces/TokenSessionRevokedEvent.ts`,
  following `HttpThreatDetectedEvent.ts`.
- An event is emitted only when the entry is new or wider than before (a later `revokedAt`, a later `expiresAt`). A
  repeated revocation that changes nothing emits nothing.
- It is emitted after the map is updated, so `isRevoked` already answers `true` inside a listener.
- `endAll` gives one account event and one session event with the sessions it revoked (session channels design
  §4.4).
- The service takes the channel like `HttpThreatDetector`: an `eventBus` option defaulting to
  `EventBus.getChannel()`, and exposes it read-only as `tokenBlacklist.eventBus`. `SocketServer` subscribes on that
  property, never on a channel of its own, so a non-default channel cannot leave the two sides deaf to each other
  [B].

## 3. `SocketServer` closes revoked connections [B]

`SocketServer` is the single place: every WebSocket of the framework passes through it, the `@WebSocketListener`
ones and the `@SocketEndpoint` ones (`SocketRegistry.serve` builds a `SocketServer` per endpoint).

- At `accept` it keeps the token claims of the connection next to it: `connections` becomes
  `Map<WebSocket, SocketClaims | null>`, `SocketClaims = {userId, issuedAt, sessionId: number | null}` read from
  `request.auth` by the same rules as `AuthorizationMiddleware`'s blacklist check:
  - `userId` = `auth.metadata.userId` when it is a number; otherwise the connection has `null` claims, like a guest;
  - `issuedAt` = `auth.iat ?? 0`;
  - `sessionId` = `auth.sid` when it is a number, otherwise `null`. A token minted before the session channels
    release has no `sid` and is closed by account events only.

  A guest connection has `null` and no revocation ever closes it.
- With a blacklist it listens to both events on `tokenBlacklist.eventBus` (constructor), and stops listening in
  `closeAllConnections`.
- On `token.account.revoked`: the connections with that `userId`; on `token.session.revoked`: the connections whose
  `sessionId` is in `sessionIds`. Each candidate is closed with `4401` `'Unauthorized'` only when
  `blacklist.isRevoked(claims)` is `true`, so the rule lives only in the blacklist: a token issued after an account
  revocation keeps its socket.
- The listener walks the connections of this instance only when an event arrives [B]. Between events it does
  nothing. No index by user or session: a few hundred connections per instance and rare events (a logout, a
  block, a password change) do not need extra state to keep in sync.
- A listener never throws into the emitter: an error is logged and the remaining connections are still handled.

## 4. `SocketHub`

- `sweep` closes idle connections only (`idleMs`). That timer stays: there the passing of time without traffic is
  the event.
- `stillValid` leaves `SocketHub.attach` and `SocketHub`'s member, `SocketSessionCheck` is removed, and
  `SocketRegistry.attach` no longer builds it. A revoked `@SocketEndpoint` socket is closed by `SocketServer`
  (section 3); the hub learns it from the socket's `close`, as for any other close, and drops its subscriptions.

## 5. Races

- **Revocation during the upgrade:** a token passes `AuthorizationMiddleware`, the revocation is recorded and its
  event handled, and only then the socket is accepted. `accept` adds the connection to the map first and then asks
  `isRevoked(claims)` once. `true` closes it with `4401` and returns before any `connection` listener runs, so no
  application code subscribes, marks presence or opens a broker subscription for it. Adding first means an event
  arriving after the check finds the connection.
- **Missed message:** a revocation lost by an instance with a broken transport connection comes back with the
  source reload after the reconnect, which records it and emits the event (section 2). This holds only for what the
  configured sources return; without a source, or for a revocation no source keeps, the socket stays open until it
  closes for another reason. Nothing new is added for that case.

## 5a. Clients after `4401` [B]

More sockets will now be closed with `4401`, so each client must not retry an upgrade that cannot succeed:

- the framework browser client (`src/client/socket/websocket-events-connection.js`) today reconnects after `4401`
  with backoff (up to 30 s) and asks the session URL first. It changes: when the session URL answers without a user
  after a `4401`, the client stops in state `idle` and does not retry until the page asks for a channel again. A
  session with a user (a refreshed token) reconnects as today, with the identity check it already has;
- application clients decide for themselves. In topfolio the notifications worker already stops on `4401`
  (`resources/public/workers/notifications.js`), and the messenger refreshes through `/user/get-token` once and
  stops with "Sesja wygasła" when that fails (`resources/public/js/messenger-link.js`); neither changes.

## 6. Compatibility and release

- Breaking: `SocketHub.attach` without `stillValid`, `SocketSessionCheck` removed, `TokenBlacklistService` option
  `eventBus`. Two new exported events.
- Release together with session channels in the same minor release [B]: both change the blacklist, and the session event exists
  only with `sid`.
- An application that checks revocations of its sockets on its own timer can drop that check.
- During a rolling deploy an old instance keeps its behaviour of today.

## 7. Tests

- `TokenBlacklistService`: account and session events on local revocation, on a transport message and on a source
  reload; no event when the entry does not change; the event comes after the map update.
- `SocketServer`:
  - a listener connection of that user is closed with `4401` on the account event;
  - a connection whose token was issued after the revocation stays open;
  - the session event closes only the connection with that `sid`;
  - a guest stays open;
  - a revocation recorded between the middleware and `accept` closes the socket on `accept` and no `connection`
    listener runs;
  - a token without `sid` and a token without `iat` are still closed by the account event;
  - a blacklist on a non-default `new EventBus()` still closes the sockets;
  - no listener remains after `closeAllConnections`;
  - a `@SocketEndpoint` connection is closed the same way and the hub forgets it.
- Browser client: after `4401` and a session without a user it stops and schedules no reconnect.
- `SocketHub`: `sweep` closes only idle members.

## 8. Documentation

- `docs/socket-channels.md`: how sockets close after a revocation; the hub's sweep is about idleness only.
- `docs/sessions.md` (from the session channels design): the two events.
- `REVIEW.md`: a trap. A new path that revokes tokens without `TokenBlacklistService` would close no socket, and
  a socket accepted outside `SocketServer` would never be closed.
