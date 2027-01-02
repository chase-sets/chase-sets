# Native schema bootstrap

Applies every database's schema without TypeScript. It is a library, and it follows [schema.ts](../schema.ts) and the
control plane's [control-plane.ts](../../platform-runtime/control-plane.ts) rule by rule. `src/incumbent_tests.rs`
notices when they change.

The TypeScript bootstrap, `deployables/platform-api/src/bootstrap.ts`, still runs everywhere but in
previews and staging. In production it lets this one [look](#looking-only). Where a setting asks for it, it lets this one
go [first](#going-first).

## The file

`pnpm --filter @chase-sets/app-platform-api run export-schema <file>` writes every database's schema as data: what
each bootstrap applies, then the migrations in order, a digest of each database and one of them all. The export fails,
and so does whatever builds with it, when a context or a migration that the modules declare is missing from the file,
is there twice or is empty. `Schema::read` works the digests out again and refuses a file that changed or lost a
database. The file has to come from the same commit as the program that reads it.

## What it does

1. It takes the advisory lock that the TypeScript bootstrap takes, in the database named for it, so the two take turns. When
   the session with the lock ends, the bootstrap stops.
2. It looks at every database before it changes one. When TypeScript has to do a migration in any of them, it names each
   and stops. Each is asked again at its turn, so an event that is stored in between is still noticed. The databases
   before that one are done by then.
3. The control plane comes first, then the contexts in the file's order, one after another with one session each.
4. Each time it applies the schema that may be repeated, then each migration that the ledger
   `bounded_context_schema_migrations` lacks, statement by statement, and then its ledger row.
5. A session that a killed bootstrap left at work in a database is waited for, as is a locked table. The TypeScript
   bootstrap waits for the same sessions, and holds the same lock while it works, so either may come after the other.
   Not in the control plane's database: TypeScript takes no lock there.
6. An index that a concurrent build left invalid is dropped and built again. A migration is recorded only when its index is
   valid.
7. A deadlock, a table that stays locked for 5 seconds and PgBouncer's `query_wait_timeout` are tried again for up to 300
   seconds, at the first look and again at the database's turn. The log names the sessions that hold table locks.
   The API and the worker still apply the control plane's schema, and the worker Settlement's, at their start without that
   lock. When both make the same thing at the same moment, that is tried again up to four times.
8. After a database's migrations it names the tables that they left unlogged, in a line of the log. Where
   `CHASE_SETS_LOG_PROJECTION_TABLES` is `true` it logs them first, with the same statement as the TypeScript bootstrap,
   which asks the same setting. It then begins with no further database 180 seconds after the start and ends this work
   after 540, also in the middle of a table. What is left is no failure, and the next bootstrap goes on with it. Where this
   one goes [first](#going-first) it logs no table and says nothing of them, because the TypeScript bootstrap does it
   right after.
   The [runbook](../../../docs/runbooks/projection-operations.md) says what readers notice.
9. When the whole schema is there, its digest is stored in `bounded_context_schema_versions`. The table keeps every digest
   the database ever had, so a process can wait for the one of its own file.

## Migrations that run TypeScript

A migration with a `dataStep` runs TypeScript, which this cannot. Beside it stands `emptyDatabaseStatements`: the SQL that
leaves an empty database as the step would, its rows included. The export fails without it. New data work belongs in SQL.

1. A database is empty when no table in it has a row. One with rows but without a ledger or an event, as an unfinished
   restore leaves it, is not. That is decided once, before anything is applied, and kept in the ledger as
   `begun_in_an_empty_database` until the schema is whole. A first bootstrap that was cut short therefore goes on as it began.
2. In any other database a missing migration of this kind is refused by name before any database is changed. The
   TypeScript bootstrap has to apply it. That includes a first bootstrap that TypeScript began and did not finish.
3. When an event is stored before the first bootstrap is done, the rest is refused as well. Each of these migrations first
   locks the event store against new events, waits for one that is being stored, and looks again before it changes
   anything. The lock ends with the migration's transaction.
4. Each context needs a database of its own, as in staging and production. In one that several share, the first context's
   rows in the ledger make it not empty for the next, which is then refused at its turn.

## Looking only

`look` says for every database which migrations it lacks, which of those need TypeScript there, and which rows of its
ledger the file does not have. It goes on after a database that cannot be read.

1. The server refuses every write of its sessions. It takes no advisory lock, and waits at most 5 seconds for a
   connection, and the server ends a statement after 5. All databases together have 20 seconds, so one whose server
   falls silent after the connection can use them up; the last line then says how many were asked.
2. `chase-sets-platform-api schema-look before|after <file>` runs it in the bootstrap Job where
   `CHASE_SETS_NATIVE_SCHEMA_LOOK` is `true`: once before the TypeScript bootstrap begins, once when it is done. The image
   has the file at `/usr/local/share/chase-sets/schema.json`, and the bootstrap first compares it with its own modules.
3. Problems are: a database that cannot be read, a migration that needs TypeScript, one that is missing after the
   bootstrap, and a file or program that is missing or of another release. None of them stops the bootstrap.
4. The Job is kept after its success until the next release, or for an hour. The deployment repeats the lines of the look
   from its log, with a warning when there is a problem or a look did not finish. Where it is switched off
   the bootstrap says so, and there is no warning.

## Going first

`chase-sets-platform-api schema-apply <file>` is the bootstrap as a command. Where `CHASE_SETS_NATIVE_SCHEMA_APPLY` is
`true`, the TypeScript bootstrap runs it between the first look and its own work.

1. It has 300 seconds in all, and 120 for another bootstrap's lock or for one database that others are in the way of.
2. The TypeScript bootstrap then goes over every database as before. It finds nothing to do, or does what is missing.
   A program that fails, hangs or is missing does not end the Job, and the log names the problem. But the time it took is
   gone from the Job's 780 seconds. A migration that needs more than 300 is cut off and begun again by TypeScript with
   what is left, so such a release needs the setting off.
3. At its end it names the migrations it applied, at most 20 for each database. The deployment repeats that line, cut at 500
   characters, and warns when there is a problem. Its other lines stay in the Job's log.
4. Taking the setting away is the whole way back.

## What is different from the TypeScript

1. Databases are done one after another, not several at once, so it needs two sessions at most.
2. The control plane's schema is applied while the lock is held, with the same limits and tries as a context's. Ending stale
   projection operations and recording that no worker runs are not schema, and are not done here.
3. A server that refuses the login is not asked again.
4. An error names the SQLSTATE and the server's message, without the message where it would quote a stored value.

## Tests

The unit tests need no database. `deployables/platform-api/__tests__/native-schema-bootstrap-parity.test.ts` runs both
bootstraps on databases of a disposable PostgreSQL and compares every object and every row they leave: from nothing, over
each other, after being stopped and killed at several places, at the same time, and with others in the way. It is skipped
unless the `PLATFORM_API_NATIVE_PARITY_*` variables name such a server and the example `schema_bootstrap_parity`.

With `PLATFORM_API_NATIVE_PARITY_OLDER` naming a directory where an older commit is checked out and installed, it also lets
that commit's own bootstrap make and seed the databases, and brings two copies of them to the present schema, one with each
bootstrap. A database that needs TypeScript on the way is brought forward by TypeScript alone. The seeds are those for a
developer's machine, so tables that no seed fills are compared empty, and a time is only compared as being there.