# Release Process Evolution

This runbook defines the Chase Sets release model that evolves the current GitHub Actions and DigitalOcean deployment process toward smaller, safer, observable releases.

The operating goals are:

- `main` stays green and close to the smoke-verified `production` marker.
- Production deploys stay automatic for routine deployable changes after required checks pass.
- Launch, live-money, provider, and tax gates block only the capability exposure they protect.
- Operators can lock production promotion during incidents and use one audited emergency path for fix-forward or revert.
- Capability exposure moves from broad environment switches toward deterministic account-level rollout controls.

## High-Throughput Integration

Integrate each change independently. Release the cumulative result. A completed agent task is not a request for its own deployment.

1. Give each change one writer, an isolated branch, focused local checks and an independent review of the actual diff. Coordinate shared contracts before editing. Keep unrelated work moving while checks run. Do not refresh a green head just because main advanced.
2. Test the proposed merge in parallel on disposable runners. Use the scope planner, not a manual bypass: browser checks for UI, Compose for image integration and a cluster when the deployment surface requires it. Request a retained preview only for a concrete review need. Keep PR code and caches outside the production publishing authority.
3. Let the native queue prove the combined tree. Keep `PR Required` on both events. A newer automatic candidate may supersede a waiting one, never interrupt an active mutation. Determine release scope from the last verified deployment through the selected commit, not just its last PR. A documentation commit must not hide an earlier unreleased runtime change.
4. Serialize registry mutations and writes to each environment. Verify the exact release in staging before production, including projection freshness and money checks. Keep restore points, rollback identity, production smoke and the applied marker on the critical path. Investigate a failed release before retrying it; do not treat a superseded dispatch as a failed deployment.

**Next optimizations, not gate exemptions:** Reuse an unchanged image only from a trusted build receipt bound to the repository, toolchain, locked dependencies, generated inputs and complete source closure. Verify the registry digest and promote the same bytes. Missing or uncertain inputs require a rebuild; a digest mismatch stops promotion. Prove every runtime target cold and prove cache isolation with a one-app edit before enabling reuse. Keep infrastructure upgrades, database resizes and resets out of routine application promotion; replace repeated reconciliation only when an equivalent drift and readiness check exists.

Measure median and p95 queue wait, main-to-staging and main-to-production time, and time spent in each release step. Count unique verified production revisions, failed promotions, rollbacks and superseded candidates separately. Optimize the longest measured wait first. Widen the queue only when the policy below allows it.

## Release Queue Policy

Use GitHub native merge queue as the default queue implementation for `main`. Do not build custom `/shipit` tooling unless native merge queue cannot enforce the policy below.

For PRs that require static checks, **Change Scope** verifies that the first parent of the PR merge commit is already in `origin/main` before starting downstream jobs. If a PR targets an unmerged branch, keep working locally. After the parent lands, integrate with current `main` and target the PR there. Retrying the same merge commit cannot fix an unlanded base.

Queue admission requires:

- pull request approval according to repository rules
- a successful `PR Required` check from `.github/workflows/platform-pr.yml`
- no unresolved destructive production infrastructure approval questions
- current branch state rebased or mergeable through the queue's synthetic merge group
- no active production release lock unless the pull request is the audited emergency release

Queue behavior:

- Batch deployable pull requests through GitHub native merge queue with a maximum group size of three.
- Documentation-only and non-deployable changes may batch when the merge queue can still prove `PR Required`.
- Increase beyond three only when release-health metrics show low staging failure, low production smoke failure, low rollback/fix-forward rate, low canary abort rate, low queue wait, and low main-to-production drift.
- After a merge group fails, read its failing job before queueing the pull request again. Requeue the same commit only when that job shows a cause outside the pull request, such as a runner, registry or provider failure, or that it was built on top of another entry that failed. Otherwise merge current `main`, reproduce and fix the failure, and push before queueing. A pull request can be green on its own and still fail with current `main`, so requeueing it unchanged fails again and also fails the entries behind it.
- If a batched merge group turns red, split and retry the batch to isolate the offending pull request before re-enqueueing healthy changes. This reduces deploy count on green paths but can add bisection time when a grouped PR fails `PR Required`.

`.github/workflows/platform-merge-group-failure-signatures.yml` evaluates completed merge-group and ephemeral-verification runs as events. Automatic Platform Deploy runs are dispatched with `GITHUB_TOKEN`, so GitHub sends no completion event for them; every pass reads the newest 100 deploys instead. A deploy failure is therefore recorded by the next pass, usually after the next merge group. After a successful merge group, a pass first asks whether anything is left to record: a merge-group circuit that waits for a success, a finished deploy that is not counted yet, a recovered circuit whose issue is open, a second active issue for one circuit, or a recently failed deploy without its receipt. If not, it ends there, without reading every issue and without an artifact. When it cannot tell, it runs in full. The daily schedule reconciles the same state and always runs in full. Each root failure is normalized as `delivery-failure-signature/v1` and stored in one canonical issue with a hidden machine marker. Only an issue created by `github-actions[bot]` counts as a circuit. Relabeling, renaming or closing one by hand does not recover it, and an issue created by a person or another app never counts, whatever it contains. Run the detector only through its workflow: with any other token it fails when it opens a circuit. It reads every issue by that creator and refuses instead of deciding from part of the list: when GitHub returns none, when a page is malformed or contradicts its `Link` header, or past 50 pages (5,000 issues). A circuit enters `holding` after the same deterministic signature appears on two distinct candidates within 30 minutes or three times within six hours. `holding` marks a repeated failure; it stops nothing. Retry-pass evidence is reported to the flake digest and recovers the circuit.

For Platform Deploy, a pass checks every finished attempt, so a failure still counts when the run is retried or cancelled later. A deploy stage that ran to its time limit counts as failed, although GitHub shows it as cancelled. A failed job is named by its first failed step, because later steps usually fail as a result. When GitHub has no log for a job (404 or 410), the pass records the failure without its error text. Any other read that fails with a 5xx answer or an unreadable body, such as an HTML error page, is tried once more; if it fails again, the pass stops and the next one starts over. A marker-only run releases nothing, so its success never counts towards recovery. A pass reads the jobs of at most 60 deploys: 30 that may hold an unrecorded failure and 30 successes. The issue of a holding circuit stays open: if a successful deploy closes it before the circuit recovers, the next pass opens it again.

