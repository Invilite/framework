# Push notifications and e-mail headers - implementation plan (`docs/specs/2026-11-29-push-and-email-headers-plan.md`)

> **What this is:** the implementation plan for `docs/specs/2026-11-29-push-and-email-headers-design.md`.
> **Contains:** global constraints, review focus, tasks with files, interfaces, tests and commands.
> **Dated and closed:** only a note that it is outdated may be added. Keep it short.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** optional headers on outgoing e-mail and an FCM HTTP v1 push sender with a result per token.

**Architecture:** one optional field threaded through `SendEmailOptions` → `HbsEmailService` → `EmailTransporter`; a new
`src/services/Push/` module with a sender interface and an FCM implementation built on `node:crypto` and global `fetch`.

**Tech Stack:** TypeScript ~5.5 (CommonJS), Node.js >= 24, jest + ts-jest.

**Spec:** `docs/specs/2026-11-29-push-and-email-headers-design.md`.

## Global Constraints

- No application names, domain terms or business rules (`AGENTS.md`); examples use `example.com`.
- No new runtime dependency; `node:crypto`, global `fetch`, `AbortSignal.timeout` only.
- Explicit types also on `const`, descriptive names, no `any`, `public` written out. No new comments, JSDoc included.
- Public API = file layout: new files only under `src/services/Push/`, no directory index.
- Errors and logs never contain a device token, the access token or the private key.
- Release (version, `CHANGELOG.md`, tag, `npm publish ./build`) only by the maintainer. Task 1 ships first (stage 1 of the
  application), tasks 2-4 later (stage 2). Coordinate the version number with the maintainer: another session holds an
  unreleased 0.4.0 (`WebServerOptions.authenticatedMiddlewares`) in the working tree.
- Commit only with the maintainer's consent.

## Review Focus

- A payload bug answered with `INVALID_ARGUMENT` for every token: the outcome must be `invalid`, never `unregistered`
  (an application deletes on `unregistered`). Test in Task 3.
- A wrong project in the service account (`SENDER_ID_MISMATCH` on every token): `invalid`, nothing deleted. Test in Task 3.
- 100 parallel sends right after start: exactly one OAuth token request. Test in Task 3.
- An FCM outage (`503` for a minute): retries respect `Retry-After` and stop after `maxAttempts`, results stay in target
  order. Test in Task 3.
- A malformed service account file (missing `private_key`, private key not PEM): a clear error at construction, not at the
  first send. Test in Task 2.

---

### Task 1: Headers on outgoing e-mail

**Files:**
- Modify: `src/types/interfaces/SendEmail.ts`, `src/services/Email/EmailTransporter.ts`, `src/services/Email/HbsEmailService.ts`
- Test: `test/unit/HbsEmailService.test.ts` (new), template fixture in `test/unit/fixtures/` (the service reads the template
  from disk)
- Docs: `CHANGELOG.md` (entry under the next version, number from the maintainer)

**Interfaces:**
- Produces: `SendEmailOptions.headers?: Record<string, string>`; `SendMailOptions.headers?: Record<string, string>`.

- [ ] **Step 1: Write the failing tests** `passes headers to the transporter` (fake transporter records the options;
  `send(..., {headers: {'List-Unsubscribe': '<https://example.com/u/1>'}})` → recorded `headers` equal to the input) and
  `leaves headers out when absent` (`'headers' in recorded === false`).
- [ ] **Step 2: Run** `npx jest test/unit/HbsEmailService.test.ts` - FAIL (no `headers` in the type / not passed).
- [ ] **Step 3: Implement** the two optional fields and the spread in `HbsEmailService.send`
  (`...(options?.headers ? {headers: options.headers} : {})`, next to `attachments`).
- [ ] **Step 4: Run** the test - PASS; `npm run build && npm test` - PASS.
- [ ] **Step 5: Commit** `Email: optional headers on outgoing messages` (with consent).

### Task 2: Push types, sender interface and service account

**Files:**
- Create: `src/services/Push/PushTypes.ts`, `src/services/Push/PushSender.ts`, `src/services/Push/FcmServiceAccount.ts`
- Test: `test/unit/FcmServiceAccount.test.ts`

**Interfaces:**
- Produces (exact, from spec §3.2): `PushPlatform`, `PushTarget`, `PushMessage`, `PushOutcome`
  (`'delivered' | 'unregistered' | 'invalid' | 'failed'`), `PushResult`, `interface PushSender {send(targets: PushTarget[],
  message: PushMessage): Promise<PushResult[]>}`.
- Produces: `class FcmServiceAccount {readonly projectId: string; readonly clientEmail: string; readonly privateKey:
  KeyObject; static parse(json: string): FcmServiceAccount}`; `privateKey` from `createPrivateKey(private_key)`.

- [ ] **Step 1: Write the failing tests** with a key pair generated in the test (`generateKeyPairSync('rsa', {modulusLength:
  2048})`, PEM): valid JSON → fields read; each of `project_id`, `client_email`, `private_key` missing → throws
  `FcmServiceAccount: missing "<field>"`; `private_key` not a PEM → throws `FcmServiceAccount: invalid private key`;
  not JSON → throws `FcmServiceAccount: not a JSON object`. The thrown messages never contain the key.
