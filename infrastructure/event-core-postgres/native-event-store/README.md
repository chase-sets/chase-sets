# Event store for native API commands

Loads a stream, and appends to it, or to several at once, at the version that was read. Rows, ids,
locks, refusals and commit wakes are those of [`event-store.ts`](../event-store.ts), so both runtimes
can write the same streams.

`Pool` holds verified connections to one context's database. Every statement is sent unnamed with
its parameter types, so a transaction pooler can sit in between.

What a caller has to know:

1. A lost connection is its own error and not a conflict, because the append may have happened. A
   caller may try again only if its command recognizes its own events.
2. A refusal carries the SQLSTATE and never the server's text, which can quote a value.
3. A gap in a stream's versions fails the read, as `readCompleteStream` does.
4. A session may be dropped in the middle of a statement. PostgreSQL works on that statement to its
   end, and until then the connection counts among the pool's, as a query does in the TypeScript
   pool. Nothing is cancelled and the pool sets no limit on a statement.
5. A server that is gone without closing its connections, as in a failover, is noticed after about a
   minute without an answer to TCP's own probes. Their slots are free then, and a statement in
   progress ends as `Lost`. A slow statement on a server that is up is not affected. Behind a pooler
   the probes reach the pooler only.

6. Inside a `room::Room` the rows of `query` count towards what all requests may hold at once. A read
   without room does not return from `query`: the room runs its handler again or gives it up. In a
   write the statement ends as `Lost`, and its connection is closed. The room also knows
   whether the write had sent anything that may be stored. A write of many steps, one at a
   time, may run each as a `room::step`, whose rows count until it ends. Outside a room, as in a
   worker, nothing counts.
7. An event whose payload or metadata is no object, is nested more than 127 levels deep or holds a
   number beyond a double is `Unstorable`, and nothing is sent. Native readers refuse a stored event like that.
   `event-store.ts` checks the size only: it stores any depth, and `JSON.stringify` writes a number beyond
   a double as null. Metadata that is null is stored as `{}` by both. A route without an answer of its own
   for it tells a plain failure. This holds for the appends of this crate; `Handler::append` of
   `native-projection-runner` checks the size.

`fold_stream` reads a history of any length for whoever only keeps what it amounts to. Its pages count for the
room only while they are read.

A host that calls `watch` is told of each page read and each append: its name, whether it was done and how long it
took. The native API counts them under the names `observeEventStoreOperation` has, with the operation as a label.

Not here, because no native API route needs it yet: a time of occurrence for one of several streams, owner
predicates, configuration grants, request terminals and snapshots.

## Several streams

`append_all` appends to several streams, to all of them or to none.

1. An append without events writes none, but its stream must have the version it expects, and keeps it
   until the commit.
2. A stream is named once.
3. The streams are locked in the order of their names, so two such appends take turns instead of
   deadlocking. Events, positions and notices follow the order the appends are given in.
4. On a session with an open transaction, `append` and `append_all` are part of it. Its caller
   commits, or rolls back after an error.

## A time that a payload says too

`append_at` is `append` of events that happened at a time their caller names. A payload that says when it
happened says the same time as its event then, where a reader compares the two. `recorded_at` and the
stream's head keep the time of the append.

## A receipt beside what it proves

A command that stores a receipt, which names the events stored with it, needs two more things.

1. `append_identified` is `append_all` with event ids its caller made with `create_id`. An id that is
   stored already is a conflict. `event-store.ts` answers with the stored event when all of it is
   the same and the stream has the expected version. An id given twice in one append is refused
   before anything is sent; `event-store.ts` stores one event where the two are the same.
2. `read_to_head` reads a history with each event's tenant and times, and refuses one that is not as
   long as the stream's head says. When another writer commits between the two statements, it reads
   the history once more, where `fences.ts` refuses it. `read_recorded` reads the same without looking
   at the head, for who only wants to know when something was stored.

Inside an append, and while events are read, `event-store.ts` calls a lock that was not granted in
time and a statement that was cut off a conflict, as it does another writer's version. `StoreError`
does the same. Everywhere else a statement's own SQLSTATE is in its `DbError`, so a caller can tell a
lock it waited for from a version that moved.

## Commit wakes

`Pool::waking` names the context that owns the database. What its sessions append is then announced
on `platform_event_store_commits`, in the envelope that
[Event-Store Wake Notifications](../../../docs/architecture/event-store-wake-notifications.md)
describes. A pool that names no context announces nothing.

1. An append with a transaction of its own is announced after the commit, and stands whatever becomes
   of the notice.
2. In a caller's transaction the notice is one more statement. It leaves with the commit, and one the
   server refuses ends the transaction.
3. The notice names the context that owns the database, whatever the stream's name starts with. The
   relay takes no other.
4. A notice over 4 KiB is not sent. Either failure is logged, and costs only the time to the
   projections' next poll.

## Database access

What appending and reading needs: `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`, `SELECT`
and `INSERT` on `event_store_events`, and `USAGE` on `event_store_events_global_position_seq`.

## Proof

[`native-event-store-parity.test.ts`](../native-event-store-parity.test.ts) makes the same appends
with `event-store.ts` and with the example `event_store_parity`, on two copies of an empty database.
It compares the answers, the rows, the notices as they were sent and what was logged. Event ids and
times may differ, but each id has one counterpart. It also makes the same reads of the same histories. It is skipped without these:

1. `EVENT_STORE_NATIVE_PARITY_URL`: a new, disposable PostgreSQL 16 or 18 cluster, as
   `postgresql://event_store_native_parity:<64 hexadecimal digits>@127.0.0.1:<port>/event_store_native_parity`.
   The user is its superuser. The spec makes databases and a role in it and leaves them there.
2. `EVENT_STORE_NATIVE_PARITY_MARKER`: 64 hexadecimal digits. The database's comment is
   `event-store-native-parity:` and the same digits.
3. `EVENT_STORE_NATIVE_PARITY_PG_MAJOR`: `16` or `18`.
4. `EVENT_STORE_NATIVE_PARITY_BINARY`: the absolute path of the built example.
