# Inventory checkout hold expiry

The opt-in `native-postgres` feature runs one leased pass of
`inventory.checkout-hold-expiry`, on the shared runner's `postgres::steps`. It ends
every seller's checkout holds whose time is up, so the stock of a checkout nobody
came back to is for sale again.

This crate selects nothing. A worker hands the job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

A pass takes the lease `job:inventory.checkout-hold-expiry` and claims the job's row
in `platform_scheduled_runners`, as the worker's own runner does, so while both
workers know the job only one of them runs it in each interval of a minute.

It lists the lapsed checkout holds of `inventory_holds`, longest lapsed first and 500
at a time, and goes on past a full page. That list can be behind, so each hold's own
stream decides (`lapsed` in `src/lib.rs`): a hold that was released, consumed, ended,
turned into an order's or extended past now is left alone. Otherwise the pass appends
`inventory.hold.expired` at the version it read, under the tenant the hold was placed
in, for the seller's account and by `usr_identity_system`. All holds of a pass are
ended at the time the pass began, which is the worker's own clock. It begins no hold and no page after 20 seconds, and
the rest are still listed a minute later.

The append first closes the owner keys of the item's stock. If a repricing request
has reserved that stock, the transaction rolls back, the request is settled with what
Marketplace has of it, and the append is made once more. When Marketplace does not say
how the request ended, the hold stays until a later pass.

When an append fails, the hold is looked at once more, since a buyer or another
checkout may have reached it first. If there is nothing left to end, that is no
failure. Any other hold that could not be ended is named in the pass's result with one
of these codes, and the pass goes on and is complete:

- `event-unknown`: its history has an event of a type Inventory does not know.
- `history-unreadable`: its history has a gap or an event that cannot be read.
- `time-unreadable`: its expiry is not written as Inventory writes it.
- `owner-unreadable`: its history does not name the hold or the seller.
- `stock-owner-unknown`: the item it holds, or that item's seller, cannot be found.
- `stock-change-pending`: a repricing request still has the stock.
- `not-stored`: the database did not take the event.

## Differences from the incumbent

- Reading a hold and appending to it are one transaction.
- After any failure the hold is looked at again. The incumbent looks only after a
  concurrency conflict or a refusal of its own.
- A failure has a code in place of the incumbent's words or the error's name.
- A pass that loses the database or its lease ends there. The incumbent goes on with
  the page it has.

## Grants

- Inventory: SELECT on `inventory_holds`; SELECT and INSERT on `event_store_events`;
  USAGE on `event_store_events_global_position_seq`; SELECT, INSERT and UPDATE on
  `event_store_streams` and `event_owner_stream_invalidations`; SELECT and UPDATE on
  `event_owner_stream_reservations`.
- Marketplace, for how a repricing request that reserved the stock ended: SELECT on
  `event_configuration_store_identity`; SELECT and UPDATE on
  `event_request_terminals`.
- Control plane: SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the
  lease grants every group needs.

## Evidence

`checkout-hold-expiry-native-runner-parity.db.test.ts` runs the example binary and the
worker's own job on separate schemas of one disposable database, and compares the
stored events, the owner keys, the reservations and the requests. It covers holds the
list is behind on, two tenants, holds that cannot be ended, reserved stock, more than
one page, a pass that runs out of time, a hold that moves while it is being ended, a
lost lease, a second worker and a stopped process. `src/tests/text.rs` pins the
incumbent's text.