- [ ] **Step 2: Run** `npx jest test/unit/FcmServiceAccount.test.ts` - FAIL.
- [ ] **Step 3: Implement** the files.
- [ ] **Step 4: Run** - PASS.
- [ ] **Step 5: Commit** `Push: sender interface, types and FCM service account` (with consent).

### Task 3: FCM sender (access token, send, results, retries)

One task: `FcmPushSender implements PushSender` needs a working `send` to compile, and the token tests go through `send`.

**Files:**
- Create: `src/services/Push/FcmPushSender.ts`
- Test: `test/unit/FcmPushSender.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces: `class FcmPushSender implements PushSender` with `constructor(options: FcmPushSenderOptions, fetchFunction:
  typeof fetch = fetch, clock: () => number = Date.now)`; `interface FcmPushSenderOptions {account: FcmServiceAccount;
  maxAttempts?: number; concurrency?: number; timeoutMs?: number; logger?: AbstractLogger}` (defaults 3, 10, 10000).
  Private `accessToken(): Promise<string>`; `send(targets, message)` per spec §3.3-3.4.

- [ ] **Step 1: Write the failing token tests** (fake `fetch`, fake clock):
  - `signs the token request`: the body is `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<jwt>`; the JWT
    header `{alg: 'RS256', typ: 'JWT'}`; claims `iss` = client email, `scope =
    'https://www.googleapis.com/auth/firebase.messaging'`, `aud = 'https://oauth2.googleapis.com/token'`, `exp - iat = 3600`;
    the signature verifies with the test public key.
  - `reuses the token until five minutes before expiry` (`expires_in: 3600`: second send at +3299 s makes no token request,
    at +3301 s makes one).
  - `shares one pending token request`: 100 parallel `send` calls → exactly one call to the token URL.
  - `rejects send when the token request fails` (token endpoint 400) - `send` rejects with an error without the assertion.
- [ ] **Step 2: Write the failing delivery tests** (fake `fetch`, fake timers):
  - `builds the message body`: URL `https://fcm.googleapis.com/v1/projects/<projectId>/messages:send`, `Authorization:
    Bearer <token>`, body `{message: {token, notification: {title, body}, data, android: {collapse_key, notification:
    {channel_id, tag}}}}`; without `message.android` the `android` key is absent; empty `tag` left out.
  - one test per mapping row of spec §3.4: `200` → `delivered`; `404 UNREGISTERED` → `unregistered`; `400
    INVALID_ARGUMENT` → `invalid`; `403 SENDER_ID_MISMATCH` → `invalid`; `401 THIRD_PARTY_AUTH_ERROR` → `invalid`; `401
    UNAUTHENTICATED` → token refreshed once and the send retried → `delivered`; `503`, `500`, `429`, timeout and network
    error → retried, then `failed` after `maxAttempts`. The FCM code is read from `error.details[]` with `@type`
    `type.googleapis.com/google.firebase.fcm.v1.FcmError`. The HTTP status alone decides only the retry classes (`500`,
    `503`, `429`) and `401` (re-authenticate); a `404` or `400` without `FcmError` (e.g. a wrong project in the URL) is
    `invalid`, never `unregistered`. Parallel `401` answers share one token refresh.
  - `honours Retry-After` (`Retry-After: 7` → next attempt not before 7 s); `backs off 1, 2, 4 s with ±20% jitter` for 503;
    `waits at least 60 s after 429` without `Retry-After`.
  - `keeps results in target order` with mixed outcomes; `respects concurrency` (never more than `concurrency` requests in
    flight); `error` carries the FCM code and message but not the token or `Bearer`.
- [ ] **Step 3: Run** `npx jest test/unit/FcmPushSender.test.ts` - FAIL.
- [ ] **Step 4: Implement** the JWT (`base64url` of header and claims, `createSign('RSA-SHA256')`), the token cache and the
  shared pending promise (cleared on failure); a small worker pool over `targets` (index-preserving), the mapping function
  `outcomeFor(status: number, fcmCode: string | null): PushOutcome | 'retry' | 'reauthenticate'`, `AbortSignal.timeout`.
- [ ] **Step 5: Run** - PASS; `npm run build && npm test` - PASS.
- [ ] **Step 6: Commit** `Push: FCM sender with a result per token` (with consent).

### Task 4: Documentation and release gate

**Files:**
- Create: `docs/push.md`; Modify: `README.md` (one line in the services list), `CHANGELOG.md`, `REVIEW.md`

- [ ] **Step 1: Write** `docs/push.md` per spec §5 (service account setup, `FcmServiceAccount.parse`, options, result table,
  what the application does with each outcome, retries lost on restart) and the `REVIEW.md` entries (`invalid` never
  deletes a token; no token or secret in logs).
- [ ] **Step 2: Run** the release gate from `AGENTS.md` (build, tests, `npm pack ./build --dry-run`, private data scan) -
  only allowed files, no private data.
- [ ] **Step 3: Commit** `Docs: push sender` (with consent). Version, tag and publish: maintainer.
