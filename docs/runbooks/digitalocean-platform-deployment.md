# DigitalOcean Platform Deployment Runbook

The platform runtime runs on DOKS. Deployables are thin composition roots packaged as images and deployed by the platform Helm chart. Terraform owns the DOKS foundation, managed Postgres, stable DNS, catalog assets, observability, and remote state; it does not own application compute.

## State And Ownership

| Root | State key | Ownership |
| --- | --- | --- |
| `digitalocean/doks` | `doks/<environment>.tfstate` | cluster and node pools |
| `digitalocean/platform` | `landing/<environment>.tfstate` | managed Postgres, users, pools, alerts, uptime, live DOKS A records |
| `digitalocean/environment-dns` | `environment-dns/<environment>.tfstate` | durable mail, asset, and diagnostic DNS |
| `digitalocean/catalog-assets` | `catalog-assets/<environment>.tfstate` | Spaces bucket and CDN |
| `digitalocean/seed-packs` | `seed-packs/shared.tfstate` | private Observation Pack Space and bucket-scoped dev/CI keys |

Never move or remove state addresses to hide a planned destroy. Use a real backend plan and the destructive-plan approval gate.

## Preview DNS And TLS

PR previews use `pr-<number>.preview.chasesets.com`. Bootstrap shared DNS with `apply-shared-dns` and install the `preview-wildcard-tls` certificate through the DOKS add-ons workflow. Each preview deploy calls `copyPreviewWildcardTlsSecret` before it probes HTTPS. Preview cleanup is namespace and state-key scoped. Inspect the uploaded cleanup logs before removing a legacy state key by hand.

## Staging And Production Deploys

Platform Deploy renders the canonical runtime values, builds immutable images, exports environment database secrets, upgrades the `chase-sets-platform` Helm release, waits for DOKS workloads and ingress, runs projection-readiness and smoke gates, and promotes the release marker. Production remains protected by the release lock, required reviewers, deployment contract, real-state Terraform plan, and release-health gates.

