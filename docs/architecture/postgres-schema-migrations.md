# Postgres Schema Migrations

## Purpose

Bounded-context database bootstrap must be safe when multiple API, worker, or bootstrap instances start at the same time. The bootstrap path now uses a lightweight schema migration ledger and a Postgres advisory lock so every context database can apply one-time DDL/backfill work deterministically.

## Runtime Model

`bootstrapContextDatabase` waits for the database, opens one session, takes a session-level advisory lock, creates `bounded_context_schema_migrations` if needed, applies the additive boot schema, and then applies pending ledgered migrations.

The advisory lock is database-local. Different context databases can bootstrap independently, while two processes booting the same context database serialize schema changes.

The migration ledger table records:

- `migration_id`: stable, unique migration id.
- `description`: operator-readable intent.
- `applied_at`: database timestamp when the migration completed.

Ledgered migrations are idempotent by id. If a migration fails before its ledger row is inserted, the next bootstrap retries it. Migration statements must therefore be replay-safe or guard themselves with `IF EXISTS`, `IF NOT EXISTS`, or idempotent predicates.

A `CREATE INDEX CONCURRENTLY` that is interrupted, for example by `lock_timeout`, leaves an invalid index that queries ignore and that `IF NOT EXISTS` accepts as done. The runner therefore drops an invalid index of the same name before a pending concurrent build, unless a session is still building an index on that table, and records the migration only when the index is valid. A bootstrap ends by logging a warning for every other invalid index in the schema. It does not rebuild those: rebuilding a large index could outlast the bootstrap Job. Run `REINDEX INDEX CONCURRENTLY` on it, or drop it when its name ends in `_ccnew` or `_ccold`.

When a statement hits `lock_timeout`, the bootstrap logs up to five sessions that hold table locks in that database, oldest transaction first: their state, how long the transaction has been open, their locks and their statement up to its first quoted value.

`20261230_end_abandoned_statements` sets `client_connection_check_interval` to five seconds for the context's own role in its own database. PostgreSQL otherwise runs a statement to its end after the process that sent it is gone, so a stopped worker could hold table locks for minutes and fail the next bootstrap. It applies to sessions that start later. A server that refuses the setting works as before and writes a warning to its own log, not to the bootstrap's, and the migration still counts as done; `pg_db_role_setting` shows whether the setting is in place. To undo it, `RESET` the setting in a new migration.

## Event-Store Migrations

The event-store context/category backfill no longer runs as always-on boot SQL. It is a ledgered migration:

- backfill `stream_context_name` and `stream_category` for old rows;
- enforce `NOT NULL` after the backfill.

Large `event_store_events` indexes also moved out of boot schema SQL. They run as `CREATE INDEX CONCURRENTLY IF NOT EXISTS` in a ledgered migration, outside an explicit transaction block. This avoids holding write-blocking index locks on the append-only event table during ordinary fleet boot.

The `ALTER SEQUENCE` and `ALTER TABLE` statements that add columns to databases from earlier releases run once, in `20261228_event_store_table_upgrades`. The boot SQL is one query and so one transaction, and even an `ALTER TABLE` that changes nothing locks its table until that transaction ends. Do not add `ALTER TABLE` on an event or subscription table to the boot SQL.

`20261228_event_store_redundant_indexes` drops three indexes on `event_store_events` that repeat another one: `event_store_events_stream_idx` (the stream version constraint), `event_store_events_global_idx` (the primary key) and `event_store_events_type_idx` (`event_store_events_type_global_idx`). A rollback to an earlier release does not recreate them, because its index migration is already recorded, and its queries use the remaining indexes. Payments is the exception: earlier releases run its event indexes from the boot SQL, so a rollback builds the three again there and blocks Payments appends while it does. A later release does not drop them a second time.

`20270101_event_store_unneeded_indexes` drops four more that no read needs: `event_store_events_tenant_global_idx`, `event_store_events_tenant_type_global_idx`, `event_store_events_context_category_type_global_idx` and `event_store_events_context_category_global_idx`. Projections read by event type or stream prefix in position order, and `event_store_events_type_global_idx`, `event_store_events_stream_prefix_global_idx` and the primary key serve those reads. Releases before this one run beside it and after a rollback without them: their queries use the same three, and their index migration is already recorded, so they do not build the four again. Payments is the exception here too: a release from before `20261228_event_store_redundant_indexes` builds its event indexes from the boot SQL.

Context-owned read-model indexes can stay in additive boot schema SQL unless production evidence shows they need the same concurrent-index treatment.

