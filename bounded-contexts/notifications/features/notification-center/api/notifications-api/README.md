# Notifications API

The six notification center and preference routes under `/api/notifications`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `notifications`. Both use the same
tables, so requests may be split between them.

| Route                            | Handler          |
| -------------------------------- | ---------------- |
| `GET /center`                    | `feed.rs`        |
| `GET /center/unread-count`       | `feed.rs`        |
| `POST /center/{deliveryId}/read` | `feed.rs`        |
| `POST /center/read-all`          | `feed.rs`        |
| `GET /preferences`               | `preferences.rs` |
| `POST /preferences/{key}`        | `preferences.rs` |

Each needs a session with `accounts.view`, and reads and changes only what belongs to the session's
account. The two routes under `/api/notifications/provider`, which email and messaging providers
call, are a mount of their own ("Webhooks" below).

A read waits for the outbox projection of every source the caller's receipt names. A write waits for
nothing and appends no events: it changes rows, and the same request again changes nothing more.

## Database access

The host reads `DATABASE_URL_NOTIFICATIONS`, besides what every context needs, and for the waits the databases of
Pricing, Ordering, Fulfillment, Inventory, Settlement, Marketplace, Customer Feedback and Payments, where it needs
`SELECT` on `event_store_events` and `USAGE` on `event_store_events_global_position_seq`. In its own its login needs:

1. `SELECT, UPDATE` on `web_notifications`.
2. `SELECT, INSERT, UPDATE` on `notification_preferences`.
3. `SELECT` on `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

## What it refuses and what it keeps

1. A limit is held between 1 and 100, and an offset is at least 0. A limit or an offset that is not a
   number is 400 `invalid_query`, and so is an offset of 2^63 or more.
2. The first time a notification is read is the one that stays. An id the account does not have
   changes nothing, and the answer is the account's feed as it is.
3. A setting there is not is 400 before the body is read, whatever the body says.
4. A body turns a setting on or off with `enabled`, which has to be `true` or `false`. Any other body
   is 400 and changes nothing. That includes one that is no JSON, and JSON with a number, a text or a
   depth the host cannot hold.
5. A body over 1 MiB is 413. That one and a body that never arrives in full change nothing.
6. A database that fails and a row that cannot be read are 500.

## Webhooks

`src/webhooks` answers what providers tell us of an email or a message we sent. It is the mount
`notification-webhooks`. No environment names it in `PLATFORM_API_NATIVE_CONTEXTS`, so the TypeScript API goes on
answering both.

| Route                                                       | Who calls it                   |
| ----------------------------------------------------------- | ------------------------------ |
| `POST /api/notifications/provider/email/webhooks`            | Amazon SES, through Amazon SNS |
| `POST /api/notifications/provider/mobile-messaging/webhooks` | Twilio                         |

1. **Nobody signs in.** A request counts with its provider's signature and is refused without it.
2. **Amazon SNS** sends for one topic, `SES_EVENT_TOPIC_ARN`. A request of another topic is refused before anything is
   asked for because of it, and the log tells of that at most once an hour. While no topic is set, every one is taken,
   and the log names each once when its signature was right. SNS signs with a key whose certificate it names. The address
   has to be `https://sns.<region>.amazonaws.com/SimpleNotificationService-<hex>.pem`, or the same below `.cn`, written
   just so, and the file one certificate and nothing else. The host asks for a certificate at most four at a time, for at
   most 5 seconds and 64 KiB, follows no redirect, and keeps the last four keys that signed something for a day. When
   SNS asks whether it may send, the host confirms it at the address in the signed request.
   An email's event was when the delivery, bounce or complaint says, else when its mail was sent, else now. A time in
   another form than ISO 8601 with a zone, or on a day there is not, is passed over.
3. **Twilio** signs the address it called and the form. The address is the one the caller used: `Host`, or with
   `CHASE_SETS_TRUST_FORWARDED_HEADERS=true` the first `X-Forwarded-Host` and `X-Forwarded-Proto`. An address with
   `"`, `<` or `>` as they are, which no address may hold, is 400 before any route sees it.
4. **An event is kept once**, by the provider's id of it. Told again it is `duplicate`. Events of other kinds are
   `ignored`, and so is every message where Twilio is not our provider.
5. **400 or 500.** What the request says wrongly is 400 `validation_failed`, and telling it again changes nothing. The
   answer does not say what was wrong; the log does, at `debug`. An event that cannot be stored, and a certificate or
   a confirmation SNS does not give, are 500, or 503 when the host is busy, so that the provider tells it again. So is
   an event with half a character, a number no double holds or a depth the host cannot read; SNS's own part of the
   request with one of these is 400. A body over 512 KiB is 413.

| Setting                              | What it holds                                                             |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `MOBILE_MESSAGING_PROVIDER`          | `twilio`, or `noop` as when it is not set                                 |
| `TWILIO_AUTH_TOKEN`                  | What Twilio signs with, a secret. Needed with `twilio`                    |
| `TWILIO_WEBHOOK_SIGNATURE_REQUIRED`  | Only `true`. The host does not start with `false`                         |
| `CHASE_SETS_TRUST_FORWARDED_HEADERS` | As for the TypeScript API, so that both work out the same signed address  |
| `SES_EVENT_TOPIC_ARN`                | The full ARN of the topic of our email events. The host does not start with anything else in it |
| `SNS_STAND_IN_ORIGIN`                | For tests: a plain HTTP origin on this machine, asked in place of SNS. The host does not start with it where `DEPLOYMENT_ENVIRONMENT` is `production`, `staging` or `preview` |

The email route needs no setting. In the database of Notifications the login needs `SELECT, INSERT` on
`notification_email_provider_events` and `notification_mobile_message_provider_events`. The pod has to reach
`https://sns.<region>.amazonaws.com`.

`deployables/platform-api/__tests__/native-notification-webhooks-parity.test.ts` compares both hosts with a stand-in
for SNS and keys made for each run. It calls no provider.

## Proof

`deployables/platform-api/__tests__/native-notifications-parity.test.ts` sends the same requests to
the TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer, then every notification and preference. It is
run like the one for [Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
