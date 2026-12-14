# Production PgBouncer Session-Safety Audit

Issues: #3226, refreshed by #3342, landed by #4655

## Decision

Production `DATABASE_URL_*` query traffic runs through DigitalOcean transaction-mode PgBouncer pools. #4655 converged production query traffic onto managed transaction pools, mirroring the staging pooled shape and closing the last deliberate staging/production database-topology asymmetry. Session-level and `LISTEN` paths stay direct.

Normal bounded-context reads and writes are compatible with transaction pooling. DigitalOcean documents transaction pooling as the general-use pooling mode, while session-level behavior such as prepared statements, session advisory locks, and listen/notify belongs on session or direct connections. Production therefore keeps direct/session-compatible paths for work-signal, context-owned waiter, relay-listener, and schema-bootstrap traffic while ordinary query traffic rides the pools.

The #3342 refresh set the convergence direction (`production_pgbouncer_ready = false` until plan evidence existed); #4655 flips it true. Server-side pool sizes cap cluster backends regardless of client count, so KEDA burst worker scaling (#4057) stays budget-safe: production rolling-deploy overlap demand is 61/94 on `db-s-2vcpu-4gb` (including 4 direct Auth pending-registration lock backends; 67/94 with the wave-2 direct-listener proposal), below the 80% (75) tier-upgrade trigger. Adding `platform-worker` instances adds zero pooled cluster backends to that envelope; each added `platform-api` process adds its direct backends: 4 waiter listeners plus 2 capped Auth lock backends.

## Source Rules

- DigitalOcean managed PostgreSQL exposes separate client and backend connection concepts for connection pools. Backend pool size consumes the database cluster connection budget.
- DigitalOcean transaction-mode PgBouncer queues work by transaction and is useful for many idle clients.
- Session-level PostgreSQL behavior, including listen/notify and session advisory locks held across statements, must stay on direct or session-compatible connections.
- `pg_dump`, schema bootstrap, grant, migration, and admin/maintenance paths must bypass transaction pools.

## Session-State Audit (#4655)

Every steady-state production query path was checked for session-scoped state before pooling. Advisory-lock usage is the only session-adjacent construct in the query paths, and it is transaction-scoped or single-statement everywhere it touches pooled traffic:

