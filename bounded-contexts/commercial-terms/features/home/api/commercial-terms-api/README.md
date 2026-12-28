# Commercial Terms API

Ten reads of the fees sellers and buyers pay, for the staff who set them, and one anyone may read, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `commercial-terms`. Both read the
same tables, so requests may be split between them. Nothing here writes.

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

These are all the reads the context has. The host relays the writes: `POST` and `PUT` of schedules,
agreements and the two policies, and `POST /resolutions/preview`.

[`native-public-fee-windows`](../../../../support/runtime-support/native-public-fee-windows) reads the
stored text of a policy and holds what each was at launch.

## Who may read what

1. Every route but the public one needs `commercial-terms.view`, which only staff have.
2. `GET /agreements` tells those of the caller's own account. One agreement, the home and the accounts
   to choose from are told whichever account they are of.
3. The public route tells the fee in force, its document and since when, and nothing else.

## Database access

The host reads `DATABASE_URL_COMMERCIAL_TERMS`, besides what every context needs. Its login needs
`SELECT` on:

1. `platform_policy_documents`, `platform_policy_document_history` and
   `commercial_terms_account_pages`.
2. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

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

## Proof

`deployables/platform-api/__tests__/native-commercial-terms-parity.test.ts` sends the same requests to
the TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own. `incumbent_parity.rs` in the crate that reads the policies compares each with
the TypeScript's own answer to the same stored texts.
