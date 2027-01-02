# DOKS Platform Operations

This runbook is the current runtime-compute operating guide for staging and production.

## State And Names

| Item | Value |
| --- | --- |
| Helm release | `chase-sets-platform` |
| Namespace | `chase-sets-platform` |
| Ingress controller | `ingress-nginx` |
| Runtime secret | `chase-sets-platform-runtime` |
| Bootstrap hook | Job `chase-sets-platform-chase-sets-platform-platform-bootstrap` |

Use the environment-specific kubeconfig output from the DOKS Terraform root. Never reuse staging credentials for production.

## Runtime XL Node Pool

Staging has a separate `runtime-xl` node pool for migrations that need more memory than the default pool. It is untainted, so ordinary platform workloads can schedule there while the pool is enabled. Before removing or resizing it, cordon and drain its nodes, confirm every workload is ready on the default pool, and then apply the Terraform change. Terraform intentionally does not automate this drain because eviction timing and disruption evidence require an operator decision.

## Production's Two Runtime Nodes

`platform-api` and `platform-worker` never share a node in production (`productionNodePlacement` in `scripts/render-platform-helm-values.mjs`). The worker has a lower priority than every other pod, so any pod that has no other place may push it out. When only one node is left, the API, the three Corten apps and the add-ons fit on it, and the worker leaves it or stays `Pending` until the second node is back. Nothing it does is lost: jobs, projections and mail go on from where they stood. Until then listings, search and orders show what was last applied, and nothing is sent to a sales channel.

During a release the worker may be `Pending` for some minutes while an API pod stands on each node. A worker that stays `Pending` with "didn't match pod anti-affinity rules" or "Insufficient memory" means that a node is missing or cordoned, or that the other pods on its node now request more than before. Compare `kubectl describe node` for both nodes, and restore the missing one; do not lower the requests to get past it. Drain one node at a time, and expect the worker to stop while the API moves to its node: the API starts once the worker has ended, which the worker may take up to 180 s for.

A change to the worker's Deployment outside a release stops the old pod before it starts the new one, because a second worker would need the API's node.

To take the rule back, remove `nodePlacement`, `priorityClass` and `strategy` of `platform-worker` together and render the values again. Kubernetes does not change the value of an existing PriorityClass, and the chart names the class after the component, so another value also needs another name in `templates/priority-class.yaml` and `_helpers.tpl`.

## Preview Node Pool

Terraform targets `s-8vcpu-16gb` for the dedicated staging preview pool with a 0-3 autoscale bound. A merge does not resize the live pool. Check the census for the observed size. Nodes carry the `chase-sets.com/preview-only=true:NoSchedule` taint, and preview workloads supply the matching toleration plus the `chase-sets.com/pool=preview` nodeSelector. The pool uses `min_nodes = 0`, so it can scale to zero. Staging runtime workloads must never tolerate the preview-only taint.

