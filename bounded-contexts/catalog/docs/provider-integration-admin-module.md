# Provider Integration Admin Module

The Catalog provider integration admin module is the operator surface for authoring, validating, activating, importing, replaying, and retiring Provider Integration Profile versions. It is part of the [Catalog Integration Control Plane](./catalog-integration-control-plane.md).

Normal operator workflows must be fully UI driven. Operators should not need to edit profile JSON, fixture JSON, candidate JSON, active JSON, or dry-run result JSON to complete supported work. Versioned JSONB remains an acceptable persistence format, but the admin module must expose typed forms, guided controls, semantic comparisons, fixture workbenches, and diagnostics that map back to domain concepts.

The rebuilt launch control plane must not keep raw JSON editors, raw JSON support affordances, broad patch escape hatches, or compatibility-only UI branches. Support and audit review should expose typed, redacted evidence views instead of preserving retired JSON manipulation patterns.

If the current design system cannot support the best implementation of this deep module, add the necessary primitives or components instead of forcing awkward controls or raw JSON editors into the workflow.

## Module Shape

The module should be organized around operator jobs rather than storage shape:

- Profile overview: provider, profile key, version, lifecycle, active state, validation status, capabilities, supported scopes, fixture coverage, mapping fingerprint, reference count, and authoring audit.
- Profile authoring workbench: guided sections for Basics, Provider Options, Connector, Observation Mapping, References, Product Options, Duplicate Prevention, Promotion Plan, Fixtures, Migration, and Review.
- Fixture dry-run workbench: fixture-flow chooser, generated safe payload override controls, structured run output, grouped diagnostics, redaction summary, evidence ownership, duplicate-prevention decisions, reference output, selected Options, and promotion command-plan preview.
- Semantic comparison: candidate vs active profile changes by lifecycle, capabilities, scopes, connector contract, option queries, mapping output, evidence use, external references, selected Options, Reference Record hierarchy, duplicate-prevention order, promotion plan, migration evidence, fixture coverage, and mapping fingerprint impact.
- Activation readiness: schema validation, fixture harness status, unsafe evidence checks, migration evidence requirement, reference count, non-goal/redaction checks, and import eligibility.
- Operations workbench: provider-specific import scope controls, active profile snapshot before enqueue, current job status, completed job result summaries, grouped failures, and links into filtered Source Observations.
- Lifecycle workbench: activation, deprecation, rollback, retirement, structured evidence capture, immutable audit display, and blocked-action guidance.

## Rebuilt Profile Overview And Draft Creation

The launch profile overview and draft creation surface lives inside the rebuilt `/catalog/integrations` control plane. It is a support detour reached through `section=profile-work`; it is not a migration of the retired two-page catalog integrations experience and it must not revive old profile review patterns.

The overview consumes typed `CatalogProviderProfileVersionReview` evidence and shows provider/profile/version identity, lifecycle, active state, validation, capabilities, scopes, fixture coverage, mapping fingerprint when typed evidence reports one, reference count, source contract, migration evidence, and authoring audit. It must not parse profile JSON snapshots or ask operators to inspect payload JSON.

Draft creation uses the existing typed provider profile clone command through the rebuilt route bridge. The UI preserves immutable provider/profile identity facts, explains lifecycle restrictions before submit, denies writes for view-only operators while leaving evidence inspectable, fails closed for missing or stale selected profile versions, and redirects back to the profile authoring detour with the created draft selected.

## Query Contracts

Admin workflows consume the Source Observations query/read-model contracts documented in [Admin Control Plane Query Contracts](./admin-control-plane-query-contracts.md). Those contracts define stable query keys, DTO names, source tables/projections, freshness expectations, and operator-facing error states for health, readiness, profile sections, fixture validation, dry runs, semantic compare, activation, impact preview, job progress, Source Observation review, promotion preview, rollback/retirement, and audit/evidence timelines. Runtime consistency and lifecycle conflict policy is documented in [Catalog Integration Job Consistency](./catalog-integration-job-consistency.md).

UI modules should use those read models directly. They must not parse profile JSON snapshots, infer Catalog readiness from provider adapter transport state, or add provider/product-category branches for new ingestion units.

Profile authoring, semantic compare, activation readiness, and dry-run outputs must carry `sectionKey` and domain concept metadata. Section workspaces should render valid/warning/error/blocked state from those fields, activation dialogs should group checks by domain concept, compare panels should group human-readable changes by section, and fixture dry-run failures should focus the section and fixture flow that produced the diagnostic.

## Guided Authoring

Each profile section must be edited through controls that match the domain:

- Constrained text fields for display names, profile keys, version notes, source contract owner, repository, commit, document path, and fixture set version.
- Multi-select or checklist controls for capabilities, supported scopes, required fixture flows, and lifecycle gates.
- Structured provider option query editors for aliases, parent requirements, named transport operations, output value/label/parent/image mappings, scopes, and metadata paths.
- Connector metadata editors that separate transport-owned behavior from Catalog mapping-owned behavior.
- Mapping expression editors for path, constant, coalesce, template, array, object, array-map, named selector, named transform, string transform, coercion, and lookup expressions.
- Reference and selected-option editors for target levels, provider keys, external key prefixes, ambiguity policies, dimension aliases, value mappings, requiredness, and Product reference rules.
- Duplicate-prevention editors for ordered rule kinds, candidate policies, merge evidence, rule evidence, and ambiguous match behavior.
- Promotion-plan editors for plan kind, review requirement, ordered command rows, supported command names, required command inputs, evidence safety, and provider capability constraints.
- Migration-evidence editors for before/after mapping fingerprints, fixture run id, replay scope, observed impact, operator note, and immutable audit.

