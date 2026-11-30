# Push notifications and e-mail headers - design (`docs/specs/2026-11-29-push-and-email-headers-design.md`)

> **What this is:** the design of two generic capabilities an application needs to deliver its notifications: custom
> headers on outgoing e-mail and a push sender for Firebase Cloud Messaging with a result for every token.
> **Contains:** the goal, e-mail headers, the push sender (interface, FCM, results, retries), compatibility,
> versioning, documentation and tests.
> **Dated and closed:** only a note that it is outdated may be added; the current state goes to `docs/push.md`.
> Keep it short.

Marks: **[M]** maintainer's decision, **[B]** designer's decision.

## 1. Why

An application that sends notifications by e-mail must let the recipient unsubscribe in one click. Mail clients
offer that only when the message carries `List-Unsubscribe` and `List-Unsubscribe-Post` (RFC 8058), and
`SendEmailOptions` has no way to add a header. A native mobile client also needs push notifications. The framework
has no push sender.

**Goals:**
- an application can add headers to any e-mail sent through `SendEmail` [B];
- a push sender that talks to Firebase Cloud Messaging directly, without an intermediary such as Expo Push [M];
- a result for every token, so the application can remove a dead token at once [M];
- no new runtime dependency: `node:crypto` and the global `fetch` of Node.js 24 [B].

**Non-goals:** APNs (added when an application ships an iOS client; the interface is ready for it), topics and
device groups, storing tokens (an application concern), a queue or persistence of failed sends.

## 2. E-mail headers

- `SendEmailOptions` (`src/types/interfaces/SendEmail.ts`) gets `headers?: Record<string, string>`.
- `SendMailOptions` (`src/services/Email/EmailTransporter.ts`) gets the same optional field; it matches the `headers`
  field of nodemailer's `sendMail`, so nodemailer stays structurally compatible.
- `HbsEmailService.send` passes `options.headers` to the transporter when present, like `attachments` today.
- Other implementations of `SendEmail` (applications may have their own) decide how to map the headers; the field is
  optional, so they keep compiling.

## 3. Push sender

### 3.1 Files

`src/services/Push/`: `PushTypes.ts` (types below), `PushSender.ts` (interface), `FcmPushSender.ts`,
`FcmServiceAccount.ts` (parsing and validating the service account JSON). Imported as
`@invilite/framework/services/Push/<file>`; no directory index.

### 3.2 Types

```ts
export type PushPlatform = 'android' | 'ios';

export interface PushTarget {
    token: string;
    platform: PushPlatform;
}

export interface PushMessage {
    title: string;
    body: string;
    data: Record<string, string>;
    android?: {channelId?: string; tag?: string; collapseKey?: string};
}

export type PushOutcome = 'delivered' | 'unregistered' | 'invalid' | 'failed';

export interface PushResult {
    token: string;
    outcome: PushOutcome;
    error?: string;
}

export interface PushSender {
    send(targets: PushTarget[], message: PushMessage): Promise<PushResult[]>;
}
```

`send` resolves with one result per target, in the order of `targets`, and never rejects for a delivery problem of a
single token; it rejects only when it cannot work at all (no access token, see 3.3) [B].

### 3.3 `FcmPushSender`

- Constructor: `{account: FcmServiceAccount, maxAttempts?: number (default 3), concurrency?: number (default 10),
  timeoutMs?: number (default 10000), logger?: AbstractLogger}`. `FcmServiceAccount.parse(json: string)` reads
  `project_id`, `client_email`, `private_key` and throws on a missing field; reading the file is the application's job.
- Access token: a JWT `{iss: client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud:
  'https://oauth2.googleapis.com/token', iat, exp: iat + 3600}` signed RS256 with `createSign('RSA-SHA256')`, exchanged
  at `https://oauth2.googleapis.com/token` (`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`). Cached until 5
  minutes before `expires_in`; parallel sends share one pending token request [B].
- One `POST https://fcm.googleapis.com/v1/projects/<project_id>/messages:send` per target, at most `concurrency` at a
  time, body `{message: {token, notification: {title, body}, data, android: {collapse_key, notification: {channel_id,
  tag}}}}` with empty parts left out. `platform = 'ios'` targets are sent the same way (FCM delivers to iOS when the
  client registered through Firebase); an application that registers raw APNs tokens needs `ApnsPushSender` later.
- Each request has `timeoutMs` (`AbortSignal.timeout`).

### 3.4 Results and retries

The FCM error code comes from `error.details[]` with `@type` `type.googleapis.com/google.firebase.fcm.v1.FcmError`
(field `errorCode`), the HTTP status is the fallback. Mapping (Firebase docs, REST v1 `ErrorCode`, checked
2026-11-29):

| FCM | HTTP | Outcome | Why |
|---|---|---|---|
| success | 200 | `delivered` | |
| `UNREGISTERED` | 404 | `unregistered` | the token is dead; Firebase says to remove it |
| `INVALID_ARGUMENT` | 400 | `invalid` | can be a bad token or a bad payload; deleting on it would wipe every token after a payload bug [B] |
| `SENDER_ID_MISMATCH` | 403 | `invalid` | a wrong project in the configuration would otherwise wipe every token [B] |
| `THIRD_PARTY_AUTH_ERROR` | 401 | `invalid` | APNs or web push credentials in the Firebase project |
| `UNAVAILABLE`, `INTERNAL` | 503, 500 | retry, then `failed` | |
| `QUOTA_EXCEEDED` | 429 | retry, then `failed` | |
| `UNAUTHENTICATED` (our access token) | 401 | refresh the access token once, retry | |
| timeout, network error | - | retry, then `failed` | |

- Retry delay: `Retry-After` when present; otherwise 1 s, 2 s, 4 s with ±20% jitter for 500 and 503, and at least
  60 s for 429 (Firebase asks for a minimum initial delay of one minute) [B]. At most `maxAttempts` attempts per target.
- The sender never removes anything; the application acts on `unregistered`. `error` carries the FCM code and message,
  never the token or the access token.
- Retries live in memory: a restart drops them. The documentation says so.

## 4. Compatibility and versioning

- Both changes only add optional fields and new files; nothing existing changes behaviour.
- The e-mail headers ship first, with the first stage of the application's notifications. The rule in `AGENTS.md` asks
  for a minor version for a new feature; the change is one optional field, so a patch is proposed and the maintainer
  decides [B].
- The push sender is a new feature: a minor version, in a later release.

## 5. Documentation

- `docs/push.md`: setting up a Firebase service account, `FcmServiceAccount.parse`, `FcmPushSender` options, the
  result table, what the application does with each outcome, retries lost on restart.
- `README.md`: one line in the list of services. `CHANGELOG.md`: both entries.
- `REVIEW.md`: `invalid` must never delete a token; the access token and device tokens never go to logs.

## 6. Tests

- `HbsEmailService` passes `headers` to the transporter and leaves them out when absent.
- `FcmServiceAccount.parse`: valid file, each missing field.
- `FcmPushSender` with a fake `fetch`: the JWT claims and signature (verified with the public key of a test key pair
  generated in the test), access token cached and refreshed before expiry, one shared token request for parallel sends,
  the request body with and without the Android part, every row of the mapping table, `Retry-After` honoured, jitter
  bounds, `maxAttempts`, `concurrency` respected, timeout counted as a retryable failure, results in target order,
  nothing secret in `error`.
