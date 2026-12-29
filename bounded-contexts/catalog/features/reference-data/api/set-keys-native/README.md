# Set keys

Which set or expansion holds a key, for whoever creates such a record natively. A port of
[`set-keys.ts`](../set-keys.ts) and of the lease in
[`proposal-bulk-creation.ts`](../../../provider-scope-discovery/api/proposal-bulk-creation.ts).
Nothing here is a job or a route, and nothing here opens a session: a caller implements `Reads` on
its own.

- `search_address` is the page address Discovery makes from a key.
- `holders` names every other set or expansion with the same address, also one that the read models
  do not show, with the game it belongs to. It reads the events after the position that the worker's
  projection has applied, and all of them while rows can be missing, as during a rebuild. Before that
  it waits for every append in progress, so that it also sees a record written without the lease, as by
  a seed or by a release before the lease.
- `domain` is the game of one record.
- `claimed` and `held` are for operators and agents: whether a command gives a record a new key, and
  what they read if another record holds it. `BUSY` is what they read after waiting too long.
- `hold`, or `TAKE`, `CONFIRM` and `RELEASE`, is the lease that every creation of a set or an
  expansion takes, natively or not. That a key is free holds only while the caller has it.

The operators' routes are in [the Catalog API](../../../../support/authoring-support/catalog-api/README.md).

## Using it

1. In one transaction: `hold`, then `holders`, then the append. The lease ends with the transaction,
   also if its worker dies. Take it before the transaction locks a stream.
2. Over several transactions: `TAKE`, `holders` in one of its own, `CONFIRM` just before the append,
   `RELEASE` after it. A lease that is not confirmed ends after 30 seconds.

`hold` returns false at once while someone else has the lease. How long to wait is for the caller: the
incumbent waits 5 seconds for an operator and 30 for a promotion.

`holders` needs an open READ COMMITTED transaction. It lets go of the lock that appends share before
it reads, so the transaction never holds up the appends of others. While it waits for one, those that
start later wait too, as for every reader of the event store. The caller's `lock_timeout` ends the wait.

## Differences from the TypeScript

1. `holders` reads the projected and the unprojected records in one statement, and waits for appends
   once before it. The TypeScript reads the unprojected ones first, page by page, waits before each
   page, and reads again if the read model lost rows meanwhile.
2. A database error is the caller's own.

## Grants

`SELECT` on `catalog_reference_records`, `catalog_scope_records`, `event_store_events`,
`event_subscription_checkpoints`, `event_projection_recovery_markers`,
`event_projection_group_generations` and `event_projection_blocked_streams`, and `SELECT`, `INSERT`,
`UPDATE` and `DELETE` on `catalog_sync_fanout_leases`.
