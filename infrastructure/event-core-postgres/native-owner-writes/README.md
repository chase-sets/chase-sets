# What a write owes to those who decided on what it changes

A decision in one context's database can rest on state in another's: a price that may be published as
long as a policy stands, a sale as long as the stock is there. This crate is what a native API command
does before it changes such state. It follows [`configuration-epoch.ts`](../configuration-epoch.ts),
[`owner-predicate-enrollment.ts`](../owner-predicate-enrollment.ts) and
[`owner-stream-reservation.ts`](../owner-stream-reservation.ts), and both runtimes can take turns on
the same key, also in the middle of a change.

Everything works on the `Pool` and `Session` of [`native-event-store`](../native-event-store/README.md),
so appending stays its caller's `append_all` in the same transaction.

## Closing a configuration

A configuration has an epoch, and a store may hold a grant for it. `Epochs` are the keys of one source,
with the way to each store that may hold grants.

1. `begin_closure` says in the transaction of the first half of a change that the key is closing.
2. `drive_closure` has every store record that it takes no grant of this epoch, in transactions of
   their own, and keeps the receipts. It can be called again after an answer was lost. A store that
   cannot be asked is no error: the closure is `Blocked` with a reason, and `is_permanent` says whether
   it stays so until somebody repairs the route, the store's identity or its history.
3. `install_closure` opens the next epoch, in the transaction of the second half. It is refused while a
   receipt is missing.

Several sources can take part in one transaction. `Creation` tells when a key was created that is older
than its journal, and `FromJournal` is for keys that never are.

`identity` says who the store of a database is, and names it the first time. It refuses a store of
another name. `resident` takes it, for an owner that may live in the database of another. `lock` takes the lock of a
key for a caller that writes something else under it first.

## Closing a predicate or a stock

A request in another database reserves a predicate or a stream, and is committed or aborted later. A
write closes the key first.

1. `OwnerWrite` is `withOwnerPredicateWrite`, in two halves so that its caller keeps the transaction:
   `begin`, the work with `Write::enroll` before what it changes, and `finish`. `Again` means that all
   of the work was rolled back, that the open requests were aborted, and that it is to be done once
   more. A second try that meets a reservation is a conflict.
2. `close`, `open` and `drive` are the parts of it, for Inventory's stock, which rolls back to a
   savepoint of its own.
3. `predicate` names one: `ownerPredicateKey`.

A reservation whose request cannot be read, or does not know it, stays open and in the way.

## What a caller has to know

1. Every step has 5 seconds, a connection as well. The limits hold for the caller's own statements in
   such a transaction too, but there it is the server that tells.
2. `Failure::TimedOut` settles nothing: the step may have been done. `is_transient` does not cover it.
   A `COMMIT` has a step of its own, `Step::Commit`: all of the transaction may be stored, also a moment later.
3. `Failure` is shown in the words of the TypeScript, without what a database said of itself.
4. Work that is handed to `finish` may be done twice, so it must have no effect outside its
   transaction.

## Where it differs

1. A lock or a statement the server cuts off is `TimedOut`. In the TypeScript it is that, or the
   server's own error when the server is faster than the client's timer. Both mean another try.
2. The reason of a closure names a database error without the server's text.
3. A journal record that is not in the form of its kind is refused as an unknown record. The TypeScript
   has a message for some of them.
4. The outcome of a request is read and, when it is open, aborted in one transaction under its lock.
   The TypeScript reads it first and locks it to abort it.

Not here, because no native command needs it: grants, registering and retiring stores, opening a key,
repairing a closure, reserving, opening and committing a request, evidence from outside, and the
settling inside a projection's transaction, which the native projection runner has.

## Database access

In the database of the change:

1. `SELECT` and `INSERT` on `event_configuration_store_identity` and
   `event_configuration_guard_history`.
2. `SELECT`, `INSERT` and `UPDATE` on `event_configuration_journal_heads` and
   `event_owner_stream_invalidations`.
3. `SELECT` and `UPDATE` on `event_owner_stream_reservations`.

In a database that decides on it: `SELECT` on `event_configuration_store_identity`, `SELECT` and
`INSERT` on `event_configuration_guard_history`, `SELECT`, `INSERT` and `UPDATE` on
`event_configuration_journal_heads`, and `SELECT` and `UPDATE` on `event_request_terminals`.

## Proof

[`native-owner-writes-parity.test.ts`](../native-owner-writes-parity.test.ts) does the same steps in
TypeScript, with the example `owner_writes_parity`, and with the two taking turns either way, each time
from the same state. It compares the answers and everything stored but the times, with the bytes and
the digests of the journals. It is skipped without these:

1. `OWNER_WRITES_NATIVE_PARITY_URL`: a new, disposable PostgreSQL 16 or 18 cluster, as
   `postgresql://owner_writes_native_parity:<64 hexadecimal digits>@127.0.0.1:<port>/owner_writes_native_parity`.
   The user is its superuser. The spec makes databases and a role in it and leaves them there.
2. `OWNER_WRITES_NATIVE_PARITY_MARKER`: 64 hexadecimal digits. The database's comment is
   `owner-writes-native-parity:` and the same digits.
3. `OWNER_WRITES_NATIVE_PARITY_PG_MAJOR`: `16` or `18`.
4. `OWNER_WRITES_NATIVE_PARITY_BINARY`: the absolute path of the built example.
