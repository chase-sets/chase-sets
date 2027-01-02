# Scope Sync Batch runner

Sees to the scopes of a Scope Sync Batch natively, as `processNextScopeSyncBatch` does: it starts each one, which asks for its imports, and ends it once they have ended. It also sees to the requests for the operator's browser extension. It asks no provider itself. The worker's host has it, off by default and only within the lane that does the imports.

## What a pass does

The lane `job:catalog.source-observation-integration-jobs.lane-1` has one before each job it claims. Only the parity fixture also runs it as a job of its own, `catalog.scope-sync-batches`. A request for the extension has its turn first (see below). Then:

1. It takes the oldest queued scope whose batch may go on: each of its providers has room under the batch's concurrency, and none has failed as often as the batch allows. A scope that ended because an import was refused for want of credits counts for no failure: its provider was not asked. The rows a pass reads are at most 100, oldest batch first.
2. Without one, it takes the running scope nobody has seen to for the longest time. A scope is seen to once in two minutes at most.
3. It goes on with the next scope while the batch it last saw to allows more in a turn. It begins none after 3 seconds, so that the lane comes to its jobs. A scope that is left to somebody else takes nothing of the turn, so a batch of such scopes keeps no other batch waiting.

Each scope is one transaction, so a worker that dies leaves the scope as it was. It takes the lock on what is paid for (below), then the batch, and then the scope. Whoever confirms, cancels or resumes a batch, or tries a set again, takes them in the same order, and so comes before the turn or after it.

### Starting a scope

1. The scope is planned again with the profiles and accepted mappings of now (`sync-scope-planner-native`). A plan that is blocked or selects nothing fails the scope with the reason. Addresses and what may be a secret are left out of it.
2. A sync run of the same operator, scope and units that has not ended is joined.
3. A unit whose last import completed and still answers for its scope and profile content is skipped. Free providers are asked again while the scope holds a Merge Candidate with conflicts. Set names and the cards of a set are always asked for.
4. For each other unit an import that asks for the same is joined if it is queued, or running under a live claim. Else a new one is queued, with its event and the wake that import lanes hear. A unit that a rollout setting stops, or whose profile cannot import, is refused, and the others go on.
5. The run is stored with its batch and how each unit was linked, and `catalog_scope_sync_state` with how each stands. A run that skipped every unit ends the scope at once.

A batch that imports again skips only what was imported since the operator chose that. Two starts of one such choice take turns under the lease `catalog-fanout:<key>`, and so do two of one scope that asks the extension. A scope whose lease somebody else has is left for two minutes.

### What is paid for

Each request to Scrydex costs a credit. Two limits are checked before an import of it is queued, from Catalog's own rows. The lock that count acquisition and every change of a batch take too (`catalog-count:<account>`) keeps other starts and counts out meanwhile. An import that would pass one is refused in words for the operator, as one that a setting stops, and the scope's other imports go on. One that is under way is joined without a check, because it costs nothing more. A run asks for an import of a set from Scrydex once. One that goes on with what another worker left, and finds that import ended, fails with "This run already asked Scrydex for the set. Retry the set." An import that was not selected for the set when the operator confirmed the batch is refused too, because other batches are kept off only what was confirmed.

1. **The batch's limit** is the one its operator confirmed (`creditedProviderRequestLimits.scrydex`); without one nothing may be asked. Every import that runs of the batch's scopes asked for since the batch was made counts, whatever became of it, so a scope that is tried again pays again.
2. **The month's limit** is 50,000 credits or the account's allowance, whichever is less. What was used comes from the last complete usage read, however old it is. To that come, since 30 minutes before it: counts, what captures sent, open allocations of quotes, the whole limit of every other batch that is open or changed since, and each import of Scrydex that had not ended by then. After the end of the period it counts from there on. What refreshing the provider's sets and an operator's option queries asked is known only from the next usage read.

An import costs the largest of what it was planned with, what the operator confirmed and what it reported, for each of its attempts. What it reported is the number of different pages, so a page that was asked for twice counts once.