The UI should preserve unknown future-compatible profile data when saving a section, but it should not ask operators to manipulate that data directly.

## Typed Command Contract

The admin module should save edits through typed section commands instead of arbitrary profile patches. Section commands should be narrow, auditable, and validation-friendly:

- The request identifies provider key, profile version, section key, command type, and command payload.
- The server validates section shape, immutable profile identity, lifecycle constraints, evidence safety, fixture coverage, and mapping compatibility.
- Validation diagnostics identify section and control paths with redacted messages suitable for display.
- Successful saves return the updated authoring model or enough review data for the UI to refresh section diagnostics and activation readiness.
- Generic JSON patch and broad profile patch paths are pre-launch cleanup targets. Retiring them means complete deletion from UI code, API/client/read-model contracts used by the launch control plane, tests, fixtures, seeds, screenshots, documentation, runbooks, release notes, and operator instructions before the UX rebuild is accepted.

Typed commands currently cover the first section-level slices for basics, provider options, connector, catalog field mapping, source contract, fixtures, source observation, normalized observation, external references, selected options, reference hierarchy, duplicate prevention, promotion plan, retirement plan, and migration evidence. Deeper field-specific commands may be added where they make validation, audit, or UI ergonomics meaningfully better.

## Permissions

Catalog API reads require `catalog.view`. Profile authoring, lifecycle writes, production imports, promotion, reapply, rollback, retirement, and migration-evidence saves require `catalog.manage`.

The full action matrix, destructive-action safeguards, denied-state behavior, and audit expectations are documented in [Catalog Integration Admin Control Plane RBAC](./catalog-integration-admin-control-plane-rbac.md).

The admin module should make that boundary visible:

- View-only operators can browse profiles, review observations, inspect redacted diagnostics, compare/read existing evidence, and inspect impact summaries exposed by read endpoints.
- New dry-run, fixture override, POST preview, import, reapply, promotion, rejection, activation, rollback, deprecation, and retirement submissions require `catalog.manage`.
- Write actions are disabled or hidden for view-only operators and should explain the missing `catalog.manage` permission.
- Server-side authorization remains the source of truth; UI permission behavior is an operator clarity layer, not an enforcement replacement.
- Audit metadata should record actor, account, and timestamp for lifecycle and authoring changes.

## Lifecycle Consistency

Activation, rollback, deprecation, retirement, and draft/test saves can return `409 profile_lifecycle_job_conflict` when active provider jobs make the change unsafe. The response has `blockingJobCount`, which counts every such job whoever started it, and `blockingJobs` with job ID, job kind, action, status, provider key, and profile version when known. `blockingJobs` lists at most ten jobs and only the caller's own, so it can be empty while the count is not. UI flows should keep the operator in context, show the blocking jobs, and offer links to job progress instead of retrying automatically.

## Diagnostics And Redaction

Diagnostics must be actionable without leaking provider-sensitive material:

- Messages should name the section, field path, fixture flow, severity, blocking state, and recommended correction.
- Diagnostic codes, sources, severities, blocking behavior, visibility, remediation, metric keys, and evidence policy are governed by [Catalog Integration Diagnostic Taxonomy](./catalog-integration-diagnostic-taxonomy.md).
- Redaction summaries should count redacted payload fields and evidence categories without showing secrets, pricing, inventory, seller, listing, order, message, or operations material.
- Unsafe evidence categories must block activation and must not enter normalized Catalog truth, hash material, merge identity, duplicate-prevention identity, promotion commands, logs, or UI text.

## Design System Expectations

The module needs dense, repeatable operational controls rather than marketing layouts. Prefer compact tables, tabs, side sheets, split workbenches, section diagnostics, inline status pills, constrained form controls, and compare panels built for scanning.

The measurable UX, accessibility, responsive, keyboard, dense-state, and no-raw-JSON release checks for these workflows are documented in [Catalog Integration Admin UX And Accessibility Acceptance](./catalog-integration-admin-ux-accessibility.md). New Admin Control Plane workflow slices should cite that checklist in their test plan.

End-to-end operator acceptance is documented in [Catalog Integration Operator Acceptance Journeys](./catalog-integration-operator-acceptance-journeys.md). New workflow slices should cite the relevant journey IDs in PR and release evidence, especially when the change touches activation, import diagnostics, Source Observation review, promotion, reapply, rollback, retirement, or audit behavior.

Expected primitives include:

- nested expression editor rows with duplicate, reorder, remove, and inline diagnostics
- typed key/value path editors
- evidence ownership and redaction chips
- lifecycle and readiness status pills
- semantic diff tables with severity and activation impact
- fixture-run result panels
- disabled-action explanation affordances
- active job and completed job summary panels

Create missing primitives in the design system or local admin component layer when the current components cannot support this workflow cleanly.
