# Customer Feedback API

What the staff who look after what customers said read, the files they take away, and the two changes they make to
a case, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `customer-feedback`. Both read and write
the same tables and events, so requests may be split between them.
`PLATFORM_API_NATIVE_EXCEPT` hands single routes back, such as
`POST /api/customer-feedback/cases/{caseId}/reopen`.

| Route | Needs | Handler |
| --- | --- | --- |
| `GET /api/customer-feedback` | `platform-feedback.view` | `dashboard.rs`, with `analytics.rs` and `queue.rs` |
| `GET /api/customer-feedback/attention` | any of `support.platform.view`, `support.platform.manage`, `support.notify` and `customer-feedback.privacy.export-sensitive-feedback` | `attention.rs` |
| `GET /api/customer-feedback/export` | `customer-feedback.privacy.export-sensitive-feedback` | `exports.rs`, with `queue.rs` |
| `GET /api/customer-feedback/export/{exportId}` | `customer-feedback.privacy.export-sensitive-feedback` | `exports.rs` |
| `GET /api/customer-feedback/attention/export` | `customer-feedback.privacy.export-sensitive-feedback` | `exports.rs`, with `attention.rs` |
| `POST /api/customer-feedback/cases/{caseId}/follow-up` | `support.notify` or `support.platform.manage` | `cases.rs` |
| `POST /api/customer-feedback/cases/{caseId}/reopen` | `support.platform.manage` | `cases.rs` |

All are for the cases and customers of every account. None tells what a customer wrote.

## What the host relays

Everything under `/privacy`: what one customer wrote, the audit, redactions, holds, their release and runs of
the retention. A test says when they belong here.

A test reads the TypeScript routes and fails when one is neither served nor in this list.

## How a file is made

1. Both exports are `GET`s that store something: who asked for the file, when, by which filters and why, and the
   file itself. The `reason` is a code of 3 to 64 small letters, digits and hyphens that begins with a letter.
   Capitals and spaces around it are passed over. Without one the answer is 400 `export_reason_code_required`, and
   nothing is stored.
2. The invitations are those the dashboard's filters leave, without its cursor, limit and `asOf`. They are read
   100 at a time, so one that changes meanwhile is told as it was on its page. The cases are all that someone has
   to look at, whatever the query says.
3. The answer is 201 with the id and where the file is. Only who asked for it can fetch it, until
   `artifactExpiresAt`. That is 24 hours later unless the policy `customer-feedback.retention-schedule` in force
   says otherwise. A policy that cannot be read is 500, and nothing is stored. The first time a file is fetched is
   stored too.
4. The file and the note of it are stored in one statement. If that fails, or the invitations or cases cannot be
   read, a note without a file is stored before the caller is told. An export that ends as in 7 leaves no note.
5. A cell that begins with `=`, `+`, `-` or `@` gets an apostrophe before it, so that a spreadsheet shows it as it is.
6. An export that needs more memory than one answer may have is left to the TypeScript, as any read is. Nothing is
   stored before. By an estimate of 4 KB for a row that is at about 6,000 invitations.
7. If a caller leaves before the answer, or the host's limit for a read runs out, the export ends where it is. The
   TypeScript goes on and stores it.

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

For the files it needs besides:

1. `SELECT` on `platform_policy_documents`.
2. `SELECT`, `INSERT` and `UPDATE` on `customer_feedback_csat_export_audits`, and `SELECT` and `INSERT` on
   `customer_feedback_csat_export_artifacts`.

For the changes it needs besides:

1. `SELECT` and `INSERT` on `event_store_events`, and `SELECT`, `INSERT` and `UPDATE` on
   `event_store_streams`.
2. `USAGE` on the sequence `event_store_events_global_position_seq`.

## What it refuses and what it keeps

1. A page has 1 to 100 invitations, 50 unless asked, and 1 to 500 cases, 100 unless asked. A limit out of
   range is held within it. One that is no whole number is 400 `invalid_query`, where the TypeScript
   answers 500. So is a rating from 1 to 5 that is no whole number.
   An export by such a rating is noted as one that failed, by both.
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
9. Without a caller, `GET /api/customer-feedback`, `/export` and `/export/{exportId}` are 401 with the TypeScript's
   text as `application/json`. The TypeScript sends it as `text/plain`.
10. A policy counts from the moment it is stored. The TypeScript may use the one before for a second longer, and
    as long as it cannot read a newer one, where the answer here is 500.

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
