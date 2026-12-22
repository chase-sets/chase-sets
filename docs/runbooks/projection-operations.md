# Projection Operations

Use `/api/platform/projections` for snapshot-first projection status. The summary endpoint stays cheap during incidents: it reads blocked stream and poison details only for the projection keys whose counts are above zero, at most 10 poison events per key, so the repair queue and Operations Attention can list them. Load a key's full poison list with `/api/platform/projections/:projectionKey/blocked-streams`.

Projections are normally woken by the push-first pipeline (event-store wake notifications -> relay -> durable wake intents -> wake scheduler); the worker poll loop is the correctness fallback, not the primary trigger. If the question is "why is freshness slow" rather than "why is this projection broken", start with Grafana's `Projection Wake Pipeline` dashboard and the [Push-Wake Operations](./push-wake-operations.md) runbook. Return to this console when the next action is retry, rebuild, cancel, or inspecting durable projection operation state.

## Admin Console

Open Admin > Operations > Projection Operations.

The console is owned by the Platform Operations bounded context. It is an attention-first triage surface, not a raw table dump:

1. Start with the summary band and confirm whether the console says `Healthy`, `Running`, `Review`, `Stale`, or `Needs attention`.
2. Review the Projection repair queue before scanning routine projection groups.
3. Select a failed operation, degraded projection group, blocked stream, poison event, stale worker, or stale revision to open its detail drawer.
4. Retry blocked streams only from blocked-stream or poison-event detail after the handler or data issue is fixed.
5. Rebuild a projection group only from projection-group detail and only when replay is the safer repair path.
6. Cancel queued or running operations from operation detail when the work should stop at the next safe lease or transaction boundary.
7. Use Settings and reference for the projection-group inventory, subscription matrix, worker state, diagnostics, and push-wake handoff.

## Backlog

- Check `sourceLagEventCount` for drain distance.
- Check `applicableLagEstimate` for the number of events that match the projection subscription filters. If it is absent, use source lag only as scan distance.
- Check worker heartbeats and runner statuses to confirm active capacity.
- A projection can be `running` with source lag while a worker is draining it; `idle` should not be interpreted as caught up.

## Operation Queue

- Admin rebuild and retry actions enqueue durable projection operations.
- Workers claim queued operations from the control plane and execute them under worker leases.
- Rebuild operations also acquire the target projection-group runner lease before resetting checkpoints or replaying events.
- If an operation is `running` but the claiming worker disappears, wait for the claim TTL to expire; another worker can then reclaim it.
- If an operation is `cancel_requested`, the owning worker should stop at the next lease guard or transaction boundary and mark it `cancelled`.
- Non-projection job runners use the same deployment discipline: check the worker
  signal and lease guard before claims, between batch items, before provider
  calls, and before completion writes. Deployment cancellation should preserve
  progress and release or expire the claim rather than record business failure.
- Use Recent operation runs in Admin to inspect queued, running, succeeded, failed, cancel-requested, and cancelled operations.
- The operation history API supports filters for `contextName`, `projectionName`, `state`, and `requestedByUserId`.
- Operation summaries expose queued count, running count, failed count, cancel-requested count, oldest queued/running timestamps, and average operation duration.

### Attempts, Backoff, Timeouts, and Dead-Lettering

- Every claim charges an attempt (`attempt_count`) and sets an eligibility horizon (claim TTL plus exponential backoff), so an operation whose worker dies without a terminal write is reclaimed only after backoff and never hot-loops at the head of the queue.
- An operation that cannot acquire its projection-group runner lease waits briefly for the lease (the idle degraded group runner yields it between passes), and on sustained contention is requeued as retryable with backoff instead of failing terminally.
- An operation that exceeds its execution deadline (`WORKER_PROJECTION_OPERATION_TIMEOUT_MS`, rebuilds use `WORKER_PROJECTION_OPERATION_REBUILD_TIMEOUT_MS`) is aborted and recorded as failed with a timeout message; a hung operation can no longer pin an executor runner while renewing its claim forever.
- Once `attempt_count` reaches `WORKER_PROJECTION_OPERATION_MAX_ATTEMPTS`, the claim sweep dead-letters the operation: state `failed` with error code `attempts_exhausted`, preserving the last recorded error. Re-request the retry or rebuild after fixing the underlying cause.
- Operation executors run in the dedicated `operations` worker runner group (`WORKER_PROJECTION_OPERATION_RUNNER_COUNT` runners, cluster-wide leases), so queued recovery operations are not starved by projection-group backlog.

## Poison Events

Poison handling is stream-isolated. A projection group reports `degraded` when it is still draining unrelated streams but at least one stream is blocked by a poison event; `error` means the runner could not make progress for the turn. Unrelated streams continue to drain while one stream is blocked, and later events from the blocked stream remain unapplied for that projection.

### Triage

1. Open Admin > Operations > Projection Operations and start in the Projection repair queue.
2. Select the blocked stream or degraded projection group and check source lag, applicable lag, blocked stream count, and poison event count.
3. Inspect poison event detail: projection key, event type, stream id, stream version, global position, retry count, first/last seen timestamps, and error message.
4. Decide whether the failure is a handler bug, malformed historical data, missing reference data, or a projection definition change.

