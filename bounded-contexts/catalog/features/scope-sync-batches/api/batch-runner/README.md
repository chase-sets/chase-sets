# Scope Sync Batch runner

Sees to the scopes of a Scope Sync Batch natively, as `processNextScopeSyncBatch` does. It is not finished: it ends scopes whose sync run was started, and starts none. No host runs it before it does both.

## What a pass does

It is a job of its own, `catalog.scope-sync-batches`, beside the lane that imports what a run asks for.

1. It takes the running scope nobody has seen to for the longest time, with its run. A scope is seen to once in two minutes at most.
2. It reads the run with its imports in one statement (`sync-run-status-native`). A run still under way leaves the scope as it is.
3. A run that ended ends the scope, `completed` or `failed` with the reason, and the batch takes its status from all its scopes. This is one transaction with the first step, so a worker that dies leaves the scope to the next.
4. It goes on with the next scope while the batch it last saw to allows more in a turn, for 10 seconds at most.

A run that is gone, or that belongs to another account or user, fails its scope: "Scope Sync Run was not found while reconciling the batch unit." One whose record cannot be read fails it with "Scope Sync Run could not be read."

A database error ends the pass and changes nothing. The next pass takes the same scope again.

## Switching over

Batches go from one runtime to the other whole: native and TypeScript workers do not see to them at the same time. TypeScript does them at the start of the import lane's turn, so the import lane moves with this job.

## Grants

SELECT and UPDATE on `catalog_scope_sync_batches` and `catalog_scope_sync_batch_units`, SELECT on `catalog_source_observation_integration_durable_jobs`.

## Evidence

`scope-sync-batch-native-runner-parity.db.test.ts` is opt-in. It needs a marked database on this machine and the example's binary (`CATALOG_SCOPE_SYNC_BATCH_RUNNER_URL`, `_MARKER`, `_BINARY`, `_PG_MAJOR`), and asks no provider. It gives both runtimes the same batches: runs of every end, several scopes in a turn, claimed scopes, ended batches. It also has each end one of a batch's two scopes, kills a worker while it ends a scope, and has the database refuse.