The write-hot `event_store_streams` and `event_projection_checkpoints` tables use fillfactor 90 through the ledgered `20260710_event_store_write_hot_fillfactor` migration. The migration leads with a five-second `lock_timeout` because changing a table storage parameter requires an `ACCESS EXCLUSIVE` lock. It changes storage policy for future writes only: deployment deliberately does not run `VACUUM FULL` or `pg_repack`, avoiding a table rewrite and its additional lock, disk, and operational risk. Normal updates will gradually realize the reserved page space. If production evidence requires rollback, apply a new ledgered migration with the same lock timeout and `ALTER TABLE ... RESET (fillfactor)` for both tables; existing pages still are not rewritten automatically.

## Control-Plane Migrations

The platform control database records its one-time changes in the same `bounded_context_schema_migrations` ledger. `bootstrapPlatformControlPlane` applies its additive boot SQL, then each `platformControlPlaneSchemaMigrations` entry as one simple-protocol query: an advisory transaction lock, the ledger check, the statements and the ledger row commit together or not at all, so concurrent fleet boots apply each migration once.

`20261020_evidence_window_journal_principal_write_refusal` installs a statement-level trigger that refuses `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE` on `evidence_window` for any login named like the staging evidence window's run-named journal principal. That principal holds a column `UPDATE` grant only because `FOR SHARE` requires one; the trigger keeps the grant non-effective. Runtime access is unchanged. Rolling back means dropping the trigger and function and deleting the ledger row; do so only after every journal principal is revoked.

`20270102_drop_projection_checkpoint_waiters` drops `platform_projection_checkpoint_waiters` with a five-second `lock_timeout`. Nothing has read or written the table since the two releases that removed its statements from the TypeScript and the native hosts, and the boot SQL no longer creates it. A process of a release before this one that starts afterwards, during the rollout or after a rollback, creates the table again from its own boot SQL, empty, and runs as before without using it. The ledger row stays, so a later release does not drop it a second time: such a leftover is harmless, and `DROP TABLE IF EXISTS platform_projection_checkpoint_waiters` removes it.

## Adding A Migration

Add a migration only for cross-cutting or shared runtime schema work. Bounded-context-owned table changes should usually remain with that context's schema unless the change is a one-time data backfill, a large-table concurrent index, or another operation that must not run every boot.

When adding a migration:

1. Choose a stable id in `YYYYMMDD_short_description` form.
2. Keep statements idempotent and restartable.
3. Use `CREATE INDEX CONCURRENTLY IF NOT EXISTS` for large-table indexes.
4. Do not wrap concurrent index creation in an explicit transaction.
5. Add or update tests that prove the migration is recorded once and does not stay in boot-time schema SQL.
6. Document any rollback or restore expectation in the owning architecture/runbook doc.

## Lock Discipline For Required Columns

Migrations run from the bootstrap job while the previous API fleet is still serving reads, so every statement competes with live ACCESS SHARE locks. Two rules follow (enforced by the structure gate, rule R99):

**Adding a new required column: use one statement.** Since PostgreSQL 11, `ADD COLUMN ... NOT NULL DEFAULT <expression>` with a non-volatile default is a metadata-only "fast default": the default is evaluated once, stored in the catalog, and applied lazily on read. There is no table rewrite and no validation scan; the ACCESS EXCLUSIVE lock is held only for the catalog update, so the statement slips through the lock queue even under live traffic. Constant defaults (`0`, `'[]'::jsonb`, `FALSE`) and stable expressions (`now()`, `CURRENT_TIMESTAMP`) qualify. Volatile defaults (`gen_random_uuid()`, `random()`, `clock_timestamp()`) do NOT qualify — they rewrite the whole table under ACCESS EXCLUSIVE and stay forbidden.

**Do not split the add into nullable-add + backfill + `SET NOT NULL`.** That pattern was pre-11 advice and its final step is the dangerous one: `ALTER COLUMN ... SET NOT NULL` holds ACCESS EXCLUSIVE across a full-table validation scan. Under rolling-deploy reads the statement repeatedly hits `lock_timeout`, the schema-bootstrap retry loop classifies that as retryable, and the deploy livelocks silently until the quiesce kills the bootstrap job — this took down staging deploys in #4638. A `lock_timeout` guard does not make this safe; it is what makes the failure silent.

**Tightening an existing column** (when the column already exists and must become required): use the scan-free pattern in one migration — `ADD CONSTRAINT ... CHECK (column IS NOT NULL) NOT VALID` (brief lock, no scan), `VALIDATE CONSTRAINT` (SHARE UPDATE EXCLUSIVE only, does not block reads or writes), then `ALTER COLUMN ... SET NOT NULL` behind `lock_timeout`. On PostgreSQL 12+ the final step proves NOT NULL from the validated constraint and skips the scan, so only the brief catalog lock remains.

Do not edit generated `infrastructure/event-core-postgres/schema.ts` by hand; it is synced from `schema.sql`. Runtime migration behavior belongs in `infrastructure/bounded-context-runtime/schema.ts`.