Do not ask publishers to re-run the command as the first response. Publishers already wrote durable events; the projection consumer owns catch-up and repair.

### Repair choices

- Fix a handler bug or missing reference data, then retry the blocked stream from the blocked-stream detail panel. Retry must preserve stream order — apply the first blocked event before later deferred events from the same stream.
- Rebuild the projection group when the projection definition changed or when many blocked streams indicate replay is safer than individual repair.
- A rebuild never completes while a stream is blocked. For a replay-only or truncate-owned-tables group the generation stays `rebuilding`, and every later sync of the group, including the deploy bootstrap's `platform-admin-identity` and `auth-projection-sync` phases and the scenario seed, drains and then refuses with "cannot complete rebuild with blocked streams" until a drain leaves no stream blocked. Fix the handler or data and retry the blocked streams; the next sync then completes the rebuild. (A generation-cutover group, such as Discovery search, instead marks the refused rebuild `failed`; its later syncs refuse with "rejected stale rebuild token or revision sync capture" until an operator rebuild succeeds.)

## Permissions

Projection Operations uses incident-focused permissions instead of the broader Access security gate:

- `projection-operations.view` can inspect projection, wake, worker, blocked-stream, and durable operation state.
- `projection-operations.operate` can refresh live status, retry blocked streams, and request cancellation for queued or running operations.
- `projection-operations.rebuild` can queue projection-group or context rebuilds. Rebuild operations record the requesting user and account in the durable control-plane operation.

Catalog keeps its launch-ready `catalog.view` / `catalog.manage` split for now. The catalog control plane already distinguishes safe reads from destructive writes and enforces `catalog.manage` for provider profile authoring, lifecycle actions, imports, promotion, review, rollback, reapply, and replay. Revisit catalog author/provider/governance sub-tiers after Admin Workflows Staging QA if operator evidence shows the two-tier model blocks real staffing or audit needs.

Blocked-stream operations use those tiers:

- `GET /api/platform/projections/:projectionKey/blocked-streams` lists active blocked stream and poison details for one projection key and requires `projection-operations.view`.
- `POST /api/platform/projections/:projectionKey/blocked-streams/:streamId/retry` replays one blocked stream in stream-version order and requires `projection-operations.operate`.

### Escalate as a projection correctness incident when

- a `global-strict` projection is in `error`,
- blocked stream count grows quickly,
- the same event type poisons many streams,
- outstanding backlog or degraded lag affects operator workflows or customer-facing reads, or
- repair fails after the handler or data fix is deployed.

## Rebuild