- `infrastructure/event-core-postgres/event-store.ts` acquires the global append lock with `pg_advisory_xact_lock` (transaction-scoped per #3636), released at commit — pool-safe.
- `infrastructure/platform-runtime/realtime-outbox-store.ts` acquires the outbox append lock with `pg_advisory_xact_lock` — pool-safe.
- `infrastructure/platform-runtime/realtime-outbox-store.ts` retention prune acquires `pg_try_advisory_lock` and releases `pg_advisory_unlock` inside a single CTE statement (one implicit transaction, one backend) — pool-safe.
- Channels Sync Run composition (`bounded-contexts/channels/features/tcgplayer-csv/api/runtime.ts`) takes `pg_advisory_xact_lock` on its composing transaction, released at commit; the committed run then refuses later compositions as outstanding. The key is the one the previous release locked per session, but that is not reliable exclusion against an old worker during a rolling deploy or rollback: the two exclude each other only on different server backends, and on the size-1 Channels pool they share one, where the previous release never excluded its own workers either. That residual overlap lasts one rollout or rollback, and composition makes no remote call (#12537).
- Channels eBay account-deletion consumption (`bounded-contexts/channels/features/ebay-account-deletion/api/consumer.ts`) spans remote revocation, so it holds a row lease (`infrastructure/event-core-postgres/row-lease.ts`) in `channels_ebay_account_deletion_leases` instead of a session lock. Each lease statement is a single autocommit statement, the holder renews it while working, and it needs no direct backend. The holder confirms the lease on the server before each remote revocation and fences its local completion transaction on the lease row (`FOR SHARE`), so a holder that lost the lease writes nothing and a takeover waits for an in-flight completion. That transaction also tries the previous release's session lock key as a shared transaction lock, so the holder's own concurrent fenced transactions do not refuse each other, and refuses when an exclusive session lock is visibly held, but this is not exclusion: on a transaction pool the try cannot see a session lock taken on the same backend, and an old worker can take the session lock between two fenced commits. An old and a new worker can therefore overlap for one rollout or rollback; that is harmless because both revoke the same grant (#12537).
- Customer Feedback response retention (`bounded-contexts/customer-feedback/features/privacy/api/runtime.ts`) commits each redaction separately, so one row lease in `customer_feedback_retention_leases` admits a single batch; a second batch is refused as already running. The batch's run writes go through the lease's fenced pool, which locks the lease row `FOR SHARE` just before each COMMIT and rolls back once the lease is lost, so a batch that resumes after a takeover cannot move the run cursor or counts. It confirms the lease on the server before each redaction, which is idempotent per invitation. Fenced transactions also try the previous release's session lock key as a shared transaction lock and refuse when an exclusive session lock is visibly held; as for eBay this is not exclusion, so an old and a new batch can overlap for one rollout or rollback. That is harmless for the data: redaction is idempotent per invitation, and at worst the overlapping run's progress counts are off (#12537).
- Pricing product repricing rounds (`bounded-contexts/pricing/features/repricing-engine/api/runtime.ts` `executeProductRound`) commit intermediate writes and call Marketplace, so a per-product row lease in `pricing_repricing_product_round_leases` replaces `pg_advisory_lock`; a contending round polls until the lease is free. Every round write, including the fact append, goes through the lease's fenced pool, so a round that resumes after a takeover writes nothing, and the round confirms the lease on the server immediately before each Marketplace call and fact append; a failed confirmation or lost lease escapes the Marketplace error handling, so it aborts the round without rewriting applied outcomes or refunding their budget. Admission runs an empty fenced transaction, and fenced transactions also try the previous release's session lock key as a shared transaction lock and refuse when an exclusive session lock is visibly held; as for eBay this is not exclusion, so an old and a new round for one product can overlap for one rollout or rollback. Marketplace mutations carry deterministic idempotency keys; at worst the overlap records both rounds' facts (#12537).
- `catalog/features/operator-session/api/operation.ts` `withOperatorSessionBackend` (operator grants and serialized observation writes) takes `pg_try_advisory_xact_lock` in a transaction on the Catalog query pool and runs the guarded work in that transaction, its own transactions as savepoints. A waiter retries in fresh transactions within the 5 s deadline, so it holds no backend between attempts (#12537); pool-safe.
- `auth/features/invitation-acceptance/api/attempt-store.ts` keeps a session `pg_try_advisory_lock`, because the journey commits checkpoints and waits on Identity between them. It takes the lock on the separate direct Auth lock pool (see the table below), never on pooled traffic; without that pool the attempt is refused (#12537). The lock pool opens connections only for Pending Registration consumes and Invitation Acceptance attempts, capped at 2 per API process. Budgeted capacity: [push-wake-connection-budget.md](push-wake-connection-budget.md) already counts these direct Auth locks at 2 per API process (4 while rolling), and production at 2 steady and 4 rolling. Newly enabled production demand: that budget assumes pooled query traffic, but production keeps direct query URLs until [#12538 Route production DOKS query traffic through the existing PgBouncer pools](https://github.com/chase-sets/chase-sets/pull/12538), so until then these up to 2 lock backends per API process (4 while rolling) come on top of production's current direct query connections.
- Apart from that Auth lock pool, the only session-scoped path is the schema bootstrap (`infrastructure/bounded-context-runtime/schema.ts`), which holds a session advisory lock plus `SET lock_timeout` across multiple statements. It is a deploy-time migration path, not steady-state query traffic. DOKS staging and production bootstrap containers read dedicated `BOOTSTRAP_DATABASE_URL_*` / `BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL` secret keys populated from direct cluster URLs by `.github/workflows/platform-production.yml`.
- In-pod representative commerce and admin-QA seed commands also select those direct bootstrap URLs before constructing their pools. The ordinary API process still uses transaction-pooled query URLs and opens no seed-command direct pools during steady-state traffic.
- The worker startup Settlement schema bootstrap selects `BOOTSTRAP_DATABASE_URL_SETTLEMENT` into a short-lived direct pool and closes it before activating marketplace label postage. Ordinary worker Settlement queries remain on `DATABASE_URL_SETTLEMENT`; standalone local startup may use its direct query URL when no bootstrap URL is exported.

No prepared-statement pinning, session GUC persistence, temp tables, `WITH HOLD` cursors, or `LISTEN` were found in the pooled query paths. `pg_notify` emission is transaction-pool-safe as a wake hint; durable event rows remain authoritative.

## Current Traffic Classes

| Class | Current path | Pooling posture |
| --- | --- | --- |
| Bounded-context API and worker query traffic | `DATABASE_URL_<CONTEXT>` and `PLATFORM_CONTROL_DATABASE_URL` | Pooled through managed transaction pools in every environment (#4655). |
| Event-store `pg_notify` emission | Caller transaction queryable | Transaction-pool-safe as an emission hint; durable event rows remain authoritative. |
| Platform control-plane work-signal store and projection-operation waiters | `PLATFORM_WORK_SIGNAL_DATABASE_URL` | Direct/session-compatible; falls back to `PLATFORM_CONTROL_DATABASE_URL` until a separate URL is configured. |
| Context-owned durable/realtime waiters | `DATABASE_URL_<CONTEXT>_WAITER` for `catalog`, `discovery`, `inventory`, and `marketplace` | Direct/session-compatible; falls back to the context query pool only when no waiter URL is configured. |
| Projection wake relay source listeners | `WORKER_LISTENER_DATABASE_URL_<CONTEXT>` | Direct-only and least-privilege; never transaction-pooled. |
| Schema bootstrap, migrations, grants, and production maintenance | DOKS-exported `BOOTSTRAP_*` direct cluster URLs or Terraform/admin direct URLs | Direct-only for the DOKS session advisory lock. |
| Auth Pending Registration magic-link row locks and Invitation Acceptance attempt locks | Platform API's separate lock pool on `BOOTSTRAP_DATABASE_URL_AUTH` (Auth runtime user and TLS, port 25060), capped at 2 per API process | Direct-only: the consume holds `FOR UPDATE` through finalization and the attempt holds its session lock through the journey. Under the direct query mode this is the same URL as the runtime Auth URL, still in its own capped pool. A pooled or other-port URL leaves the pool absent and refuses only Pending Registration consumes and Invitation Acceptance attempts. |
| Realtime cleanup and retention | Runtime pool with single-statement advisory-lock usage | Transaction-pool-safe (acquire and release inside one CTE statement). |

## Audit Evidence

Approved direct/session behavior found in the repo:

- `infrastructure/platform-runtime/work-signal-composite.ts` owns `LISTEN` and `UNLISTEN` for shared work-signal waiters.
- `deployables/platform-api/src/main.ts` wires the platform control-plane work-signal store and projection-operation waits through `PLATFORM_WORK_SIGNAL_DATABASE_URL`.
- `deployables/platform-api/src/main.ts` wires realtime wake listeners through mounted context `notificationWaiterPool` entries while realtime replay reads stay on ordinary context pools.
- `infrastructure/platform-runtime/durable-job-store.ts`, `durable-job-work-units.ts`, and `control-plane.ts` wait through work-signal composite surfaces.
- `infrastructure/platform-runtime/durable-job-store.ts` accepts `notificationWaiterPool` for context-owned durable job event waits while durable job writes stay on ordinary context pools.
- `infrastructure/platform-runtime/realtime-outbox-store.ts` uses realtime notification and retention paths over runtime pools with single-statement advisory locks.
- `deployables/platform-worker/src/main.ts` already creates dedicated projection wake relay listener pools from `WORKER_LISTENER_DATABASE_URL_<CONTEXT>`.
- `infrastructure/digitalocean/platform/main.tf` keeps projection wake listener URLs on dedicated wake-listener users, checks that they do not regress to owning context users, and provisions per-context production query pools (`production_context_database_connection_pool_size_overrides`).

## Rollout Gate (completed by #4655)

Production transaction pools for runtime query traffic were enabled with these invariants held:

1. Platform work-signal waiters stay on `PLATFORM_WORK_SIGNAL_DATABASE_URL`.
2. Context-owned durable/realtime waiters stay on `DATABASE_URL_<CONTEXT>_WAITER`.
3. Projection wake relay listeners stay on `WORKER_LISTENER_DATABASE_URL_<CONTEXT>`.
4. Session-scoped schema bootstrap stays on direct/session URLs.
5. Add Terraform-managed production transaction pools only for query-safe traffic.
6. The connection-budget model counts production PgBouncer backend allocation (`pgbouncer_server_backend_allocation`) separately from direct listener, waiter, bootstrap, and maintenance demand.
7. Staging and production plan output proves no destructive database actions (no delete/replace of `digitalocean_database_cluster.postgres` or context databases/users) before setting `production_pgbouncer_ready = true`.

## Rollback

The rollback path is to restore production runtime `DATABASE_URL_*` values to direct cluster URLs by reverting `production_pgbouncer_ready` and the pooled `context_database_urls` derivation. Rolling back pooling only changes the app-query connection path; it never deletes the pools, databases, or users, and the connection budget already models both postures.