A Platform Deploy run can succeed without deploying anything. The detector counts such a run when it decides that an old failure no longer matters; the P0 signal does not. The signal can then stay unknown until three later runs have deployed. That is deliberate: it never reads as a pass.

In a merge group, `PR Required` is left out when a failed job already explains it. It is still recorded when it fails alone or when any job was cancelled, because GitHub shows a job that ran out of time as cancelled. A `Native Crate Tests` failure in a test whose name says that it compares a native copy with its TypeScript has the root cause `native-mirror-drift`. Its evidence lines name the crate and tests of each run. The name is only a hint: check first whether the TypeScript changed, and if it did, port the change to that crate. Other failed tests in the same log get a circuit of their own.

No circuit stops a merge group or a release. A lane recovers by succeeding, so stopping the lane would also stop its recovery and the fix. Three consecutive successes in the affected lane, or a retry that passes a failed run, recover and close the circuit. To stop production releases during an incident, set the production release lock.

For authorized staging-only recovery, dispatch **Platform Deploy** from `main` with `staging_recovery_only=true`, `dispatch_source=recovery`, `force_deploy=true`, the exact 40-character application commit in `release_ref`, and an audited `reason`. Supply `staging_recovery_image_digests` from that commit's prior successful build receipts: comma-separated `sha256:` digests in platform, Corten admin, Corten marketplace, Corten public order. The application commit can precede the trusted workflow commit. Leave the restore-point, emergency, marker, provider-send, and Agent Grant inputs at their defaults.

The release still needs a successful `PR Required` check. Recovery refuses a missing registry or any missing or mismatched image without creating a registry, building, tagging, or pushing. Both staging DNS and infrastructure plans must report no changes; neither is applied, and ancillary staging ingress, preview certificate, and rollout-controller configuration is not reconciled. The existing staging application deployment and blocking smoke still run. Inspect **Deploy Staging**, including **Mark staging applied**, and the staging diagnostics on failure. A green staging-only run does not establish a full release, recover a release-dispatch circuit, change the production marker, or publish a promotion handoff.

**Queued recovery runs.** **Platform Deploy** runs with their recovery modes, stale-Helm recovery, staging reset and registry cleanup share one GitHub concurrency group. It keeps one running and one waiting run, and a newly queued run cancels the waiting one. Before dispatching, **Platform Release Candidate Dispatch** therefore lets a waiting run that a person started in `platform-production.yml`, `platform-production-stale-helm-recovery.yml`, `platform-staging-reset.yml` or `platform-registry-cleanup.yml` begin first. It then dispatches its own commit, which runs after the recovery. Newer merges wait behind it and the latest one follows.

- Dispatch one recovery at a time. A second one still cancels the first while the first is waiting.
- Your dispatch also cancels an automatic release that is waiting. A full release of `main` includes that commit. After any other run, or a release of an older commit, check that the latest `main` commit was released. If not, dispatch **Platform Deploy** for `main` or wait for the next merge.
- The wait never stops delivery. After 90 minutes the automatic release is dispatched with the warning **Operator run did not start**, and after five to ten minutes without an answer from GitHub with **Operator run lookup failed**. Either can cancel a recovery that is still waiting. Check it, and dispatch it again if it was cancelled.
- Registry cleanup can hold the group for longer than 90 minutes. A recovery queued behind it may still be cancelled, so check it after the cleanup ends.
- If the dispatch job is cancelled or loses its runner, it dispatches nothing. Re-run it, unless a newer merge has already taken over.
- Cancel a run that stays `queued` and cannot start. Otherwise each later release waits 90 minutes for it.
- `platform-production-cluster-addons.yml` joins the group with one job only, and the dispatcher does not wait for it. Run it when no release is active or waiting, and check afterwards that the job was not cancelled.

- Keep `main` production-ready. Every push starts automatic selection without a quiet period. Only the current tip is admitted. Coalesce waiting candidates, but let an admitted commit finish while newer merges arrive. Dispatch only that exact commit while it remains on main's lineage. Platform Deploy verifies provenance and `PR Required`, checks cumulative changes since production and serializes promotion. An unverifiable lineage stops dispatch.
- Keep direct pushes disabled for normal work. Emergency release bypass must be explicit and audited.

Required GitHub native merge queue settings for `main`:

| Setting | Value |
| --- | --- |
| Merge method | `SQUASH` |
| Grouping strategy | `ALLGREEN` |
| Minimum pull requests to merge | `1` |
| Maximum pull requests to merge | `3` |
| Maximum pull requests to build | `3` |
| Minimum merge wait | `0 minutes` |
| Required check | `PR Required` |
| Check response timeout | `120 minutes` |

The machine-readable source of truth is `scripts/release-health-merge-queue-policy.json`; the table above documents the same policy for operators. `.github/workflows/platform-merge-queue-posture.yml` runs `pnpm run ops -- release-health:queue-posture` daily and on demand. The read-only guard fetches ruleset `17097957` with `GET`, compares every checked-in queue parameter and required check with live state, writes a release-health artifact, and fails the workflow when drift is present. It never mutates repository ruleset state. Run the same command locally with a token in `GH_TOKEN` or `GITHUB_TOKEN`; a non-zero exit means an operator must reconcile live state in GitHub. Update the policy file and this table together whenever the release policy changes.

`.github/workflows/platform-pr.yml` must run on `pull_request` and `merge_group` so `PR Required` is evaluated for both pull request heads and merge queue synthetic commits. Non-blocking coverage telemetry intentionally lives in `.github/workflows/platform-coverage.yml`, which runs daily against `main` and can be started by hand on another branch; merge groups do not wait on coverage artifacts.

