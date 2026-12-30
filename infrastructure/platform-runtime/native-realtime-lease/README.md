# Native Platform stream leases

This crate implements the existing Platform PostgreSQL stream lease protocol
and host-owned acquire, renewal, and release lifecycle. It does not open a
connection, create tables, or register routes. The caller supplies a control
pool whose transport preserves PostgreSQL's completion tag and ReadyForQuery
status. The lease rows are the count. The counters are a stored copy for
processes of the previous release: each admission stores the count in them
under row locks, and each release decrements them after it deletes its lease.
The SQL and its order match `../realtime-stream-limiter.ts`.

`BodyGrant::bind` attaches a cancellable source to the lease for a response.
The host supplies its poll method and the same monotonic clock as the keeper.
The bound body stops polling on revocation and drops the source and the grant
on EOF or transport close. The keeper still owns the database release.

The optional `tokio-host` feature supplies `StreamTasks` for host shutdown.
Close it before draining. It rejects new keepers and replays, cancels replay
reads, and lets keepers reconcile in-flight lease work. Keep the runtime
alive until drain returns; the host still sets the shutdown deadline and
bounds its database operations.

Run the focused Rust tests from this directory with `cargo test --locked --lib`.
Build the disposable fixture with
`cargo build --locked --example realtime_lease_db_parity`.
The example has no DB client. The opt-in
`../realtime-lease-parity.db.test.ts` drives it through a fixed statement and
parameter sequence against the existing dedicated loopback worker-parity
database. That test requires an absolute `REALTIME_LEASE_PARITY_BINARY` and
the worker parity database identity marker before it sets up a fresh schema.
The fixture does not establish production transport, permissions, or cutover
readiness.
