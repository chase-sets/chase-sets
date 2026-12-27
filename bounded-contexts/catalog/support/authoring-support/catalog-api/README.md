# Catalog API

The 21 routes operators author Dimensions and Fields with, under `/api/catalog`, for the
[native platform API](../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `catalog`. Both write the same
streams, so requests may be split between them.

| Route | Handler |
| --- | --- |
| `GET` and `POST /dimensions` | `dimensions.rs` |
| `GET` and `PUT /dimensions/{id}` | `dimensions.rs` |
| `POST /dimensions/{id}/activate`, `/deprecate` and `/archive` | `dimensions.rs` |
| `POST /dimensions/{id}/options` | `dimensions.rs` |
| `PUT /dimensions/{id}/options/order` | `dimensions.rs` |
| `PUT /dimensions/{id}/options/{optionId}` | `dimensions.rs` |
| `POST /dimensions/{id}/options/{optionId}/deprecate` and `/reactivate` | `dimensions.rs` |
| `GET` and `POST /fields` | `fields.rs` |
| `GET` and `PUT /fields/{id}` | `fields.rs` |
| `POST /fields/{id}/activate`, `/deprecate` and `/archive` | `fields.rs` |
| `POST /dimensions/bulk-lifecycle/preview`, `POST /fields/bulk-lifecycle/preview` | `bulk.rs` |

The host relays everything else under `/api/catalog`. That includes
`POST /dimensions/bulk-lifecycle/confirm` and the same for Fields, which queue a job for the workers.

A read needs `catalog.view`. A change needs `catalog.manage`, and so does a preview, which changes
nothing.

A change reads the whole stream of its record, decides on what the record is then, and appends one
event at the version it read (`command.rs`). It answers with the record as the change left it. The
read model follows later, when the workers have applied the event.

## Database access

The host reads `DATABASE_URL_CATALOG`, besides what every context needs. Its login needs:

1. `SELECT` on `catalog_dimensions`, `catalog_dimension_options`, `catalog_fields`,
   `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.
2. `SELECT, INSERT, UPDATE` on `event_store_streams`.
3. `SELECT, INSERT` on `event_store_events`, and `USAGE` on `event_store_events_global_position_seq`.

## What it refuses and what it keeps

1. What a rule of the Catalog does not allow is 400 `validation_failed`, with the reason. The path is
   looked at before the body. A record nobody created is 404 to a read and 400 to a change.
2. In a body, `key`, `code` and `valueType` are text, `numericValue` is a number or null, and
   `behavior` says true or false for `filterable`, `searchable` and `sortable`. No text holds a NUL.
   Anything else is 400.
3. When someone else changed the record first, the change is 409 `conflict` and nothing is written.
4. A name needs an English text. A language is written as a BCP 47 tag, in ASCII letters. One that
   is none is refused, unless its text is blank: then it is left out like any blank text.
5. A list has 1 to 500 rows, 50 unless asked, and starts at row 10,000 at most. A number out of
   range is held within it. 0, an endless number and what is no number are as if nobody had asked.
6. A database that fails, a row that cannot be read and a stream whose events do not follow each
   other are 500. An append whose outcome is unknown is 500 too.
7. A read that names the writes it must see waits for every projection in `routes.rs`. When it waited
   in vain, the 503 names those that are behind, in the order the workers run them.

## Proof

`deployables/platform-api/__tests__/native-catalog-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer, then every row and event. It is run like the
one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof), on a
cluster of its own.