- Projection rebuilds are worker-owned queued operations, not synchronous API requests.
- Projection rebuilds replay from checkpoints without truncating live read tables.
- If a projection needs destructive replacement, declare an explicit reset strategy. Prefer projection-specific generation/shadow cutover; use `truncate-owned-tables` only for operator-hidden read models where temporary emptiness is acceptable, or where every reader takes the strict decision while the rows can be missing (`projectionGroupRowsIncompleteSql`, as Payments' 3DS request does with its account risk source).
- A replay or late retry of a group that enqueues notifications does not send a delivery whose fact is 30 days or more older than the enqueue: the outbox claim marks it `failed` instead (see the shared terminal notification outbox in `docs/architecture/postgres-retention-sweeps.md`). Retry a quarantined email stream or hand back a stalled email group within 30 days if its notifications should still go out.
- A failed rebuild should leave the currently visible read model intact unless the projection has explicitly declared a safe generation or shadow-table cutover.
- `generation-cutover` projections must write/read generation-scoped rows and should cut over only after replay catches up. Without a projection-specific adapter, generation cutover fails closed.
- A rebuild of `platform-policy-document-projection` changes nothing a resolver sees for a row the projection wrote. The group is `replay-only` in every context that declares it: the rebuild keeps both policy tables, and the replay writes a document row only from an event with a higher stream version than the row holds, so each row stays at its latest revision throughout. The exception is a row whose `stream_version` is lower than the revision it holds: one inserted directly by a seed or a test sits at 0, and one written during a deploy by a process still on the build before the column existed keeps the version it had. A replay rewrites such a row revision by revision. To repair a row, truncate `platform_policy_documents` and `platform_policy_document_history` in that context's database and then rebuild the group. Until that replay ends every process resolves the compiled defaults and then each earlier revision in turn, so do not do this while a kill switch held in that context's policies is engaged. In Ordering the emptied tables charge buyers the compiled Shipping Rates, and an order created during the replay records the rates in force at that moment.

Replayable read-model tables use PostgreSQL `UNLOGGED` storage. The source event tables, `event_projection_checkpoints`, and `event_subscription_checkpoints` remain logged. Each checkpoint advance also writes the unlogged `event_projection_recovery_markers` table. PostgreSQL crash recovery truncates that marker together with the unlogged read models while preserving the logged checkpoint, so the next status refresh detects a checkpoint whose recovery marker is missing or behind. The projection-group runner then applies the group's existing reset contract, deletes its durable subscription checkpoint, and replays from checkpoint zero before reporting the group caught up. A legitimately empty projection keeps its marker and does not rebuild merely because its read-model table has no rows.

Do not convert outboxes, webhook inboxes/provider event ledgers, idempotency or reaction-effect tables, durable jobs/work queues, authentication tokens, provider operations, or other non-event-rebuildable state to unlogged storage. Their rows participate in delivery, deduplication, reconciliation, or authorization and must survive a database crash.

## Rebuild RTO Benchmark

Full projection rebuild wall time is the recovery-time objective for disposable or unlogged projection storage. Measure it against staging-scale representative commerce state before choosing cheaper projection storage, splitting projection stores, or accepting rebuild-on-crash recovery.

Run the benchmark from an operator shell with the same database posture used by the target environment:

```powershell
pnpm run replay:projection -- platform-api benchmark --all --out artifacts/release-health/projection-rebuild-benchmark.json
```

To benchmark one context or only bootstrap-required groups:

```powershell
pnpm run replay:projection -- platform-api benchmark checkout --out artifacts/release-health/projection-rebuild-benchmark-checkout.json
pnpm run replay:projection -- platform-api benchmark --all --required-only --out artifacts/release-health/projection-rebuild-benchmark-required.json
```

The artifact uses `projection-rebuild-benchmark/v1` and records total wall time, per-context wall time, projection group counts, pre/post replay summaries, and an estimated source-event scan rate. The estimate sums source head positions for the projection subscriptions included in the rebuild; when subscription filters are present, treat it as scan-distance evidence, not a distinct business-event count.

Commit or attach the benchmark artifact with the runbook note that cites the measured total and slowest context. Rerun after material projection-handler changes, projection-group topology changes, or event-volume milestones; no calendar schedule is required.

### Managed Postgres Recovery In The Staging Release Loop

An online managed-Postgres resize or failover can truncate Catalog's `UNLOGGED`
projection tables while leaving the logged checkpoints intact. The next status
refresh marks those groups `recoveryRequired`, and the staging representative
commerce step gives only those Catalog projection and seed substeps the bounded
`STAGING_CATALOG_PROJECTION_RECOVERY_TIMEOUT_MS` window (30 minutes by default).
Schema bootstrap and every other context retain the normal 10-minute bound. The
command emits the affected projection names and still fails closed when the
replay exceeds the bound; it never retries or promotes a release after a
timeout. Wait for the worker recovery to catch up, then let the normal automatic
main-to-production path run again. Do not raise the general release timeout or
manually replay the command.

## Native Discovery Category Host

Production, staging and preview workers run the Discovery category projection (`discovery-category-projection`) only on the native Rust host, with `WORKER_DISCOVERY_CATEGORY_HOST=native` (rendered from `doksWorkerCategoryHostEnv` in `scripts/render-platform-helm-values.mjs`). The host reaches Catalog, Discovery and the control plane on the direct `BOOTSTRAP_*` app-role URLs, and one fleet-wide admission lease bounds those sessions; the [connection budget](../architecture/push-wake-connection-budget.md) counts them. Those workers refuse `off` at startup and fail their startup when the host refuses at boot: the TypeScript runner is retired there and is no longer a handback path. Development, local and test workers refuse `off` too; only a landing worker, which runs no Discovery projections, accepts it, and an unset selector means `native`. Discovery's `context.json` declares the category subscription `nativeHost`, so it has no TypeScript handlers in any runtime: a TypeScript runner refuses to apply, retry or reset it before touching the database, and `features/categories/read-model/projection.ts` remains only as the parity tests' reference.

A host that refuses at boot fails the worker's startup, so the pod restarts and a rollout stops on it. Because the pre-upgrade hook scales the workers to zero, a refusal every replacement shares stops all worker jobs, not only Discovery, until Helm's atomic rollback restores the previous release or an operator rolls back; KEDA cannot repair it. No deploy step reads the checks below, so failing native passes neither fail release health nor trigger the automated rollback. Run them by hand on the worker right after each deploy that changes the host, and record the result on the cutover issue:

1. Logs carry `discovery-category-host.startup_admitted` and `discovery-category-host.started`, and no `boot_refused`, `respawn_failed`, `admission_unavailable`, `exited`, `pass_unconfirmed`, `drain_unconfirmed` or `stop_unconfirmed`.
2. `/internal/workers/status` on the pod's `http` port reports `discoveryCategoryHost` as `{ "mode": "native", "running": true }` with `restarts` steady. An older image may still report `"fallback": true`, which means the TypeScript runner took the group; treat that as a failed canary.
3. In the control database the `discovery-category-projection` status snapshot is owned by a `native-category-…` owner, and in the Discovery database the category subscription checkpoint keeps advancing with the search checkpoint.

To leave the native host, roll the platform back to a release from before the TypeScript runner was retired, through the normal release rollback; `WORKER_DISCOVERY_CATEGORY_HOST=off` is refused in these environments. In that older release:

1. Set both selectors to `off` in one command, `kubectl set env deployment/<worker> WORKER_DISCOVERY_CATEGORY_HOST=off WORKER_DISCOVERY_SEARCH_HOST=off` in `chase-sets-platform`, since a worker with search native and category off refuses to start. The next Helm deploy restores the rendered values, so land a values change too if the handback must last.
2. Wait for the new worker to become ready and the old pod to finish its 180 s grace. The host's fenced lease and receipts keep a pass that is still draining from writing after the TypeScript runner takes over.
3. Confirm the status snapshot owner becomes a `platform-worker-…` owner and the category checkpoint keeps advancing.

Groups registered with the host's shared runner (`allocation`, the Inventory channel allocation group `inventory-channel-stock-allocation-projection`, the Inventory `hold`, `hold-collision`, `item`, `item-ledger`, `recovered-item`, `reservation`, `restock-decision`, `storage-location` and `turnaround` groups, each `inventory-<name>-projection`, single-context groups of Authenticity, Catalog, Checkout, Collections, Identity, Ordering, Pricing, Public Presence and Settlement, such as `cart` for `checkout.cart-projection`, and groups that read another context's facts into their own, such as `payment-summary` for `checkout.payment-summary-projection`, which bind both contexts; `deployables/platform-worker/src/native-shared-groups.ts` maps each name to its projection) still have their TypeScript runners and move to the host only when listed in `WORKER_NATIVE_PROJECTION_GROUPS` (comma-separated, empty by default). At boot the worker checks that the host attests the replay contract of the worker's own group; a group whose binding or attestation is refused stays on TypeScript and the worker logs `discovery-<name>-host.boot_refused`. To hand a group back in the current release, remove it from `WORKER_NATIVE_PROJECTION_GROUPS` alone (with `kubectl set env` and a values change, as above); category, search, the picker and any other listed group stay native. Then confirm its status snapshot owner moves from `native-allocation-…` to `platform-worker-…` and its Inventory checkpoint keeps advancing.

