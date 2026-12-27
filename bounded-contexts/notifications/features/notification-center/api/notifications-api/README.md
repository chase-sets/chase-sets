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
call, are not here. The host relays them.

A read waits for the outbox projection of every source the caller's receipt names. A write waits for
nothing and appends no events: it changes rows, and the same request again changes nothing more.

## Database access

The host reads `DATABASE_URL_NOTIFICATIONS`, besides what every context needs. In it its login needs:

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

## Proof

`deployables/platform-api/__tests__/native-notifications-parity.test.ts` sends the same requests to
the TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer, then every notification and preference. It is
run like the one for [Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