Two things take attempts off an import's count, and what those asked is known only from the next usage read: a worker that stops and hands the import back, and a turn of an import of several sets that finished one. A new one costs the larger of the current count and the confirmed one. What is not known refuses it: its cost, the cost of an earlier import, or the month's usage. An import that no plan had a number for, such as one made by hand, is known once it has completed and each of its sets says what it asked. One that failed, or does not say it, refuses every paid import until a usage read made at least 30 minutes after it ended.

### Asking the operator's extension

The `tcgplayer` units are requests that the operator's browser extension fetches and answers through the Catalog API. The extension reads the marketplace in the operator's own browser; this job only writes rows and never contacts the marketplace.

1. A product line asks for its set names. A set asks for its sealed products, or for its cards where the game's own source does not know the marketplace's products. A set takes part only if its accepted mapping names exactly one set of those the extension listed last (`catalog_provider_scope_observations`).
2. The scope's record has to be active, and of the kind and game that the scope says; a set and an expansion are one kind. Otherwise the scope fails with "Set-name discovery requires an active Catalog scope."
3. A run of such a scope belongs to one start of it: its batch, record and attempt. A start that a dead worker left without imports is gone on with.
4. A request of the same operator for the same, under the same profile version, is joined while it waits for its answer. Else a job and a row of `catalog_set_name_requests` are written. The run is linked to it either way, and has one for each unit of a set that it asks for.

One request is open at a time. A pass closes the open one if it has expired, with "extension-unavailable" for its job and the scopes that wait for it, and what the extension had sent of it is not kept. Without an open one it opens the oldest that waits, for 15 minutes. `CATALOG_INTEGRATION_WORKER_MODE=disabled` stops both. The API does the same when an extension asks for work (`postgres::current`, which the native API calls), and an advisory lock keeps the two apart.

### Ending a scope

The run is read with its imports in one statement (`sync-run-status-native`). One still under way leaves the scope as it is. One that ended ends the scope, `completed` or `failed` with the reason, and the batch takes its status from all its scopes. If nothing went wrong but that imports were refused for want of credits, the reason is the refusal of the first (`import_credits` in `sync-run-status-native`).

A run that is gone, or that belongs to another account or user, fails its scope: "Scope Sync Run was not found while reconciling the batch unit." One whose record cannot be read fails it with "Scope Sync Run could not be read."

### What is left alone

A scope is left for two minutes, without an attempt counted, while somebody else has the lease of its start. The next one has its turn.

When the database refuses a scope's turn, the pass changes nothing of it but a claim of two minutes, so that others have their turn. It ends and names the scope in `failed`. A scope that somebody else has changed since stays as it is. One that has not started counts an attempt, and fails on the fifth with "Scope Sync Run could not be advanced." An operator's retry or resume does not set the count back, so a scope that failed that way fails again with the next such error.

A request for the extension that the database refuses to close or open is named in `failed` too, and the scopes have their turn.

## Settings

It reads the rollout settings of imports that the incumbent reads (`promotion::rollout::IMPORT_SETTINGS`), and `CATALOG_INTEGRATION_WORKER_MODE`. It refuses to start where `CATALOG_PROVIDER_SEND_WINDOW_ENABLED` says that a provider send window may be armed, because an import that it asks for belongs to none. `DEPLOYMENT_ENVIRONMENT`, or else `NODE_ENV`, says whose account the counts and the usage of Scrydex belong to.

## Differences