While the host is native, a rebuild or context rebuild operation that covers this group runs on the host. The worker sends `category.rebuild`, which starts a rebuilding generation and clears the subscription when the group is serving (a group already rebuilding continues that rebuild instead of restarting it), then replays it with `category.recover` steps under the same lease and admission as a crash recovery below, clearing and re-recording checkpoint readiness the same way. The operation itself adds no host log beyond the usual projection operation events; the `recovery_recovered` and `recovery_contended` logs come from workers whose passes find the rebuild under way and help finish it. Until the rebuild starts, the operation retries while another holder keeps the group lease and, at the lease-acquire timeout, requeues with backoff as the TypeScript path does, leaving the group untouched. A native failure before the start fails the operation, normally without touching the group; if the host committed its reset but the reply was lost, the group is left rebuilding and the workers finish it. Once started, the operation waits for the replay to finish (other workers may complete it), bounded by the operation timeout; a native failure then fails the operation for its ordinary retry, with no TypeScript fallback, and the group stays rebuilding, so the retry or the workers' own recovery continues it. A cancel takes effect between host calls; a rebuild already started is still finished by the workers. A reclaimed operation continues an unfinished rebuild; one reclaimed after its rebuild finished rebuilds again, as on the TypeScript path. Because the group is `replay-only`, a rebuild keeps its rows and replays into them, which currently appends each item's category assignments once more ([#12595 Keep Discovery category assignments from doubling when the category projection is rebuilt](https://github.com/chase-sets/chase-sets/issues/12595)); readers treat them as a set. A blocked-stream retry on this group runs on the host too: the worker sends `category.retry` with the stream id, and the host, under the group lease and admission, marks the stream retrying, reapplies it from its first blocked version and resolves it, as the TypeScript retry does. If the handler still fails, the event is quarantined again (a rejection) or its transient failure recorded, and the stream stays blocked; the operation completes either way, as on the TypeScript path, and the worker logs each host step as `discovery-category-host.retry_finished` with the `state`, `reason`, `inspected` and `applied` counts. As on the TypeScript path, events that arrived for the stream during the retry leave it blocked (`deferred`); retry it again to apply the new tail. Unlike the TypeScript retry, which applies a whole cascade in one transaction and has no time limit of its own, a host step also stops when a cascading event refreshed only one budget of its fan-out (`cascade`, search only) or when it reaches half the 40 s pass deadline between events (`deadline`); the operation then runs further steps, which continue where the last stopped, until the retry finishes or the operation times out. Each step counts as one retry in the poison event's retry count, so a retry that needed several steps adds more than one. Events the ledger already records as applied are skipped without a transaction and are not applied again. During an unfinished rebuild the retry applies into the rebuilding generation, which cannot settle while a stream is blocked. Contention before the first step waits and requeues at the lease-acquire timeout like a rebuild; after a step has run, the operation keeps waiting for the lease, bounded by the operation timeout. The subscription's blocked-stream and poison counts are refreshed after each step. A failed host step fails the operation for its ordinary retry, with no TypeScript fallback; the stream row may then read `retrying`, which replay treats as blocked, until the next retry. Seed drains, in every environment, leave the group to the host: inline API seeding drops it from the runtime it drains, and the representative commerce state waits for the host to report it caught up.

A natively hosted group (category and search, and the Saved List picker and the Inventory groups where they are native) recovers by itself after a database crash or failover truncates its unlogged tables, after a projection revision change this build introduces, and from an interrupted rebuild toward this build's revision or an older one. When the group reports `recoveryRequired`, `revisionStale` or such a rebuild, the worker's dispatcher calls no host pass. The host recovers its group itself: the worker sends it its group's recovery steps (`category.recover`, `search.recover`, `picker.recover` or `allocation.recover`), each under the group lease and the host's fleet-wide admission, and the host starts a rebuilding generation and clears the subscription's checkpoint, ledger, recovery marker, cascade progress and open errors in one transaction, then replays the group's source events into its tables. Category replays in place and settles the generation and revision once it is caught up. Search also resets its tables in that first transaction: it rebuilds the search index from its mirrors and swaps it in, as the TypeScript reset does, and once caught up it cuts over to the new generation, keeping the previous one for the usual retention window. That reset runs in one host request within the search pass budget (40 s, checked before each statement, each statement limited to 5 s). A catalog large enough to overrun the budget, or a table lock that waits more than 5 s behind a reader, rolls the reset back and releases the lease, and the recovery fails and is retried as below. Staging held about 2.7k Discovery items and production 1 in December 2026; at that scale a release build of the native search reset measured 1.4 to 2.3 s on PostgreSQL 18 with both reader views installed, and each replay step about 20 s. Where the public suggestion or similar-items reader view exists, the native search reset locks it, swaps the index and rebinds the view to the new index in the same transaction, keeping its owner and grants, as the TypeScript reset does. While a search reset runs, category passes on that worker wait for the host's admission. If a native step fails, the recovery fails, with no TypeScript fallback: the worker logs `recovery_failed` (below) and retries it with backoff (doubling, at most 60 s), and the retry continues a rebuild the host started. A step that lost its lease (including finding a checkpoint a newer fence wrote) or whose drain is unconfirmed also retires the host, so the retry takes the group lease only after the host's lease expires (its 10 s TTL) and the supervisor restarts the host. A recovery that the host reports finished but that leaves the group still needing recovery, or that resets the group twice in one call, counts as failed. Native passes then resume in the new generation. Like the TypeScript runner, native recovery clears the group's checkpoint readiness and records it again at the caught-up position once recovered. It clears on the first step that finds recovery due, so from then on readiness waiters see no position from before the crash while the rebuild runs; between the crash and that first step, including while a step that failed before reaching it is retried, readiness can still show the old position. The read model is partial until the replay catches up, and this worker's passes and wakes wait (wakes defer without an attempt charge) while it runs. The worker logs `discovery-category-host.recovery_recovered` (or `discovery-search-host.…`) at warning level when it recovered a group, and `recovery_contended` while the lease is held elsewhere (another worker's recovery or native pass). A repeating `recovery_failed` error, with its `reason`, means the replay cannot finish, for example on a poison event or a blocked stream. A native recovery or rebuild of `item` or `storage-location` refuses while child rows reference them, as the TypeScript reset does. For the picker or an Inventory group, whose TypeScript runner is still in this release, hand that group back with its own setting (`WORKER_DISCOVERY_PICKER_HOST=off`, or removing it from `WORKER_NATIVE_PROJECTION_GROUPS`, as above) and repair it on the TypeScript runner. For category or search, roll back to a release from before the TypeScript runner was retired (see above), hand the group back and repair it on the TypeScript runner there. A worker refuses, with `pass_unconfirmed`, to recover a group whose stored or rebuilding revision is newer than its own, so a rollback across a projection revision, or a rebuild left `failed`, needs a release from before the TypeScript runner was retired (see above) and its handback.

A group no build has bootstrapped yet (a new database: no generation row and no revision) starts with the same leased recovery, on a deployed worker as in a development stack, which builds it from the start as the TypeScript runner's first sync does. A checkpoint without them, such as one an earlier release's seed drain wrote, is replaced by that reset: the recovery's group lease outranks the checkpoint's fence, so the only cost is a replay. A stored revision without a generation is refused and needs a release from before the TypeScript runner was retired (see above) and its handback.

Preview releases (pull request, merge gate and verification previews) run the same host too. Each preview's in-cluster Postgres serves TLS with a CA and server certificate that Helm issues for that release at install and upgrade; the worker mounts only the CA, and the host trusts it only inside a preview pod and only for that release's own preview Postgres host. The worker hands the host verify-full forms of the release's plaintext preview URLs (`BOOTSTRAP_*` for Catalog, Discovery and control), and every other client keeps its plaintext session.

A development stack runs the same host; it has no TypeScript alternative. On Linux and macOS the host serves Unix sockets in a private directory; on Windows it serves named pipes under fresh random names whose DACL admits only the current user, and the worker stops it by closing its standard input (Windows has no SIGTERM). Build it first with `cargo build --features discovery-projections --bin discovery-projections` in `deployables/platform-worker/native`, or name another build with `WORKER_DISCOVERY_HOST_BINARY`. The stack's Postgres makes its own CA and a `localhost` certificate in its data volume, and the worker hands the host that CA and the sandbox's Catalog, Discovery and control owners over verified TLS, so a development host verifies its server as a deployed one does. A development host that refuses at boot fails the worker's start instead of falling back to TypeScript. The Corten marketplace, admin and public browser tests run this way, each building the host first from the cache main saves.

A native development stack also hands the host the Saved List picker group (`WORKER_DISCOVERY_PICKER_HOST=native`) with the sandbox's Collections owner (`BOOTSTRAP_DATABASE_URL_COLLECTIONS`), so a refused Collections binding fails the development worker's start too.

The Saved List picker group (`saved-list-picker`) still has its TypeScript runner and moves to the host only where `WORKER_DISCOVERY_PICKER_HOST=native` (default `off`). Staging and production workers set it (rendered from `doksWorkerPickerHostEnv`); preview workers keep the picker on TypeScript. A deployed worker with that setting that refuses the picker alone at boot (a Collections URL it cannot accept, or a picker dispatcher that refuses) logs `discovery-picker-host.boot_refused`, keeps category and search native and leaves the picker group on TypeScript; its status reports `discoveryPickerHost` with `"fallback": true`. A Collections credential the host cannot verify fails the host's first verification instead, so the worker fails its startup as for any other binding the host cannot verify. To hand the picker back, set `WORKER_DISCOVERY_PICKER_HOST=off` (with `kubectl set env` and a values change, as above); category and search stay native. While the picker is native, its crash recovery, rebuilds and blocked-stream retries run on the host with `picker.recover`, `picker.rebuild` and `picker.retry`, as described for natively hosted groups below, with no TypeScript fallback: a failed native step fails the recovery or operation and is retried. A picker group whose recovery keeps failing (`discovery-picker-host.recovery_failed`) is repaired by handing it back this way and letting its TypeScript runner recover it.

After each deploy that hands the picker to the host or changes it, check by hand and record the result on the cutover issue. A quiet fallback to TypeScript looks healthy from the release, so these checks are the only evidence the picker moved:

1. The category host checks above still pass: the picker shares the host and its admission, so a host that stops also stops category and search passes on that worker.
2. Logs carry no `discovery-picker-host.boot_refused`, `discovery-picker-host.pass_unconfirmed` or `discovery-picker-host.drain_unconfirmed`.
3. `/internal/workers/status` reports `discoveryPickerHost` as `{ "mode": "native" }`. `"fallback": true` means the picker stayed on TypeScript; treat it as a failed smoke.
4. In the control database the `discovery-saved-list-picker-projection` status snapshot is owned by a `native-picker-…` owner, and in the Discovery database the checkpoint `discovery-saved-list-picker-projection:collections:v1` keeps advancing.
5. After a handback, the owner becomes a `platform-worker-…` owner and the same checkpoint keeps advancing.

Staging and production workers also list the Inventory channel allocation group (`WORKER_NATIVE_PROJECTION_GROUPS=allocation`, rendered from `doksWorkerAllocationHostEnv`); preview workers do not. The read-only decode census of stored `inventory.channel-stock-allocation.set` facts found none in staging or production on 2026-12-18, so no stored fact stalls it. As with Collections for the picker, an Inventory credential the host cannot verify (`BOOTSTRAP_DATABASE_URL_INVENTORY` failing its app-role or verify-full check) fails the host's first verification: the worker logs `discovery-category-host.boot_refused` and fails its startup, taking category, search and the picker down with it, rather than leaving allocation on TypeScript. Only a URL the worker cannot accept, or a dispatcher or attestation refusal, logs `discovery-allocation-host.boot_refused` and falls back. To recover, remove `allocation` from `WORKER_NATIVE_PROJECTION_GROUPS` as described above. After each deploy that hands it to the host or changes it, check the same way and record the result on the cutover issue:

1. The category host checks above still pass.
2. Logs carry no `discovery-allocation-host.boot_refused`, `discovery-allocation-host.pass_unconfirmed` or `discovery-allocation-host.drain_unconfirmed`.
3. `/internal/workers/status` reports `nativeProjectionGroups.allocation` as `{ "mode": "native" }`. `"fallback": true` means the group stayed on TypeScript; treat it as a failed smoke.
4. In the control database the `inventory-channel-stock-allocation-projection` status snapshot is owned by a `native-allocation-…` owner, and in the Inventory database the checkpoint `inventory-channel-stock-allocation-projection:inventory:v1` keeps advancing as allocations are set.
5. To hand it back, remove `allocation` from `WORKER_NATIVE_PROJECTION_GROUPS` as described above; the owner becomes a `platform-worker-…` owner and the checkpoint keeps advancing.

The staging worker also lists Inventory's other single-source groups after `allocation` (`storage-location,item,item-ledger,hold,hold-collision,restock-decision,recovered-item,reservation,turnaround`, rendered from `doksStagingNativeProjectionGroups`), on the same Inventory binding. Their read-only censuses (the Native Group Census workflow) were clean in staging and production on 2026-12-20. List order matters only to a census, which rebuilds groups one at a time into an empty target: name parents (`storage-location`, then `item`) before the groups whose rows reference them, or a child fails on the parent's foreign key. On a live worker each group has its own pump, so a child's pass can reach an event before its parent group has applied the parent row. That pass records the event as transient and fails, and the worker logs `discovery-<group>-host.pass_unconfirmed` and retries with backoff; nothing is blocked or quarantined. Each group is checked as for allocation above, with `discovery-<group>-host.…` log events, `nativeProjectionGroups.<group>`, a `native-<group>-…` status snapshot owner and its `inventory-<group>-projection:inventory:v1` checkpoint, except that an occasional `pass_unconfirmed` on `item`, `hold` or `restock-decision` while a parent catches up is expected; only a repeating one with that group's checkpoint standing still is a failed smoke. A staging representative commerce state run still applies the item and hold groups through the TypeScript handlers under their group lease, so right after one the status snapshot owner can briefly be a `platform-worker-…` owner. Every listed group shares the host's one fleet-wide admission with category and search, so also check that category and search stay fresh and that `projection-group-lease-busy` deferrals do not keep climbing. A group is handed back by removing it alone from the list.

Do not roll the worker back to an image from before the startup admission gate while a native host may still be draining; that image starts workers without waiting for the admission. A production cutover keeps the TypeScript path through one verified release after the canary before it is removed.

### Native Discovery Search

Staging, production and preview releases also hand the Discovery search-item projection (`discovery-search-item-projection`) to the same host with `WORKER_DISCOVERY_SEARCH_HOST=native` (rendered from `doksWorkerSearchHostEnv`). The selector requires `WORKER_DISCOVERY_CATEGORY_HOST=native`. Search passes run on the host's second socket under the category host's admission, so they add no database sessions. These workers refuse `WORKER_DISCOVERY_SEARCH_HOST=off`: the TypeScript runner was the handback path through one verified release after the production canary and is now retired there.

After each deploy that changes it, in either environment, check by hand and record the result on the cutover issue:

1. The category host checks above still pass: the host is shared, so a search failure that stops it also stops category passes on that worker.
2. Logs carry no `discovery-category-host.boot_refused` (a refused search dispatcher reports it with stage `search` and stops the worker), `pass_unconfirmed` or `drain_unconfirmed`. On older images a `discovery-search-host.boot_refused` means the TypeScript runner kept search while category stayed native; treat it as a failed smoke.
3. In the control database the `discovery-search-item-projection` status snapshot is owned by a `native-search-…` owner, and the search checkpoint keeps advancing with the category checkpoint.
4. Host requests stay well inside the search runner's 40 s pass deadline, including pages that start a large cascade. A native search pass refreshes at most one 500-item cascade budget across all its events, and a batch page refreshes no fan-out items: a page that reaches a fan-out falls back to applying its events one at a time, and a chunk that does not fit what is left of the pass budget waits, unrefreshed, for the next pass. A large cascade therefore runs as several consecutive passes of up to 500 refreshes each, not as one long pass; `pass_timing` shows only the ones that take 10 s or more. The worker logs `discovery-search-host.pass_timing` (and `discovery-category-host.pass_timing`) with `runMs`, `outcome` and `processed` for every host request that takes 10 s or more, fails or throws. `runMs` is measured inside the admission, so it excludes any wait for the other projection's turn. A page that overruns the deadline makes the host reply `failed` after its 40 s deadline and then exit. Because `runMs` also covers opening the sessions, taking the lease and the runner's outer limit, it shows as a `failed` `pass_timing` of roughly 40 to 50 s followed by `discovery-category-host.exited` and rising `restarts`, repeating on every worker that takes the page. Roll back to a release from before the TypeScript runner was retired (see above) and hand search back at once, then size the deadline or cascade split before re-enabling.

Search, too, runs only natively in production, staging and preview; `WORKER_DISCOVERY_SEARCH_HOST=off` is refused there, and leaving the host is a release rollback as for the category host above. While search is native, rebuild and context rebuild operations on this group run on the host with `search.rebuild`, as for the category host above. Where a public suggestion or similar-items reader view exists, the native reset rebinds it to the swapped index, as described for recovery above. Blocked-stream retries on this group also run on the host, with `search.retry`, as for the category host above.

Crash recovery of the unlogged search tables (see "Rebuild" above) needs no handback while search is native: the worker resets and replays the group under its lease natively, as described for natively hosted groups above, with no TypeScript fallback, and logs `discovery-search-host.recovery_recovered` when done. Search results stay truncated until that replay catches up. A repeating `discovery-search-host.recovery_failed` error, or a `pass_unconfirmed` warning with the search checkpoint standing still, means it cannot finish; roll back to a release that still has the TypeScript runner and repair it there.

## Ledger Maintenance

Workers run `projection-ledger-compaction` as a separate maintenance runner. It removes applied ledger rows older than the durable checkpoint safety window and should not be run inline with event application.

Workers also run `projection-generation-retention` as maintenance. It clears expired previous-generation metadata only after the retention deadline has elapsed.

## Capacity And Alerts

- Worker runner concurrency must not exceed `DATABASE_POOL_MAX` unless `ALLOW_WORKER_OVER_POOL_CAPACITY=true` is intentionally set for local testing.
- Platform-worker `/internal/workers/status` and worker heartbeat metadata include `databasePoolPressure`; the worker endpoint also includes `projectionWakeIntentBreakdown` by lane/origin/state. Use `waitingClients > 0`, `waitingPoolCount > 0`, or saturated pools to attribute freshness lag to DB-pool pressure instead of hot-lane queueing or projection-group lease contention.
- For a first, live attribution during an incident, call `GET /internal/workers/hot-lag-evidence` on the platform worker. It answers the same "is this hot-lane queueing, projection-group lease contention, DB pool pressure, projection repair, or background work" question in-process, from current status, with no manual capture step. Escalate to the fuller offline evidence below when its `attribution.confidence` is `low` or its cause needs wake-outcome or background-workload-control detail it cannot see live.
- To make an incident handoff repeatable, capture `GET /internal/workers/status` and `GET /api/platform/projections` JSON during the lag window, then run `pnpm run ops projection:hot-lag-evidence -- --worker-status <worker-status.json> --projection-status <projection-status.json> --out artifacts/projection-hot-lag-evidence.json`. Optional `--wake-outcomes <wake-outcomes.json>` can include redacted Grafana/log outcome counts such as `{ "priorityLane": "hot", "origin": "api-wait", "outcome": "deferred", "count": 2 }` to distinguish projection-group lease contention from generic hot-lane queueing.
- Alert when the oldest queued projection operation is older than the claim TTL, when source lag grows while no worker heartbeat is fresh, or when durable poison/blocked-stream counts remain nonzero, including flat counts without customer traffic.
- During DigitalOcean shared-resource incidents, reduce projection/job/dispatch concurrency before increasing app size so the database pool remains the first-class capacity budget.
- For critical read-after-write routes, use the [Projection Freshness Worker Capacity](../architecture/projection-freshness-worker-capacity.md) audit to verify worker heartbeat, runner status, exact dependency mode, source lag, applicable lag, and route-level freshness timeout evidence before changing route code.

## Durable Stream Alert

Grafana rule UID `projection-durable-stream-attention` evaluates every minute, with threshold `> 0` sustained for `2m`. The checked-in query is:

```promql
max by (environment, target_context, projection) ((chase_sets_projection_blocked_streams{environment=~"production|staging"} + chase_sets_projection_poison_events) and (chase_sets_projection_status_observed_timestamp_seconds > time() - 120))
```

Workers publish existing durable group counts after each successful leased pass, including idle/degraded passes and the first pass after restart. Counts include only active `blocked`/`retrying` rows, not resolved historical poison. The explicit `environment` metric label comes from the application's deployment configuration, not the shared stack's scrape environment; staging and production remain separate alert instances. Context and projection labels identify registered owners, never individual streams/events or customer data. The timestamp is observation time, not the last event/checkpoint change.

The reduce/threshold expressions retain environment/context/projection labels. The existing root notification policy routes to `chase-sets-platform-alert-email` and groups by environment. Terraform generates that contact/policy only when SMTP is enabled. This configuration proves wiring, not actual delivery. Verify the deployed active policy and actual operator inbox receipt in the approved observation window.

Triage the matching environment/context/projection in Projection Operations and inspect active Blocked Streams and Poison Events. Distinguish transient handler errors with zero durable counts from repair-required streams. Use the owning context's authorized retry/repair/rebuild workflow; this alert grants no new repair authority. A fresh zero count resolves the alert and must stay silent across repeated evaluations. Samples older than 120 seconds are excluded, and missing-data/evaluation-error states are `Alerting`, not healthy zero. An individual series disappearing is missing telemetry (Grafana may evict its instance as `MissingSeries`), not proof of recovery; inspect heartbeat and export health before claiming resolution.

### Approved Observation Packet

Live production firing/routing and the original staging simulation remain **TODD_GATED** until an approved post-deployment host window. Agent-executable synthetic tests cannot close these acceptance legs.

- Capture the complete active rule/query and contact-policy inventory in bounded pages, plus UTC window, environment, deployed revision, UID and immutable artifact location. Partial or stale inventory is unknown.
- In production, use natural qualifying state or a separately approved telemetry-only synthetic series. Never inject poison or alter production projection data. Bind count evaluation, sustained firing and the actual received notification to the same rule instance/window; redact addresses, credentials, payloads and individual stream/event/customer identifiers.
- In staging, approve a bounded simulated blocked condition isolated from customer streams. Record its synthetic identity, expiry, same-lifecycle counts/firing, actual receipt, cleanup and fresh-zero recovery followed by repeated healthy evaluations.
- Link the redacted artifacts from the implementation PR. If rule, policy, firing, receipt or staging cleanup/recovery evidence is missing, report `INCOMPLETE` naming that leg. SMTP enablement, checked-in config and synthetic PASS are not live delivery evidence.
