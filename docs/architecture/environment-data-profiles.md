# Environment Data Profiles

Environment data setup is split by purpose, not by deployable.

## Profiles

`critical-bootstrap` is for operating data required before users can safely administer the system. Examples include platform admin identity/auth when configured and default commercial terms schedules.

`catalog-integration-bootstrap` is for Catalog-owned integration structure. For TCGdex, this includes Pokemon TCG fields, dimensions, options, components, blueprints, categories, reference types, and reference records required to import Source Observations and promote them into Catalog Items.

`scenario-seed` is for fake or demo data. Dev, preview, and tests enable it as an environment profile. DOKS staging may reconcile it only in the release workflow's separate post-deploy E2E Job, after the deploy-critical bootstrap hook and rollout complete. It includes demo accounts, inventory, listings, offers, carts, purchases, shipments, payments, settlement entries, reviews, support cases, and pricing examples. Production must never enable it.

`representative-commerce-state` is explicit staging commerce state. It is production-like, internally controlled marketplace activity for staging review and operational validation. It does not create fake Catalog Items. It keeps Catalog integration output in place, selects active current Catalog Items with product measurement snapshots that have not yet received marketplace activity, then creates representative internal accounts, inventory, listings, offers, purchases, sales, shipments, payments, settlement, payouts, reviews, support requests, notifications, and edge cases around those products. It must be run only by staging reset or an operator-confirmed staging refresh workflow, never as implicit deployment bootstrap.

`admin-qa-actor-fixtures` is Identity's seed for the actor matrix of the [admin QA runbook](../runbooks/admin-workflows-staging-qa.md). It creates the `admin-qa-*` actors that map to real, whole-role Identity grants (`platform-admin`, `owner`, `manager`, `fulfillment`, `viewer`), each magic-link only and idempotent. It does not attempt to provision the single-permission partial-actor rows because Identity has no scoped single-permission membership grant; those stay proven by local regression guardrails only. Only tests enable it. No command or workflow does, and the API refuses it in production.

`representative-catalog` is an opt-in Catalog profile for dev, local, remote-dev, test, and preview. It is never a default bootstrap profile and is rejected in staging and production; staging continues to use its real provider pipeline. The profile reads only accepted, contract-valid Observation Packs from the bounded `REPRESENTATIVE_CATALOG_PACK_SOURCE`, replays their envelopes through the active provider profile and normal Catalog import/promotion machinery, stores normalized product assets, publishes the resulting Catalog Items, and converges without new events on later boots. See [ADR 0027](../adr/0027-representative-catalog-observation-packs.md) and the [seed-pack storage runbook](../runbooks/seed-pack-storage.md).

## Environment Policy

| Environment | Data profiles |
| --- | --- |
| Dev | `critical-bootstrap`, `catalog-integration-bootstrap`, `scenario-seed` |
| Test | `critical-bootstrap`, `catalog-integration-bootstrap`, `scenario-seed` |
| Preview | `critical-bootstrap`, `catalog-integration-bootstrap`, `scenario-seed` |
| Staging | `critical-bootstrap`, `catalog-integration-bootstrap` |
| Production | `critical-bootstrap`, `catalog-integration-bootstrap` |

Staging may additionally run `representative-commerce-state` through an explicit operator action after deployment or reset. The DOKS release workflow may run `scenario-seed` in its isolated post-deploy E2E Job; it remains excluded from the staging bootstrap profile set in the table.

| Opt-in profile | Explicitly allowed environments | Rejected environments | Default enrollment |
| --- | --- | --- | --- |
| `representative-catalog` | Dev, Local, Remote Dev, Test, Preview | Staging, Production | Never |

Staging and production are long-lived. They should receive real operator actions and provider imports. Staging may receive synthetic commerce usage, but the synthetic layer must be clearly internal, idempotent, and derived from current Catalog integration data instead of replacing it.

## Provider Imports

Provider imports are Catalog behavior. TCGdex and future TCG integrations should install the Catalog structure they need through a Catalog-owned integration profile.

Staging and production imports are operator-triggered only. Bootstrap should not auto-import, auto-promote, or auto-publish provider content in those environments.

Dev, preview, and tests may auto-create a small provider-backed scenario set so cross-context workflows can be exercised without a huge dataset.

## Operational Checks

- Staging and production bootstrap must not create fake accounts.
- Staging and production bootstrap must not create fake Catalog Items, listings, purchases, reviews, or support cases.
- Staging and production may create Catalog authoring structure and default commercial terms schedules.
- Scenario seeds must remain replay-safe and idempotent in non-production.
- The DOKS staging scenario seed must run after the Helm rollout in its own bounded Job, never in the pre-upgrade bootstrap hook.
- Production workflows and runtime configuration must not create or run a scenario seed Job.
- Representative commerce state must remain blocked in production and must require an explicit staging confirmation phrase.
- Representative commerce state must query current active Catalog Items and prefer items with no existing listings or offers.
- Admin QA actor fixtures must remain blocked in production.
- Representative Catalog replay must remain explicit, require accepted packs whose profile versions match the active executable profiles, and perform no provider network calls.