Operator action for #4022: GitHub merge queue sizing is repository ruleset state, not workflow code. In the GitHub UI, edit repository ruleset `17097957` (`Require merge queue for main`) and set the merge queue rule for `refs/heads/main` to **Maximum pull requests to merge = 3** and **Maximum pull requests to build = 3**. API operators may instead `GET /repos/chase-sets/chase-sets/rulesets/17097957`, preserve the existing ruleset payload, and `PUT /repos/chase-sets/chase-sets/rulesets/17097957` with the `merge_queue` rule parameters `max_entries_to_merge: 3` and `max_entries_to_build: 3`; keep `min_entries_to_merge: 1`, `grouping_strategy: "ALLGREEN"`, `merge_method: "SQUASH"`, and `check_response_timeout_minutes: 120`. The check response timeout is 120 minutes because a 60-minute timeout ejected green entries while hosted runners were backlogged (2026-11-19). The queue went from two entries to three on 2026-12-31: the median time in the queue, checks included, was 45.9 minutes in the day before (206 pull requests) and 24.1 minutes in the day after (216).

Current repository evidence from June 1, 2026:

- `main` has branch protection with strict required status checks, `PR Required`, required conversation resolution, required linear history, and admin enforcement.
- Repository rulesets currently include `Protect production deployed marker` for `refs/heads/production`, blocking deletion and non-fast-forward updates.
- Repository ruleset `17097957`, `Require merge queue for main`, is active for `refs/heads/main` in `chase-sets/chase-sets`.
- The active `main` ruleset requires `PR Required`, required linear history, no non-fast-forward updates, and GitHub native merge queue with the settings above.
- `PR Required` runs on `merge_group` events, so Chase Sets validates merge queue synthetic commits before they land.
- Repository auto-merge is currently disabled; leave it disabled unless merge queue policy deliberately adopts it.

Emergency release behavior:

- Use one path for production recovery: revert or fix-forward, merge through the fastest approved emergency mechanism, deploy, verify, and record the evidence reference.
- Emergency release bypass may skip a release lock only when `emergency_release=true` and `emergency_reference` points to an incident, revert, fix-forward PR, or rollback evidence record.
- Emergency releases still deploy the immutable release commit through staging and production unless the incident owner explicitly documents why the normal staging path would worsen recovery.

## PR Risk and Scope

Review the exact PR head and use `PR Required` for merge admission. There are no standalone `Risk Review Advisory` or `PR Scope Advisory` workflows, and their old comments do not provide approval.

`Change Scope` still uses `scripts/lib/risk-policy-v1.mjs` to select the required DB/E2E coverage. Scheduled delivery health still uses `scripts/lib/pr-scope-policy-v1.mjs` to report normalized PR scope.

## Release Locks

`PRODUCTION_RELEASE_LOCKED=true` pauses production promotion. The production deployment workflow evaluates the lock before production configuration validation, Terraform planning, or DOKS deployment.

Required production GitHub Environment variables:

| Variable | Purpose |
| --- | --- |
| `PRODUCTION_RELEASE_LOCKED` | `true` blocks normal production promotion; set `false` for the normal release path. A missing monitor source is unknown, never healthy. |
| `PRODUCTION_RELEASE_LOCK_REASON` | Required when locked; explain the incident, maintenance, or unsafe condition. |
| `PRODUCTION_RELEASE_LOCK_REFERENCE` | Optional but expected; point to an incident, maintenance ticket, or production evidence record. |
| `PRODUCTION_RELEASE_LOCK_EXIT_ROUTE` | Required JSON: `{"kind":"host-revert","reference":"<issue URL>"}` or `{"kind":"staging-workflow","workflow":"platform-staging-cluster-addons.yml","reference":"<issue URL>"}`. Closed keys, at most 2 KiB; never a production-dependent exit. |
| `PRODUCTION_RELEASE_LOCK_DEADLINE` | Required RFC3339 timestamp with timezone. Creation must be in the future and no more than seven days ahead. Expiry escalates; it never unlocks. |

Manual emergency dispatch inputs:

| Input | Purpose |
| --- | --- |
| `emergency_release` | Set `true` only for an audited fix-forward or revert that must pass an active production release lock. |
| `emergency_reference` | Required when `emergency_release=true`; point to the incident, PR, or rollback evidence record. |

Unlock only after the incident owner confirms production is ready for normal promotion, current `main` is safe to deploy, and any queued release has a clear owner. A legacy true lock missing a valid exit route or deadline fails the release-health gate and requires host triage; it never gains bypass authority.

Generate the exact GitHub Environment commands from the repo root:

```powershell
$exitRoute = @{ kind = "host-revert"; reference = $env:LOCK_EXIT_ISSUE_URL } | ConvertTo-Json -Compress
$deadline = [DateTimeOffset]::UtcNow.AddHours(2).ToString("o")
pnpm run ops release-lock:commands --action lock --environment production --reason "Payment provider incident" --reference $env:INCIDENT_REFERENCE --exit-route $exitRoute --deadline $deadline
pnpm run ops release-lock:commands --action unlock --environment production
```

The generator only prints commands; it never executes them. Lock writes reason, reference, exit route and deadline before setting `PRODUCTION_RELEASE_LOCKED=true` **last**. Unlock writes `PRODUCTION_RELEASE_LOCKED=false` **first**, then clears the other four fields. False state ignores even malformed stale metadata in the gate, monitor and health record. Preserve historical artifacts, not stale Environment authority. New gate records are `release-lock-check/v2`; the additive `releaseLock.schemaVersion` is `production-release-lock/v2` inside the unchanged `release-health/v1` envelope, so historical v1 health remains readable without inferred exit authority.

For unlock, the printed sequence is exactly `PRODUCTION_RELEASE_LOCKED=false` followed by these bare commands, all against the unchanged environment:

```text
gh variable set PRODUCTION_RELEASE_LOCKED --env "production" --body "false"
gh variable delete PRODUCTION_RELEASE_LOCK_REASON --env "production"
gh variable delete PRODUCTION_RELEASE_LOCK_REFERENCE --env "production"
gh variable delete PRODUCTION_RELEASE_LOCK_EXIT_ROUTE --env "production"
gh variable delete PRODUCTION_RELEASE_LOCK_DEADLINE --env "production"
```

Stop if the false write fails. Never use `gh variable set ... --body ""` or a literal `""` value. A missing individual delete is idempotent only when the subsequent `gh variable list --env "production"` succeeds and its readback succeeds with `PRODUCTION_RELEASE_LOCKED=false` and none of those four names. List/auth/environment/parse failures, `PRODUCTION_RELEASE_LOCKED` not exactly false, any remaining metadata (including an empty value), or any extra `PRODUCTION_RELEASE_LOCK_*` name are incomplete and must be surfaced.

