# Deployable Profile Database Companion

Issue: #3227

Deployable profiles control which runtime slices are mounted, exposed, and running. Database provisioning controls which durable context databases and users exist. Those are separate lifecycle decisions.

## Context Sets

- `provisioned_context_names`: durable databases and users Terraform manages.
- `active_runtime_context_names`: contexts mounted by the selected API and worker profile.
- `exposed_route_context_names`: contexts reachable through ingress for the selected production mode.

An active runtime context may be source-only. Source-only contexts provide a pool and may reconcile explicitly profiled bootstrap data without mounting their APIs, subscriptions, workers, or routes, so they belong to `active_runtime_context_names` but not `exposed_route_context_names`.

Production may pre-provision the full canonical context database set while staying in landing mode. Creating a database/user does not expose a route, run a worker, or promote marketplace behavior. Preview and staging can stay disposable because their cleanup workflows own their databases.

## Migration Sequence

1. Define the typed runtime profile contract (#3212).
2. Separate provisioned, active, and exposed context sets (#3223).
3. Guard durable production database deletes/replacements (#3224).
4. Publish profile-aware connection budget output (#3225).
5. Converge production query traffic onto managed transaction pools once session-safety proof and waiter splitting are complete (#3226, #3234; landed by #4655 with production query pools and `production_pgbouncer_ready = true`, waiter/listener/bootstrap traffic direct).
6. Cut over profiled API and worker topology (#3213-#3217).
7. Update topology fitness and remove retired deployables only after release-health evidence is clean (#3218, #3219).

## Restore Expectations

- Projection/read-model drift: rebuild or replay from canonical source events.
- Managed Postgres cluster/database incident: use DigitalOcean PITR/backups into a new cluster.
- Schema work that can change stored rows (a drop, truncate, column change, rename, data step, or an `UPDATE` or `DELETE` in a migration or in the code that stores events) and code that deletes or rewrites events: create a pre-release restore-point fork and record the fork in release health. `scripts/production-recovery-mode.mjs` decides this from the statements a release adds or changes; the [DOKS operations runbook](../runbooks/doks-platform-operations.md) has the full rule and its limits.
- Every other change, including money code, code that reads or appends events, runtime profile, route exposure, worker runner and connection-budget changes: do not create a restore fork by habit; rely on retained context databases plus PITR/backups. PITR reaches any second inside the restoration window; a ready fork only saves the minutes it takes to bring one online.

## Evidence Checklist

Every production profile/topology migration record should include:

- selected production mode, API runtime profile, and worker profile;
- provisioned, active runtime, and exposed route context counts;
- `connection_budget_profiles` headroom for landing, proof, and public modes;
- production PgBouncer posture and the direct-only listener/waiter exceptions;
- destructive database guard result and any exact reviewed override addresses;
- restore posture: projection rebuild, PITR/backups, or precreated fork.
