# Event Core (MVP)

This module provides a function-first event core for DDD + CQRS + event sourcing.

## Boundaries

- `domain.ts`: aggregate rehydration and decision contracts.
- `storage.ts`: persisted event contracts and command/audit/trace context.
- `transport.ts`: event shape for bus/transmission consumers.
- `codec.ts`: mapping between domain events and persisted records.
- `event-store.ts`: storage abstraction.
- `projector.ts`: read-model projection loop.
- Postgres adapter implementation lives in `infrastructure/event-core-postgres/`.

## Domain Event Rule

`DomainEvent` intentionally contains only:

- `type`
- `data`

All metadata (audit, trace, tenant, timing, version, global position) is stored in storage/transport contracts.

## Global Position

`globalPosition` is intentionally modeled as a canonical base-10 decimal string in the core contract.

This avoids precision loss because JavaScript `number` cannot safely represent unbounded Postgres `bigint` values.

Use these helpers from `storage.ts`:

- `ZERO_GLOBAL_POSITION`
- `parseGlobalPosition(...)`
- `globalPositionFromBigInt(...)`
- `compareGlobalPosition(...)`

Example:

```ts
import {
  ZERO_GLOBAL_POSITION,
  parseGlobalPosition,
  compareGlobalPosition,
} from "@chase-sets/event-core";
```

## Aggregate Snapshots

`AggregateRepositoryConfig.snapshots` (`aggregate-repository.ts`, wired up in
`aggregate-repository-internal.ts`) is an opt-in load-time cache for
aggregates whose streams accumulate enough events that full replay on every
command becomes the bottleneck (the marketplace listing aggregate, whose
reprice-heavy streams motivated this, is the first adopter). Adoption is
per-repository config, never global -- an aggregate that never sets
`snapshots` behaves exactly as it did before this feature existed.

Invariants, by design:

- **A snapshot is a pure cache, never a source of truth.** The event stream
  stays canonical. A snapshot store must always be safe to truncate or
  rebuild from events with zero data loss; `load()` transparently falls back
  to full replay whenever a snapshot is missing, unreadable, or fails a
  schema-version check -- it never throws for any of those cases.
- **Schema-versioned.** `snapshots.schemaVersion` must be bumped whenever
  `evolve`'s fold shape changes in a way that would make an old snapshot's
  stored state incompatible. A stored snapshot whose `schemaVersion` does not
  match is treated exactly like a missing snapshot.
- **Write-behind, never in the critical path.** `createCommandHandler`
  (`command-handler-internal.ts`) calls `repository.scheduleSnapshot(...)`
  only after a command's append has already committed, and never awaits it.
  A snapshot write failure is caught, reported to
  `snapshots.onSnapshotWriteFailed` if provided, and otherwise swallowed --
  it can never fail the command that triggered it.
- **Never on the caller's transaction.** A command that a projection handler
  runs has only appended inside that handler's transaction. The Postgres store
  then saves after its COMMIT on a connection of its own
  (`PgTransactionalPool.runAfterCommit`), so a refused save cannot abort the
  handler's work, and a rolled-back command leaves no snapshot. Several
  commands on one stream in one transaction save once, with the newest state.
  A client passed as `db` directly has no such hook: do not give the store one.
- **The interval counts from the loaded snapshot.** A snapshot is scheduled
  when the post-command version is at least `snapshots.everyNEvents` past the
  one `load()` folded from, whoever appended the events in between. An interval
  that another writer completed, or whose save failed, is saved by the next
  command. A snapshot of another schema version counts as none, so the next
  command replaces it. `load()` already read the version, so the write path has
  no extra round trip. A repository runs one save per stream at a time, also
  after a handler's COMMIT. A save that comes due meanwhile is skipped, and the
  interval counts from the one that lands.
- **Only from the events right after the load.** A snapshot is saved only when
  the append stored at least one event and those events are exactly the next
  ones after the loaded version. Otherwise the command's state is not the
  stream's state: an append that replayed a stored event folded it twice, and
  one that passed its own `expectedVersion` (`"any"`, for example) can have
  missed another writer's events. Nothing is saved then, and the next command
  tries again.
- **Commit-position/expected-version semantics are unchanged.** `append()`
  itself is untouched by this feature; snapshots only affect where `load()`
  starts folding from.

Postgres adapter: `infrastructure/event-core-postgres/aggregate-snapshot-store.ts`
(`createPostgresAggregateSnapshotStore`), backed by the
`event_store_aggregate_snapshots` table (one row per stream, replaced in
place, foreign-keyed to `event_store_streams` with `ON DELETE CASCADE`).

## Postgres Setup

Apply `infrastructure/event-core-postgres/schema.sql` before using Postgres adapters.