Before a future lock, the host reads all five production Environment values and current protection/branch policy, confirms no active/queued production writer, and checks the exit issue's existence and ownership. The generator and gate validate the issue URL offline only: `https://github.com/chase-sets/chase-sets/issues/<positive integer>`; other repositories, pull requests, suffixes and non-numeric references are refused. No lane may mutate live Environment state. The host verifies five-field readback after creation and the list readback above after clearing. Do not restore an old true tuple: a new valid lock requires a new deadline.

`platform-production-lock-monitor.yml` runs on main, scheduled every five minutes (`*/5 * * * *`) or manually dispatched, without any release dependency or provider credential. The first **executed** observation at/after the deadline escalates; legacy/invalid true state escalates on its first observation and never permits a normal release. GitHub may delay or drop scheduled runs: there is no wall-clock guarantee, and a missing observation is unknown, not healthy. The host may dispatch `gh workflow run platform-production-lock-monitor.yml --ref main` and inspect the executed `Monitor Production Release Lock` job, notification step and `production-release-lock-monitor` receipt, not just the parent run conclusion.

The issue channel is a deduplicated **Production release lock** incident (`notify-production-deploy-incident`), keyed by SHA-256 of the raw five-field tuple. Lookup is bounded to 1,000 title-matching issues; overflow, incomplete data or issue-authority failure refuses visibly rather than blindly creating. Identical retries add no duplicate issue or comments; a closed match is reopened while the lock remains active. Delivery failure is red and retried on the next observation, with the lock still closed. The gate reports invalid/overdue state and host escalation but never creates a monitor issue. There is no success alert or automatic unlock. The host/orchestrator triages the issue and routes only operator-only actions to Todd. Existing audited emergency authority and its separate emergency reference remain unchanged; a refusal grants no bypass. Only the host clears a lock after the incident owner authorizes normal promotion.

## Post-Deploy Production Verification

The platform ships through the DOKS Helm release, with optional Argo Rollouts proportional exposure when the protected environment enables it. After workloads become ready, the workflow runs synthetic, operator-safe post-deploy checks before advancing the `production` marker. When proportional exposure is disabled these checks protect an ordinary rolling update; when it is enabled, AnalysisTemplate evidence and rollout state add the traffic-split gate.

The Deploy Production job runs these checks, in this order, before it advances the marker:

1. when `PRODUCTION_DOKS_INGRESS_TARGET` is set, the live hosts answer and their certificates are issued;
2. the production domains answer;
3. only while `PRODUCTION_MARKETPLACE_SERVED` is `true` and `PRODUCTION_MARKETPLACE_PUBLIC_ENABLED` is not, the marketplace returns its page but refuses an uninvited registration;
4. the readiness gate waits until the audited contexts' projection checkpoints reach the event-store head;
5. the platform smoke check passes and the catalog asset root stays protected;
6. the `Stage 1 production canary` step gets an answer to a HEAD request from the public host, the admin host and, when one is configured, the first marketplace host.

These checks are post-deploy verification, not random public traffic splitting. A failed check blocks the production marker and leaves the workflow evidence behind for fix-forward or rollback readiness. No production check runs the [Buy Now Freshness Probe](./guest-buy-now-freshness-probe.md); Platform Deploy runs it against staging only.

Post-deploy verification runs only when:

- the staging job deployed the same immutable commit image and passed smoke, critical-flow, and money-smoke gates;
- the release-health record names the release commit, workflow run, start, completion, and the recorded decision;
- no active release lock is set unless this is an emergency release.