The generated `infrastructure/helm/platform/values.preview.yaml` sets memory request = limit for the current workloads: platform-api 1408Mi, platform-worker 960Mi, preview-postgres 512Mi, and platform-bootstrap 896Mi. Each value is `max(floor, ceil-to-64Mi(1.15 × S))`, using the D5-R `max(N, H, L)` measured-byte inputs in [the sizing table](https://github.com/chase-sets/chase-sets/issues/9963#issuecomment-6841791017). Floors are 256Mi for web and 512Mi otherwise. CPU requests are 100m (bootstrap 250m), with no CPU limit. The platform-api pod's second container, `platform-api-native`, has a fixed size of its own: it requests 32Mi and 25m, and is limited to 160Mi and one CPU. Its 32Mi comes on top of platform-api's 1408Mi and is counted in `R` below. The generated comment records census run 43338035023/1; historical samples and retained report floors remain part of S. The census still recognizes old public-web, marketplace and admin-web pods, but does not require reservations for them in the current overlay. Previews run no admin app: the preview admin host sends every path to platform-api. All PR, gate and verify deploys load this overlay through `DEPLOYMENT_ENVIRONMENT=preview`; staging and production values do not change.

Stacks share nodes. The memory requests decide how many fit, and each release prefers the node its other pods run on. The preference is not required, so a stack whose node has filled up continues on another node. Preview pods carry `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"`, so the autoscaler does not empty a node by moving a running preview. Every preview is a fresh install: PR deploys reset their namespace; verification namespaces include run ID and attempt. A run cancelled by a newer push deletes its namespace unless the PR has the `preview` label. There is one Helm upgrade/install and no preview deploy retry or surge. The postgres Deployment hook (-40) stays running while the bootstrap Job hook (-20) executes, and bootstrap is deleted on success before the two Deployments start. The fresh-install bound is `R = V(previewPostgres) + max(V(bootstrap), sum(steady-state Deployments)) = 2912Mi`: hook-phase requests total 1408Mi and steady-state requests total 2912Mi.

Capture `node ./scripts/preview-pool-census.mjs --mode snapshot --values infrastructure/helm/platform/values.preview.yaml --out artifacts/preview-pool-census.json` using the staging preview context. The census workflow supplies the same `--values` argument. Record current allocatable, non-preview requests, and spare (`allocatable − nonPreviewRequests − R`) per preview node, not the historical 8 GB capacity. `perNode` is how many times R fits into `allocatable − nonPreviewRequests` on a Ready node, otherwise 0. `N.live` subtracts the preview namespaces already on each node; a stack spread over two nodes counts on both. `N.maxNodes` extrapolates the least measured per-node fit to `max_nodes = 3`. No Ready-node evidence means no claimed capacity. If R does not fit, stop for a spend decision; do not reduce the approved reservation formula.

Beyond N, pods remain Pending with `FailedScheduling` (`Insufficient memory`) until the autoscaler adds a node or, at three nodes, until a preview ends. A stack that waits too long fails: postgres does not block Helm, but the bootstrap Job fails on its `activeDeadlineSeconds: 890` inside the 15m Helm timeout, triggering atomic rollback (a Helm version that waits on postgres instead times out and rolls back). Concurrent overflow can partially admit and fail multiple installs without evicting running previews. An unplanned in-place upgrade can remain Pending and roll back, not evict another preview.

The Pending postgres hook survives rollback and can take the next free node. Platform PR releases its own namespace under the per-PR lock if the deploy step fails or is cancelled, including during workload readiness checks after Helm returns. Failures collect deploy diagnostics first; cancellation may skip them. A later smoke failure preserves the successful deployment. This step never touches DNS or Terraform state.

Cluster checks are automatic for deployment changes. Keeping a review site is opt-in: add the `preview` label before the PR run. After both smoke checks pass and the connection snapshot runs, the deploy job releases only the namespace it reset and installed under its lock. It keeps the site if the label was present on the event or on a fresh read of the open PR, or if it cannot confirm the same repository, head and labels. This is not a sweep of other open previews.

A failed deletion after successful smoke does not fail the deployment check. The post-merge recheck still runs unless the same PR's successful job explicitly confirmed removal. Check the job summary for release confirmation, not just the smoke result.

If the runner is lost or deletion fails, the hook can remain until the next PR deploy resets its namespace. Check the census before retrying. Use `platform-preview-cleanup.yml -f pr_number=<n>` only with authorization after confirming the install failed, no newer deployment is running and there is no working review environment. For a closed PR use the closed-only recheck below. Verify the namespace is gone with another snapshot.

Equal memory limits and requests prevent preview workload memory from exceeding its scheduled reservation and driving workload-induced memory-pressure eviction. This does not promise Kubernetes Guaranteed QoS (CPU has no limit). `OOMKilled` above a container limit is a sizing error, not a successful result. Non-workload memory exceeding the node reserve, legacy unreserved pods, ephemeral-storage eviction and autoscaler scale-down drains remain possible. Older BestEffort previews remain first to be evicted until redeployed; list legacy-pod evictions separately.

After merge, the authorized host runs the [reservation fixture](https://github.com/chase-sets/chase-sets/issues/9963): first one manual verify run green alone (otherwise stop); then take a snapshot and use its free count as K, with K at least 1 (otherwise await retirement). Start a 60-minute census sample, dispatch K manual verify runs, and wait for each deploy step to succeed before dispatching one overflow run. Capture every run ID and job result, census artifacts, autoscaler status and node list, then a final snapshot. The K runs must be green; overflow must show the scheduling refusal and either finish or fail at the Job deadline/Helm timeout and be uninstalled. No request-bearing container in any `chase-sets-pr-` or `chase-sets-verify-` namespace may be Evicted or OOMKilled. The PR's final-head Deploy Preview and Smoke must also be green. Fixture dispatch is separate from scoped local tests and is not a local publication gate. Rollback is a revert of the overlay change, returning previews to base requests-only values; existing previews change only on their next fresh install.

Before an authorized preview-pool size repair, verify regional and DOKS support for the target size. Coordinate a pause on preview-triggering pushes and dispatches with active owners. Confirm no deployment is in flight and run `Platform Preview Pool Census` in `snapshot` mode. Stop if the snapshot is incomplete or any previews are active or pending. A saved plan cannot detect work that arrives later.

Dispatch `Platform DOKS Foundation Apply` from `main` with `environment=staging`, `version_change=none`, and `preview_pool_only=true`. The saved plan must show zero actual nodes and an empty node list. It may only replace the dedicated preview pool with `s-8vcpu-16gb` on the plan's `chase-sets-staging-doks` cluster, preserving its labels, taint, tags and 0–3 autoscaling bounds. If the check refuses, inspect the mismatch rather than disabling it. Verify the live SKU and autoscale bounds after the apply; a successful plan inspection does not prove capacity.

For diagnosis use the same preview-only inputs with confirmation `plan staging preview`. This runs both plan guards but neither applies the plan nor starts the image-pull proof. A passing inspection does not authorize a later apply: repeat the idle checks and use a fresh plan.

The provider may refresh the staging cluster's computed `kube_config` during planning. The guard accepts the matching sensitive `kubeconfig` output update only when the cluster action is a no-op, no other cluster field drifted, and both output values match the corresponding provider values. A refusal names the failed comparison. Never print the values or upload the saved plan to diagnose a refusal.

### Idle Draft Retirement (#9964)

On a push to protected `main`, a separate job in the release candidate workflow checks up to the last five commits, newest first. Each commit must identify exactly one merged PR whose head passed Deploy Preview and Smoke before the job requests a closed-only recheck. A newer push supersedes only the release job, not the earlier cleanup request. The request uses GitHub metadata only, never checks out a PR head, and cannot directly delete resources. Older commits, a cancelled workflow, missing evidence, skipped preview or failed lookup leave cleanup to the scheduled sweeps. Cleanup is not a release gate.

Every live preview reserves pool memory until its namespace is deleted, so an idle draft preview holds a pool slot. The scheduled sweep retires idle drafts but never retires an open non-draft review site.

The daily sweep also reconciles closed PR previews. Cleanup runs only on a schedule or via a dispatch on the exact protected default branch; it does not use GitHub's blocked `pull_request_target` close trigger. On the existing three-hour schedule, the idle-draft inventory also supplies up to ten live namespace candidates for closed-PR lookup. Absence from the open-PR listing does not authorize cleanup: the scheduler dispatches only after confirming a closed PR through GitHub, and the destroy job checks its closure and the observed head before touching resources. This head is not a checkout ref. The daily sweep still owns non-namespace leftovers. Each discovery batch expands into separate workers that re-check current closure under the per-PR lock. To free a slot sooner after a PR has closed, use the closed-only mode from the default branch; do not use the unconditional emergency cleanup:

```bash
gh workflow run platform-preview-cleanup.yml --ref main -f pr_number=<n> -f closed_pr_recheck=true
```

The destroy job checks the exact PR and repository through GitHub while holding the per-PR concurrency group. A reopened PR, a failed lookup, or a different base or repository prevents DNS, namespace and Terraform cleanup. Verify the namespace is gone before treating the slot as free. Do not combine this mode with the idle-draft recheck.

- **Idle draft (D1).** A `chase-sets-pr-<n>` namespace is an idle draft when PR n is open and draft and the namespace `creationTimestamp` is at least 24h old. Every PR deploy deletes and recreates the namespace, so that timestamp is the last deploy. Retiring loses only the browsable URL; the next push rebuilds the preview.
- **Selection (D2).** `node ./scripts/digitalocean-preview-cleanup-sweep.mjs discover-idle-drafts` lists namespaces once (`kubectl get namespaces -o json --request-timeout=60s`) and open PRs once (`GET /repos/{repo}/pulls?state=open&per_page=100`, every page until one returns fewer than 100 items, 30 s per request). Any failed, malformed or unbounded listing fails closed: nothing is dispatched and the record's `result` is `failure`. Each namespace gets one decision: `idle-draft`, `recent-draft`, `open-ready`, or `not-open`; `not-open` is left to the closed-PR sweep. A run selects at most 10 idle drafts, oldest first, and records the rest as `deferred`. The record is `platform-preview-idle-drafts/v1`, uploaded as the `platform-preview-idle-drafts-<run>-<attempt>` artifact.
- **Scheduled job (D3).** `retire-idle-draft-previews` runs on both schedules, `17 10 * * *` and `47 */3 * * *`, in the `preview` environment. It is the only job with `actions: write`. For each selected PR it dispatches the existing per-PR destroy path with `idle_draft_recheck=true`. With the 3-hour cadence, an idle draft holds its slot for at most about 27h after its last deploy. It does not depend on the daily `Discover Preview Cleanup` job.
- **Re-check (D4).** With `idle_draft_recheck` true, `Discover Preview Cleanup` runs `discover-idle-drafts --pr-number <n>`. It emits the single-PR matrix only if D1 still holds; otherwise `target_count=0` and the step log and re-check artifact give the reason. The `destroy-preview` worker checks the named namespace and current draft status again after acquiring the lock. Dispatched runs never dispatch again. Manual emergency dispatch does not require PR state or age evidence when both re-check inputs are false (the default).
- **Mutation ordering (D5).** Preview deploy and all destroy modes share `platform-preview-pr-<n>`. Joining the queue does not cancel another waiting job. Under that lock, closed cleanup verifies closure, idle cleanup verifies D1, and deploy verifies the PR is open at the event head before any preview writes.

Re-check and retire one PR by hand (destroys only if it is still an idle draft):

```sh
gh workflow run platform-preview-cleanup.yml --ref main -f pr_number=<n> -f idle_draft_recheck=true
```

## Kubernetes Version Changes

Routine patch auto-upgrades are off. DigitalOcean may still force an unsupported-version upgrade or schedule a security patch upgrade, with notice, in the configured maintenance window. Staging uses Sunday at 09:00 UTC and production uses Wednesday at 09:00 UTC so staging is first for risk reduction, not a provider guarantee.

### Planned Upgrade Sequence

1. Read the live version, `auto_upgrade`, surge setting, maintenance policy, and capture time from the Foundation run's `pre-apply-cluster.json`. Read the candidate target from the same run's `get-upgrades` capture; do not infer a target from a local Terraform default.
2. Dispatch `Platform DOKS Foundation Apply` for staging with `version_change=upgrade` and the listed target slug, at least 2 days before production. The preflight refuses a target absent from `get-upgrades`.
3. Wait for the staging control plane, CoreDNS, konnectivity, and every workload to report Ready. Run the existing staging smoke and deploy evidence; the host gives a go before production.
4. Dispatch the production apply with `version_change=upgrade` only after staging evidence and the host go-ahead. Record both workflow URLs and their artifacts against the upgrade notice.

There is no downgrade path. Recovery from a bad version is provider escalation plus the existing Helm rollback or redeploy procedure; do not lower `kubernetes_version` or recreate a protected cluster.

### Steady State And Notice Review

Every DigitalOcean upgrade or end-of-life notice follows the planned sequence before its provider date. An unplanned upgrade is an incident: preserve the pre/post cluster artifacts, record the provider notice, and do not claim that `auto_upgrade=false` prevents provider-forced changes. Monthly, and before an end-of-life date, the host compares the last recorded cluster version with DigitalOcean's public supported-version list and starts a planned upgrade at least 30 days before end of life.

## Deploy And Status

Routine deploys run through Platform Deploy. For local read-only inspection:

```bash
helm status chase-sets-platform --namespace chase-sets-platform
kubectl --namespace chase-sets-platform get deployments,rollouts,pods,ingress
kubectl --namespace chase-sets-platform get events --sort-by=.lastTimestamp
```

The deploy helper renders the checked-in runtime contract, applies the environment Secret, runs the Helm upgrade, waits for bootstrap and workload readiness, verifies ingress, and emits release-health evidence. Do not hand-edit generated values or live Deployments.

### Forced Deploys

`force_deploy=true` deploys a release whose changes since the `production` marker would not select a deploy, for example to activate Agent Grant revocation on a commit that is already serving. It overrides only that decision. The release is still compared with the marker, so its real changes choose the restore-point mode and the exposure categories, exactly as for an unforced release.

A forced release that can reach production needs a readable `production` marker and a release commit that is the marker commit or descends from it. Otherwise `Resolve deployment scope` stops the run before staging or production is touched, with `Forced release <sha> does not contain the production marker <sha>`. The marker only moves forward: an older or diverged commit would be upgraded in production and then refused at marker publication, leaving Helm on a release that no later run can capture. To go back, revert on `main` and release the revert, or use [DOKS Emergency Helm Rollback](#4-doks-emergency-helm-rollback). That rollback leaves the marker where it is, and its documented target is the marker commit. While Helm serves any other commit, every later release, a revert included, refuses at `Check production rollback target`; restoring a release older than the marker is therefore a stopgap under the incident lock that ends by returning Helm to the marker commit's revision. Staging-only recovery never reaches production and is exempt from this rule.

### Admission-Webhook Transient Retry (#9662)

The DOKS control plane can briefly lose its konnectivity bridge to an admission webhook in the middle of a production `helm upgrade --atomic`. Helm then reports `UPGRADE FAILED` with a Certificate patch whose `webhook.cert-manager.io` call ends `No agent available`, and its atomic rollback usually fails the same way. Production retries that one cause once, in the same job:

1. The production deploy step always writes `artifacts/release-health/production-kubernetes-deploy-attempts.json` (`platform-kubernetes-deploy-attempts/v1`). The record holds one terminal result, the attempts, the probe outcomes, the recovery revisions, and the history observed before the retry. That history keeps each revision's number and status and only a SHA-256 fingerprint of its Helm description, because a retained description can carry earlier error text. The record's only text is Helm's bounded, redacted `UPGRADE FAILED` line, at most 500 characters. A failed attempt whose complete original error was recognized also carries `admissionWebhookTransientCode: doks-admission-webhook-unreachable`; every other attempt carries neither the line nor the code. The record never carries Helm arguments, values, runtime env overrides, or history descriptions.
2. The retry is offered only when the workflow rollback itself would run: rollback readiness is `success` and `agent-grant-revocation-release.mjs check-rollback` passes for the last-known-good commit. Staging and previews never retry.
3. The retry is refused, and the original error stands, for any other error and for any unexpected Helm history: a pending revision, an extra or different revision, a missing source, an interior gap, or a changed retained revision. Helm's history limit may prune only the oldest revisions before the captured source.
4. The deploy runs `kubectl annotate certificate/chase-sets-platform-doks-tls --dry-run=server` in the deploy namespace every 10 seconds. It needs two consecutive successes inside one fixed 180-second window. A probe still running when the window ends is killed and counts as a timeout.
5. The deploy restores the captured source with the exact workflow rollback, unless Helm's atomic rollback already left a deployed `Rollback to <source>`. It confirms that no Helm hook operation is active, then runs the byte-identical upgrade, `--atomic` included, exactly once.

After a recovered retry, `verify-deployment-transition --deploy-attempts` checks the whole chain from the original rollback target. It rebuilds each recorded description from the observed Helm history, or from the rollback target for a revision pruned since, and refuses any whose fingerprint differs. It then emits the ordinary transition for the final hop, from the recorded pre-retry head to the new deployed revision, so marker recovery is unchanged.

If both attempts fail with this transient, or the transient retry was refused, the incident is classified `doks-admission-webhook-unreachable`. The classifier reads the last attempt's recorded code, not its line, because the 500-character line can end before `No agent available`. A retry that fails with any other error, or that succeeds, does not get this classification. The workflow rollback restores the captured source as for any production failure. Confirm that the cert-manager webhook answers the same server dry-run from the production context, then rerun the failed Platform Deploy run. Never raise the timeout or bypass `--atomic` to get past this failure.

### Agent Grant Revocation Activation (#10235)

Agent Grant revocation support ships dormant. The Platform Deploy input `agent_grant_revocation_activation` selects which deploy job activates it:

- `none` (default): both jobs deploy normally.
- `staging`: staging activates after its release passes every staging gate. Production then deploys normally, or fails at its release lock.
- `production`: production activates after the production marker and promoted handoff. Staging only prepares.

Activation needs a deploy. When the target commit is already serving, dispatch with `force_deploy=true` and `emergency_release=false`. Never use `emergency_release` for an activation. `resolve-release` refuses with `revocation_activation_not_deployed` when the deploy scope is empty. An automatic candidate removed from main's lineage refuses with the same code when activation is requested.

The registry-mutation concurrency group coalesces pending runs, not the running release. Before staging mutation, an automatic candidate that is still an ancestor of `origin/main` activates its immutable commit and image even if main has advanced. Staging gates and production promotion then run for that same release; the latest pending run follows it. This prevents a busy merge queue from starving both environments. Only a candidate no longer on main's lineage is recorded as superseded before mutation, without claiming that the replacement deployed. Git fetch or ancestry errors fail closed rather than becoming successful no-ops.

Every staging and production deploy runs `agent-grant-revocation-release.mjs prepare` before its Helm upgrade. While the environment is dormant, `prepare` changes nothing except to remove a fence left by an unfinished activation. After activation it appends the new image digest to the admission floor, and it refuses any release that does not descend from the floor's minimum commit. The floor keeps the newest 1,000 digests, because Kubernetes refuses an object with more than 256 KiB of annotations. `prepare` counts the digests of the pods now serving as newest, so failed deploys never push them out. Production also runs `check-rollback` before the admission retry, the Argo abort and the workflow rollback. Staging has no captured rollback commit. Its Argo abort and Helm `--atomic` rollback therefore rely on the admission floor alone, and the floor admits only its listed digests. The operator rollback workflows also skip `check-rollback`: the staging rollback drill, staging Helm recovery and production stale-Helm recovery. After activation, give them a target revision that was deployed after activation and whose digest the floor still lists, because the floor denies the pods of any other. The command that they and an operator roll back with reads the floor itself and refuses such a target before it runs Helm; see [DOKS Emergency Helm Rollback](#4-doks-emergency-helm-rollback).

The activation step runs `activate` twice at the same commit and digest:

1. The first call freezes admission, captures every serving API and worker pod, and appends the activation once. Pods whose phase is `Failed` or `Succeeded`, such as evicted ones, never run again and are left out; a `Pending` or `Unknown` pod still refuses the activation.
2. The second call is an in-run replay. It writes `{"replay": true}` and reinstalls the unfrozen floor, and it appends no event.

Since the native host (`platform-api-native`) runs beside the TypeScript API in the same image, both are one member of the census, and both must be ready and of the release's image. The release script asks the TypeScript container as long as a pod has it, and the native host where no pod does:

- `prepare` and `check-rollback` then read Identity's state from the native host (`chase-sets-platform-api activate-agent-grant-revocation --status`). If it refuses, as an image without that command does, so does the script.
- `activate` stops with `revocation_activation_command_missing` before it fences anything, because only the TypeScript command turns revocations on.
- The native host's log is plain text. Its lines count as unparsed, and its errors are not in the error counts.
- A worker pod counts in the same way, with a native container named `platform-worker-native`. No environment has that container yet. What a worker pod supports is asked of the API's program in the worker's container, because every container of the image has it. For the receipt of sign-ins that end together it needs `CHASE_SETS_IMPLEMENTATION_SHA` and `CHASE_SETS_DEPLOYMENT_INSTANCE`, as the TypeScript container does. The answer says what the image supports, not what this worker runs: before an environment gets such a container, see that its jobs include `auth.agent-grant-revocation-recovery`. The status record counts that job's cycles from either container's log lines. Of a worker without Node, only that job's errors are in the error counts.

A refusal prints one `revocation_*` code and fails the run. It never aborts or rolls back the healthy release. The incident is classified `agent-grant-revocation-activation-refused`. A real deploy failure before activation keeps the floor-checked abort and rollback.

Each `prepare` and `activate` writes a post-command status record. The deploy job uploads the records as the `agent-grant-revocation-status-<environment>` artifact. When activation ran, the artifact also holds `activation.json` and `replay.json`. Each record contains:

- a value-free diagnostic record with `evidenceId`, environment, release commit and image digest, `identity.state`, safe `code`, `sqlstateClass` (the two-character SQLSTATE class or `unknown`), and finite `failureCategory` (`pod_exec`, `rbac`, `database_connectivity`, `schema_permission`, `application`, or `unknown`); the step prints this record before it exits, including on refusal;
- the refusal code, if any;
- the floor's minimum commit, its image digests and its frozen flag;
- Identity's state, the activation event's identity and version, and the nonterminal count and oldest age;
- a summary of the last 5 minutes of available API and worker logs, initially read with `kubectl logs --since=5m --tail=200` for each pod. A capped read is repeated with `--tail=8000` under the same 4 MiB subprocess output limit. The reread replaces the first summary only if it contains the entire first tail as consecutive lines in the same order. A failed, smaller, or non-overlapping reread keeps the first summary and leaves the evidence incomplete; a reread that hits its cap is also incomplete. Kubernetes exposes only the current container log file; this cannot recover rotated logs. The summary keeps line counts, truncation, error counts, and the first and last `auth.agent-grant-revocation-recovery` cycle. Where the native host runs that job (`WORKER_NATIVE_JOBS`), a cycle that finished at least one revocation is a completed one, and each revocation it could not finish is an error of its own, counted in `revocationErrors` and not as a failed cycle. That holds for the JSON lines of the TypeScript worker and for the text lines of a worker without Node, and a pass that the TypeScript worker reports in two lines counts once. It never keeps raw log lines.

Identity reads its status in a read-only transaction and never calls `pending()`. The oldest age runs from the admission of the lowest-position nonterminal operation. When recovery has not adopted that operation yet, it runs from activation instead. A lease rewrite of `next_attempt_at` never resets it. Any section that cannot be read is recorded as `state: unknown` with a code. An unknown section, a truncated log, or an unobserved recovery cycle is never a pass.

For an unknown Identity status, `identity.code` distinguishes pod discovery, pod exec, invalid CLI output, and a refusal from the in-pod Identity command. Database status refusals identify typed authentication, connectivity, permission, missing schema, or query cancellation failures without including the database URL or query. `revocation_status_database_read_failed` means no more specific cause was identified. A prepare with an absent floor can still be `prepared` when its Identity read fails. The record keeps the cause of that failed decision read as `state: unknown`; that does not establish dormancy or authorize activation.

Diagnostic records never contain messages, stacks, SQL, URLs, argv, secrets, or raw pod log lines. A missing, unknown, truncated, malformed, or secret-bearing diagnostic is a stop condition, not activation proof. The category is attributed only from typed or explicit evidence; `unknown` must be repaired before any staging activation dispatch.

For the day-after check, read `prepare-status.json` from the first routine deploy at least 24 hours after activation. It passes only when all of these hold:

- the nonterminal count is zero, or the oldest age is within one observed recovery cycle;
- the log summary is complete;
- the logs show no repeated recovery failures, `revocationErrors` included.

Recovery:

- **Refusal.** `revocation_membership_changed` means the serving set changed during capture. Dispatch again once, at a quiet moment. For any other code, report the code with the status artifact and do not retry until it is resolved.
- **Frozen fence.** If an activation lost its reply after Identity committed, the fence stays frozen and denies every runtime pod change while Identity reports `activated`. The next deploy's `prepare`, or a replay at the same release, reinstalls the unfrozen floor. If Identity reports `dormant`, `prepare`, `check-rollback` or the failed activation itself removes the fence.
- **Floor loss.** If the admission policy is deleted, `prepare` rebuilds it from Identity's activation proof, and `check-rollback` checks against the same rebuilt floor. The rebuilt floor keeps only the activation digest and the new digest, not intermediate digests (N18). An abort or rollback to an intermediate release can therefore be denied, so redeploy forward instead.
- **Ancestry.** `git merge-base --is-ancestor <floor minimum commit> <commit>` exits nonzero for any commit older than the activation commit. That commit is not a compatible rollback target.

The staging activation is the live rehearsal. Production activation is a separate host-run dispatch after the production release lock lifts. Passing tests are not evidence of a live activation.

## Managed Registry Pull Authority

DigitalOcean's DOKS/DOCR integration is the sole owner of platform image-pull credentials. It owns the source Secret in `kube-system`, reconciles a namespace-local Secret named `chase-sets`, and adds that name to each namespace's default ServiceAccount. GitHub Actions and the platform chart select the stable name `chase-sets`; they never generate, refresh, or select a parallel Docker-config Secret. DigitalOcean owns credential refresh and distribution timing. If that contract stops reconciling, fail closed and escalate to DigitalOcean support instead of creating a fallback credential or extending a credential TTL.

Chart-created ServiceAccounts do not inherit the namespace default ServiceAccount. The platform ServiceAccount, bootstrap-quiesce ServiceAccount, and every private-image workload therefore carry `imagePullSecrets: [{name: chase-sets}]` explicitly. Public preview Postgres and observability images do not require DOCR authority.

Disposable preview and ephemeral-verification workflows create their namespace first, then run `scripts/managed-registry-readiness.mjs` with a 120-second deadline. The named checks wait for both `secret/chase-sets` and the default ServiceAccount's `chase-sets` reference. A missing Secret, missing default ServiceAccount, missing reference, or expired deadline stops the deploy; there is no generated credential fallback or unbounded retry.

For a cold-pull incident, recover in this order:

1. If staging reports `CPBridgeReady` failure or the provider-managed taint remains, DigitalOcean support must restore the control-plane bridge first; then verify CoreDNS and scheduling.
2. Prove the namespace-local managed Secret name and default ServiceAccount reference through the bounded readiness helper. Do not refresh or select an obsolete parallel Secret.
3. Deploy a reviewed exact head that explicitly selects `chase-sets`, then recreate or roll out every private-image workload so the new Pod specs carry that name.
4. Prove the bootstrap Job and all application workloads Ready, then run the normal smoke/canary gates and an authorized cold-node or image-eviction pull discriminator.
5. Delete an obsolete parallel registry Secret only after exact-deploy evidence proves no workload references it. Repository repair alone is not deploy evidence.

The registry redaction boundary is strict: never request or retain Secret payloads, Docker config, complete Secret YAML/JSON, map-valued metadata, annotations, or credential-bearing command output. Support-safe verification is limited to the exact Secret resource name and the default ServiceAccount's referenced pull-secret names. Do not use `kubectl describe secret` or broad metadata queries. Record only workflow URLs, immutable Git/image identities, named readiness outcomes, workload readiness, and redacted provider support references.

## Diagnostics

Start with the workflow summary and uploaded deployment diagnostics. Workloads are named `chase-sets-platform-chase-sets-platform-<component>`, and the API runs as an Argo Rollout where Rollouts are enabled, so select pods by label instead of by Deployment name. Then inspect:

```bash
kubectl --namespace chase-sets-platform describe ingress chase-sets-platform-chase-sets-platform
kubectl --namespace chase-sets-platform logs \
  --selector app.kubernetes.io/instance=chase-sets-platform,app.kubernetes.io/component=platform-api \
  --tail=200 --prefix
kubectl --namespace chase-sets-platform logs \
  --selector app.kubernetes.io/instance=chase-sets-platform,app.kubernetes.io/component=platform-worker \
  --tail=200 --prefix
kubectl --namespace chase-sets-platform get certificate,certificaterequest,challenge
```

Diagnostic `doks.*` DNS names may confirm load-balancer reachability, but they are not release gates and are not present in the platform Ingress certificate. Smoke the live apex, `www`, `admin`, and an approved marketplace host.

### Preview-pool census (read-only)

Read the job summary first. Free is how many more stacks fit on the Ready preview nodes at observation time, not a reservation; the pool can add nodes up to its bound. Check for pending installs before handing off a slot. A partial census cannot confirm capacity. Cluster backoff can concern another node group: match the affected preview's scheduling events to the autoscaler group in the artifact. A regional capacity refusal below the ceiling is not a stale preview; do not retry deployments or remove live reviews to diagnose it.

Dispatch `.github/workflows/platform-preview-pool-census.yml` in the `preview` environment. Use `snapshot` for one bounded inventory or `sample` for a lifecycle window; `sample` accepts 1-60 minutes and a 5-60 second interval (the default is 45 minutes at 10 seconds). The workflow writes a `preview-pool-census/v1` artifact containing preview-node allocatable CPU and memory, non-preview requests, preview namespace kind and creation time, each container's request/limit, node, phase, termination/eviction reason, sampled maximum working set, sample count and first/last seen, deduplicated scheduling/eviction events, autoscaler status, sizing arithmetic, thin-sample warnings and any read errors. See [Preview Node Pool](#preview-node-pool) for the current workload reservations and the legacy pods the census still recognizes.

The census is strictly read-only: its script permits only `kubectl get` and kubelet `get --raw .../stats/summary`; it never writes pod specs, secrets, environment values or logs. A failed read produces `result: partial`, not a pass. A sampled peak is a lower bound and the artifact records the interval; containers observed fewer than three times are listed in `thinSamples`.

## Rollback

Never roll back to a commit before the Wallet's [rollback floor](./money-operations.md#charge-and-funds-strategy). The workflow's own target is the `production` marker, which is past it, but nothing checks a Helm revision that you choose by hand, in production or for the staging drill.

Use the immutable release reference and rollback target recorded by the workflow. A Helm rollback does not alter managed Postgres or DNS. After rollback, rerun workload readiness, ingress, projection-readiness, admin-shell, and money-path smoke before moving the production marker.

If bootstrap failed, distinguish an advisory-lock wait from a migration error. Never run a second bootstrap writer manually against the same environment.

In staging the Job runs without TypeScript (`job.nativeCommand`). A migration, a step or a database that fails there fails the release, and nothing does the rest. Its last line begins with `[bootstrap] failed` and names the part. The reason stands there or in the line before it that begins with `[native-seed] problem:` or `[release-start] failed:`. A Job that ran out of time, or did not begin because a worker went on, says so with `[workers-stopped]`. To let the TypeScript one do it again, take `...nativeBootstrap.job` out of `nativeStagingBootstrap` in `scripts/render-platform-helm-values.mjs` and render the values. A release with a migration that runs TypeScript needs that too.

A release with the warning **Native seed** has succeeded too: where `CHASE_SETS_NATIVE_SEED` is `true`, the native seed runs after the TypeScript seeds, and it made something that they had left out, or did not finish. Its lines begin with `[native-seed]`. To turn it off, take the setting out of `nativeStagingBootstrap` in `scripts/render-platform-helm-values.mjs` and render the values again.

A release with the warning **Native schema look** has succeeded. The native schema bootstrap disagreed with the TypeScript one, or could not look. Where `CHASE_SETS_NATIVE_SCHEMA_APPLY` lets it go first, a line with `[native-schema-apply] problem:` says that it did not finish and the TypeScript one did the rest. The deploy step repeats its lines. Until the next release, for up to an hour, `kubectl logs job/chase-sets-platform-chase-sets-platform-platform-bootstrap` has the whole log. The [crate's README](../../infrastructure/bounded-context-runtime/native-schema-bootstrap/README.md#looking-only) says what counts as a problem. To turn it off, set `CHASE_SETS_NATIVE_SCHEMA_LOOK` to `"false"` in `nativeSchemaLookBootstrap` of `scripts/render-platform-helm-values.mjs` and render the values again. To let the TypeScript one work alone again, take `CHASE_SETS_NATIVE_SCHEMA_APPLY` out of `nativeStagingBootstrap`.

## Production Marker Recovery

The `production` branch names the last release that Platform Deploy verified in production. Each release refuses unless Helm serves that commit, because the marker is what a failed release is rolled back to: first at `Check production rollback target`, before the restore point, and again at `Capture production rollback target`, directly before `Terraform apply`. A rerun of the job skips the check, because its capture step may have to repair the marker first. A production job that completes `Deploy production Kubernetes release` and then stops before `Mark production release` succeeds leaves Helm ahead of the marker. From then on every release refuses at the check with `Production rollback target capture refused: rollback identity mismatch.`, and no automatic release repairs it. An operator repairs it in one of the two ways below, chosen by what the interrupted job proved.

The source run is the Platform Deploy run whose release commit equals the tag Helm serves, which `helm get values chase-sets-platform --namespace chase-sets-platform --all --output json` shows as `global.image.tag`. Read its step evidence first with the receipt workflow, which mutates nothing:

```bash
gh workflow run platform-production-marker-recovery-receipt.yml --ref main --field source_run_id="$SOURCE_RUN_ID"
```

The receipt is the artifact `production-marker-recovery-<source run id>-<attempt>`, and the run summary shows its verdict. A failed Platform Deploy run also gets one without a dispatch, but not at once: automatic deploys are dispatched with `GITHUB_TOKEN`, so GitHub sends no event when they fail. The next merge group to finish finds the failure through **Platform Delivery Failure Signatures**, which then calls the receipt workflow, so look for the receipt in the run of that name. The receipt workflow also has an hourly schedule. Each time it publishes every receipt missing from the last 24 hours. GitHub can delay a scheduled run by hours, so during an incident dispatch it by hand instead of waiting. After a cancelled run it must always be dispatched by hand.

### What An Interrupted Job Reports

The jobs API reports an interrupted job in one of two shapes. Both were read from this repository's own runs in December 2026, where no run or job concluded `timed_out`:

- The runner honoured the interruption. A cancelled run, a job that reached its `timeout-minutes` and a job cancelled by hand all look the same: the job concludes `cancelled`, the step that was running is `cancelled`, every later step without `always()` is `skipped`, and the trailing `always()` steps still complete. A cancellation that lands between two steps leaves no `cancelled` step at all.
- The runner stopped answering. The job is ended as `cancelled` five minutes after its timeout. The step that was running stays `in_progress` and every later step stays `pending`, all without a conclusion, and no `always()` step is recorded. What such a runner did after its last report is unknown, so recovery relies only on steps recorded as complete.

Recovery reads either shape the same way: the marker step, its token mint and the steps after the marker may be interrupted, and every other step must be recorded complete. Any other step state is refused.

### Verified Release, Marker Not Published

The receipt reports `eligible: true` with `admission` set to `marker-failure` (the marker step failed) or `cancelled-after-verification` (the job was cancelled at the marker step, at its token mint, or between the transition upload and the marker). In both, every step from `Verify promoted platform runtime image` through `Upload production Kubernetes deployment transition` succeeded before the marker step, the automated rollback did not run, and no other step failed or was cancelled. The release was verified; only its publication is missing, so the marker may move to it. Dispatch marker-only recovery, which never deploys:

```bash
gh workflow run platform-production.yml --ref main \
  --field dispatch_source=recovery \
  --field release_ref=main \
  --field reconcile_marker_only=true \
  --field marker_source_run_id="$SOURCE_RUN_ID" \
  --field marker_source_attempt="$SOURCE_ATTEMPT" \
  --field reason="$MARKER_RECOVERY_REASON"
```

Leave every other input at its default: the job refuses deploy, emergency and restore-point inputs. Step evidence alone never moves the marker. The job also requires the source run to be a completed Platform Deploy dispatch on `main` with no later attempt that deployed, the retained deployment transition artifact of that exact job, the `production` ref still at the commit the source captured, the live Helm release serving the source commit with the history the source recorded, no other production writer, and a fast-forward. A refusal names the first of these that failed and leaves the marker where it was. Re-running the failed or cancelled jobs of the source run applies the same admission in its capture step and then deploys the same release again; prefer marker-only recovery, which changes nothing but the marker.

A release that is already running does not make the recovery refuse. Every Platform Deploy run shares one concurrency group that keeps one running and one waiting run, so the recovery waits and starts when that release ends. While it waits, a run queued behind it cancels it. Platform Release Candidate Dispatch lets a waiting run that a person started begin before it dispatches the next automatic release (see **Queued recovery runs** under [Release Queue Policy](./release-process-evolution.md#release-queue-policy)). A second manual dispatch still cancels it, and so can the automatic release after its 90-minute wait or a failed lookup. Dispatch one recovery and nothing else, then check that its `Reconcile Production Marker Only` job started. If the run was cancelled before that job ran, dispatch it again. Your dispatch also cancels an automatic release that was waiting, so afterwards check that the latest `main` commit was released.

### Under A Production Release Lock

Marker-only recovery does not run while `PRODUCTION_RELEASE_LOCKED` is true. It refuses with `production release lock refused source` whether the lock is pending, overdue or invalid, and it accepts no emergency input, so no reference bypasses the refusal. Publishing the marker makes a release the rollback target of every later release, which is the promotion the lock exists to stop. The receipt does not read the lock: `eligible: true` describes the source run, not whether recovery may run now.

While the lock is active, repair a disagreement in the other direction: make Helm match the marker, as in [Unverified Cutover](#unverified-cutover). To keep a served release that the receipt reports as `eligible: true` instead, the incident owner lifts the lock as the last incident step and marker-only recovery is the first production write after it; [Verify, Reconcile, And Unlock](#5-verify-reconcile-and-unlock) gives that order.

### Unverified Cutover

The receipt reports `unverifiedCutover: true` and lists `unfinishedVerification`: the Helm upgrade completed, but the job stopped before the live host and certificate check, the readiness gate, the smoke check, the canary, the deployment transition or its upload finished. Marker-only recovery refuses this source with `post-cutover verification did not finish: <step>`, and so does a re-run of the source run. Do not move the marker by any other means. The marker is the commit every later release is rolled back to, so it may only name a release whose whole post-cutover verification passed, and only the full production job runs that verification.

Until a workflow can finish the verification in place, the supported repair makes Helm match the marker, not the marker match Helm:

1. Read the served tag with `helm get values chase-sets-platform --namespace chase-sets-platform --all --output json` and compare it with `git rev-parse refs/remotes/origin/production`. If they already agree, nothing needs repair.
2. Confirm that going back is safe: the interrupted release must not have applied a migration or projection change that the marker commit cannot read (see [Deployment Transitions](./deployment-transitions.md)). If it did, or if that cannot be shown, stop and treat it as an incident; do not roll back and do not move the marker.
3. Restore the marker commit's Helm revision with [DOKS Emergency Helm Rollback](#4-doks-emergency-helm-rollback), including its two prerequisite workflows, then run the probes in [Verify, Reconcile, And Unlock](#5-verify-reconcile-and-unlock).
4. Let the next Platform Deploy run redeploy and verify the interrupted commit. Capture now passes because Helm serves the marker again.

A job interrupted during `Deploy production Kubernetes release` itself is neither shape: Helm may hold a pending or failed revision. Inspect `helm history` and follow [Rollback](#rollback) before anything else.

### Rollback Not Recorded As Skipped

A runner that stops answering after `Upload production Kubernetes deployment transition` completed, but before `Roll back production Kubernetes release` was recorded as `skipped`, leaves the rollback step `pending` or `in_progress` without a conclusion. Every verification step succeeded, so the receipt reports `eligible: false` with `unverifiedCutover: false` and an empty `unfinishedVerification`. Marker-only recovery refuses with `unverified authority step: Roll back production Kubernetes release`, and so does a re-run of the source run. The refusal is deliberate: GitHub cannot say whether that runner began a rollback after its last report, and a recorded `skipped` is the only step evidence that it did not.

Read `helm history chase-sets-platform --namespace chase-sets-platform --output json` and the served tag, then act on what Helm holds:

1. The newest revision is `deployed` and serves the source run's commit: no rollback ran. The release was verified, but nothing supported publishes its marker. Repair it as an [Unverified Cutover](#unverified-cutover), by making Helm match the marker; the next release deploys and verifies the commit again.
2. The newest revision is a `deployed` `Rollback to <n>` that serves the marker commit: the rollback ran and finished, and Helm and the marker agree. Nothing needs repair, but the job never reported the rollback, so no rollback incident was filed. File it by hand with the run URL and that history.
3. Anything else, such as a `failed` or `pending-rollback` revision: follow [Rollback](#rollback) and [DOKS Emergency Helm Rollback](#4-doks-emergency-helm-rollback) before any release runs.

## Catastrophe Recovery Contract

App Platform is retired and is not a compute fallback. Production recovery has two independent lanes:

- restore application compute with the DOKS Helm release while leaving healthy managed Postgres and DNS unchanged; or
- restore database integrity into a new managed-Postgres fork, move the DOKS runtime Secret to that fork under an active incident lock, then reconcile the recovered cluster through a reviewed fix-forward.

Do not combine the lanes unless evidence shows both compute and database failure. Never delete the source database or a recovery fork during the incident, never move the `production` marker before all recovery probes pass, and never let a routine Platform Deploy run while an emergency database Secret override is active.

### 1. Open The Incident And Freeze Promotion

Record an incident URL as `INCIDENT_REFERENCE`, record the current production marker with `git rev-parse refs/remotes/origin/production`, and preserve the failing workflow URL and its `production-release-health` artifact. Generate and execute the repository-owned production lock command before making a recovery mutation:

```powershell
$exitRoute = @{ kind = "host-revert"; reference = $env:LOCK_EXIT_ISSUE_URL } | ConvertTo-Json -Compress
$deadline = [DateTimeOffset]::UtcNow.AddHours(2).ToString("o")
pnpm run ops release-lock:commands --action lock --environment production --reason "DOKS catastrophe recovery" --reference $env:INCIDENT_REFERENCE --exit-route $exitRoute --deadline $deadline
```

The host first captures all five production Environment fields and current protection/branch policy, confirms no active/queued production writer, and verifies that `LOCK_EXIT_ISSUE_URL` names an existing owned Chase Sets issue (not a PR or another repository). Creation writes reason/reference/exit-route/deadline, then TRUE LAST; the deadline is timezone RFC3339, future and at most seven days ahead. The generator prints only, and the lane never changes live state. Capture all five values again after the host executes the commands. Do not restore a historical true lock: new authority needs a new deadline. Leave the lock active until the recovered topology is reconciled and the incident owner authorizes normal promotion. An audited emergency Platform Deploy may bypass a valid lock only with `emergency_release=true` and its separate incident reference; the lifecycle changes grant no emergency authority.

The release-independent `platform-production-lock-monitor.yml` observes production every five minutes. The first executed overdue observation, or first legacy/invalid true observation, creates/reopens one identity-deduplicated **Production release lock** incident for host/orchestrator triage; no retry comments or success alerts. Scheduled runs may be delayed/dropped, so a missing receipt is unknown. The host can manually run `gh workflow run platform-production-lock-monitor.yml --ref main`; inspect its executed monitor job/step, issue URL/id/tuple identity and artifact. Delivery failures stay red, retry on the next run and never unlock. Route only operator-only actions to Todd. See [Release Locks](release-process-evolution.md#release-locks) for the staging-only alternate exit and complete contract.

After host authorization, generate the five-command clear and read back the Environment list:

```powershell
pnpm run ops release-lock:commands --action unlock --environment production
```

The generator prints this exact order:

```text
gh variable set PRODUCTION_RELEASE_LOCKED --env "production" --body "false"
gh variable delete PRODUCTION_RELEASE_LOCK_REASON --env "production"
gh variable delete PRODUCTION_RELEASE_LOCK_REFERENCE --env "production"
gh variable delete PRODUCTION_RELEASE_LOCK_EXIT_ROUTE --env "production"
gh variable delete PRODUCTION_RELEASE_LOCK_DEADLINE --env "production"
```

This sets `PRODUCTION_RELEASE_LOCKED=false` **first**, then prints bare `gh variable delete` commands for reason, reference, exit route and deadline in that order. Stop if the false write fails. Never use `gh variable set ... --body ""` or write a literal `""`. A missing delete is tolerated only when the subsequent `gh variable list --env "production"` succeeds and its readback succeeds with false plus none of the four metadata names; any list/auth/environment/parse failure, non-false lock, remaining metadata (including empty values), or extra `PRODUCTION_RELEASE_LOCK_*` name is incomplete and must be reported. False stale fields are ignored everywhere (evaluator, monitor and health record); the readback decides only whether the clear is complete. Historical artifacts remain evidence, not authority.

Configure the production cluster context in an approved operator shell. The default Terraform name is `chase-sets-production-doks`; if the live cluster has an override, use the `cluster_name` output from `doks/production.tfstate` instead.

```bash
export KUBECONFIG="$(mktemp)"
chmod 600 "$KUBECONFIG"
doctl kubernetes cluster kubeconfig show chase-sets-production-doks > "$KUBECONFIG"
kubectl config current-context
kubectl --namespace chase-sets-platform get deployments,rollouts,pods,ingress
```

### 2. Choose The Database Recovery Lane

If database integrity is not implicated, skip to the Helm rollback procedure. If it is implicated, stop application writers before choosing a recovery point:

```bash
mkdir -p artifacts/recovery
kubectl --namespace chase-sets-platform get deployments,rollouts \
  --selector app.kubernetes.io/instance=chase-sets-platform \
  --output json > artifacts/recovery/pre-recovery-workloads.json
kubectl --namespace chase-sets-platform scale deployments,rollouts \
  --selector app.kubernetes.io/instance=chase-sets-platform \
  --replicas=0
```

A release takes a restore-point fork for what it does to the schema, not for the names of the files it changes. It compares each file the release changed with the same file at the merge base of the release and the commit production runs, and judges every statement that is new or changed. For an ordinary release the merge base is the commit production runs. When production runs a commit the release does not contain, such as a hotfix from a branch, it is the last commit the two share, and a statement the release shares only with that hotfix is judged as new. A statement is the text between two semicolons, so a table named on the next line and a condition that was taken away are both seen. Its text is compared exactly as the file holds it, apart from a Windows line end, because a space, a line end or a backslash can change what SQL means; a statement that is only laid out differently, or written with `\n` where a line end stood, therefore takes a fork too. The words a rule looks for are found both as written and as a string would hold them, with `\n`, `\r` and `\t` written out and a backslash at a line end joining the lines. The release takes a fork for:

1. A statement that drops a table, column, schema, type or sequence, truncates or renames, or changes a column's type or a table's logging, whatever table it names.
2. An `UPDATE` or `DELETE` of `event_store_events`, or a `DELETE` of `event_store_streams`, also as the action of a `MERGE`.
3. Any other `UPDATE` or `DELETE`, or a `MERGE` that updates or deletes, in schema work or in the code that stores events. Schema work is a file named for a schema or migration, and the whole of any other file that declares a `migrationId`. The code that stores events is a file whose path holds `event-store`, `upcaster` or `stored-event`, and the schema, stream reservation and native owner writes under `infrastructure/event-core-postgres/`.
4. A new line that names a `dataStep`: a property, a shorthand, a method, an assignment such as `migration.dataStep = purge`, or a read. Only a call of a migration's own step, `migration.dataStep(...)`, is left out.

Statements in an `emptyDatabaseStatements` list run only in an empty database and are left out. So is a test helper kept beside the code (`*.test-support.ts` or `*-test-support.ts`) when nothing in the deployed directories names it except tests, documents and other such helpers; the record lists it under `testSupportFiles`. Keep a migration in a file named for a schema or migration: any other file that declares one is schema work as a whole, so a change to an ordinary `UPDATE` or `DELETE` in it takes a fork.

A release also takes a fork when it changes the database's own Terraform or the restore-point helper, or when its changes cannot be read. Every other release relies on PITR, money code included. So does code that reads or appends events, and an upcaster: it leaves stored rows as they are, and a mistake there is undone by a revert, a correcting event or PITR. PITR can return the database to any second inside DigitalOcean's restoration window, for every release, with or without a fork. A ready fork adds no coverage. It saves the minutes a PITR fork needs to come online before recovery can start: the restore-point forks of the releases from 2026-12-30 to 2027-01-01 took 7 to 19 minutes, and that time grows with the database. `production-recovery-mode.json` records the decision, the files behind it and the statement that asked for the fork.

The rules have limits:

- They read only files under `bounded-contexts/`, `contracts/`, `deployables/` and `infrastructure/` whose names end in `.js`, `.mjs`, `.rs`, `.sql` or `.ts`.
- A semicolon inside a quoted value ends a statement early, so a change after that semicolon is judged without the part before it.
- Statements with no semicolon between them count as one: strings in a list, or templates that hold a placeholder. A change to one re-judges the others, so an old statement can take a fork again.
- Statements that only change places are not seen. Moving an unchanged `DELETE` ahead of the `INSERT` that archives its rows takes no fork; PITR still covers such a release. Judging everything after the first change in a file instead would have taken a fork in 67 of the 129 releases from 2026-12-30 to 2027-01-01.
- A `]` inside an `emptyDatabaseStatements` list ends the list early, and the statements after it count.
- A column dropped or renamed without the word `COLUMN` is seen on the line of its `ALTER TABLE`, and on a later line only when no quote stands between the two.
- They cannot see a backfill in ordinary code, an `INSERT` that overwrites rows, a rewrite that code runs when it starts, a statement a helper function builds, or a delete of events whose table is named through a variable outside the code that stores events.

For such a change, dispatch **Platform Deploy** yourself with `force_restore_point=true` and a `recovery_reason`. Automatic releases have no such input, and one may ship the change first, so write the rewrite as an `UPDATE` in a migration instead whenever you can. A new migration has no `dataStep`: the native bootstrap cannot run one.

Use exactly one source:

1. **Retained pre-migrate restore point.** Download `production-release-health` from the affected Platform Deploy and inspect `production-db-restore-point.json`. Use its `restorePoint.clusterId` only when `type` is `digitalocean-database-fork`, `status` is `online`, and `preMigrateState.key` identifies the last known-good production marker. The key is `production-marker:<commit>/helm-revision:<n>`, where `<n>` is the newest Helm revision when the restore point was chosen. If the production Environment variable `PRODUCTION_DB_RESTORE_POINT_PRE_MIGRATE_STATE_KEY` is set, its value replaces only the marker part. The marker moves only after a release succeeds, but migrations run inside the Helm upgrade, so a failed release can migrate the database and leave the marker where it was. Each upgrade or rollback adds a revision, so the next release that needs a fork takes a new one. If `<n>` is newer than the revision that first deployed the marker commit, the fork may already contain migrations from an earlier failed release. To go back before that release, use the restore point its own run recorded, or PITR. The fork name begins `cs-prod-rp-`. Add that exact name to the production Environment variable `PRODUCTION_DB_RESTORE_POINT_CLEANUP_HOLD_NAMES` before its six-hour cleanup window; preserve any existing comma-separated holds.
2. **Managed-Postgres PITR.** Use this when there is no matching online restore-point fork, when the required recovery time predates it, or when production took writes that must be kept after the fork was created. DigitalOcean supports a point-in-time fork within its managed restoration window. Choose the last known-good UTC timestamp before the corrupting write or migration, not the incident-detection time.

**A fork loses every write made after it was created.** That includes orders, payments, refunds and payouts. A fork taken by the affected release misses the writes made while that release was still preparing. A reused fork can miss much more: when `restorePointReuse.reused` is `true`, an earlier run created it up to two hours before this release chose it. Before using a fork, compare `restorePoint.createdAt` in the artifact with the time the affected Helm upgrade started, which `helm history chase-sets-platform --namespace chase-sets-platform` shows. If production took writes in between, prefer PITR to just before that upgrade started, because it keeps them. Either source loses what was written after its own recovery time. Record that gap in the incident: payment providers still hold their side of the payments, refunds and payouts made in it.

When DigitalOcean's answer to the fork request is lost, the release looks for a cluster with the exact requested name for up to two minutes. It uses that cluster, or requests one more fork whose name ends in `-r2` if none exists. `restorePointCreate` in the artifact lists both requests. `unusedForks` lists a fork that turned up but was not used, and is `null` when the last listing could not be read. Later releases reuse neither fork of such a pair, because the unused one can hold data from after a migration began. Do not delete only the `-r2` fork by hand, because the first one then looks reusable. A manual cleanup with a minimum age under six hours can leave the same result when the first fork is held or its delete fails. An unused fork is billed until the restore-point cleanup deletes it, which can happen once both are six hours old. An id after `request` in an error is a request id, never a cluster id.

If the status of a new fork cannot be read ten times in a row, the release stops and keeps the fork. It also keeps the fork when the 75-minute wait ends on a failed read. `restorePointCleanup.status` is then `kept`. If DigitalOcean answers a status read with 401, 403 or 404, the release stops at once and still tries to delete the fork that this run requested.

Inventory both the Terraform-owned source and any retained restore points without printing connection URIs:

```bash
SOURCE_CLUSTER_ID="$(doctl databases list --format ID,Name --no-header | awk '$2 == "chase-sets-postgres" { print $1; exit }')"
test -n "$SOURCE_CLUSTER_ID"
doctl databases get "$SOURCE_CLUSTER_ID" --format ID,Name,Status,Created --no-header
doctl databases backups "$SOURCE_CLUSTER_ID"
doctl databases list --format ID,Name,Status,Created --no-header | grep 'cs-prod-rp-' || true
```

For PITR, create a new recovery cluster and wait for it to become online. `RECOVERY_TIMESTAMP` must use DigitalOcean's UTC form, for example `2026-07-19 14:35:00 +0000 UTC`. `doctl databases fork` has no `--format` option and its JSON output includes the new cluster's connection credentials, so discard its output and record named columns afterwards:

```bash
RECOVERY_NAME="cs-prod-recovery-$(date -u +%Y%m%d%H%M%S)"
doctl databases fork "$RECOVERY_NAME" \
  --restore-from-cluster-id "$SOURCE_CLUSTER_ID" \
  --restore-from-timestamp "$RECOVERY_TIMESTAMP" \
  --wait > /dev/null
RECOVERY_CLUSTER_ID="$(doctl databases list --format ID,Name,Status --no-header | awk -v name="$RECOVERY_NAME" '$2 == name && $3 == "online" { print $1; exit }')"
test -n "$RECOVERY_CLUSTER_ID"
doctl databases get "$RECOVERY_CLUSTER_ID" --format ID,Name,Status,Created --no-header \
  | tee artifacts/recovery/pitr-fork.txt
```

For a retained restore point, set `RECOVERY_NAME` and `RECOVERY_CLUSTER_ID` from the reviewed artifact, then prove the live inventory matches it:

```bash
doctl databases get "$RECOVERY_CLUSTER_ID" --format ID,Name,Status,Created --no-header
doctl databases db list "$RECOVERY_CLUSTER_ID" --no-header
EXISTING_HOLDS="$(gh variable get PRODUCTION_DB_RESTORE_POINT_CLEANUP_HOLD_NAMES --env production 2>/dev/null || true)"
UPDATED_HOLDS="$(printf '%s\n%s\n' "$EXISTING_HOLDS" "$RECOVERY_NAME" | tr ',' '\n' | sed '/^[[:space:]]*$/d' | sort -u | paste -sd, -)"
gh variable set PRODUCTION_DB_RESTORE_POINT_CLEANUP_HOLD_NAMES --env production --body "$UPDATED_HOLDS"
```

For either source, run the two blocks below in order. Run each one whole, including the parentheses: they stop it at the first failure without closing your shell. Both refuse a recovery cluster that is really the source.

First compare the complete database inventory. This is what catches a database missing from the fork:

```bash
(
  set -euo pipefail
  test "$RECOVERY_CLUSTER_ID" != "$SOURCE_CLUSTER_ID" || { echo "RECOVERY_CLUSTER_ID is the source cluster." >&2; exit 1; }
  doctl databases db list "$SOURCE_CLUSTER_ID" --format Name --no-header | sort \
    > artifacts/recovery/source-databases.txt
  doctl databases db list "$RECOVERY_CLUSTER_ID" --format Name --no-header | sort \
    > artifacts/recovery/recovered-databases.txt
  diff --unified artifacts/recovery/source-databases.txt artifacts/recovery/recovered-databases.txt
)
echo "Database inventory exit code: $?"
```

When the exit code is `0`, go on to the validation. When `diff` prints a difference, stop: the incident owner decides whether it is expected, for example a database created after the recovery point. If it is, the owner records the difference and the reason in the incident record, and only then runs the validation block. If it is not, choose another recovery point. A non-zero code without a difference means a command failed; fix that and run the block again.

Then run the repository-owned restore validation against the fork. It is read-only. It reads `DIGITALOCEAN_ACCESS_TOKEN` from the environment, verifies TLS against the fork's own CA certificate, checks every `chase_sets_production_*` context database it finds, and never prints or persists the connection string:

```bash
(
  set -euo pipefail
  test "$RECOVERY_CLUSTER_ID" != "$SOURCE_CLUSTER_ID" || { echo "RECOVERY_CLUSTER_ID is the source cluster." >&2; exit 1; }
  RECOVERY_CA_DIR="$(mktemp -d)"
  trap 'rm -rf -- "$RECOVERY_CA_DIR"' EXIT
  node ./scripts/digitalocean-database-restore-drill.mjs validate-recovered \
    --environment production \
    --cluster-id "$RECOVERY_CLUSTER_ID" \
    --ca-path "$RECOVERY_CA_DIR/recovery-ca.pem"
)
echo "Recovery validation exit code: $?"
```

Continue only when this exit code is `0` and the record says `"result": "success"`. The validation counts only the context databases it finds on the fork, so its counts still match when one is missing; only the inventory shows that.

The validation connects to each database and, except for `control` and the retired `reputation` database, reads its event-store tables. The record names a failure class for each database that did not validate. It also fails when the fork has no production context database.

The command refuses a `--ca-path` that already exists, and removes the CA file it wrote, also when interrupted.

The official [PostgreSQL fork procedure](https://docs.digitalocean.com/products/databases/postgresql/how-to/fork-clusters/) and [`doctl databases fork` reference](https://docs.digitalocean.com/reference/doctl/reference/databases/fork/) define the provider restoration window and timestamp format. A fork copies the cluster-level databases and users. The monthly **Platform Database Restore Drill** is the supported rehearsal and its artifact is the expected validation shape.

### 3. Move DOKS To A Recovered Database

This is an incident-only bridge. It keeps the database names, users, and passwords already in the runtime Secret and changes only the managed cluster host/port, so it works only while the recovery cluster still has those passwords (see [Managed Postgres Passwords](#managed-postgres-passwords)). Do not print the Secret, generated URLs, or the temporary files.

```bash
RECOVERY_HOST="$(doctl databases connection "$RECOVERY_CLUSTER_ID" --format Host --no-header)"
RECOVERY_PORT="$(doctl databases connection "$RECOVERY_CLUSTER_ID" --format Port --no-header)"
test -n "$RECOVERY_HOST"
test -n "$RECOVERY_PORT"

umask 077
trap 'rm -f artifacts/recovery/runtime-secret-before.json artifacts/recovery/runtime-secret-recovered.json' EXIT
kubectl --namespace chase-sets-platform get secret chase-sets-platform-runtime --output json \
  > artifacts/recovery/runtime-secret-before.json
jq --arg host "$RECOVERY_HOST" --arg port "$RECOVERY_PORT" '
  .metadata = {name: "chase-sets-platform-runtime", namespace: "chase-sets-platform"}
  | .data |= with_entries(
      if (.key | test("^(BOOTSTRAP_)?DATABASE_URL_|^BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL$|^PLATFORM_(CONTROL|WORK_SIGNAL)_DATABASE_URL$|^WORKER_LISTENER_DATABASE_URL_"))
      then .value = ((.value | @base64d | sub("@[^/]+/"; "@" + $host + ":" + $port + "/")) | @base64)
      else .
      end
    )
' artifacts/recovery/runtime-secret-before.json > artifacts/recovery/runtime-secret-recovered.json
kubectl apply --filename artifacts/recovery/runtime-secret-recovered.json
rm -f artifacts/recovery/runtime-secret-before.json artifacts/recovery/runtime-secret-recovered.json
trap - EXIT
```

The [`doctl databases connection` command](https://docs.digitalocean.com/reference/doctl/reference/databases/connection/) exposes `Host` and `Port` as separate columns. Except for the isolated validation process above, never request its `URI`, `User`, or `Password` columns, and never log any of them.

Restore the captured Helm release manifest to bring workloads back with the recovered Secret. `ORIGINAL_REVISION` is the deployed revision captured before scaling down:

```bash
ORIGINAL_REVISION="$(helm history chase-sets-platform --namespace chase-sets-platform --output json \
  | tee artifacts/recovery/pre-recovery-helm-history.json \
  | jq -r '[.[] | select(.status == "deployed")][-1].revision')"
pnpm run platform:kubernetes-deployment -- rollback \
  --namespace chase-sets-platform \
  --release chase-sets-platform \
  --revision "$ORIGINAL_REVISION" \
  --timeout 15m \
  --runtime-env DEPLOYMENT_ENVIRONMENT=production \
  --out artifacts/recovery/database-recovery-rollout.json
jq -e '.result == "success"' artifacts/recovery/database-recovery-rollout.json >/dev/null
```

Keep the release lock active. The next ordinary Platform Deploy would export URLs from the original Terraform state and overwrite the bridge. Open a reviewed recovery PR that makes the recovered cluster the Terraform-owned production cluster, proves a non-destructive real-state plan, and regenerates the runtime Secret through Platform Deploy. Do not use `terraform state rm`, delete the old cluster, or unlock production as a shortcut.

### 4. DOKS Emergency Helm Rollback

Use this path when managed Postgres and DNS are healthy but application compute is not. First identify the last smoke-verified production commit, its `release-*` tag, immutable registry image, and the Helm revision whose `global.image.digest` matches that image. Capture evidence before mutation:

```bash
mkdir -p artifacts/recovery
git fetch origin refs/heads/production --tags
TARGET_COMMIT="$(git rev-parse refs/remotes/origin/production)"
RELEASE_TAG="$(git tag --points-at "$TARGET_COMMIT" --list 'release-*' | sort | tail -n 1)"
REGISTRY_NAME="$(doctl registry get --format Name --no-header | tr -d '[:space:]')"
IMAGE_REF="registry.digitalocean.com/${REGISTRY_NAME}/chase-sets-platform:${RELEASE_TAG}"
doctl registry login --expiry-seconds 3600
TARGET_DIGEST="$(docker buildx imagetools inspect "$IMAGE_REF" --format '{{.Manifest.Digest}}')"
helm history chase-sets-platform --namespace chase-sets-platform --output json \
  | tee artifacts/recovery/pre-rollback-helm-history.json
TARGET_REVISIONS=()
while read -r revision; do
  revision_values="$(helm get values chase-sets-platform --namespace chase-sets-platform \
    --revision "$revision" --all --output json)"
  revision_tag="$(jq -r '.global.image.tag // empty' <<<"$revision_values")"
  revision_digest="$(jq -r '.global.image.digest // empty' <<<"$revision_values")"
  if [ "$revision_tag" = "$TARGET_COMMIT" ] && [ "$revision_digest" = "$TARGET_DIGEST" ]; then
    TARGET_REVISIONS+=("$revision")
  fi
done < <(jq -r '[.[] | select(.status == "deployed" or .status == "superseded")] | sort_by(.revision | tonumber) | .[].revision' artifacts/recovery/pre-rollback-helm-history.json)
test "${#TARGET_REVISIONS[@]}" -eq 1
TARGET_REVISION="${TARGET_REVISIONS[0]}"
helm get values chase-sets-platform --namespace chase-sets-platform \
  --revision "$TARGET_REVISION" --all --output json \
  | jq '{image: .global.image}' > artifacts/recovery/target-revision-image.json
```

The selected revision must match the registry digest for the last green production release. Dispatch the two prerequisite workflows with that immutable evidence. Both must succeed before the Helm command is executed from the approved production context. These workflows guide and validate the operation; they do not mutate Helm.

```bash
gh workflow run platform-emergency-recovery.yml --ref main \
  --field mode=rollback \
  --field emergency_reference="$INCIDENT_REFERENCE" \
  --field target_commit="$TARGET_COMMIT" \
  --field release_tag="$RELEASE_TAG" \
  --field image_ref="$IMAGE_REF" \
  --field rollback_revision="$TARGET_REVISION"

gh workflow run platform-rollback-readiness.yml --ref main \
  --field mode=rollback \
  --field emergency_reference="$INCIDENT_REFERENCE" \
  --field target_commit="$TARGET_COMMIT" \
  --field release_tag="$RELEASE_TAG" \
  --field image_ref="$IMAGE_REF" \
  --field destructive_plan_approved=false
```

Open the emitted run URLs, wait for `Emergency Recovery Guide` and `Rollback Readiness` to pass, and attach both URLs to the incident.

```bash
pnpm run platform:kubernetes-deployment -- rollback \
  --namespace chase-sets-platform \
  --release chase-sets-platform \
  --revision "$TARGET_REVISION" \
  --timeout 15m \
  --runtime-env DEPLOYMENT_ENVIRONMENT=production \
  --out artifacts/recovery/production-rollback.json
jq -e '.result == "success"' artifacts/recovery/production-rollback.json >/dev/null
```

Before it runs Helm, the helper reads the Agent Grant admission policy, which exists once revocation was activated. The cluster denies every API and worker pod whose image the policy does not list, and production stops its worker before it starts the restored one, so a rollback to such an image would leave production without a worker. The read needs no running pod and changes nothing. These reasons in `production-rollback.json` mean that nothing was changed:

- `revocation_rollback_floor`: the target's image is not listed. Choose a newer successful revision or fix forward. If the reason names an unfinished activation instead, run `check-rollback` as in step 3 of [Interrupted Helm Client](#interrupted-helm-client). It removes the fence when a running API pod reports that revocation is dormant, and refuses when no such pod runs; that step says what to do then. When revocation is active, the next release's `prepare` or a replay of the activation at the same release lifts the fence.
- `revocation_status_unavailable`: the policy could not be read. Restore access to the cluster's API and repeat the command.
- `revocation_floor_invalid`: the policy has no usable list of images. Save it as in that step and take it to the incident owner. The next release's `prepare` needs the same list.

Never delete the policy or call `helm rollback` directly to get past a refusal. Without a policy the helper goes on, because that is how an environment looks where revocation was never activated. If it was activated in this environment (see [Agent Grant Revocation Activation](#agent-grant-revocation-activation-10235)) and the policy is gone, the helper cannot notice that: run `check-rollback` from the same step first. Without a policy, a success while no API pod answers has checked nothing and counts as unknown.

The staging recovery and the staging rollback drill use the same helper, so they refuse in the same way. The drill also checks both of its revisions before it changes anything.

The helper executes `helm rollback chase-sets-platform <revision> --namespace chase-sets-platform --wait --timeout 15m`, rejects failed or missing source revisions, and verifies the resulting history, Helm tag/digest, and every application workload image before returning success. Preserve both histories and the workload image evidence:

```bash
helm history chase-sets-platform --namespace chase-sets-platform --output json \
  > artifacts/recovery/post-rollback-helm-history.json
kubectl --namespace chase-sets-platform get deployments,rollouts,pods \
  --output wide > artifacts/recovery/post-rollback-workloads.txt
kubectl --namespace chase-sets-platform get pods \
  --output jsonpath='{range .items[*]}{.metadata.name}{"\t"}{range .status.containerStatuses[*]}{.imageID}{" "}{end}{"\n"}{end}' \
  > artifacts/recovery/post-rollback-image-ids.txt
```

A failed `helm rollback` whose resource patch is rejected (for example the cert-manager webhook refusing a Certificate patch, as in #8104) leaves Helm history with zero deployed revisions: Helm marks the previous head superseded and records the rollback revision as failed with the description `Rollback "chase-sets-platform" failed: <error>`, discarding the target number. The production deploy's `Check production rollback target` step accepts exactly that shape without changing it (a release from before that step has no read-only mode and heals it there), and `Capture production rollback target` heals it before it captures the rollback target: it identifies the target T from a trailing tail of one to three failed rollback revisions, either from a surviving `Rollback to <T>` description or, for the failure form, as the newest superseded revision before the tail whose `helm get values --all` output equals the failed revision's values (Helm copies T's values into the rollback revision verbatim). It then requires T's image tag to equal the last-known-good commit, every live application workload to already run T's image, no active Helm hook Job or Pod, and an unchanged history across two reads, and only then runs the existing exact `helm rollback chase-sets-platform <T>` once. The capture record carries the heal under `failedRollbackRecovery` and proceeds from the new deployed `Rollback to <T>` head; any other zero-deployed history, any mismatch, or a failed heal stops the deploy with `Failed-rollback recovery to revision <T> failed` or the usual `observed 0` refusal and never runs the upgrade, so the operator steps above remain the fallback.

#### Interrupted Helm Client

A Helm client that dies during a production upgrade leaves the newest revision in `pending-upgrade`, or in `pending-rollback` if it died during the automatic rollback. Every later release then refuses to start. If it died after the bootstrap hook began, `platform-worker` can also stay at 0 replicas: production has no autoscaler to bring it back. The database may already be migrated, and this recovery does not undo that.

**Platform Production Stale Helm Recovery** handles two shapes, where N is the only `deployed` revision and N's image tag is the production marker commit:

1. `N deployed`, `N+1 pending-upgrade` ("Preparing upgrade").
2. `N deployed`, `N+1 failed` in its pre-upgrade hooks, `N+2 pending-rollback` ("Rollback to N").

It refuses unless N's values name the reviewed platform digest, every live workload exists in N and already runs N's image, no Helm hook is still active, no other production writer is running, and two reads of the history agree. It then runs one Helm rollback to N, and fails unless every service and worker has the replica count in N's values with that many pods ready. It never moves the production marker.

The workflow compares workloads and images, nothing else, so it does not detect every partial patch:

- Helm may have died after it patched objects such as ConfigMaps or Services, but before any Deployment. The workloads then still look like N.
- If N+1 redeployed N's commit with other settings, the images match even after Helm patched the Deployments.

Before the record is merged, have the reviewer compare the manifests of N and N+1 and check the live objects that differ. The rollback returns the objects in those manifests to N.

To use it:

1. Keep the release lock on and open the incident issue. Save `helm history` and the workload list as in section 4.
2. Open a pull request that changes only `incident` in `.github/deployment/production-stale-helm-recovery.json`. Get it independently reviewed against the saved evidence. The bootstrap hook may already have migrated the database, so the reviewer must also confirm that N can run against the migrated schema. If it cannot, do not use this workflow; fix forward instead. Link the review on the incident issue before you merge: GitHub does not enforce it.

   ```json
   {
     "schemaVersion": "production-stale-helm-recovery-incident/v1",
     "incident": {
       "issueNumber": 9001,
       "sourceRevision": 801,
       "sourceDescription": "Upgrade complete",
       "pendingRevision": 802,
       "pendingStatus": "pending-upgrade",
       "markerCommit": "<origin/production commit>",
       "releaseTag": "<newest release-* tag on that commit>",
       "ociIndexDigest": "<TARGET_DIGEST from section 4>",
       "platformDigest": "<global.image.digest in the values of sourceRevision>"
     }
   }
   ```

3. Pause merges until the recovery ends. The workflow refuses if `main` moved after its dispatch, and each merge can start another release. The release lock does not stop merges and nothing enforces the pause, so everyone who can queue a pull request must stop: every person and every agent session, including any that queues automatically. Post the pause on the incident issue, send each of them the link directly, and get a reply from each. Then wait until the queue is empty (`totalCount` is 0):

   ```bash
   gh api graphql -f query='{repository(owner:"chase-sets",name:"chase-sets"){mergeQueue(branch:"main"){entries(first:50){totalCount nodes{position pullRequest{number title author{login}}}}}}}' \
     --jq '.data.repository.mergeQueue.entries'
   ```

   Queue the record pull request only then, and check that it is still the only entry until it merges.
4. That merge can start a release too. Wait for its **Platform Release Candidate Dispatch** run to finish and look for the **Platform Deploy** run it started. That run holds the `platform-registry-mutation` group, which the recovery also needs. The release lock keeps it out of production. Let it finish, or cancel it before **Deploy Staging** starts. Do not cancel it later: that can interrupt Helm on staging in the same way.
5. When no run in that group is active or waiting, dispatch the workflow once from `main` with the issue URL and the confirmation `recover issue <number> stale <pendingStatus>`. The group keeps only one waiting run, so a newer one can cancel it. If that happened, or if the workflow refused because `main` moved, return to step 4 before you dispatch again.
6. Continue with section 5. Then announce in the same places that merges can resume, and set `incident` back to `null` in a second pull request. A record left behind cannot recover anything twice, because the history no longer matches it.

If `recovery.json` reports `failure` rather than `refused`, the rollback was attempted. If the recovery job was cancelled or reached its 45-minute limit after it started, treat the rollback as attempted too, even without a `recovery.json`. In both cases read the current `helm history` first, and do not dispatch the workflow again: Helm may have been interrupted a second time. If the newest revision is `deployed` with the description `Rollback to <N>`, compare each Deployment's `spec.replicas` with N's values and continue with section 5. Otherwise use the manual path below.

**Any other shape stays manual, including live workloads that run another image or do not exist in N.** Once Helm has started to patch, the live objects are a mix of two releases, and new pods may already have written to the migrated database. The history does not show how far Helm got, so no automatic check can prove that going back is safe. Use section 4 with these extra steps:

1. Confirm that the interrupted run has ended and that no hook Job or Pod is active: `kubectl --namespace chase-sets-platform get jobs,pods --selector app.kubernetes.io/instance=chase-sets-platform`.
2. Compare `helm get manifest chase-sets-platform --revision <N>` with the failed or pending upgrade's manifest. Have the reviewer confirm that N can run against the migrated schema. If it cannot, fix forward instead.
3. Check the Agent Grant floor just before the rollback. This is not a pure read: if the admission policy exists and Identity reports `dormant`, the command deletes the policy and its binding. Save them first, and run it only once the rollback is approved:

   ```bash
   kubectl get validatingadmissionpolicy,validatingadmissionpolicybinding \
     agent-grant-revocation-chase-sets-platform --ignore-not-found --output yaml \
     > artifacts/recovery/agent-grant-floor.yaml
   kubectl --namespace chase-sets-platform get pods \
     --selector app.kubernetes.io/instance=chase-sets-platform,app.kubernetes.io/component=platform-api
   node ./scripts/agent-grant-revocation-release.mjs check-rollback \
     --namespace chase-sets-platform --commit "$TARGET_COMMIT"
   ```

   Stop if it refuses. It reads Identity's state through a running `platform-api` pod, from the container `platform-api` or, where no pod has that one, from `platform-api-native`:

   - With the policy but no such pod, it refuses with `revocation_status_api_pod_missing`. A new release refuses for the same reason, because `prepare` needs that pod too. There is no supported way around this. Do not delete the policy or skip the check. Find out why no pod runs, using read-only commands, and attach that and the saved policy to the incident. The incident owner decides what happens next, including any change that brings an API pod back, and takes operator-only actions to Todd.
   - With neither the policy nor a pod that answers, it succeeds without having checked anything. Treat that as unknown, not as approval, and take it to the incident owner in the same way.

4. After the section 4 rollback, compare each Deployment's `spec.replicas` with N's values. A rollout check also passes at 0 replicas.
5. If the newest revision was `pending-rollback`, look for objects that only the failed upgrade's manifest contains. Helm compares with the newest revision, so it does not remove them. Record them on the incident and have their removal reviewed.

### 5. Verify, Reconcile, And Unlock

Check readiness for every application workload in the restored Helm revision. Use `rollbackIdentity.workloadIdentities` in `artifacts/recovery/production-rollback.json` as the inventory. Verify the authoritative live surfaces, then run the production-profile smoke with protected admin credentials already exported:

```bash
kubectl --namespace chase-sets-platform get deployments,rollouts,pods,ingress
curl --fail --silent --show-error --head https://chasesets.com/ >/dev/null
curl --fail --silent --show-error --head https://www.chasesets.com/ >/dev/null
curl --fail --silent --show-error https://admin.chasesets.com/health/ready >/dev/null

export SMOKE_REQUIRE_NATIVE_MCP=false
export SMOKE_WRITE_WAITLIST=false
export SMOKE_REQUIRE_ADMIN=true
export SMOKE_ADMIN_TOPOLOGY=production-platform-disabled
pnpm run smoke:platform -- https://chasesets.com https://admin.chasesets.com
```

If public marketplace is enabled, set `SMOKE_REQUIRE_MARKETPLACE=true`, set the topology to `public-marketplace`, include `https://marketplace.chasesets.com`, and run the approved money-path smoke. Verify projection readiness against the restored event-store head; rebuild only derived read models using [Projection Operations](./projection-operations.md). Never replay provider side effects, outboxes, idempotency ledgers, or other non-derived state.

After a restore to a time before 2027-01-01 08:30 UTC, also follow [Item Shipping Measures](#item-shipping-measures) before you reopen.

For a drill, roll forward to the originally captured Helm revision with the same command and repeat every probe; this creates a new Helm revision that restores the original release content. For a real incident, remain on the recovered revision until a reviewed revert or fix-forward passes Platform Deploy. Restore the pre-incident lock values only after the incident owner accepts the recovered database/compute evidence and one of these two states is read from production:

1. The `production` marker names the served commit: the tag in `helm get values chase-sets-platform --namespace chase-sets-platform --all --output json` equals `git rev-parse refs/remotes/origin/production`. The emergency Helm rollback in section 4 produces this state, because its target is the marker commit.
2. Helm serves a release ahead of the marker, and the [recovery receipt](#production-marker-recovery) for that release's run reports `eligible: true`. The marker cannot be published while the lock is active, so here the unlock comes first and [marker-only recovery](#verified-release-marker-not-published) must be the first production write after it. Dispatch it at once, and dispatch nothing else until it has finished. A release that is already running does not make it refuse: the recovery waits in the shared concurrency group, that release refuses at `Check production rollback target`, or at `Capture production rollback target` if it is already past the check, before the production `Terraform apply` step, the runtime Secret and the Helm upgrade, and the recovery starts when it ends. While it waits, a run queued behind it can cancel it, so check that its `Reconcile Production Marker Only` job started and dispatch it again if the run was cancelled first. Then read the first state above from production before treating the incident as closed.

Do not unlock in any other state. A served release whose verification did not finish, or a served commit that is neither the marker nor an eligible release ahead of it, is repaired under the lock first, by making Helm match the marker.

Delete local Secret snapshots and kubeconfig files when evidence capture is complete. Retain only support-safe histories, image digests, workflow URLs, probe results, recovery timestamps, cluster IDs/names, and JSON records.

#### Item Shipping Measures

**An old image is needed again.** The table `catalog_resolved_product_measures` was dropped after [#15316 Stop writing the product rows of shipping measures](https://github.com/chase-sets/chase-sets/pull/15316) was in production. Images with commit `ccd9662f73` in their history work without it.

Do not go back to an image from before [#15237 Read an item's shipping measures from its one row](https://github.com/chase-sets/chase-sets/pull/15237) (commit `794c7bb787`). It reads postage measures from the dropped table. Use a forward recovery release.

For an image from `794c7bb787` or later and before `ccd9662f73`:

- Do not use a plain Helm rollback. It runs no bootstrap, so the table stays away and every write of measures fails.
- Deploy the image instead. Its bootstrap creates the table empty. If the image still has `catalog.item-product-measures-fill`, that bootstrap also deletes the measures of every item, so follow steps 2 to 4 below before you reopen.
- A later release does not drop the table again, because that migration is already recorded. Have its removal reviewed once no such image is needed.

**The database was restored to a time before 2027-01-01 08:30 UTC.** Production finished writing `catalog_item_product_measures`, one row per Catalog Item, at 2027-01-01 08:29:53 UTC, and postage reads only this table. After any restore to a time before 08:30 UTC that day, rebuild its projection group before you reopen, even if the rows are there: some can be old or incomplete. The workers also start to rebuild the groups of a restored fork by themselves, because a fork has no recovery markers. Request this rebuild anyway and wait for it.

1. If the table does not exist, the recovery time is before the release that added it, and a Helm rollback runs no bootstrap. Leave the [incident lock](#1-open-the-incident-and-freeze-promotion) on. With the incident owner's approval, deploy the recovery pull request of [section 3](#3-move-doks-to-a-recovered-database) through an emergency Platform Deploy (`emergency_release=true` with its `emergency_reference`), never an ordinary dispatch. Its bootstrap creates the table.
2. Wait until the group `catalog-item-projection` of context `catalog` is caught up.
3. Rebuild `catalog-product-measures-projection` of context `catalog`, and no other group, in [Projection Operations](./projection-operations.md#rebuild). The same request is `POST /api/platform/projections/groups/catalog/catalog-product-measures-projection/rebuild` with the JSON body `{"confirm":"rebuild"}`. Both need the grant `projection-operations.rebuild`. The rebuild writes every item's row from its stored events. It cannot finish while one of the group's streams is blocked.
4. Check that the operation succeeded, the group is caught up and none of its streams is blocked. Then count, in the Catalog database, the items whose events have measures but which have no row, and expect 0:

   ```sql
   SELECT count(DISTINCT event.payload ->> 'catalogItemId')
   FROM event_store_events AS event
   WHERE event.event_type IN (
       'catalog.catalog-item.product-measures-resolved',
       'catalog.catalog-item.product-measures-publication-completed'
     )
     AND coalesce((event.payload ->> 'productCount')::int, jsonb_array_length(event.payload -> 'products')) > 0
     AND NOT EXISTS (
       SELECT FROM catalog_item_product_measures AS item
       WHERE item.catalog_item_id = event.payload ->> 'catalogItemId'
     );
   ```

Every item that had measures in production on 2027-01-01 also had them in its events, so this is enough there. On staging an item can lack them in its events too. The worker job `catalog.product-measure-sweep` goes through the active items of each Blueprint once, and again only when its rules, Options or profiles change or an item failed. If an item still has no measures after that, look at the job's errors.

### Rehearsed Evidence (#4054)

- [Live production DOKS rollback and roll-forward evidence](https://github.com/chase-sets/chase-sets/issues/4054#issuecomment-5016161511): revision `135` was captured, revision `134` was restored as new revision `136`, and rolling forward to captured revision `135` produced healthy revision `137` with the original image digest.
- [Platform Emergency Recovery run 29691068717](https://github.com/chase-sets/chase-sets/actions/runs/29691068717) and [Platform Rollback Readiness run 29691069514](https://github.com/chase-sets/chase-sets/actions/runs/29691069514) are the prerequisite workflow evidence used by that drill.
- [Staging Helm rollback drill 29650032015](https://github.com/chase-sets/chase-sets/actions/runs/29650032015) proved the same rollback, smoke, roll-forward, and restored-smoke sequence: original revision `387`, target revision `385`, rollback revision `388`, and restored revision `389`.
- [Managed-Postgres restore drill 29643965397](https://github.com/chase-sets/chase-sets/actions/runs/29643965397) brought a temporary fork online in 32m 29.644s and validated 20/20 context databases; the [production PITR and restore-point re-proof](https://github.com/chase-sets/chase-sets/issues/4054#issuecomment-5016162432) records why routine DOKS deploys use managed PITR and when a `cs-prod-rp-*` fork is required.

## Platform Staging Bootstrap Hook Drill

Run the **Platform Staging Bootstrap Hook Drill** workflow and type `run staging bootstrap hook drill` in its `confirm` input. It verifies both the held-lock failure posture and a normal Helm upgrade without mutating production.

Required evidence includes:

- `held-lock-evidence.json`, proving the hook waits or fails closed while another session owns the advisory lock; and
- `successful-bootstrap-upgrade`, proving the next reviewed upgrade completes after the lock is released.

Keep those artifacts with the issue or PR that requested the drill.

## Runtime Secret Rotation

Rotate provider credentials in the protected GitHub Environment first, then run Platform Deploy so the Secret exporter and workloads move atomically. The daily credential health check and its alert levels are in [Credential Rotation](./credential-rotation.md). Verify the Secret checksum changed and all workloads rolled. Do not patch the Kubernetes Secret directly except under an active incident, and reconcile any emergency patch through the workflow immediately.

### Managed Postgres Passwords

Managed Postgres user passwords are not GitHub secrets. DigitalOcean owns them, Terraform reads them into state when Platform Deploy plans, and the deploy exports them from state into the runtime Secret. Running pods keep the passwords they started with, so from the reset until they restart they cannot open new database connections. Expect errors for that whole period and choose a quiet window.

1. Confirm that no Platform Deploy is running for the environment and that you hold approval for this rotation.
2. Reset each user with `doctl databases user reset`. Discard its output: it contains the new password.
3. Run Platform Deploy. Its plan reads the new passwords and `Apply <environment> Kubernetes runtime secrets` writes them to the Secret.
4. If Agent Grant revocation is active in the environment, this deploy stops at `Deploy <environment> Kubernetes release` with `revocation_status_database_auth_failed` or `revocation_status_database_connection_failed`. `prepare` reads its status through a running API pod, and that pod still has the old password. The refusal is correct; do not bypass it.
5. Once the Secret step has succeeded, restart the API and worker, even when the deploy succeeded. A deploy that reuses the running image can leave the worker's pods, and their old passwords, in place.

   ```bash
   kubectl --namespace chase-sets-platform rollout restart \
     deployment/chase-sets-platform-chase-sets-platform-platform-api \
     deployment/chase-sets-platform-chase-sets-platform-platform-worker
   kubectl --namespace chase-sets-platform rollout status \
     deployment/chase-sets-platform-chase-sets-platform-platform-api --timeout=10m
   kubectl --namespace chase-sets-platform rollout status \
     deployment/chase-sets-platform-chase-sets-platform-platform-worker --timeout=10m
   ```

   When `STAGING_ARGO_ROLLOUTS_ENABLED` or `PRODUCTION_ARGO_ROLLOUTS_ENABLED` is `true`, that environment's API is a Rollout, not a Deployment. Leave it out of the commands above and use:

   ```bash
   kubectl argo rollouts --namespace chase-sets-platform restart \
     chase-sets-platform-chase-sets-platform-platform-api
   kubectl argo rollouts --namespace chase-sets-platform status \
     chase-sets-platform-chase-sets-platform-platform-api --timeout 10m
   ```

6. If the deploy stopped at step 4, rerun its failed jobs once, or let a newer automatic release deploy.
7. Verify that every API and worker pod started after the Secret changed, and that smoke passed.

A restore-point fork copies the passwords its source had when it was created. After a rotation, the database recovery bridge above cannot reuse the runtime Secret's passwords with an older fork, or with a fork whose own users were reset.

## Ingress, Certificates, And Load Balancer

Cluster-scoped ingress-nginx, cert-manager, issuers, Argo Rollouts, and preview wildcard resources are managed by `scripts/doks-cluster-addons.mjs`. Application Ingress resources live in the platform chart.

Platform Deploy sets `DOKS_ADDONS_SKIP_UNCHANGED=true` on its two add-on steps. It is a variable and not an argument because the workflow can run an older commit's copy of the script, which ignores it and installs. A release that installs an add-on writes a digest of that upgrade's arguments, chart files and values files into the Helm revision's description. The next release reads the latest revision of each add-on in its plan (`helm history <release> --max 1`) and installs nothing when every one is `deployed`, carries exactly the digest this release would write, and is under 24 hours old. In every other case it runs the whole plan as before: a read that fails or takes over 30 seconds, a rollback, a manual or maintenance upgrade, or any changed input. The first release after 24 hours therefore reinstalls every add-on, and that is what repairs an object edited in the cluster without a Helm revision; until then such an edit stays. A skip also leaves out Helm's wait for the add-on workloads to be ready, so for up to 24 hours no release checks that the ingress controller, cert-manager and Argo Rollouts pods are ready; only the release's own requests through the ingress would show a broken controller. In production the DNS-01 token Secret is applied at every release, skipped or not; staging's token is applied by its own release step. A `force_deploy` release and the maintenance workflows never skip and write no digest, so the release after them installs again.

```bash
node scripts/doks-cluster-addons.mjs --environment staging --dry-run
gh workflow run platform-staging-cluster-addons.yml --ref main -f confirm="apply staging cluster addons" -f release_ref=<main-sha> -f preflight_only=true  # false runs the full staging plan
gh workflow run platform-staging-cluster-addons.yml --ref main -f confirm="apply staging ingress nginx" -f release_ref=<main-sha> -f ingress_nginx_only=true -f preflight_only=true
kubectl --namespace ingress-nginx get service ingress-nginx-controller
kubectl --namespace chase-sets-platform get ingress
```

For an approved ingress-only apply, first retain the read-only preflight on the reviewed commit currently at `main`; older ancestors are refused. Verify the current chart, app version, revision, Service UID and addresses, and ready controller digests. In the apply dispatch set `preflight_only=false` and `expected_ingress_release` to the exact preflight `revision,chart,app_version`. The apply rechecks that tuple, requires the configured staging load-balancer Service, and never installs a release or namespace.

For either apply outcome, inspect the exact run's Helm inventory, Service identity and controller image receipts. On success, compare every ready controller runtime image ID with the immutable controller digest in the reviewed deployment render for the staged architecture, check the Kubernetes server version, then verify staging TLS and application routes and run smoke tests. On a failed apply, the readback compares the prior chart and app version, controller image set, and Service UID and addresses; the readback passes as `unchanged-baseline` or `verified-template-rollback` and fails as `drifted` or `unverified`. A passing readback is not an app or provider health proof. Confirm Helm history, smoke the incumbent, and stop on drift or unavailable readback. Do not infer or trigger an extra rollback; any separately approved staging rollback must target the exact recorded prior revision and repeat the checks. This workflow alone does not prove production readiness, start Platform Deploy or change the production marker.

To rehearse the restore after a successful ingress-only apply, retain its source run ID, exact latest successful attempt, and the SHA it applied. Keep the staging writer window exclusive across the source capture and restore. Dispatch from the current trusted `main` SHA, which must include the source commit. Do not supply the apply preflight tuple in restore mode.

```bash
gh workflow run platform-staging-cluster-addons.yml --ref main \
  -f confirm="restore staging ingress nginx" -f release_ref=<current-main-sha> \
  -f ingress_nginx_only=true -f ingress_restore=true \
  -f restore_source_run=<source-run> -f restore_source_attempt=<source-attempt> \
  -f restore_source_commit=<source-sha>
```

Restore authenticates the source archive, refuses changed staging cluster, Helm history, stored rollback payload, Service or controller evidence, and reserves one attempt before invoking Helm. The source apply records only digests of the exact Helm release payload, not the backing Secret or values. Older receipts without those digests cannot authorize the restore. The live readback checks Service routing, including target ports, and the controller rollout strategy as well as identity and readiness. It never runs the add-on planner. Keep the immutable `ingress-restore-<source-run>-<source-attempt>` record in the `ingress-nginx` namespace; do not delete or reuse it to retry a failed or uncertain restore. Reconcile the same attempt read-only. The `staging-ingress-restore-<run>-<attempt>` artifact verifies the restored deployment and Service, not application smoke. Repeat the staging webhook, TLS and route smoke after restore before proceeding.

For a separately approved restore after an apply whose **only** failure was the post-apply rollout evidence capture, use the same dispatch with `confirm="restore reconciled staging ingress nginx"` and the exact latest failed source attempt. This is not a rerun or a fallback from the ordinary restore. Before reserving the same one-shot restore, the protected job authenticates the failed archive as failed and requires the same live Helm revision and stored payloads, unchanged Service, and live Deployment rollout policy matching the stored Helm manifest. It also requires the ready controller's Pod name and image evidence to match the archived diagnostic and the exact pinned runtime image ID. The failed archive did not record the Pod UID, so this is not proof against a same-name replacement. The resulting receipt identifies the reconciled source; it does not change the failed apply's native conclusion or verify smoke.

The stored payload digest treats a missing Helm 3 chart schema timestamp and Helm 4's serialized zero timestamp as equivalent; a nonzero timestamp and chart content must still match. Service readback also binds whether the endpoints can be published before they are ready; an omitted setting means false. The separate failed-apply `verified-template-rollback` observation compares the stored controller template, not the full Helm payload, and is not a restore approval or release proof.

The environment DNS target must equal the ingress-nginx LoadBalancer IPv4 address. A target mismatch fails Terraform checks. Production live-host certificates use DNS-01; staging live hosts use HTTP-01. Preview namespaces copy the shared wildcard Secret rather than issuing per-preview certificates.

### Preview Wildcard Renewal (#9268)

The shared `cert-manager/preview-wildcard` certificate renews through DNS-01, whose solver reads `cert-manager/digitalocean-dns-token`. Every staging deploy runs `node scripts/preview-wildcard-certificate.mjs converge`, which re-applies that Secret from the current `DIGITALOCEAN_ACCESS_TOKEN` over kubectl stdin. When the certificate is not Ready or expires within 14 days, the same command deletes stale non-Ready CertificateRequests, which cascades to their Orders and Challenges, and sets `Issuing=True` the same way `cmctl renew` does. Near the end of the deploy, `check --min-remaining-days 14 --wait-seconds 600` fails the staging deploy closed if renewal has not finished. Because that guard runs after the staging rollout is promoted, its failure leaves the new staging app live while `Mark staging applied` is skipped, so production promotion stays blocked; restore the certificate with the workflow below, then re-run the staging deploy. Preview deploys run a single read-only `check` that fails when the certificate is not Ready or has expired, and warns once it is inside the 14-day floor.

To restore preview TLS without cutting a release, for example right after rotating the token:

```bash
gh workflow run platform-preview-wildcard-tls.yml --ref main -f confirm="restore preview wildcard tls"
kubectl --namespace cert-manager get certificate,certificaterequest,order,challenge
```

## Argo Rollouts

Argo exposure is environment-gated. Before enabling it, verify ingress, AnalysisTemplate dependencies, stable/canary Services, metric credentials, and rollback evidence. Rendering rejects rollout activation without DOKS ingress.

## Evidence Rules

- Use immutable Git SHAs and image digests.
- Keep saved Terraform plans and JSON beside their workflow run.
- Treat remote-state plans as sensitive because values may be present even when marked sensitive.
- Record exact resource addresses for every destructive plan.
- Do not apply a production destructive plan without a matching checked-in owner approval.

See [DigitalOcean Platform Deployment](./digitalocean-platform-deployment.md) for Terraform ownership, state recovery, destructive change approval, and CI gates.
