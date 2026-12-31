# Commercial Terms API

Ten reads of the fees sellers and buyers pay, for the staff who set them, and one anyone may read. Beside them
the eight changes staff make to those fees, and what a sale would cost. They are for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `commercial-terms`. Both read the
same tables and write the same events, so requests may be split between them.
`PLATFORM_API_NATIVE_EXCEPT` hands single routes back, such as
`POST /api/commercial-terms/schedules`.

| Route | Handler |
| --- | --- |
| `GET /api/commercial-terms/home` | `home.rs` |
| `GET /api/commercial-terms/schedules` | `schedules.rs` |
| `GET /api/commercial-terms/schedules/{id}` | `schedules.rs` |
| `GET /api/commercial-terms/agreements` | `agreements.rs` |
| `GET /api/commercial-terms/agreements/account-options` | `agreements.rs` |
| `GET /api/commercial-terms/agreements/{id}` | `agreements.rs` |
| `GET /api/commercial-terms/checkout-processing-fee` | `fees.rs` |
| `GET /api/commercial-terms/checkout-processing-fee/{id}` | `fees.rs` |
| `GET /api/commercial-terms/authenticity-fee` | `fees.rs` |
| `GET /api/commercial-terms/authenticity-fee/{id}` | `fees.rs` |
| `GET /api/public/commercial-terms/marketplace-sales-fee-schedule` | `fees.rs` |
| `POST /api/commercial-terms/schedules` | `terms.rs` |
| `PUT /api/commercial-terms/schedules/{id}` | `terms.rs` |
| `POST /api/commercial-terms/agreements` | `terms.rs` |
| `PUT /api/commercial-terms/agreements/{id}` | `terms.rs` |
| `POST /api/commercial-terms/checkout-processing-fee` | `fee_changes.rs` |
| `PUT /api/commercial-terms/checkout-processing-fee/{id}` | `fee_changes.rs` |
| `POST /api/commercial-terms/authenticity-fee` | `fee_changes.rs` |
| `PUT /api/commercial-terms/authenticity-fee/{id}` | `fee_changes.rs` |
| `POST /api/commercial-terms/resolutions/preview` | `preview.rs` |

These are all the routes the context has. A test reads the TypeScript routes and fails when one is not here.

[`native-public-fee-windows`](../../../../support/runtime-support/native-public-fee-windows) reads the
stored text of a policy and holds what each was at launch.
[`native-policy-documents`](../../../../../../infrastructure/platform-policy/native-policy-documents) stores a
policy document that is made or changed, for this context and any other.
[`native-listing-terms`](../../../resolutions/read-model/native-listing-terms) tells what a sale costs, for this
context and Marketplace.

## Who may do what

1. Every read but the public one needs `commercial-terms.view`, and so does asking what a sale would cost. A
   change needs `commercial-terms.manage`, and one to an agreement `commercial-terms.agreements.manage`. Only
   staff have any of them.
2. `GET /agreements` tells those of the caller's own account. One agreement, the home and the accounts
   to choose from are told whichever account they are of.
3. The public route tells the fee in force, its document and since when, and nothing else.
4. What a sale would cost is told for the caller's own account. A platform administrator who signed in may name
   another.

## How a fee is changed

1. A document is made with an id of its own, or changed whole: what the body leaves out is not kept from before.
   Only the account type of a schedule and the account of an agreement stay what they were.
2. No two documents in force may be of one policy at one time. Of a schedule or an agreement that is asked of the
   table and of a history that all documents of its policy share. That history gains an event together with the
   document's own, in one transaction, so two changes at once cannot both miss each other. When another writer
   was first, the change is decided again, five times at most.
3. For the checkout fee and the authenticity fee the table is asked, and one is put in force, or changed while it
   is, only while every other document of its policy is still as the table shows it and none was made since.
4. A schedule or an agreement from before policies were documents has events of its own kind. It is changed like
   any other, and its next event is of the new kind.
5. There is no key to send with a change. Whoever lost the answer looks at the list before sending it again. A
   second schedule or agreement in force at the same time is refused, and a change sent twice is stored twice
   with the same content.
6. Texts of times are stored as they were given.
7. The answer to a new schedule tells what `previewAmount` would cost the caller's account, or null where that
   cannot be told. By then the schedule is stored.
8. Every refusal is 400 `validation_failed` with its reason. A body that is no JSON is 500, as in the TypeScript.

## Database access

The host reads `DATABASE_URL_COMMERCIAL_TERMS`, besides what every context needs. Its login needs
`SELECT` on:

1. `platform_policy_documents`, `platform_policy_document_history` and
   `commercial_terms_account_pages`.
2. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

For the changes it needs besides:

1. `SELECT` and `INSERT` on `event_store_events`, and `SELECT`, `INSERT` and `UPDATE` on
   `event_store_streams`.
2. `USAGE` on the sequence `event_store_events_global_position_seq`.

## What it refuses and what it keeps

1. A page has 1 to 250 schedules or agreements, 50 unless asked. A limit or an offset out of range is
   held within it. One that is no whole number is 400 `invalid_query`, where the TypeScript route
   answers 500.
2. The home is told whole or not at all: 503 `commercial_terms_home_incomplete` with more than 250
   schedules or 250 agreements.
3. A policy without a document in force is told as it was at launch, with `fallback` for its source.
4. A policy is read again for every request. The TypeScript API keeps one for up to a second, and after a
   failed read tells the last one it kept, where this host answers 500. The end of a policy in force
   comes from the same statement as its value, where the TypeScript reads it afterwards.
5. A document in force that holds no such policy is 400 `validation_failed`, as in the TypeScript, and
   one whose values are of a kind it cannot even look at is 500.
6. A time stored as `infinity` or `-infinity` is 500. The TypeScript tells such a time as none, but for
   the home, which is 500 there too. So is a time before the year 100, which the TypeScript tells.
   Nothing writes either.
7. A document's revisions begin with the last one recorded. Those recorded at one moment follow the number
   of their id, the greatest first.
8. A read that names the writes it must see waits for the projections in `routes.rs`. The home, one
   schedule and one agreement wait for the policy documents alone. The accounts to choose from wait for
   the accounts and the policy documents, because `/agreements/:id` takes their path too. Every other read
   waits for all there are. The permission is checked first, where the TypeScript waits first.
9. The home does not log what it could not tell.

Of a change, and of what a sale would cost:

1. A time is a day, or a day with a time and a zone, as in `2026-07-01` or `2026-07-01T14:00:00Z`; without a
   zone it is in UTC. Any other is refused with `Effective from must be an ISO timestamp.` or its like. Most of
   the odd ones (a year of six digits, a part of a second after `24:00`) get other words from the TypeScript.
2. What a sale would cost is asked for any time PostgreSQL reads. One it does not read is refused with its own
   words for the kind of mistake. While an account founds something, that time and the stored times of its
   window must also be ones this host reads, from the year 1000 on. The TypeScript also takes what only
   JavaScript does, and earlier years.
3. A connection or a commit that was lost is 500, and so is an event in the history that nobody writes. The
   TypeScript answers 400.
4. A stored percentage that is no number is 500 where a sale is priced. It does not stop a change that replaces it.
5. A history of more than 10,000 events is 500.
6. The routes of a fee change documents of that fee only. Any other id is refused like one that does not exist.
7. What a sale would cost is not counted in the metrics of terms that were looked for.

## Proof

`deployables/platform-api/__tests__/native-commercial-terms-parity.test.ts` sends the same requests to
the TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own. `incumbent_parity.rs` in the crate that reads the policies compares each with
the TypeScript's own answer to the same stored texts.
