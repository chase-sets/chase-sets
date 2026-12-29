# Customer Feedback API

Two reads for the staff who look after what customers said, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `customer-feedback`. Both read the
same tables, so requests may be split between them. Nothing here writes.

| Route | Needs | Handler |
| --- | --- | --- |
| `GET /api/customer-feedback` | `platform-feedback.view` | `dashboard.rs`, with `analytics.rs` and `queue.rs` |
| `GET /api/customer-feedback/attention` | any of `support.platform.view`, `support.platform.manage`, `support.notify` and `customer-feedback.privacy.export-sensitive-feedback` | `attention.rs` |

Both tell of every account's customers. Neither tells what a customer wrote.

## What the host relays

1. `GET /export` and `GET /attention/export` store a file and who asked for it, and
   `GET /export/{exportId}` stores that it was fetched.
2. `GET /privacy/responses/{invitationId}` reads the events of one invitation and stores who read it.
   `GET /privacy/audit` tells of such reads, and stays with it.
3. Every `POST`: a follow-up of a case, a case opened again, redactions, holds and runs of the retention.

A test fails when the context has a `GET` that is neither served nor in this list.

## Database access

The host reads `DATABASE_URL_CUSTOMER_FEEDBACK`, besides what every context needs. Its login needs
`SELECT` on:

1. `customer_feedback_csat_invitations`, `customer_feedback_csat_analytics_facts`,
   `customer_feedback_feedback_cases`, `customer_feedback_case_attention`,
   `customer_feedback_attention_digest_runs` and `event_projection_checkpoints`.
2. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

## What it refuses and what it keeps

1. A page has 1 to 100 invitations, 50 unless asked, and 1 to 500 cases, 100 unless asked. A limit out of
   range is held within it. One that is no whole number is 400 `invalid_query`, where the TypeScript
   answers 500. So is a rating from 1 to 5 that is no whole number.
2. `from`, `to` and `asOf` are a day, a day and a time with or without seconds and an offset, or a time as
   PostgreSQL writes it. One without an offset is in UTC. Anything else is 400 `timestamp-invalid`. The
   TypeScript also takes what else JavaScript reads as a time, such as `2026`, `12/1/2026`, the 31st of
   November, a time with spaces around it and one before the year 1000. The admin pages send days.
3. A query is refused for its first fault, in the order of the TypeScript: the cursor, `from` and `to`,
   `asOf`, the range, the survey.
4. The figures count whole seconds, and a time is in a day or a window from its first moment to before its
   last. They are at most 31 days or weeks, and what is left is not told.
5. How far the figures have come is what `event_projection_checkpoints` says of
   `customer-feedback-csat-analytics-projection`. Without a row every metric is `incomplete`, and after 15
   minutes `stale`.
6. A case that is late counts as one to look at even when nobody was told of it yet.
7. A time stored as `infinity` or `-infinity` is 500 where a case tells it, as in the TypeScript. A time
   before the year 100 is 500 too, and so is one before the year 1000 that a deadline is counted from. The
   TypeScript tells both. The same holds for how far the figures have come. Among the figures, an infinite
   time counts as none, so an invitation presented at `infinity` and sent back is an anomaly here, and not
   in the TypeScript. Nothing writes any of these.
8. A read that names the writes it must see waits for every projection of the context. The permission is
   checked first, where the TypeScript waits first.
9. Without a caller, `GET /api/customer-feedback` is 401 with the TypeScript's text as `application/json`.
   The TypeScript sends it as `text/plain`.

## Proof

`deployables/platform-api/__tests__/native-customer-feedback-parity.test.ts` sends the same requests to
the TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
