# Customer Feedback API

Two reads for the staff who look after what customers said, and the two changes they make to a case, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `customer-feedback`. Both read the
same tables and write the same events, so requests may be split between them.
`PLATFORM_API_NATIVE_EXCEPT` hands single routes back, such as
`POST /api/customer-feedback/cases/{caseId}/reopen`.

| Route | Needs | Handler |
| --- | --- | --- |
| `GET /api/customer-feedback` | `platform-feedback.view` | `dashboard.rs`, with `analytics.rs` and `queue.rs` |
| `GET /api/customer-feedback/attention` | any of `support.platform.view`, `support.platform.manage`, `support.notify` and `customer-feedback.privacy.export-sensitive-feedback` | `attention.rs` |
| `POST /api/customer-feedback/cases/{caseId}/follow-up` | `support.notify` or `support.platform.manage` | `cases.rs` |
| `POST /api/customer-feedback/cases/{caseId}/reopen` | `support.platform.manage` | `cases.rs` |

All are for the cases and customers of every account. None tells what a customer wrote.

## What the host relays

1. `GET /export` and `GET /attention/export` store a file and who asked for it, and
   `GET /export/{exportId}` stores that it was fetched.
2. `GET /privacy/responses/{invitationId}` reads the events of one invitation and stores who read it.
   `GET /privacy/audit` tells of such reads, and stays with it.
3. The other `POST`s: redactions, holds, their release and runs of the retention.

A test reads the TypeScript routes and fails when one is neither served nor in this list.

## How a case is changed

1. The page of the case tells which history is its own. What the case is by now is read from that history,
   so a change does not wait for the page.
2. A follow-up is asked for once, of a case that someone took up. One that is closed, or was found to be a
   duplicate, spam or redacted, is refused. The customer must have agreed to exactly the `consentVersion` the caller names. It goes to
   the account that answered, by `web` unless `channel` says `email`, `sms` or `rcs`.
3. Only a closed case is opened again. A second event in the same transaction asks someone to look at it.
4. There is no key to send with a change. Whoever lost the answer may ask again: a change that was stored is
   refused the second time with 409 `invalid-transition`, and is never stored twice.
5. When another writer was first the answer is 409 `conflict`, and nothing was stored.
6. The answer tells the case as it is with the change. The page shows it once the workers applied it, and the
   answer names what to wait for.

## Database access

The host reads `DATABASE_URL_CUSTOMER_FEEDBACK`, besides what every context needs. Its login needs
`SELECT` on:

1. `customer_feedback_csat_invitations`, `customer_feedback_csat_analytics_facts`,
   `customer_feedback_feedback_cases`, `customer_feedback_case_attention`,
   `customer_feedback_attention_digest_runs` and `event_projection_checkpoints`.
2. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

For the changes it needs besides:

1. `SELECT` and `INSERT` on `event_store_events`, and `SELECT`, `INSERT` and `UPDATE` on
   `event_store_streams`.
2. `USAGE` on the sequence `event_store_events_global_position_seq`.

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

Of a change:

1. Who may change a case is asked first, then for a body that is JSON, then for an id that begins with `fbcase_`.
   Spaces around an id are passed over.
2. A `templateVersion` is a whole number from 1 to 2,147,483,647, and 1 unless it is given. Any other is 422
   `invalid-field`.
3. A body that is no JSON, or is `null`, is 500, as in the TypeScript. `reopen` does not look at its body.
4. A history that does not begin with the case being opened is 404 like a case nobody knows. One with an event
   nobody writes, or with more than 10,000 events, is 500.
5. Where the database limits how long a statement may wait and that limit runs out, a change is 409 `conflict`
   with the words of a change that came second. The TypeScript has other words for it. The parity test does not
   cover this, because neither host sets such a limit.

## Proof

`deployables/platform-api/__tests__/native-customer-feedback-parity.test.ts` sends the same requests to
the TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