1. The parts of a start commit together. The incumbent stores the run, each import and each state on its own.
2. A scope waits two minutes for a lease that somebody else has, and not up to five seconds and then for its claim to end.
3. A database error is not the end of a scope that has not started before its fifth attempt.
4. A request for the extension has its turn at the start of each pass. A pass may close one and open the next.
5. A request that expires writes no log line. Its job has the reason (`extensionFailure`).
6. A stored scope that says nothing of its game or record fails in words for the operator, such as "Catalog sync scope productDomain is required."
7. The lock on what is paid for and the batch are held for the whole turn. The incumbent takes them for each import that it stores, so a batch can be cancelled between two imports of one start. Here it is cancelled before the start or after it.
8. A run's stored plan does not say what is left of Scrydex's credits: `usageCheckState` is "unknown", and both diagnostics are null. Nothing refuses, warns or splits a run on the stored value:
   - An operator's batch preview and its confirmation, which are blocked unless the credits were checked, make a plan of their own (`createScopeSyncBatchPlanner`). So does the daily import preview (`daily-import-preview.ts`).
   - The admin overview reads the retained usage, and the import outcomes' own evidence (`jobUsageSummary`).
   - The guard of count acquisition reads the retained usage under its lock (`../../read-model/count-store.ts`). It closes 15 minutes after the last read, and a start here is no read.
   - The completion report reads the evidence of import outcomes (`queryProviderUsage`, `evaluateCreditedUsage`). There an "unknown" would be an unknown fact, so a native import of Scrydex has to say what it knows.

## Switching over

Batches go from one runtime to the other whole: native and TypeScript workers do not see to them at the same time. Both do them, and the extension's requests, at the start of the import lane's turn, so they move with that lane. Each lane of imports does so, which is why the host takes the lane only from a worker that has no second one.

The lane asks nothing of Scrydex yet. A worker with a key for Scrydex (`SCRYDEX_API_KEY`) keeps the lane, and so the batches that ask for its imports.

A native lane that imports from Scrydex has to keep to what was planned, make sure before each request that the import was not cancelled and is still its own, say in each outcome what it asked, and leave a count of the requests of every turn on the import, also of one that it parks or hands back. The limits above count attempts, and would miss those turns.

## Grants

- SELECT and UPDATE on `catalog_scope_sync_batches` and `catalog_scope_sync_batch_units`
- SELECT, INSERT and UPDATE on `catalog_source_observation_integration_durable_jobs` and `catalog_scope_sync_state`
- SELECT and INSERT on `catalog_source_observation_integration_job_events`, `catalog_set_name_request_run_links` and `catalog_sealed_request_run_links`
- SELECT, INSERT and UPDATE on `catalog_set_name_requests`; SELECT and UPDATE on `catalog_sealed_request_parts`
- SELECT, INSERT, UPDATE and DELETE on `catalog_sync_fanout_leases`
- SELECT on `catalog_scope_sync_count_history`, `catalog_scope_sync_count_usage_authority`, `catalog_scope_sync_count_capture_history` and `catalog_provider_option_query_cache`
- SELECT on `catalog_provider_integration_profile_versions`, `catalog_provider_scope_mappings`, `catalog_provider_scope_observations`, `catalog_scope_records` and `catalog_merge_candidates`

## Evidence

`scope-sync-batch-native-runner-parity.db.test.ts` is opt-in. It needs a marked database on this machine and the example's binary (`CATALOG_SCOPE_SYNC_BATCH_RUNNER_URL`, `_MARKER`, `_BINARY`, `_PG_MAJOR`), and asks no provider. It gives both runtimes the same rows and compares every row, event and wake they leave.

- Starts: first imports, skipped units and each reason not to skip one, joined runs and imports, importing again, refusals, rollout stops, room and failures of providers, claimed scopes, a dead worker's scope.
- Requests: set names, sealed products beside imports, and cards; joined, opened and expired ones; each way a mapping does not name one set; a dead worker's run in each state; records that are not active.
- Ends: runs of every end, several scopes in a turn, ended batches, and a batch whose two scopes are ended by one runtime each.
- Scrydex: imports planned with a current count and without one, and a joined one; a dead worker's run that asked already; each limit by itself, what counts towards it, a new period, and what is not known; a batch that goes on after a refusal, and stops after a failure.
- Native only: a lease that somebody has, a batch whose scopes all have such a lease, a request that somebody else opens, a worker killed while it starts or ends a scope, a database that refuses once and five times, a batch cancelled while its scope starts, also one that is paid for.