When a check fails, recover by fix-forward or by rolling back to the last smoke-verified production release through the emergency-recovery and rollback-readiness workflows, and preserve the release-health record for investigation. Wider capability exposure is governed by the switches in [Feature Rollout Controls](#feature-rollout-controls).

## Rolling Delivery Health SLIs

`.github/workflows/platform-delivery-health.yml` publishes the canonical `delivery-health/v1` record hourly and a distinct daily trend at 08:43 UTC. Every record includes rolling 24-hour, rolling 7-day, and last-20 views, so operators do not need to join separate artifacts. Records and Markdown summaries are retained for 30 days. The weekly flake digest links this record instead of calculating competing delivery rates.

The same artifact holds `delivery-health-facts.json`: what the collector read of each finished deploy attempt (jobs and release records), each finished Platform PR attempt (its exact end) and each merged pull request (files and reviews). A finished attempt does not change, and a merged pull request's files are final while a later review moves the time of its last change, so the next collection takes them from the newest record on `main` and asks GitHub only about what is new or has changed. A collection given an earlier `--checked-at` than the file's own time does not use it. A release record stays counted from the file after its artifact has expired or been deleted, because it was true when read. The file is working data for the collector, not a report.

A collection limits what it spends of the hourly request allowance that releases share; the limit is not a guarantee. The run lists, the previous record and issue publication are always read, whatever remains of the allowance. Of everything read per run or pull request, newest first, no new one is begun once the collection has sent about `collection.requestLimit` requests or an answer shows `collection.allowanceReserve` or fewer requests remaining (both in the policy file). A run or pull request that was begun is read to its end by each parallel reader, so a collection can pass the limit by a few requests for each reader; only for a verification run is the check made again, between its jobs and its artifact. What stays unread is no sample of any number: the record is `partial` with the reason `source:request-allowance`, unread pull requests are counted in `prs.detailsUnread`, unread runs are listed as `source:jobs:<run>`, the affected indicators read `insufficient-data`, and no issue is opened for them. The next collections read the rest beside the kept facts, so after a start without a facts file the week is complete with the fifth collection.

A workflow run belongs to the window in which its latest attempt started. GitHub can change `updated_at` on runs that finished months ago, so that field never places a run.

Run the collector locally with read access to Actions, pull requests, and issues:

```powershell
pnpm run ops -- release-health:delivery-health `
  --repository chase-sets/chase-sets `
  --publication-mode hourly `
  --out .\artifacts\release-health\delivery-health\delivery-health.json `
  --markdown-out .\artifacts\release-health\delivery-health\delivery-health.md
```

The workflow-source mapping and every target/minimum sample live in `scripts/release-health-delivery-health-policy.json`. `Platform Release Candidate Dispatch` runs measure automatic main-push dispatch, while `Platform Deploy` runs measure explicit release decisions. Release-stage job and `release-health/v1` evidence still exclude the read-only cutover-plan entry point from actual-release denominators. The two public workflow identities keep dispatch and release outcomes separate without event heuristics.

The dispatcher rolling metrics have a deliberate epoch at the workflow split: dispatcher windows include only `Platform Release Candidate Dispatch` runs and do not union pre-split `Platform Deploy` push history. Expect dispatcher sample counts and rolling rates to reset when the split lands, then refill naturally over the 24-hour, 7-day, and last-20 windows.

Intentional superseding, coalescing, newer-candidate cancellation, and not-eligible skips stay visible as capacity/churn but are excluded from pass/fail denominators. Unknown cancellations are not silently excluded as intentional success. Stage outcomes prefer existing `release-health/v1` artifacts and fall back to stable Actions job identities; root-cause and recovery metrics consume existing `delivery-failure-signature/v1` issue markers and never reclassify raw logs.

Every collection records query bounds, source run IDs, pagination, artifact gaps, and overall completeness. An SLI with incomplete evidence or too few samples does not open or close a breach, but a gap suppresses only the SLIs that read it:

- PR CI success, merge-group success and PR CI p90 read the Platform PR run history.
- Actual release success reads the Platform Deploy history and the last-N releases. A gap older than a full last-N window does not count.
- Creation-to-merge p90 reads the reconciled PR history.
- The P0 mutation-circuit SLI reads its own reconciled circuit search. Missing or contradictory circuit evidence is unknown, not zero, and a valid unresolved hold does not age out. A recent staging or production deploy failure that no circuit has recorded also makes it unknown, listed as `unrecorded-deploy-failure:<run id>`, until a circuit lists the failure, a later attempt of the same run passes that job, or three later full deploys succeed. A circuit that fails again after it recovered starts a new list without its earlier failures. If those are recent, they make the signal unknown again until one of the other two conditions holds.
- Repeated-failure detection reads the same circuit evidence as the mutation-circuit SLI and is unknown whenever that evidence is, including after an unrecorded deploy failure. An unrecorded repeat in another lane is not counted and does not make it unknown. A circuit records in `thresholdCrossing` when the failure that made it a repeat ended and when a pass first saw that repeat. The end is the job's own for Platform Deploy and the run's last update for other lanes. The SLI is the time between the two, for repeats noticed in the window. A failure recorded late can move the start back, never forward. A circuit keeps its sample after a recovery until the failure repeats again, and then replaces it. If the failure returns in a new incident while the circuit is recovered, the old incident keeps its sample. Circuits that repeated before the field existed give no sample.
- Ephemeral verification still needs the whole report to be complete.

Active breaches update one canonical issue per SLI using a hidden `delivery-health-sli/v1` marker. A complete recovery closes that same issue. If the canonical issue search is incomplete or ambiguous, the workflow retains the report, makes no issue changes, and fails. An uncertain create response is not retried in that run. P0 posture (0% eligible ephemeral verification, actual release below the P0 policy floor, or an open staging/production mutation circuit) fails the scheduled publication after its canonical issue is updated.

For recovery, start with the root failure job/signature in the artifact. Use the existing delivery-circuit issue and the [deployment recovery procedure](./digitalocean-platform-deployment.md) for repeated staging/production failures; use the flake digest for retry-pass evidence. Do not retry deterministic failures or clear a circuit merely to improve a headline rate.

## Release Health Metrics

Every deployable release attempt should produce a structured release-health record keyed by release commit and workflow run. Production releases write `production-release.json`; staging failures, cancellations, and stale automatic skips write `staging-release.json` before production starts.

Open the latest Platform PR run and read **Release Status** in the `PR Required` job summary. It reports deployment, preview, exposure changes and check results for that run. Older PR comments no longer update. The summary is informational; GitHub's merge queue still controls admission and ordering.

Minimum schema:

```json
{
  "schemaVersion": "release-health/v1",
  "releaseCommit": "<40-char-sha>",
  "workflowRunId": "<github-run-id>",
  "dispatch": { "source": "automatic|manual|recovery|emergency", "runId": "<dispatcher-run-id|null>", "attempt": "<dispatcher-attempt|null>", "reason": "<audited-reason|null>" },
  "releaseMode": "normal|emergency",
  "deploymentRequired": true,
  "pullRequest": { "openedAt": "<iso|null>", "readyForReviewAt": "<iso|null>", "approvedAt": "<iso|null>" },
  "mainToProductionDrift": { "commits": 0, "seconds": 0 },
  "queue": {
    "batchSize": 1,
    "queuedAt": "<iso|null>",
    "mergeGroupStartedAt": "<iso|null>",
    "mergedAt": "<iso|null>",
    "dequeuedAt": "<iso|null>",
    "failureReason": "<string|null>",
    "mergeSha": "<40-char-sha|null>"
  },
  "releaseCategory": {
    "primary": "ordinary-deploy|exposure-posture-change|emergency-recovery",
    "exposurePostureCategories": ["live-money-provider"]
  },
  "runtimeProfile": {
    "productionMode": "landing|proof|public|null",
    "apiProfile": "landing|proof|public|null",
    "workerProfile": "landing|proof|public|null",
    "provisionedContextCount": 0,
    "activeRuntimeContextCount": 0,
    "exposedRouteContextCount": 0
  },
  "staging": { "startedAt": "<iso>", "completedAt": "<iso>", "result": "success|failure|skipped" },
  "canary": {
    "startedAt": "<iso|null>",
    "completedAt": "<iso|null>",
    "result": "success|failure|skipped",
    "skippedReason": "<string|null>",
    "cohort": { "subjectType": "operator|account|membership|anonymous|null", "size": 0 },
    "promotionDecision": "promote|abort|hold|skipped|null"
  },
  "production": { "startedAt": "<iso>", "completedAt": "<iso>", "result": "success|failure|skipped" },
  "attempt": {
    "result": "success|failure|cancelled|skipped|unknown",
    "phase": "queue|staging|canary|production|review",
    "reason": "<string|null>",
    "workflowUrl": "<github-actions-run-url|null>"
  },
  "ci": {
    "retryCount": 0,
    "flakyFailureCount": 0,
    "topFlakyJobs": [{ "name": "verify:static", "retryCount": 0, "flakyFailureCount": 0 }]
  },
  "releaseLock": { "schemaVersion": "production-release-lock/v2", "locked": false, "bypassed": false, "reason": null, "reference": null, "exitRoute": null, "deadline": null, "emergencyReference": null },
  "verification": {
    "platformSmoke": "success|failure|skipped",
    "criticalFlows": "success|failure|skipped",
    "moneySmoke": "success|failure|skipped"
  },
  "recovery": {
    "mode": "none|readiness|rollback|fix-forward",
    "reference": "<incident-or-evidence-reference|null>",
    "targetCommit": "<40-char-sha|null>",
    "rollbackReadinessResult": "success|failure|skipped|unknown"
  }
}
```

Track these measures from the records:

- PR opened to `PR Required`
- ready/queued to merge
- merge to staging deploy start
- staging deploy, smoke, critical-flow, and money-smoke duration
- production deploy and smoke duration
- merge to `production` marker update
- main-to-production drift in commits and time
- release batch size
- release lock active time
- emergency release count and recovery time
- flaky or retried CI jobs
- preview deploy count, duration, and failure rate
- canary duration, abort rate, and promotion rate

Use GitHub Actions summaries and artifacts first. Emit the same events to observability after production telemetry has stable cardinality limits.

Release-health metadata is resolved from GitHub API evidence. The production workflow records the pull request open time, ready-for-review time, last approval time, merge queue entry time, merge-group workflow start time, active merge queue maximum batch size, merge time, dequeue failure when present, and final merge SHA. If GitHub metadata is temporarily unavailable, the workflow writes deterministic fallbacks and leaves unknown fields empty rather than blocking production recovery.

Profile-aware releases should populate `runtimeProfile` from the same topology evidence described in [Deployable Runtime Profiles](../architecture/deployable-runtime-profiles.md). The selected production mode, API profile, worker profile, and provisioned/active/exposed context counts let operators distinguish ordinary code deploys from capability exposure changes and database lifecycle changes.

Staging abort records are release evidence, not production releases. Treat `attempt.phase: "staging"` with `attempt.result: "failure"` or `"cancelled"` as an abort that must be reviewed before queue tuning. The staging record's `applied` field is the authoritative application signal; a false value with a skipped result is a no-op that should not count as a production failure, but repeated no-op skips are a signal that deployment cadence and queue latency need review.

CI retry posture is resolved from GitHub Actions workflow runs for the release commit. `run_attempt > 1` contributes to `ci.retryCount`; retried runs that eventually pass contribute to `ci.flakyFailureCount`. The release-health report lists the top flaky workflow names and blocks batch-size increase when CI retry/flake rate is unhealthy.

Build a Markdown dashboard from release-health artifacts with:

```powershell
pnpm run ops release-health:report --dir .\artifacts\release-health --out .\artifacts\release-health\summary.md
```

Generate read-consistency route-matrix evidence from Prometheus before adding
the artifact to the report:

```powershell
pnpm run ops read-consistency:route-matrix-evidence `
  --prometheus-url https://prometheus.staging.chasesets.com `
  --environment staging `
  --window 30m `
  --out .\artifacts\wake-drills\read-consistency-route-matrix-evidence.json
```

For repeatable staging evidence, dispatch `Platform Staging Route Matrix
Evidence` with confirm value `generate staging route matrix evidence`. The
workflow uses the staging GitHub Environment and requires
`PROMETHEUS_QUERY_TOKEN` to contain the observability stack query token. Keep
`prometheus_url` at `https://prometheus.staging.chasesets.com` unless the
staging observability host changes. The workflow uploads
`read-consistency-route-matrix-evidence.json`; a failure after artifact creation
is still useful coverage evidence when route rows fail for missing samples or
SLO reasons. A failure before artifact creation, such as missing
`PROMETHEUS_QUERY_TOKEN` or HTTP 401, is an evidence-path configuration blocker.

The report classifies mixed artifact directories by `schemaVersion`: `release-health/v1` records drive release counts and queue SLOs, while Buy Now freshness probes, account-cart consistency probes, wake-drill artifacts, route-matrix wake evidence (`read-consistency-route-matrix-evidence/v1`), and Non-Buy-Now Chrome UAT evidence feed the Projection Freshness Evidence section. Probe artifacts in `artifacts/release-health` no longer count as release attempts. Add wake-drill or route-matrix artifacts with repeated `--file` flags when they live under `artifacts/wake-drills`, for example:

```powershell
pnpm run ops release-health:report `
  --dir .\artifacts\release-health `
  --file .\artifacts\wake-drills\staging-wake-drill-load.json `
  --out .\artifacts\release-health\summary.md
```

The freshness section reports only support-safe labels: environment, flow or route template, promotion decision, verdict, and segment summaries. Route-matrix evidence expands one artifact into per-route rows for checkout, cart, Sell List, payout, payment, and listing route templates, plus a coverage row; it reports receipt-backed wake-before-wait sample count, p95/p99, timeout/error rates, post-write missing receipt or target-context counts, fallback counts, target context, and projection names without raw entity identifiers. Plain route reads that hit a freshness route without a post-write receipt are reported separately as `plain-read-missing-receipt` diagnostics, because they are useful noise for operators but are not themselves failed post-write wake-before-wait samples. A route-matrix row passes only when it has at least one receipt-backed observed histogram sample, p95/p99 values, zero timeout/error/fallback/missing-dependency counts, and bounded target/projection labels. A route reported `blocked` (sampler recorded a support-safe blocker with zero in-window samples, for example an operator persona that is not yet available) or `skipped` (an in-flight deploy window) is a documented coverage gap, not an SLO regression, and does not fail the posture on its own; only a route with real in-window samples that breaches a threshold does. It also summarizes the sustained freshness window across included timestamped evidence artifacts, the ready-latency p95 for Buy Now, wake-drill, and route-matrix evidence, and the durable-convergence p95 for wake drills. The target window is 30 days; a shorter artifact span is reported as `short-window` so #2511 reviews can distinguish a green point-in-time drill from sustained evidence. It fails the posture when evidence contains raw URLs, account/cart/session/payment/payout/event identifiers, email addresses, cookies, tokens, or raw `afterWrite` values; fix the source artifact instead of copying private details into the report.

Pass `--gate` (or set `RELEASE_HEALTH_REPORT_GATE=true`) to turn the segment-level projection freshness posture into a regression gate: `release-health:report` exits non-zero when the included Projection Freshness Evidence artifacts — Buy Now, wake drills, account-cart, non-Buy-Now UAT, or route-matrix — are not support-safe or contain a real breach, and exits `0` (with the posture printed) otherwise, including when coverage is merely `blocked`/`skipped` or no freshness evidence was supplied. `Platform Staging Route Matrix Evidence` runs this after generating its own artifacts (`pnpm run ops release-health:report -- --dir artifacts/wake-drills --gate`), so a real segment-level projection lag SLO regression fails that workflow closed instead of only being visible in a report a human has to remember to read. This intentionally stays a separate, on-demand/staging-scoped gate rather than blocking every `platform-production.yml` deploy: the segment SLOs need a live traffic window (default `30m`) that a release only seconds old cannot have yet, the same reason Buy Now uses synchronous single-observation probes for deploy-time gating instead.

The report includes SLO posture for cautious merge-queue batch tuning. Initial thresholds are deliberately conservative:

| Signal | Hold/increase threshold |
| --- | --- |
| Staging failure rate | `<= 5%` |
| Production smoke failure rate | `<= 2%` |
| Rollback/fix-forward rate | `<= 2%` |
| Main-to-production drift | `<= 3 commits` |
| p95 queue wait | `<= 30m` |
| Canary abort rate | `<= 5%` |
| CI retry or flake rate | `<= 5%` when telemetry is present |

Increase deployable batch size only when all thresholds pass, p95 queue wait is known, and there are at least 10 recent deployable release attempts. The report returns `increase-by-one`, `hold`, or `decrease-or-hold`; do not mutate repository merge queue rules automatically from the report. If any threshold fails, decrease or hold batch size until the cause is understood.

The same report includes a release process review checklist plus the Capacity and Image Review section. Review it weekly during the milestone sweep and after each production deploy batch. Use `release-health/v1` records, projection freshness artifacts, and `push-wake-capacity-evidence/v1`; do not resize staging or split image groups from memory, anecdotes, or one-off local timings.

Generate current checked-in connection-budget evidence before a capacity review:

```powershell
pnpm run ops push-wake:capacity-evidence --out .\artifacts\release-health\push-wake-capacity-evidence.json
pnpm run ops release-health:report `
  --dir .\artifacts\release-health `
  --out .\artifacts\release-health\summary.md
```

Staging capacity tuning is intentionally explicit. The staging database tier is the Terraform variable `staging_database_size`. Staging worker sizing is not in Terraform: `scripts/render-platform-helm-values.mjs` holds the worker's replica bounds (`doksStagingWorkerAutoscaling`), CPU and memory (`doksStagingWorkerResources`), and pool and concurrency settings such as `DATABASE_POOL_MAX` and `WORKER_PROJECTION_MAX_CONCURRENT_RUNNERS` (`doksStagingWorkerEnvOverrides`), and renders them into `infrastructure/helm/platform/values.staging.yaml`. The current values keep staging representative enough for the shared full-platform environment. Change them only through a PR after the report shows passing production proof, passing projection freshness, passing connection-budget evidence, no staging abort or stale-skip cause under review, and at least 10 deployable release attempts. A healthy report may return `eligible-for-staging-capacity-downsize-review`, which means "open a deliberate PR for the proposed window," not "auto-downsize." If staging or production duration p95 exceeds 20 minutes while proof and budget checks pass, open a follow-up issue in the infrastructure milestone before changing Terraform or the rendered values.

Keep the shared platform image unless release-health data repeatedly shows that one deployable boundary causes disproportionate queue wait, staging duration, production duration, rollback cost, or operator recovery effort. The report keeps image splitting `deferred-shared-image` until at least three pressure signals recur in the reviewed evidence. A split image group must come with its own owner, dashboard, production marker, rollback path, and release-health gate before it reduces risk.

Operators inspect release state from CI evidence, not an in-app dashboard. The `release-health:report` output above combines release-lock state, `main` and `production` marker SHAs, latest PR/deploy result fields, latest release-health summary, and canary decision, with links back to the GitHub Actions runs and the `production` marker. Read GitHub refs and workflow runs directly from the GitHub API or Actions UI; the release-health JSON artifacts in `artifacts/release-health` are the durable fallback when live GitHub metadata is unavailable.

## Feature Rollout Controls

The per-subject rollout policy this section used to describe is not available. Nothing in the repository reads a `feature-policy.json` file, and there is no shared rollout evaluator, account opt-out, percentage cohort or `killSwitchActive` field to set. Do not plan on any of them to limit or abort exposure. [ADR 0019: Feature Flags And Rollout Boundaries](../adr/0019-feature-flags-rollout-boundaries.md) records the accepted direction for product-surface flags: they may gate surfaces at composition edges, but never domain decisions or event semantics. Its flag provider is not implemented either.

These are the main switches, not a complete list. Before you conclude that a capability has none, read its own runbook and policy definitions.

Switches that need no deploy:

- **Outbound channel work.** The `channels.outbound-kill-switch` platform policy holds a whole provider or single connections; see [Channels Pilot Operations](./channels-pilot-operations.md#operator-kill-switch-for-outbound-work).
- **Wallet adjustments.** `haltNewActions: true` in the `settlement.wallet-adjustment-limits` policy refuses new adjustment requests, approvals and reversals. It does not stop Wallet Funding; see [Money-operations kill switch](./money-operations.md#money-operations-kill-switch).
- **Request limits.** The `platform-operations.rate-limits` policy tightens limits through an `incidentMultiplier` above 1 or a lower `max` for one surface. It cannot close a surface, and `disabled` turns that surface's limiter off, which loosens it; see [Rate Limit Operations](./rate-limit-operations.md).
- **Beta admission.** The `public-presence.beta-waves` policy sets how many people each wave invites and the rollout weight paired with it. `abort` halts a paused rollout but withdraws no invitation; see [Beta Wave Exposure](./beta-wave-exposure.md).
- **Production promotion.** The release lock in [Release Locks](#release-locks) holds production deploys. It does not change what already runs.

Switches that take effect only after a deploy:

- **Environment values.** A capability is opened or closed for a whole environment by a value in `infrastructure/helm/platform/runtime-values.json` or `scripts/render-platform-helm-values.mjs`, for example `CHASE_SETS_CHECKOUT_CLOSED` and `CHASE_SETS_OFFER_LIFECYCLE_OPEN`. Edit the source, re-render with `node scripts/render-platform-helm-values.mjs`, and ship through Platform Deploy; a source edit alone changes nothing at runtime. See [Deployment Transitions](./deployment-transitions.md).
- **Push-wake kill switches.** See the [kill-switch matrix](./push-wake-rollout-controls.md#kill-switch-matrix).
- **Wallet Funding.** Production refuses funding unless `PRODUCTION_WALLET_FUNDING_APPROVED` is `true` and `PRODUCTION_WALLET_FUNDING_REFERENCE` is set. `PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST` limits funding to the listed accounts, but an empty list allows every eligible account. To stop funding, withdraw the approval; do not empty the list. See [Wallet Funding](./money-operations.md#wallet-funding).

To abort a rollout, use the switch that owns the capability. A capability without a switch is withdrawn by a release: revert the change, or follow the [rollback procedure](./doks-platform-operations.md#rollback).

## Production Gate Categories

Production gates must block the smallest surface they protect.

| Category | Examples | Blocks every deploy? | Blocks capability enablement or expansion? |
| --- | --- | --- | --- |
| Ordinary deploy health | `PR Required`, staging deploy, staging smoke, production smoke, destructive Terraform check | Yes for deployable releases | Yes |
| One-time or rare launch gates | Marketplace launch evidence, public presence copy audit, policy page review, launch supply measurement | No after posture is unchanged | Yes |
| Provider/live-money gates | Stripe live keys, Stripe money operations evidence, EasyPost production evidence, SES transactional evidence | No for unrelated routine deploys | Yes for enabling or expanding live provider behavior |
| Tax gates | Tax readiness evidence and `TAX_PROVIDER_BACKED_QUOTES_REQUIRED` posture | No for unrelated routine deploys | Yes for public checkout and tax-affecting changes |
| Capability switches | per-environment capability values, platform policy kill switches | No | Yes |
| Emergency recovery gates | release lock bypass, emergency reference, rollback owner | Only during lock or emergency | Yes |

Examples:

- Docs-only change: no deployable release; no staging or production promotion.
- UI copy change in deployable web code: normal PR, staging, production smoke, then deploy; launch evidence is not refreshed unless the copy changes public marketplace launch claims.
- Payment provider behavior change: normal deploy health gates plus Payments-owned provider evidence when live-money behavior changes.
- Tax launch posture change: Tax readiness evidence must be current before public checkout exposure expands.
- Emergency revert: release lock may be bypassed only with `emergency_release=true` and a concrete `emergency_reference`; deploy and smoke still record a production marker.

`scripts/change-scope.mjs` classifies exposure-posture changes and emits:

- `exposure_posture_changed`
- `exposure_posture_categories`
- `exposure_posture_categories_json`

Current categories are:

- `public-marketplace-launch`
- `live-money-provider`
- `tax-posture`
- `postage-provider`
- `transactional-email-provider`
- `ucp-signed-write`
- `rollout-policy`

These categories annotate release-health first. They should be used to require targeted evidence before capability exposure changes, while routine deploy health gates continue to protect every deployable release.

Production release-health records include a typed `gates[]` list so operators can distinguish rollout blockers from evidence that should remain visible without forcing unnecessary restore-point forks or rollbacks:

| Severity | Meaning | Promotion behavior |
| --- | --- | --- |
| `blocking` | Canonical-state, money movement, provider idempotency, destructive schema, rollback-unsafe, smoke, or marker safety. | Must pass before production promotion or recovery can complete, unless an audited emergency path explicitly bypasses the named control. |
| `advisory` | Projection freshness, routine PITR recovery posture, or telemetry that informs rollout while source-of-truth safety is intact. | Recorded in release-health and the review report; does not by itself create a restore point or block unrelated deploys. |
| `deferred-proof` | Launch, provider, tax, rollout, or capability-expansion evidence owned outside the routine deploy path. | Blocks capability enablement or expansion when the posture changes; routine deploys may continue when the posture is unchanged. |
| `not-applicable` | Gate is skipped because the release is non-deployable or the protected capability is not in scope. | Recorded as skipped for audit clarity. |

Every gate row includes `id`, `phase`, `owner`, `severity`, `status`, and `reason`. `gateSummary.blockingFailures` identifies production-stopping failures, `gateSummary.advisoryWarnings` identifies visible non-blocking warnings, and `gateSummary.deferredProof` identifies capability-proof rows to review before expanding exposure.

## Rollback And Fix-Forward Readiness

Rollback automation is intentionally advisory first. Operators can validate a recovery target without deploying it:

```powershell
pnpm run rollback:readiness -- --mode rollback --target-commit <40-char-sha> --release-tag <release-tag> --image-ref <registry-image> --image-exists true --smoke-verified true --emergency-reference <incident-or-evidence>
```

The `Platform Rollback Readiness` workflow performs the same validation from GitHub Actions against the production environment. It checks that:

- the target commit is reachable from the smoke-verified `production` marker
- the release tag points to the target commit
- the production image exists in DOCR
- the target has smoke-verified production evidence
- an emergency reference is present
- destructive Terraform changes are explicitly approved before recovery proceeds

The readiness output is a `rollback-readiness/v1` artifact. A passing readiness record does not deploy anything by itself; it gives the incident owner a concrete rollback or fix-forward target and blocker list.

## Current Deferred Work

The repository now contains the release-lock check, release-lock command generator, release-health report generator, merge-queue-enabled PR validation, and production release-health artifact emission with GitHub API-backed queue, staging, production, canary, and drift timing. All of this lives in CI (`.github/workflows`), `scripts/`, and `infrastructure/`; the application does not host release dashboards, release controls, or rollout-policy surfaces. The next implementation steps are:

- tune merge queue batch size only after at least 10 deployable release-health records meet the SLO posture in this runbook
