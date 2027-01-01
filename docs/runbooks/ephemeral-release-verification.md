# Ephemeral Release Verification

`Platform Ephemeral Verification` deploys one release into a new `chase-sets-verify-<run>-<attempt>` namespace on the staging DOKS cluster and smokes it there, without changing the persistent staging deploy gate. It runs only when an operator dispatches it with a release ref, which defaults to `main`. The ref must resolve to a commit on `main` whose image is already built, and the workflow resolves that image tag to its immutable digest before it changes the cluster.

No release starts it. The automatic run after each production release was removed. An earlier version ran from 2026-07-13 to 2026-07-16, failed 119 times without verifying a release and was switched off. Its replacement was never enabled. Every release is already checked in staging, by the staging advisory evidence run and in production. `Platform Deploy` therefore publishes no record for this workflow, and the workflow reads nothing from another run.

The workflow uses the preview Helm path and its containerized Postgres. It resets the namespace, registers test-mode Stripe account/Connect and EasyPost webhooks for the namespace host, applies namespace-local runtime secrets, deploys the promoted image, runs the platform smoke and the Stripe money smoke, uploads `ephemeral-verification/v1` evidence, deletes the provider registrations, and tears down the namespace. Persistent staging remains deployed and remains the release gate in phase 1.

Teardown is mandatory. Both provider deletion and namespace teardown use `if: always()`, and a surviving namespace fails the run. The scheduled `Platform Preview Cleanup` sweep is the backstop: once a day it selects the namespaces that start with `chase-sets-verify-` and are at least 24 hours old, whatever their labels, deletes exact-host provider registrations, and then performs the same verified Kubernetes teardown. Never make either namespace deletion step best-effort.

## Evidence and retirement decision

The release-health report exposes `persistentStagingCatchRate`, the fraction of measured deployable release attempts that persistent staging stopped, plus ephemeral verification success/failure counts. Only manual proofs produce that evidence. The delivery health report's `ephemeral-verification-success` SLI counts automatic runs only, so it has no sample. The phase-1 decision remains `retain-persistent-staging` until all of these are true:

- at least ten measured deployable release attempts are available;
- the persistent staging-only catch count is zero across that window;
- at least one release has successful `ephemeral-verification/v1` evidence;
- the evidence window has no ephemeral verification failure.

Meeting those thresholds changes the report to `eligible-for-explicit-retirement-review`; it does not delete staging or change the production workflow. Retiring persistent staging requires a separate approved change after reviewing the failure modes and cost evidence.

For a failed run, inspect the uploaded `ephemeral-verification/v1` record and the workflow's Kubernetes diagnostics. Confirm the final provider and namespace deletion steps ran. If either cleanup step failed, rerun `Platform Preview Cleanup` after correcting access; do not manually delete unrelated preview or staging resources.
