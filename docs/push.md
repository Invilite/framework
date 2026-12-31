# Push notifications

> **What this is:** the current state of the push senders: the `PushSender` interface, its Firebase Cloud Messaging and
> Apple Push Notification service implementations and the router between them. Each reports a result for every token.
> **Contains:** service account setup, `FcmServiceAccount.parse`, the types, `FcmPushSender` options, the result
> table, retries, what an application does with each outcome, `ApnsPushSender`, `PlatformPushSender` and the limits.
> **Living document:** describes the code as it stands; update it with the code. Keep it short.

The senders talk to Firebase Cloud Messaging (HTTP v1, global `fetch`) and to APNs (`node:http2`) directly, with
`node:crypto`; they add no runtime dependency. They do not store tokens and never remove one: the application owns its
tokens and acts on the results. Sections 1, 3 and 4 describe FCM, section 6 APNs.

- Sources: `src/services/Push/` (`PushTypes`, `PushSender`, `FcmServiceAccount`, `FcmPushSender`, `ApnsKey`,
  `ApnsConnection`, `ApnsPushSender`, `PlatformPushSender`)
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
export type AndroidPushPriority = 'high' | 'normal';
export type IosPushPriority = 10 | 5 | 1;
export type IosInterruptionLevel = 'passive' | 'active' | 'time-sensitive' | 'critical';

export interface PushTarget {
    token: string;
    platform: PushPlatform;
}

export interface PushMessage {
    title: string;
    body: string;
    data: Record<string, string>;
    android?: {channelId?: string; tag?: string; collapseKey?: string; priority?: AndroidPushPriority};
    ios?: {
        threadId?: string;
        collapseId?: string;
        sound?: string;
        badge?: number;
        expiration?: number;
        priority?: IosPushPriority;
        interruptionLevel?: IosInterruptionLevel;
    };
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
not empty) and `android` with `collapse_key`, `priority` and `notification.channel_id`/`tag` (only the parts that are
set). `android.priority` is set from `android.priority` as `HIGH` for `high` and `NORMAL` for `normal`. Without the
field it is left out and the FCM default applies; in practice such messages were delivered with normal priority, which
a dozing device holds back until it wakes. Targets with `platform: 'ios'` are sent the same way: FCM delivers to iOS
when the client registered through Firebase. Raw APNs tokens go through `ApnsPushSender` (section 6);
`PlatformPushSender` keeps them away from FCM.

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

## 6. APNs

`ApnsKey.parse(pem, keyId, teamId)` takes the content of the `.p8` file (an APNs key from the Apple Developer portal,
downloadable once), its 10-character key id and the team id. It throws an `Error` without key material when an
identifier is malformed or the key is not a P-256 key.

```ts
const key: ApnsKey = ApnsKey.parse(readFileSync('/etc/example/apns-key.p8', 'utf8'), 'ABCDE12345', 'TEAM123456');
const ios: ApnsPushSender = new ApnsPushSender({key, topic: 'com.example.app'});
const sender: PlatformPushSender = new PlatformPushSender({android: fcmSender, ios});
```

Options (`ApnsPushSenderOptions`):

| Option | Default | Meaning |
|---|---|---|
| `key` | required | the parsed `ApnsKey` |
| `topic` | required | the bundle id of the application |
| `environment` | `production` | `production` for App Store and TestFlight builds, `sandbox` for development builds; a token of the other environment ends `invalid` |
| `dataKey` | none | the top-level payload key that receives `data`; without it the entries of `data` stand next to `aps`. Some client libraries hand over only one key (Expo Notifications reads `body`) |
| `maxAttempts` | 3 | attempts per target, at least 1 |
| `concurrency` | 10 | requests in flight at one time, at least 1 |
| `timeoutMs` | 10000 | timeout of opening a connection and of every request |
| `logger` | none | an `AbstractLogger`; without it the sender is silent |

**Request.** `title` or `body` makes an `alert` push with priority 10; a message without both is a `background` push
with priority 5. `ios.priority` sets `apns-priority` for an alert push; without it an alert uses 10. A background push
and a badge-only push always use 5, because APNs rejects priority 10 for background pushes. `ios.interruptionLevel`
(`passive`, `active`, `time-sensitive` or `critical`) is sent as `aps.interruption-level` for an alert push and is not
added without an alert. `ios.sound` (`default` for the system sound; without it the push is silent), `ios.threadId`
(grouping) and `ios.collapseId` (a later push replaces the earlier one) are optional. `ios.badge` sets the number on
the app icon (0 removes it); a message without `title` and `body` that carries it is an `alert` push with priority 5
that only updates the number. `ios.expiration` is the time in Unix seconds until which APNs keeps the push for an
offline device; `0` makes it try once and keep nothing, which suits a badge update: APNs stores a single push per app,
so a stored update would push out an alert that still waits. APNs refuses a payload over 4096 bytes (`invalid`).

**Connection.** One HTTP/2 connection is opened on the first push and kept. It is replaced after `GOAWAY`, an error, a
`5xx` or a request timeout; requests already on it may finish. Requests over the stream limit of the server wait in the
sender, so their timeout starts when they are sent, and they move to the next connection when theirs is replaced. An idle connection does not keep the process alive. `close()` closes
it for good: later pushes end `failed`.

**Provider token.** An ES256 JWT reused for 50 minutes. `ExpiredProviderToken` replaces it once per target, but never a
token younger than 20 minutes, because APNs refuses more frequent updates.

| Answer | Outcome |
|---|---|
| 200 | `delivered` |
| 410 with `Unregistered` or `ExpiredToken` | `unregistered` |
| 403 `ExpiredProviderToken` | new provider token, one retry; then `failed` |
| 429 | `failed`, not retried |
| 5xx, `IdleTimeout`, connection error, timeout | retried with backoff (1 s, 2 s, ...), then `failed` |
| anything else, `BadDeviceToken` and `DeviceTokenNotForTopic` included, a token that is not hexadecimal, or a `collapseId` that is not 1-64 printable ASCII characters (both not sent) | `invalid` |

`error` is the APNs reason, `HTTP <status>`, `timeout`, `network error` `malformed device token` or `malformed collapse id`, never response text.

**`PlatformPushSender`** sends each target through the sender of its platform and returns the results in the order of
`targets`. A platform without a sender, or a sender that rejects, gives `failed` for its own targets only.
`supports(platform)` tells whether a sender is set.

## 7. Limits

- No topics or device groups.
- No queue and no persistence of failed sends.
- No storage of device tokens.