## Acknowledged Configuration Epochs

Class-C owner configuration uses an acknowledged epoch closure protocol. A
fully-qualified key is `OPEN(e)` at one source store incarnation. The business
writer records `CLOSING(e, topology)` in its own transaction using
`beginClosureInTransaction`. New grants stop on that key, but existing grants
can still commit until the consumer receives `CLOSED-THROUGH(e)`.

`driveClosure` writes each consumer's canonical guard journal under its local
EXCLUSIVE transaction lock, then records the durable receipt in the source
journal. `installClosureInTransaction` permits the owner's business change
only after all receipts; its `APPLIED(e)` record opens `e+1` in that same
transaction. Lost replies and unavailable stores remain pending or blocked;
restart the driver against the same journal. Elapsed time releases nothing.

A Postgres store with `configurationEpochKey` refuses an event on an owner stream
unless its transaction holds that key's EXCLUSIVE lock, which the closing writer
takes first. A context that builds every store this way needs no list of its
writers. The store checks the lock, not the installed record, and it does not see
direct SQL, a schema migration's data step or the native event store.

Grant capture checks registered consumer identity under the source SHARED
guard. Terminal `appendToStreams` takes ordered consumer-local SHARED key
locks, then sorted stream locks, then the global append lock. It reads only
consumer-local histories and the consumer database clock after locking and
holds the locks through COMMIT. An absent history admits only the named
creation epoch and consumer incarnation; partial histories refuse. Canonical
journal anchors and linked records detect missing, changed and corrupt history.
Terminal validation uses one consumer-local SQL read per key for isolation,
lock ownership, store identity, canonical history and clock, with at most 32 keys.

Registration and retirement refuse while CLOSING. Registration at a later
epoch initializes the new consumer closed-through; retirement fences all old
grants before removing membership. Every participation query uses a bounded
timeout. No-grant callers retain their existing behavior. Single-stream and
independent append APIs refuse class-C grants; they cannot silently bypass the
atomic adapter. The in-memory critical section validates synchronously without
await between version pre-check, snapshot, append and restore.

## Owner-Stream Reservations

Owner-stream reservations are owner-local promises, distinct from an
Owner-Stream Seal (the canonical owner-state version). A reservation captures
the consumer request identity, seal version and store incarnation, target and
full-command fingerprint. New reservations stop behind a durable invalidation
intent. The consumer-local Request Terminal is the only commit fence: its
guarded CAS is OPEN -> COMMITTED or OPEN -> ABORTED, and a reservation releases
only from that original terminal. Unknown outcomes remain open and blocking;
elapsed time, TTL, cache misses and lost replies never release a reservation.
The live manifest is bounded to 8 purposes, 32 resources per operation and 128
live grants per resource. Inbound evidence is recorded before conflict
settlement and reports PENDING or BLOCKED rather than being discarded.

Capture each reservation inside the owner's transaction, then prepare the
consumer terminal with the complete immutable manifest. Preparation checks
the captured reservations; the atomic append checks only that local record.
Only `appendToStreams` can commit. Failed preparation can create an original
ABORTED terminal through the abort port; a preparation deadline invokes that
same CAS, never owner-side expiry. The recovery driver requests abort outside
owner locks, reconciles exact original terminals, then generation-fences the
writer's effective change and APPLIED status in one owner transaction.

Marketplace installs a first-insert witness for recovery of enrolled Pricing
decisions. The witness and every terminal insert (including raw SQL) share
the request-key lock. An actual ordinary insert permanently records SEEN,
even if it is later deleted. Only an expired, exact VIRGIN witness can be
claimed. A claim excludes ordinary first inserts until Pricing acknowledges
it durably. Publication inserts the exact original ABORTED terminal and
seals the witness atomically; it cannot be reissued after deletion. Owner
drain still requires that original terminal and the complete owner-local
reservation inputs. Absence alone is not authority, and older decisions are
not enrolled retroactively.

The PostgreSQL adapter's `applyInvalidation` and `applyInboundEvidence` ports
write through the supplied owner transaction. Inbound payloads are durably
recorded as PENDING before settlement. A pending resource refuses new grants;
inbound settlement reports BLOCKED for unknown terminals. Settlement resumes from canonical records,
applies the evidence and marks APPLIED atomically, and is repeatable without
applying twice. The memory adapter uses synchronous equivalents and the
existing EventStore snapshot/append/restore section, with no intervening await.

## Import Surface

Core contracts and composition helpers:

```ts
import { createAggregateCommandHandler, createProjector } from "@chase-sets/event-core";
```

Postgres adapters:

```ts
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
} from "@chase-sets/event-core-postgres";
```
