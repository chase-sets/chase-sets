# Production PgBouncer Session-Safety Audit

Issues: #3226, refreshed by #3342, landed by #4655

## Decision

Provisioning the DigitalOcean transaction-mode PgBouncer pools and routing query traffic through them are separate decisions. Staging uses pooled query URLs. The production DOKS exporter selects the runtime `DATABASE_URL_*` posture with `--query-connection-mode`: direct until [#12538 Route production DOKS query traffic through the existing PgBouncer pools](https://github.com/chase-sets/chase-sets/pull/12538) is approved and deployed. Session-level locks and `LISTEN` paths require direct connections.

The budget below models the pooled posture, not the live connection count. Work-signal, context-owned waiter, relay-listener and schema-bootstrap traffic stays direct or session-compatible in either query mode.

The #3342 refresh set the convergence direction (`production_pgbouncer_ready = false` until plan evidence existed); #4655 flips it true. Server-side pool sizes cap cluster backends regardless of client count, so KEDA burst worker scaling (#4057) stays budget-safe: production rolling-deploy overlap demand is 61/94 on `db-s-2vcpu-4gb` (including 4 direct Auth pending-registration lock backends; 67/94 with the wave-2 direct-listener proposal), below the 80% (75) tier-upgrade trigger. Adding `platform-worker` instances adds zero pooled cluster backends to that envelope; each added `platform-api` process adds its direct backends: 4 waiter listeners plus 2 capped Auth lock backends.

## Source Rules

- DigitalOcean managed PostgreSQL exposes separate client and backend connection concepts for connection pools. Backend pool size consumes the database cluster connection budget.
- DigitalOcean transaction-mode PgBouncer queues work by transaction and is useful for many idle clients.
- Session-level PostgreSQL behavior, including listen/notify and session advisory locks held across statements, must stay on direct or session-compatible connections.
- `pg_dump`, schema bootstrap, grant, migration, and admin/maintenance paths must bypass transaction pools.

## Session-State Audit (#4655)

These are the audited mechanisms, not a blanket assertion of pool safety. Customer Feedback retention and Pricing product rounds require [#12544 Hold customer feedback retention and pricing round locks as row leases](https://github.com/chase-sets/chase-sets/pull/12544) before pooled operation. Older builds hold session locks across statements on query clients.

- `infrastructure/event-core-postgres/event-store.ts` acquires the global append lock with `pg_advisory_xact_lock` (transaction-scoped per #3636), released at commit — pool-safe.
- `infrastructure/platform-runtime/realtime-outbox-store.ts` acquires the outbox append lock with `pg_advisory_xact_lock` — pool-safe.
- `infrastructure/platform-runtime/realtime-outbox-store.ts` retention prune acquires `pg_try_advisory_lock` and releases `pg_advisory_unlock` inside a single CTE statement (one implicit transaction, one backend) — pool-safe.
- Channels Sync Run composition (`bounded-contexts/channels/features/tcgplayer-csv/api/runtime.ts`) takes `pg_advisory_xact_lock` on its composing transaction, released at commit; the committed run then refuses later compositions as outstanding. The key is the one the previous release locked per session, but that is not reliable exclusion against an old worker during a rolling deploy or rollback: the two exclude each other only on different server backends, and on the size-1 Channels pool they share one, where the previous release never excluded its own workers either. That residual overlap lasts one rollout or rollback, and composition makes no remote call (#12537).
- Channels eBay account-deletion consumption (`bounded-contexts/channels/features/ebay-account-deletion/api/consumer.ts`) spans remote revocation, so it holds a row lease (`infrastructure/event-core-postgres/row-lease.ts`) in `channels_ebay_account_deletion_leases` instead of a session lock. Each lease statement is a single autocommit statement, the holder renews it while working, and it needs no direct backend. The holder confirms the lease on the server before each remote revocation and fences its local completion transaction on the lease row (`FOR SHARE`), so a holder that lost the lease writes nothing and a takeover waits for an in-flight completion. Each confirmation before a remote revocation, and that transaction, also try the previous release's session lock key as a shared transaction lock, so the holder's own concurrent fenced transactions do not refuse each other, and refuse while an exclusive session lock is visibly held; the receipt then stays for a later batch. This is not exclusion: the try conflicts only with a session lock held on a different server backend, so on a transaction pool it cannot see one taken on the backend the try happens to get, and an old worker can take the session lock after a confirmation, during the revocation or between two fenced commits. An old and a new worker can therefore overlap for one rollout or rollback; that is harmless because both revoke the same grant (#12537).
- `catalog/features/operator-session/api/operation.ts` `withOperatorSessionBackend` (operator grants and serialized observation writes) takes `pg_try_advisory_xact_lock` in a transaction on the Catalog query pool and runs the guarded work in that transaction, its own transactions as savepoints. A waiter retries in fresh transactions within the 5 s deadline, so it holds no backend between attempts (#12537); pool-safe.
- `auth/features/invitation-acceptance/api/attempt-store.ts` keeps a session `pg_try_advisory_lock`, because the journey commits checkpoints and waits on Identity between them. It takes the lock on the separate direct Auth lock pool (see the table below), never on pooled traffic; without that pool the attempt is refused (#12537). The lock pool opens connections only for Pending Registration consumes and Invitation Acceptance attempts, capped at 2 per API process. Budgeted capacity: [push-wake-connection-budget.md](push-wake-connection-budget.md) already counts these direct Auth locks at 2 per API process (4 while rolling), and production at 2 steady and 4 rolling. Newly enabled production demand: that budget assumes pooled query traffic, but production keeps direct query URLs until [#12538 Route production DOKS query traffic through the existing PgBouncer pools](https://github.com/chase-sets/chase-sets/pull/12538), so until then these up to 2 lock backends per API process (4 while rolling) come on top of production's current direct query connections.
- Schema bootstrap (`infrastructure/bounded-context-runtime/schema.ts`) holds a session advisory lock and sets `lock_timeout` across statements. Migrations, representative commerce and admin-QA seed commands use direct bootstrap URLs, not steady-state query connections. The native projection runner's session `search_path` also uses direct Catalog, Discovery and control URLs (see [connection budget](push-wake-connection-budget.md)).
- The worker startup Settlement schema bootstrap selects `BOOTSTRAP_DATABASE_URL_SETTLEMENT` into a short-lived direct pool and closes it before activating marketplace label postage. Ordinary worker Settlement queries remain on `DATABASE_URL_SETTLEMENT`; standalone local startup may use its direct query URL when no bootstrap URL is exported.

**Timeout settings and remaining contention**

- Identity's eligibility horizon (`account-management/api/fences.ts`) runs `SET LOCAL statement_timeout = '2s'` and the gap-safe read in a separate short transaction. Commit or rollback restores the previous timeout and releases the global append fence before the command continues. The second checkout is accepted contention under [#12536 Stop runtime transactions from checking out a second client from the same size-1 pool](https://github.com/chase-sets/chase-sets/issues/12536): Identity has 2 production and 3 staging backends. Simultaneous commands can exhaust these slots. The 2 s client checkout deadline does not bound a server-side queue.
- **Residual session setting:** `infrastructure/event-core-postgres/pool.ts` calls `set_config('idle_in_transaction_session_timeout', $1, false)` on connect. API and worker query pools configure 15 s. Under transaction pooling that setting can persist on a reused backend and need not reach the next transaction on that client. The transaction and projection helpers apply a transaction-local value as well. Do not rely on the session default for pooled traffic.

`pg_notify` emission is a transaction-pool-safe wake hint; durable event rows remain authoritative.

## Current Traffic Classes

| Class | Current path | Pooling posture |
| --- | --- | --- |
| Bounded-context API and worker query traffic | `DATABASE_URL_<CONTEXT>` and `PLATFORM_CONTROL_DATABASE_URL` | Staging pooled; production follows the deployed exporter's query mode. |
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

## Rollout Gate

Production query routing must preserve these invariants:

1. Platform work-signal waiters stay on `PLATFORM_WORK_SIGNAL_DATABASE_URL`.
2. Context-owned durable/realtime waiters stay on `DATABASE_URL_<CONTEXT>_WAITER`.
3. Projection wake relay listeners stay on `WORKER_LISTENER_DATABASE_URL_<CONTEXT>`.
4. Session-scoped schema bootstrap stays on direct/session URLs.
5. Add Terraform-managed production transaction pools only for query-safe traffic.
6. The connection-budget model counts production PgBouncer backend allocation (`pgbouncer_server_backend_allocation`) separately from direct listener, waiter, bootstrap, and maintenance demand.
7. Staging and production plan output proves no destructive database actions (no delete/replace of `digitalocean_database_cluster.postgres` or context databases/users) before setting `production_pgbouncer_ready = true`.

## Rollback

The rollback path is to restore production runtime `DATABASE_URL_*` values to direct cluster URLs by reverting `production_pgbouncer_ready` and the pooled `context_database_urls` derivation. Rolling back pooling only changes the app-query connection path; it never deletes the pools, databases, or users, and the connection budget already models both postures.
