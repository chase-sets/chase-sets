# Staging Marketplace App

`marketplace.staging.chasesets.com`, the staging root `staging.chasesets.com` and `marketplace-corten.staging.chasesets.com` are served by the Corten marketplace app (`marketplace-corten`). marketplace-web (the `marketplace` component) is no longer deployed on staging, and no variable selects it. `/api` paths on the marketplace hosts go to platform-api at the ingress.

A release without a Corten marketplace image fails Deploy Staging instead of removing what serves the marketplace. The staging ingress wait reads `marketplace-corten`'s `/health/ready`, the Smoke check signs in on `marketplace.staging` and opens `/account`, and the Stripe money smoke runs against `marketplace.staging`. Each successful Deploy Staging hands its image digest to Deploy Production through `corten_marketplace_image` (see [Production Marketplace App](./production-marketplace-app.md)).

## Rolling back

To roll back, revert the change on `main` and let the revert release. Platform Deploy does not deploy an earlier `release_ref` as an ordinary release: unforced, an earlier commit has no changes since the `production` marker, so nothing is deployed, and with `force_deploy=true` the run is refused (see [Forced Deploys](./doks-platform-operations.md#forced-deploys)). To put an earlier release on staging alone, use staging-only recovery (`staging_recovery_only=true`, described under [Release Queue Policy](./release-process-evolution.md#release-queue-policy)), which is exempt from that refusal and never reaches production, or restore an earlier staging Helm revision with the **Platform Staging Helm Recovery** workflow. The next release that deploys puts its own commit back on staging. There is no switch back to marketplace-web.
