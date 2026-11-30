# Push notifications

> **What this is:** the current state of the push sender: the `PushSender` interface and its Firebase Cloud Messaging
> implementation, which reports a result for every device token.
> **Contains:** service account setup, `FcmServiceAccount.parse`, the types, `FcmPushSender` options, the result
> table, retries, what an application does with each outcome and the limits.
> **Living document:** describes the code as it stands; update it with the code. Keep it short.

The sender talks to Firebase Cloud Messaging (HTTP v1) directly, with `node:crypto` and the global `fetch`; it adds no
runtime dependency. It does not store tokens and it never removes one: the application owns its tokens and acts on the
results.

- Sources: `src/services/Push/` (`PushTypes`, `PushSender`, `FcmServiceAccount`, `FcmPushSender`)
- Import: `@invilite/framework/services/Push/<file>`; there is no directory index
- Implementation traps: `REVIEW.md`

## 1. Service account

1. In the Firebase console open the project, then Project settings, Service accounts.
2. Generate a new private key and store the downloaded JSON outside the repository, readable only by the application
   user. It holds a private key: treat it like a password.
3. The service account needs the role that allows sending messages (Firebase Cloud Messaging API Admin, or a custom
   role with `cloudmessaging.messages.create`), and the Firebase Cloud Messaging API must be enabled in the project.

`FcmServiceAccount.parse(json: string)` reads `project_id`, `client_email` and `private_key` from the file contents.
Reading the file is the application's job. It throws an `Error` when the text is not a JSON object, when a field is
missing or empty (`FcmServiceAccount: missing "private_key"`), or when the private key is not a valid key.

```ts
import {readFileSync} from 'node:fs';
import {FcmServiceAccount} from '@invilite/framework/services/Push/FcmServiceAccount';
import {FcmPushSender} from '@invilite/framework/services/Push/FcmPushSender';

const accountJson: string = readFileSync('/etc/example/fcm-service-account.json', 'utf8');
const account: FcmServiceAccount = FcmServiceAccount.parse(accountJson);
const sender: FcmPushSender = new FcmPushSender({account, maxAttempts: 3, concurrency: 10, timeoutMs: 10000});
```

## 2. Types

`src/services/Push/PushTypes.ts` and `PushSender.ts`:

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

`send` resolves with one result per target, in the order of `targets`. An empty `targets` resolves `[]` without any
request. It rejects only when it cannot work at all: the access token request made before the first message fails
(network error, an error status, or an incomplete answer). A delivery problem of one token never rejects.

## 3. `FcmPushSender`

Options (`FcmPushSenderOptions`):

| Option | Default | Meaning |
|---|---|---|
| `account` | required | the parsed `FcmServiceAccount` |
| `maxAttempts` | 3 | attempts per target, at least 1 |
| `concurrency` | 10 | requests in flight at one time, at least 1 |
| `timeoutMs` | 10000 | timeout of every HTTP request, the token request included |
| `logger` | none | an `AbstractLogger`; without it the sender is silent |

**Access token.** A JWT with `iss` (the `client_email`), the `firebase.messaging` scope, the token endpoint as `aud`,
`iat` and `exp = iat + 3600`, signed RS256 and exchanged at the Google OAuth token endpoint. The token is cached and
reused until 5 minutes before its `expires_in`; parallel sends share one pending request. A `401` from FCM (other than
`THIRD_PARTY_AUTH_ERROR`) refreshes the token once for that target and retries; a second `401` is `failed`.

**Requests.** One `POST` to `https://fcm.googleapis.com/v1/projects/<project_id>/messages:send` per target, at most
`concurrency` at a time. The body carries the token, `notification` (when `title` or `body` is not empty), `data` (when
not empty) and `android` with `collapse_key` and `notification.channel_id`/`tag` (only the parts that are set). Targets
with `platform: 'ios'` are sent the same way: FCM delivers to iOS when the client registered through Firebase. APNs
tokens registered without Firebase are not supported.

## 4. Results

The FCM error code is read from `error.details[]` with `@type`
`type.googleapis.com/google.firebase.fcm.v1.FcmError` (`errorCode`); the HTTP status decides when there is no such
detail.

| Situation | Outcome | Notes |
|---|---|---|
| `2xx` | `delivered` | |
| FCM code `UNREGISTERED` (usually 404) | `unregistered` | the token is dead |
| 404, 400, 403 or any other `4xx` without `UNREGISTERED` | `invalid` | bad token, bad payload or wrong project configuration; says nothing certain about the token |
| 401 with `THIRD_PARTY_AUTH_ERROR` | `invalid` | APNs or web push credentials in the Firebase project |
| 401 otherwise | refresh the access token once, retry; then `failed` | |
| 429 | retried, then `failed` | quota |
| any `5xx` | retried, then `failed` | |
| timeout or network error | retried, then `failed` | `error` is `timeout` or `network error` |
| access token request fails during a batch | `failed` | `error` is `access token unavailable` or `access token refresh failed` |
| unexpected exception while sending | `failed` | `error` is `unexpected error while sending` |

`error` carries the FCM code and message (or `HTTP <status>`), cut to 300 characters, with the device token, the access
token and any `Bearer` value replaced by `[redacted]`.

### Retries

- Backoff for `5xx`, timeouts and network errors: 1 s, 2 s, 4 s and so on (doubling per attempt) with jitter of
  -20% to +20%. At most `maxAttempts` attempts per target.
- After a `429`, or after any retryable answer that carries `Retry-After`, the whole sender pauses: every target that
  has not been sent yet waits for the pause to end before its next request, because the FCM quota is per project, not
  per token. `Retry-After` is read as seconds or as an HTTP date. A `429` without `Retry-After` pauses for at least 60
  seconds.
- A delay longer than 300 s is not waited for: the target gets `failed` at once, and so does every target that meets a
  pause longer than that.
- When the last attempt of a target fails, the target gets `failed` (the pause it caused still applies to others).
- If the access token request fails in the middle of a batch, the remaining targets of that batch get `failed` at once.

Retries and the pause live in memory. A restart drops them: nothing is queued or persisted, and a target that ended
`failed` is not sent again by the framework.

## 5. What the application does with each outcome

- `delivered`: nothing.
- `unregistered`: delete the token. This is the only outcome that justifies deleting it.
- `invalid`: never delete the token on this outcome. A payload bug or a wrong project would otherwise wipe every
  token. Log it, fix the cause, and let a token that is really bad become `unregistered` later.
- `failed`: the delivery did not happen for a transient reason. Keep the token and decide whether to try again later;
  the sender will not.

The application also owns tokens: registering, replacing on refresh, removing on logout, and avoiding sending to the
same device twice.

## 6. Limits

- No topics, device groups or APNs sender; `PushSender` is the seam for adding one.
- No queue and no persistence of failed sends.
- No storage of device tokens.
