# Beta Wave Exposure

Public Presence controls **who** enters beta. Argo Rollouts controls the deployment blast radius while a wave-day release is observed. These are separate controls joined by the active `public-presence.beta-waves` policy document.

## Before admitting a wave

1. Open Campaign Analytics and confirm the active policy revision. Wave 1 requires at least 500 total signups, 50 Qualified Seller Signups, and all five supported games at five or more Qualified Seller Signups each. Signups made by our own release checks are in none of these counts and cannot be admitted.
2. For waves 2 and 3, record checkout failure rate below 2%, near-real-time projections with no sustained backlog, and support load within solo-operator capacity. A date alone never clears these gates.
3. Confirm the policy's `inviteCount` and `rolloutExposurePercent` for the wave. The launch policy pairs 100/10%, 250/25%, and 500/50%; revisions must keep the exposure on an analyzed Argo weight.
4. Confirm that every API and worker pod leaves out the signups made by our own release checks, as described below. Do this before every wave, because a rollback can bring an older release back.
5. Confirm that the `public-presence.waitlist-emails` policy holds our postal address (see `docs/runbooks/email-operations.md`). Without it the command is refused, because no invitation could be sent. People who stopped waitlist emails are admitted too, but get no invitation email.

### Confirm every pod leaves out our own signups

A release from before [#14337 Leave our own release checks out of waitlist counts and beta waves](https://github.com/chase-sets/chase-sets/issues/14337) still counts those signups and can invite them. During a rollout, old and new pods answer side by side. **Admit no wave until every API and worker pod runs a release that contains the change.** A finished deploy workflow is not enough: read the pods.

Check that `kubectl config current-context` names the production cluster ([DOKS platform operations](./doks-platform-operations.md) shows how to select it). Then run this read-only check in Bash from a checkout of this repository:

```bash
git fetch origin main
FIRST_COMMIT="$(git log --diff-filter=A --format=%H origin/main -- \
  bounded-contexts/public-presence/features/waitlist/domain/synthetic-signup.ts | tail -n 1)"
kubectl --namespace chase-sets-platform get pods \
  --selector 'app.kubernetes.io/instance=chase-sets-platform,app.kubernetes.io/component in (platform-api,platform-worker)' \
  --output json \
  | jq -r '.items[] | [.metadata.labels["app.kubernetes.io/component"], .metadata.name,
      ([.spec.containers[].env[]? | select(.name == "CHASE_SETS_IMPLEMENTATION_SHA") | .value] | first // "unknown")] | @tsv' \
  | while IFS=$'\t' read -r component pod commit; do
      if git merge-base --is-ancestor "$FIRST_COMMIT" "$commit"; then answer=ready; else answer=WAIT; fi
      printf '%s\t%s\t%s\t%s\n' "$answer" "$component" "$pod" "$commit"
    done
```

Go on only when the list has at least one `platform-api` and one `platform-worker` pod and every line says `ready`. A pod that is still shutting down counts. On any `WAIT`, an error or an empty list, admit nobody: finish or abort the rollout, then run the check again.

## Admit and deploy

Call `POST /api/public-presence/admin/waitlist/waves/{1|2|3}/admit`. For waves 2 and 3, provide:

```json
{
  "checkoutFailureRatePercent": 1.2,
  "projectionsNearRealTime": true,
  "supportWithinSoloOperatorCapacity": true
}
```

The command deterministically ranks signups that are unadmitted or already in the requested wave, while excluding earlier waves. That stable candidate set prevents projection catch-up during a retry from expanding the cohort. Wave 1 prioritizes Qualified Seller Signups before the referral queue; wave 2 prioritizes qualified sellers with live store links, then qualified sellers and referral-queue leaders; wave 3 follows referral-queue order. Each selected signup records one admission event and emits an outbox-backed invitation with a stable idempotency key. Retrying the operation cannot admit the signup to another wave or enqueue a second invite.

Set the staging/production environment variables from the command response:

```text
BETA_WAVE_SIZE=<configuredInviteCount>
BETA_WAVE_ROLLOUT_EXPOSURE_PERCENT=<rolloutExposurePercent>
```

The Kubernetes deployment helper requires the pair together, stamps it on each Rollout, and pauses at that analyzed weight. A mismatch or an unsupported exposure fails before Helm changes the release.

## Observe, promote, halt, or roll back

- While paused, monitor checkout failure rate, projection freshness/backlog, support load, readiness AnalysisRuns, and the wave dashboard/probes.
- Promote only while all application and operations gates remain green: `pnpm run platform:kubernetes-deployment -- promote --namespace <namespace> --release <release> --rollouts-enabled true`.
- Halt new-release exposure immediately with the corresponding `abort` command. Admission events and already-issued invites remain durable; do not attempt to erase the cohort.
- If the stable release must be restored, run `rollback` with the captured Helm revision after aborting. Follow the diagnostics and rollback-target steps in [DOKS platform operations](./doks-platform-operations.md).