The image build reuses the two native hosts (the worker's projection host and the API host) that `.github/workflows/native-release-hosts.yml` compiled in the merge queue or on main, when the release's own checkout has the same inputs. `scripts/native-release-hosts.mjs` decides per host, and accepts an artifact only from a successful job of that workflow, from a commit this release contains, on a push to main or for a merge group that merged. It refuses what a rerun of that workflow made, so do not rerun it to provide a host. A merge group's run starts with its checks and no required check waits for it; the push to main compiles what that run did not finish. The step "Look for native hosts main compiled" logs which run each host came from, or why the release compiles it, and the run summary repeats it. While such a job is still compiling a host with exactly these inputs, the step waits for it, for up to 15 minutes, and logs what it waited for and why it stopped; if the job fails or takes longer, the release compiles the host. No artifact, an expired one or any check that fails in that step only makes the build slower. After a release built from an artifact, the next release needs an artifact for that host too, or it compiles the host: the earlier image then has no layers of that compile to reuse. If the build or its boot smoke refuses a reused host, delete the artifact the step named (`native-category-host-*` or `native-api-host-*`) and run the release again, which then compiles that host. The digest does not cover the versions of the Debian packages and the rustup installer that the Dockerfile downloads, so a reused host can be built with ones up to 7 days old, which is how long an artifact is kept. A pull request preview takes its hosts the same way.

Platform Deploy, Platform Staging Reset, and Platform Registry Cleanup share the `platform-registry-mutation` GitHub Actions concurrency group so deploy and registry mutations cannot race. Registry cleanup runs only when a person starts it. Its weekly schedule is off until it deletes old manifests as well as tags, because garbage collection frees almost nothing without that and blocks releases while it runs.

DigitalOcean Container Registry garbage collection makes the registry read-only even after the cleanup job has released its GitHub concurrency group. The cleanup job therefore holds that group until `scripts/digitalocean-registry-gc-gate.mjs` observes terminal `succeeded` (a bounded 120-minute wait, polling every 60 seconds; the job timeout is 135 minutes). Only the exact provider 404 phrase `did not find an active garbage collection` means no active collection. Active, malformed, unknown, mismatched, timeout, cancellation, and provider-error observations remain fail-closed. Every writer gates immediately before its first registry mutation: production image-tree promotion and release push, the production release marker, and preview build-and-push. The create-only registry fallback is retained in the writer census and is not treated as an image write. A gate refusal is the classified `registry-gc-read-only` incident with retry-after-terminal-GC guidance; bare `unauthorized:` output alone remains `unknown`.

### Supervised Catalog Provider-Send Window

The existing Platform Deploy boolean input `catalog_provider_send_window_enabled` defaults to `false`. It supplies `CATALOG_PROVIDER_SEND_WINDOW_ENABLED=true/false` to staging API and worker only. Production and previews remain false; bootstrap, scenario-seed, and web workloads do not enroll. CLI environment settings do not enable deployed Pods. Opt-in true without `force_deploy=true` is refused. Use `force_deploy=true` for both same-SHA setup and cleanup so a deploy-scoped diff skip cannot mask the choice. "Same SHA" means the commit production serves when you dispatch: give the `production` marker commit, or a later commit on `main`, as `release_ref`. A forced commit older than the marker is refused in `Resolve deployment scope` before staging is touched (see [Forced Deploys](./doks-platform-operations.md#forced-deploys)), so a cleanup that follows later releases uses the current marker commit, not the setup's. A forced setup or cleanup Platform Deploy also redeploys production at that SHA; it does not pass this opt-in to production. Existing release authorization, credentials, and coupled-production gates still apply.

This is consumer enablement, not permission to arm or send. Execution remains owned by the supervised #7514 host and its existing audited authority.

| State | Admission and required transition |
| --- | --- |
| Off | Ordinary steady state. No ledger access. Drain pre-existing Catalog provider jobs before setup. |
| Enabled / pristine-unarmed | Only affirmative pristine authority (singleton null and no window history) permits ordinary sends. This is not armed protection. Await the setup deploy's auto-dispatched Platform Staging Advisory Evidence run, then drain its null-bound jobs before arm. |
| Armed / enabled | Host checks both API and worker rollouts, exact image digest, effective flag true, and the armed shared ledger before any provider work. Hold the supervised interval and exclude other provider refresh. |
| Terminal / enabled | Sends refuse. Termination retains ledger authority and durable job bindings. Reconcile and close the interval before considering off. |
| Verified cleanup / off | Only after no window-owned queued, running, reclaimable, or in-flight work can execute: force-deploy false and verify both workloads effectively off at the intended digest. Retain ledger and bindings; never retry old jobs after off. Ordinary work may resume only after host reconciliation. |
| Later window / terminal-retained | Re-enabling refuses until authorized re-arm. It is not pristine-unarmed; retained history must never be reset to simulate it. |
| Unavailable / unknown | STOP. Missing authority/context, stale bindings, partial rollout, or unknown cleanup never authorize work or off. |

Hold every other staging Helm mutator from setup through verified off, not merely baseline through repeat: non-opt-in Platform Deploy (automatic release-candidate dispatch, reset-triggered, or manual) renders false; Platform Staging Helm Recovery and Platform Staging Rollback Drill can restore an earlier revision's flag. Platform Staging Bootstrap Hook Drill uses `--reuse-values` but can roll workloads and quiesce bootstrap activity; preserving the flag is not an exception to this hold. Any such occurrence is STOP until host reconciliation. Managed-Postgres-CA reconciliation uses `--reuse-values` and preserves the flag, but is not evidence of both effective workloads. GitHub concurrency groups do not implement this lifecycle hold.

Exclude advisory/scenario-seed reruns and other refresh during the armed interval. `CATALOG_PROVIDER_SCOPE_REFRESH_INTERVAL_MS` is not declared in staging Helm; when absent, scheduled Provider Scope Refresh remains enabled at its 900,000 ms (15-minute) default. Before arm, the host must exclude both scheduled and operator-dispatched refresh: pause relevant providers via the existing authorized `POST /provider-scope-discovery/refresh-schedule/:providerKey/pause`, read back and verify their paused state via `GET /provider-scope-discovery/refresh-schedule`, and reconcile already-claimed and in-flight refresh work. A pause or absent interval variable alone is not drain proof. Hold this exclusion through the protected interval; resume only under the existing reconciled-cleanup authority. Unknown refresh exclusion means STOP. The setup advisory scenario seed quiesces/restores the worker and its E2E accesses deployed apps, so its completion and null-bound-job drain must precede arm.

Every outcome, including early cancellation, force cancellation, failed rollout, and runner loss, keeps STOP until the host reconciles both workloads and retained ledger/job state. Off is never automatic, periodic-only, or a substitute for interval closure. If any old work or in-flight request could still execute, or that is unknown, keep STOP and do not deploy off. A successful cleanup render alone does not prove terminal state or jobs were reconciled; the ledger remains retained independently of the Pod flag.

### Staging DNS Operations

The parent `chasesets.com` zone delegates `staging` to the child `staging.chasesets.com` zone. The child apex combines its DOKS ingress A record with Google Workspace MX/TXT records; it must never be a CNAME. `www`, `marketplace`, and `admin` are also A records targeting the DOKS load balancer. The environment DNS root owns mail, asset, and diagnostic records, while the platform root preserves the live routing resource addresses.

Retain the incident history that explains this shape: on May 17, 2026, a provider-managed alias left the staging root in `CONFIGURING`; on May 26, 2026, treating the delegated child apex as a subdomain reproduced `DomainZoneInvalid` and `DomainCNAMEMismatch`. Those retired attachment modes must not be reintroduced. When staging DNS regresses, verify delegation, exact-name MX/TXT coexistence, and equality between every live A record and the DOKS load-balancer address.

## Staging PostgreSQL capacity

Land the staging reset safeguard first. Keep other infrastructure changes out of the capacity release. The saved plan must update only the existing staging primary, increasing it to the verified `db-s-6vcpu-16gb` tier with at least 296960 MiB of storage. Terraform never shrinks storage. After apply the deployment checks the same primary ID, online status, tier and at least 296960 MiB before starting application rollout. Confirm the staging smoke as well before enabling more listeners.

If verification fails, stop. Check the apply result and any errored state before using read-only cluster metadata to distinguish an unfinished resize from a failed lookup. Do not manually replay the apply, recreate the cluster or roll back to a smaller plan. This is not a global deployment pause: subsequent automatic releases generate a fresh guarded plan and repeat the provider check. Keep dependent changes held until verification passes. If the primary settles at the 16 GiB tier with a smaller disk, the reviewed storage-only correction must land and pass its guarded plan before resuming.

## Runtime Profiles And Databases

`landing`, `proof`, and `public` control mounted runtime slices and public exposure. Database lifecycle is a companion track to runtime profile migration, not a side effect of it. Review `provisioned_context_names`, `active_runtime_context_names`, and the exposed route set independently.

### Served Marketplace (Not Public)

The served marketplace is a `proof` deployment with `PRODUCTION_MARKETPLACE_SERVED=true` and `PRODUCTION_MARKETPLACE_PUBLIC_ENABLED=false`. It is not a fourth runtime profile and does not satisfy or read any public-launch approval. Terraform's `marketplace_served` local owns the marketplace domain, live A record, and uptime-check decision; the Helm renderer uses the same environment posture for ingress and certificate names. Registration remains invitation-gated and marketplace indexing remains disabled.

Enter the posture by setting `PRODUCTION_MARKETPLACE_SERVED=true` in the production GitHub Environment, leaving `PRODUCTION_RUNTIME_PROFILE` unset, and running Platform Deploy. Hold all account admission until the deploy smoke artifact is green; on failure, admit nobody and leave the posture. Only then admit accounts, either by creating the account through the production admin workflow and issuing an Identity invitation, or by admitting the person's waitlist signup in a controlled wave. Do not run ad-hoc Terraform or mutate DNS directly.

Leave the posture by setting `PRODUCTION_MARKETPLACE_SERVED=false` and redeploying. Keep `PRODUCTION_MARKETPLACE_PUBLIC_ENABLED=false` to return to landing. For a later public launch, first disable the served switch, complete the Marketplace Production Promotion gates, then enable the public switch; the two switches are intentionally mutually exclusive.

Topology/release-health evidence for profile migration must include connection-budget changes, bootstrap success, query and listener key parity, projection readiness, and projection rebuild for derived read models when a newly activated context lacks compatible read state. For Discovery's search, that is a rebuild of the Search Index through Projection Operations; the [identity-term population](marketplace-production-promotion.md#identity-term-population-receipt) of 2026-10-13 is done.

## Production standby proposal

In a quiet window, use **Platform Postgres Convergence Preflight** on trusted `main` with inspection `standby`, environment `production`, current verified major `16`, and the verified primary UUID. This uses the read-only provider credential and a nonlocking targeted refresh. It proposes two nodes without setting any approval variable. Expect one in-place node-count change on the current primary and 22 unchanged context databases. No raw plan is published. A missing, refused or stale receipt is a stop.

This is not an apply or approval. Record the successful run and explicit cost approval before proposing production configuration. The full release plan must independently confirm the same transition without other changes. Keep reads on the primary, verify provider health and recovery evidence, and rehearse reconnect behavior before relying on redundancy. Do not combine this with resizing, a major upgrade or other infrastructure changes.

## Managed PostgreSQL Major Upgrades

Use a verified encrypted logical backup of the existing primary before any required patch or major upgrade. Check DigitalOcean's compatibility result for the target major, upgrade the same primary once in a quiet release window, and verify it is online on the new major through both the provider and TLS-verified SQL. Compare the database inventory and run the application smoke checks before reconciling Terraform. If the provider response is ambiguous, reconcile its status instead of replaying the submission. See [DigitalOcean's major upgrade guide](https://docs.digitalocean.com/products/databases/postgresql/how-to/upgrade-version/) for compatibility and the prior-version restore limitation.

Run **Platform Postgres Convergence Preflight** from `main` with the environment, the verified major, and the original primary UUID from the upgrade receipt. Run staging first. The job uses existing GitHub environment credentials, refreshes only the managed PostgreSQL plan from that environment's remote state with locking disabled, and reports a sanitized `no-op` only when the exact primary and requested major match and no resource would change. It does not apply, lock or write remote state, or publish the raw plan.

The default `convergence` inspection proposes the version you supplied against trusted `main`; it does not execute PR code or accept a candidate ref. It covers only a version-only configuration change, not changes to sizing, topology, provider or other resources. Do not run it during a deploy. After it passes, reconcile the desired major in reviewed Terraform and use the normal full release plan and guards. A preflight failure or an unexpected change in the full plan is a stop, not an instruction to upgrade through Terraform.

## Staging Reset And Recovery Drills

Platform Staging Reset is a separately authorized, destructive operation, not part of a release. Run the [staging refresh preflight](staging-representative-commerce-state.md) and arrange a quiet window with staging clients drained. Dispatch only from main with `reset staging`. The workflow checks the original online cluster against Terraform before changing DNS, then recreates context databases, users, pools, grants and staging Catalog assets. It retains the managed cluster, its alerts, destroy protection and DOKS routing. A new cluster may not qualify for the existing plan. Before starting, retain the exact staging application SHA and all four verified image digests. Reset does not deploy. After recreation use [staging-only recovery](release-process-evolution.md) with those receipts. Verify credential rotation, staging smoke and the applied marker before resuming clients. Do not use a general release to finish a reset.

If the cluster is absent, the plan differs, or a reset is interrupted, stop and inspect the last successful step and live state. Do not rerun a partial reset or create a replacement cluster. Use the reviewed database restore, Helm recovery, bootstrap-hook and rollback drill paths, not ad-hoc applies.

For a real loss of application compute or production database integrity, follow the complete [DOKS catastrophe-recovery contract](./doks-platform-operations.md#catastrophe-recovery-contract). It covers incident locking, managed-Postgres PITR, recovery from a retained `cs-prod-rp-*` fork, the source-owned Helm rollback command, mandatory revision evidence, verification, and durable reconciliation. App Platform is not a fallback.

When a platform apply fails or is cancelled and Terraform leaves an `errored.tfstate`, the deploy stores it in the private Terraform state bucket and verifies the stored copy. See [Terraform Errored State Recovery](#terraform-errored-state-recovery).

## Stateful Destroy Guard Override

Durable resources use `prevent_destroy`. A deliberate rebuild requires owner confirmation and a temporary source edit locally; never commit a disabled guard. Production replacement requires its own incident or migration plan.

## Destructive Change Approval

The App Platform applications were destroyed in staging and production on 2026-07-19 under [#4055 App Platform decommission + Terraform/module cleanup](https://github.com/chase-sets/chase-sets/issues/4055). No removal is pending, and **Platform Deploy** no longer has a plan-only mode for one.

**Platform Deploy** refuses a destructive change in its staging or production platform plan unless `.github/deployment/production-destructive-change-approved.md` holds an active approval with the exact fingerprint of the current plan and the address of every resource it deletes. The pull request plan for the production cluster reads the same file. **Platform DOKS Foundation Apply** does not read it and refuses every destructive change, with one exception: a staging plan whose only destructive change is replacing the disposable preview node pool.

The refusal prints the expected fingerprint only when the file holds an active approval that lists at least one address. With `Approval state: no-active-approval`, or without the file, it lists resources and their actions but no fingerprint. In that case compute it from the plan's JSON with `destructiveChangesApprovalFingerprint(destructiveResourceChanges(plan))` from `scripts/terraform-plan-inspection.mjs`.

The format has no pending state, so write a new approval only after the owner has posted it. Never reuse an earlier fingerprint, never use `terraform state rm`, and never enqueue the pull request that removes a resource before approval.

## Terraform Errored State Recovery

If an apply errors after provider mutation, stop automatic retries. Compare the errored state, remote state, DigitalOcean inventory, and the reviewed plan. Repair by import or source correction; do not force-unlock unless the lock owner is proven dead.

Do not run `terraform state push`, with or without `-force`. The errored state is for comparison only: it can be older than the remote state, and a push replaces the whole state. If import and source correction cannot repair the state, stop and ask the owner to approve a reviewed repair.

The failed run's summary names the errored state's key, `recovery/<environment>/<run id>-<attempt>.tfstate` in `chase-sets-terraform-state`. If it says `Not stored`, no verified copy exists: work from the remote state and the provider inventory. The write may still have succeeded before the check failed, so list that key's versions and delete them with the commands below.

A cancelled or timed-out job also tries to store the file, but this is not guaranteed. The runner can stop Terraform before it writes an `errored.tfstate`, and GitHub ends the job about five minutes after the cancellation. If the summary has no errored state entry, or says Terraform left none, check the key, then compare the remote state with the provider inventory before any retry.

When the summary says `Stored and verified`, read the object with the Terraform state credentials, on a trusted machine only, and never paste or upload its contents:

```sh
aws s3api get-object --bucket chase-sets-terraform-state --key '<recovery key>' --endpoint-url https://nyc3.digitaloceanspaces.com errored.tfstate
```

Nothing expires these objects. When recovery is complete, delete the local file and the object. The bucket is versioned, so list the key's versions and delete each one:

```sh
aws s3api list-object-versions --bucket chase-sets-terraform-state --prefix '<recovery key>' --endpoint-url https://nyc3.digitaloceanspaces.com
aws s3api delete-object --bucket chase-sets-terraform-state --key '<recovery key>' --version-id '<version id>' --endpoint-url https://nyc3.digitaloceanspaces.com
```

## DigitalOcean API Token Scope Inventory

- `DIGITALOCEAN_READONLY_TOKEN` is for inventory, drift, and diagnostics.
- `DIGITALOCEAN_REGISTRY_TOKEN` is for registry cleanup only.
- Environment `DIGITALOCEAN_ACCESS_TOKEN` performs environment-scoped Terraform and Kubernetes operations.

Spaces and Terraform-state least privilege remain separate follow-up work.

## Validation

Before publishing an infrastructure change, use the ordinary lane pre-push set. The ordinary lane pre-push set is changed-file Prettier, `pnpm run format:check -- --changed`, `pnpm run typecheck:changed`, named non-DB focused tests, and `scripts/check-structure/issue-reference-comments.test.mjs` when non-test source changed. Prettier is `--write` on committed changed files. The scoped `typecheck:changed` runs without heavy admission; hosted exact-head `Typecheck` remains authoritative. Exit 3 from `typecheck:changed` means full Typecheck is required and no local compiler ran; disclose it as not executed, not a pass. Keep Terraform format/validate for each changed root and `pnpm run check:github-actions-runtime` as named focused infrastructure checks. On concurrent-lane hosts, set `CHASE_SETS_LANE_MODE=1` for local Vitest commands. Lanes run no `verify:*` gate (including `verify:static:scoped`), local DB test, workspace-wide or full battery, or other unadmitted heavy command; hosted CI owns full Static, Typecheck, Unit and DB Profile proof. Apply the `full-ci` PR label when broad workflow or infrastructure coverage is required.

See [DOKS Platform Operations](./doks-platform-operations.md) for deploy, diagnostics, rollback, bootstrap-hook drill, ingress, certificate, and secret-rotation procedures.
