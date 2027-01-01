# Collections API

The fifteen Saved List routes under `/api/collections`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `collections`. Both write the
same streams and tables, so requests may be split between them.

| Route                                                | Handler               |
| ---------------------------------------------------- | --------------------- |
| `GET /saved-lists`, `GET /saved-lists/{listId}`      | `reads.rs`            |
| `GET /saved-lists/{listId}/valuation`                | `valuation.rs`        |
| `GET /account/lists/recent`                          | `reads.rs`            |
| `POST /account/list-additions`                       | `discovery.rs`        |
| `POST /guest/saved-list-intents`                     | `discovery.rs`        |
| `GET /account/saved-list-intents/{id}`               | `discovery.rs`        |
| `POST /account/saved-list-intents/{id}/claim`        | `discovery.rs`        |
| `GET` and `POST /account/list-operations`            | `recovery.rs`         |
| `POST /account/list-operations/anonymous`            | `recovery.rs`         |
| `GET /account/list-operations/{id}`                  | `recovery.rs`         |
| `POST /account/list-operations/{id}/confirm`         | `recovery.rs`         |
| `POST /account/list-operations/{id}/begin-send`      | `recovery.rs`         |
| `POST /account/list-operations/{id}/apply`           | `recovery.rs`         |

Only the guest's route is open. The others need a session with `accounts.view`.

A write appends to one list at the version it read (`commands.rs`, `list.rs`). A command leaves its
id in its events, so the same request again answers with what the first one did, at either host. A
claim and an operation keep their ids in a row before the list changes, so one that was cut off goes
on where it stopped.

## Database access

The host reads `DATABASE_URL_COLLECTIONS` and `DATABASE_URL_CATALOG`, besides what every context
needs, and `DATABASE_URL_PRICING`, where it needs `SELECT` on `event_store_events` and `USAGE` on
`event_store_events_global_position_seq` for the waits. In Collections its login needs:

1. `SELECT` on `collections_catalog_dimension_options`, `collections_catalog_dimensions`,
   `collections_catalog_items`, `collections_saved_list_lines`,
   `collections_saved_list_market_estimates`, `collections_saved_list_picker`,
   `collections_saved_list_summaries`, `collections_saved_list_valuation_lines`,
   `collections_saved_list_valuation_lists`, `event_projection_blocked_streams`,
   `event_projection_poison_events`, `event_projection_recovery_markers` and
   `event_subscription_checkpoints`.
2. `SELECT, UPDATE` on `collections_anonymous_owner_activation`. It locks the row and never changes it.
3. `SELECT, INSERT, UPDATE` on `collections_anonymous_saved_list_intents` and `event_store_streams`.
4. `SELECT, INSERT, UPDATE, DELETE` on `collections_saved_list_operations`.
5. `SELECT, INSERT` on `event_store_events`, and `USAGE` on
   `event_store_events_global_position_seq`.

In the Catalog it needs what
[product selection](../../../../../catalog/support/request-support/product-selection/README.md) reads.

## What it refuses and what it keeps

1. A body over 1 MiB is 413. Half a surrogate pair makes a body malformed, and a text that holds NUL,
   which PostgreSQL cannot keep, is 400.
2. The list, line and command ids in a body are whole ids of their kind, as the hosts write them.
   Anything else is 400. An operation kept with an older command id is still read.
3. A new line brings an id of its own: 409 if its list has a line with that id, and 400 if another
   list has one.
4. A cursor is read only if one of the hosts could have written it. The one of a list's lines names the
   version the list had: if it has changed since, its next page is 409 `list_changed`, and a reader
   starts again from the first.
5. A database that fails and a row that cannot be read are 500, never a refusal. An append whose
   outcome is unknown is 500 too, and the same request again finds out.
6. A refused guest's request writes nothing. The Catalog is asked once for each request.
7. A guest who keeps a Product again changes the waiting row in one statement, so the last writer
   wins. If the row is being claimed by then, the guest gets a new one. The limit of 20 is checked by
   the statement that inserts.
8. The recovery operations go by the database's clock.
9. Guests' requests are counted by the address they come from, whichever guest id they name: the first
   in `x-forwarded-for`, else `cf-connecting-ip`, else `x-real-ip`. All of them share a second
   limit, which a request over the first one does not use up. Each process counts for itself, and the
   rate limit policy may change both limits.

## Proof

`deployables/platform-api/__tests__/native-collections-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer, then every row and event. Ids, hashes and
times made during the run may differ, but each has one counterpart. It also ends the host in the
middle of a claim, leaves before an answer, switches hosts between two steps and sends many requests
at once. It is skipped without these:

1. `PLATFORM_API_NATIVE_PARITY_URL`: a new, disposable PostgreSQL 16 or 18 cluster, as
   `postgresql://platform_api_native_parity:<64 hexadecimal digits>@127.0.0.1:<port>/platform_api_native_parity`.
   The user is its superuser. The spec makes databases and a role in it and leaves them there.
2. `PLATFORM_API_NATIVE_PARITY_MARKER`: 64 hexadecimal digits. The database's comment is
   `platform-api-native-parity:` and the same digits.
3. `PLATFORM_API_NATIVE_PARITY_PG_MAJOR`: `16` or `18`.
4. `PLATFORM_API_NATIVE_PARITY_BINARY`: the absolute path of the built `chase-sets-platform-api`.

With `PLATFORM_API_NATIVE_PARITY_HANDLED_EVENTS=true` both hosts wait for handled events alone. A read
that the spec expects to wait may then be answered at once by both, or by the TypeScript API alone
where the native host has no address of the source.
