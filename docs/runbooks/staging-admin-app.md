# Staging Admin App

admin-corten serves admin.staging on every staging deploy. `admin.staging.chasesets.com` and `admin-corten.staging.chasesets.com` are both served by the Corten admin app (`admin-corten`). admin-web is no longer deployed on staging, and no variable selects it. `/api` paths on the admin hosts go to platform-api at the ingress.

A release without a Corten admin image fails Deploy Staging instead of removing what serves admin. The staging ingress wait reads `admin-corten`'s `/health/ready`, and the Smoke check runs the authenticated admin smoke against `admin.staging`. Each successful Deploy Staging hands its image digest to Deploy Production through `corten_admin_image` (see [Production Admin App](./production-admin-app.md)).

The `STAGING_ADMIN_APP` variable is no longer read, and it is not set in the staging environment. A release from before admin-web was retired treats it as unset, which means the Corten admin, so rolling back to such a release keeps admin-corten serving admin.staging.

## Rolling back

To roll back, revert the change on `main` and let the revert release. Platform Deploy does not deploy an earlier `release_ref` as an ordinary release: unforced, an earlier commit has no changes since the `production` marker, so nothing is deployed, and with `force_deploy=true` the run is refused (see [Forced Deploys](./doks-platform-operations.md#forced-deploys)). To put an earlier release on staging alone, use staging-only recovery (`staging_recovery_only=true`, described under [Release Queue Policy](./release-process-evolution.md#release-queue-policy)), which is exempt from that refusal and never reaches production, or restore an earlier staging Helm revision with the **Platform Staging Helm Recovery** workflow. The next release that deploys puts its own commit back on staging. There is no switch back to admin-web.
