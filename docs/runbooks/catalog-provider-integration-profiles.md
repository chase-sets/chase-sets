# Catalog Provider Integration Profiles

Catalog provider profile versions control provider option queries, Source Observation normalization, promotion planning, and durable import behavior.

## Normal Activation

1. Open Catalog Integrations admin with `catalog.manage`.
2. Clone the current profile version.
3. Edit the draft or test version through guided profile sections. Do not edit raw profile JSON for normal operator work.
4. Review the activation readiness of the version and its fixture cases. The committed fixtures themselves run when the version is activated.
5. Compare the candidate against the active profile and review lifecycle, capabilities, option queries, connector, mapping, evidence, duplicate-prevention, promotion-plan, fixture, and mapping-fingerprint impact.
6. Record structured migration evidence when the mapping fingerprint changes. Include before/after fingerprints, fixture run id, replay scope, observed impact, and an operator note.
<<<<<<< trial/reapply-on-rest
7. Activate the version from admin. Activation must pass the fixture harness and migration-evidence guard before it can become active; a refused activation changes nothing.
=======
7. Activate the version from admin. Activation must pass the fixture harness and migration-evidence guard before it can become active; a refused activation changes nothing. A clone has no fixture cases of its own, so it is checked against the committed cases of the same profile and has to meet those of one of its versions in full.
>>>>>>> codex/native-catalog-rollout-evidence
8. Run a narrow provider import or reapply job and review Source Observation counts, job result summary, grouped failures, and promoted/reapplied counts before broad import. For the TCGdex Japanese Pokemon proof path, use Catalog Integrations to load source options, select Language `Japanese`, Series `SV`, and Expansion `SV8`, then sync that selected scope from the UI.

Activation diagnostics with code `profile_activation_blocked` are operator-actionable. Fix the reported fixture, mapping, redaction, or migration-evidence issue, then retry activation. When an edit is meant to change what a fixture case expects, change the case through a pull request first. Do not bypass the fixture harness with live provider calls.

## View-Only Access

Operators with `catalog.view` can inspect profiles, review observations, compare versions, and inspect safe diagnostics. Profile authoring, lifecycle writes, imports, promotion, reapply, rollback, retirement, and migration-evidence saves require `catalog.manage`.

If a write action is disabled, confirm the actor has `catalog.manage` before treating it as a product defect. Server-side authorization remains the source of truth even when the UI also disables write controls.

## Blocked Activation

When activation is blocked:

1. Open the activation readiness or compare panel for the candidate profile.
2. Fix diagnostics in the relevant guided section. The diagnostic path should identify the section/control without requiring JSON editing.
3. Add or update migration evidence if the active/candidate mapping fingerprint changed.
4. Retry activation only after readiness checks are non-blocking. It runs the fixtures again.

Never paste raw provider payloads, secrets, pricing, inventory, seller, listing, order, message, or operations facts into evidence notes.

## Fixture Failure

Fixture failures indicate a profile contract problem, stale fixture coverage, or unsafe evidence use.

1. Read the diagnostics of the refused activation. Each names the fixture flow and the path that failed.
2. Update the profile section or fixture metadata through guided controls.
3. Commit fixture changes through the owning code path when fixture evidence needs to change.

Do not use live provider calls to satisfy activation evidence.

## Missing Migration Evidence

When activation reports missing migration evidence:

1. Compare candidate and active profiles.
2. Record before and after mapping fingerprints.
3. Run the relevant fixture or replay scope.
4. Capture observed impact and the operator decision in structured migration evidence fields.
5. Retry activation.

## Rollback

Rollback means reactivating a prior validated profile version. Use it when a newly activated profile causes import failures, unexpected Source Observation normalized facts, or promotion command-plan regressions.

After rollback, queued import jobs that already have a profile snapshot continue using their queued version. New imports use the rolled-back active profile. Integration reapply jobs snapshot `current-active-profile` when queued, so cancel and enqueue a new reapply job if the rollback must affect a pending reapply.

After rollback, run a narrow import or reapply job through the guided source-scope selector and verify the completed job summary before broad replay. Record lifecycle audit context through admin; do not edit historical profile rows in place.

## Retained Profile Verification

The one-time Catalog Integration reset was retired **NOT RUN** in production. See [Catalog Integration verification and cleanup](../../bounded-contexts/catalog/docs/catalog-integration-verification-and-cleanup.md) for read-only release evidence. Verify retained profile versions and section projections remain readable, legacy Source Observation profile references are zero, and normal Admin authoring exposes section-scoped typed controls with `rawJsonBacked=false`.

## Retirement

In legacy/compatibility cleanup plans, retire means completely remove the old code, patterns, and documentation. Do not keep hidden fallbacks, shims, dual-write paths, or stale docs after the removal milestone closes.

Retire a profile version only after no Source Observations reference it as a source or promotion profile version. Admin retirement is blocked while references remain.

If retirement is blocked, use Source Observation filters and profile-version audit data to decide whether to archive historical observations, re-import/reapply them under the active profile, or keep the version deprecated and readable.

## A Release Brings A Newer Built-In Version

Every release loads the built-in profile versions. A version an operator activated stays active, and the built-in version for the same profile or unit is stored as deprecated, also when it is new. The bootstrap job then logs one `catalog-provider-profile-built-in-not-activated` line with both versions. `firstLoad: true` means that this release brought the built-in version.

The new version is in the provider page's version history. Compare it with the active version, then do one of these:

- To use the built-in version as it is, select it and use **Roll back profile**. That makes the selected version active, also when it is the newer one. **Activate** can refuse it, because migration evidence can't be recorded on a deprecated version.
- To keep the operator's changes, clone the built-in version, carry the changes over and activate the clone.

Until then, imports keep using the operator's version, without the built-in changes.

A rollback to an older built-in version leaves no operator mark, so the next release activates the current built-in version again. To stay on the older rules, clone the older version and activate the clone.

## Bootstrap Failure

Catalog bootstrap preserves admin-authored profile rows and then checks that seeded active providers still have an active persisted row. If bootstrap reports a missing active provider profile row:

1. Inspect Catalog Integrations admin or the `catalog_provider_integration_profile_versions` table for the provider.
2. Activate a validated replacement version or restore the seeded active version.
3. Re-run bootstrap.

Do not re-enable static runtime profile fallback. Persisted profile versions are the runtime source of truth for admin-managed integrations.
