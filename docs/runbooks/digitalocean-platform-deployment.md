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

The Dockerfile's target `native-platform` is the same product image without Node: the two native hosts, the picture maker with its library, the schema, the agent apps' pages, and `sh` and `sleep` with the C libraries they need. It can run an API and a worker that are native alone, and the native bootstrap Job; whatever still calls Node needs the ordinary image. No release or environment uses it. Run the workflow `.github/workflows/native-platform-image.yml` by hand after a change to either: it builds both, and `scripts/native-platform-image.mjs` refuses any file it does not name, Node under any name, and a program that the image's user can change.

Platform Deploy and Platform Staging Reset share the `platform-registry-mutation` GitHub Actions concurrency group, so two of them cannot run at the same time.

A garbage collection started by hand makes the DigitalOcean Container Registry read-only. Every writer therefore asks `scripts/digitalocean-registry-gc-gate.mjs` immediately before its first registry mutation: production image-tree promotion and release push, the production release marker, and preview build-and-push. The provider 404 phrase `did not find an active garbage collection` means no active manual collection. Automated collection does not make the registry read-only. The gate treats the exact 412 response that manual collection is unavailable because automated collection is enabled for that registry as writable, with reason `automated-garbage-collection`. This does not prove a manual collection succeeded, and its wait refuses rather than relying on an empty history list. Active, malformed, unknown, mismatched, timeout, cancellation, and other provider-error observations remain fail-closed. The create-only registry fallback is retained in the writer census and is not treated as an image write. An active manual collection is the classified `registry-gc-read-only` incident with retry-after-terminal-GC guidance; bare `unauthorized:` output alone remains `unknown`.

### Registry Cleanup

**Platform Registry Cleanup** deletes images by digest in all four image repositories, when they were pushed more than 14 days ago and do not belong to one of the newest 250 releases. An index stays or goes together with its images, and an image with a tag the cleanup does not know stays. Both numbers are constants at the top of `scripts/digitalocean-registry-cleanup.mjs`.

The cleanup does not ask the clusters what they run. Production gets only what staging ran before, and the cleanup deletes nothing unless production's release is among the newest 200. What it deletes is gone:

- A release that is no longer kept can come back only by building it again.
- A staging-only recovery can bring back a release that is no longer kept, as long as its images still exist. A cleanup can then delete them, and staging cannot pull them when a pod moves to another node. That lasts until the next release, and we accept it. Production is not affected.
- A pull request's preview whose image is older than 14 days cannot pull it again when its pod moves to another node. The next push to the pull request builds a new one.

It starts no garbage collection and does not wait for releases. Deleting a manifest frees no storage by itself: [DigitalOcean's automated garbage collection](https://docs.digitalocean.com/products/container-registry/how-to/clean-up-container-registry/) reclaims storage later when enabled. To enable or disable it, use **Settings > Feature Preview > Container Registry Automated Garbage Collection** in the DigitalOcean control panel. Switch it on only while no manual collection runs. A release whose checkout is older than this gate change, as in a recovery or rollback, is refused when it has to push an image or a new marker; switch automated collection off for that run. Never start a manual collection that deletes untagged manifests: previews can run from an image without a tag.

1. Run it with `dry_run` set to `true`. The run summary shows, per repository, what stays, what can be deleted, what this run would delete and the oldest release it keeps. The artifact names every manifest.
2. For the first batches, look at what staging and production run and check that it is one of the kept releases. Later runs do not need this. Do not deploy, recover or roll back to an older release while a cleanup runs.
3. Run it with `dry_run` set to `false` and the confirmation text. `limit` can only lower how many manifests the run deletes. Manifests with no tag, parent or child go first, then the oldest images.

It deletes nothing unless production's release has an image in all four repositories and each listing is whole. A listing is refused when its length differs from the registry's own count, when a page lacks that count or has another one, or when a manifest appears twice, has no real date or lacks its digest or contents. A push can cause that for a moment. The registry itself can also list one manifest twice and leave out another with the same time where a page ends. The cleanup therefore lists up to six times, each time with pages of another size, before it gives up.

The listing could still leave out that an image belongs to an index. So before it selects anything, the cleanup reads every index and image that stays from the registry itself, and every image that an index names stays too. It deletes nothing when one of them cannot be read, when an index names an image that the listing lacks, or when an index is inside another one. This takes about four minutes and does not count towards the API's limit of 5,000 requests an hour.

It works through one repository after the other, in small chunks, and lists the repository again before each chunk. A manifest that was tagged, pushed again or added to another index since the plan stays, and the summary counts it. The run stops at the first failed deletion and when an image that had to stay is gone. Read the reason in the run summary and start with a dry run again; the artifact names what it already deleted.

It can delete an image shortly after someone tagged or deployed it. Reading the largest repository takes about half a minute, and then the cleanup deletes for up to two minutes. The last deletion can take two more, and a slow registry makes the reading longer, because each page may take up to a minute. A deploy that takes up an image older than the kept ones in that time fails at its image check or in its rollout. A new release run, not a rerun of the failed jobs, builds a missing image again.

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

The [DigitalOcean OAuth scope inventory](../../.github/digitalocean-oauth-scopes.json) is the exact grant list for those three tokens. Follow [automatic DigitalOcean token rotation](./credential-rotation.md#automatic-digitalocean-token-rotation) to seed, prove and activate replacements. Do not change a release secret to an unproven DEPLOY candidate.

Spaces and Terraform-state least privilege remain separate follow-up work.

## Validation

Before publishing an infrastructure change, use the ordinary lane pre-push set. The ordinary lane pre-push set is changed-file Prettier, `pnpm run format:check -- --changed`, `pnpm run typecheck:changed`, named non-DB focused tests, and `scripts/check-structure/issue-reference-comments.test.mjs` when non-test source changed. Prettier is `--write` on committed changed files. The scoped `typecheck:changed` runs without heavy admission; hosted exact-head `Typecheck` remains authoritative. Exit 3 from `typecheck:changed` means full Typecheck is required and no local compiler ran; disclose it as not executed, not a pass. Keep Terraform format/validate for each changed root and `pnpm run check:github-actions-runtime` as named focused infrastructure checks. On concurrent-lane hosts, set `CHASE_SETS_LANE_MODE=1` for local Vitest commands. Lanes run no `verify:*` gate (including `verify:static:scoped`), local DB test, workspace-wide or full battery, or other unadmitted heavy command; hosted CI owns full Static, Typecheck, Unit and DB Profile proof. Apply the `full-ci` PR label when broad workflow or infrastructure coverage is required.

See [DOKS Platform Operations](./doks-platform-operations.md) for deploy, diagnostics, rollback, bootstrap-hook drill, ingress, certificate, and secret-rotation procedures.
