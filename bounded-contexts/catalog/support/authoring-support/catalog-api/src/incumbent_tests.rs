//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, acceptance, agents, aliases, attention, attention_queue, batches, blueprints,
    categories, components, coverage, dimensions, fields, impact, import_changes, imports, items,
    jobs, mappings, observations, profiles, publishing, references, scope_promotion, scopes,
    table::iso_utc, templates, uses,
};
use chase_sets_api_mounts::Waits;
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../api.ts");
const RESPONSE: &str = include_str!("../../api-command-response.ts");
const SERVICES: &str = include_str!("../../services.ts");
const DRAFTS: &str = include_str!("../../draft-archive.ts");
const DIMENSIONS: &str = include_str!("../../../../features/dimensions/domain/domain.ts");
const DIMENSION_ROUTES: &str = include_str!("../../../../features/dimensions/api/route.ts");
const DIMENSION_RUNTIME: &str = include_str!("../../../../features/dimensions/api/runtime.ts");
const DIMENSION_QUERIES: &str =
    include_str!("../../../../features/dimensions/read-model/queries.ts");
const DIMENSION_WORDS: &str =
    include_str!("../../../../features/dimensions/ui/localization/locales/en/messages.ts");
const FIELDS: &str = include_str!("../../../../features/fields/domain/domain.ts");
const FIELD_ROUTES: &str = include_str!("../../../../features/fields/api/route.ts");
const FIELD_RUNTIME: &str = include_str!("../../../../features/fields/api/runtime.ts");
const FIELD_QUERIES: &str = include_str!("../../../../features/fields/read-model/queries.ts");
const FIELD_WORDS: &str =
    include_str!("../../../../features/fields/ui/localization/locales/en/messages.ts");
const COMPONENTS: &str = include_str!("../../../../features/components/domain/domain.ts");
const COMPONENT_ROUTES: &str = include_str!("../../../../features/components/api/route.ts");
const COMPONENT_RUNTIME: &str = include_str!("../../../../features/components/api/runtime.ts");
const COMPONENT_QUERIES: &str =
    include_str!("../../../../features/components/read-model/queries.ts");
const COMPONENT_WORDS: &str =
    include_str!("../../../../features/components/ui/localization/locales/en/messages.ts");
const BLUEPRINTS: &str = include_str!("../../../../features/blueprints/domain/domain.ts");
const BLUEPRINT_ROUTES: &str = include_str!("../../../../features/blueprints/api/route.ts");
const BLUEPRINT_RUNTIME: &str = include_str!("../../../../features/blueprints/api/runtime.ts");
const BLUEPRINT_QUERIES: &str =
    include_str!("../../../../features/blueprints/read-model/queries.ts");
const BLUEPRINT_WORDS: &str =
    include_str!("../../../../features/blueprints/ui/localization/locales/en/messages.ts");
const CATEGORIES: &str = include_str!("../../../../features/categories/domain/domain.ts");
const CATEGORY_ROUTES: &str = include_str!("../../../../features/categories/api/route.ts");
const CATEGORY_RUNTIME: &str = include_str!("../../../../features/categories/api/runtime.ts");
const CATEGORY_QUERIES: &str =
    include_str!("../../../../features/categories/read-model/queries.ts");
const CATEGORY_WORDS: &str =
    include_str!("../../../../features/categories/ui/localization/locales/en/messages.ts");
const ITEMS: &str = include_str!("../../../../features/catalog-items/domain/domain.ts");
const ITEM_ROUTES: &str = include_str!("../../../../features/catalog-items/api/route.ts");
const ITEM_RUNTIME: &str = include_str!("../../../../features/catalog-items/api/runtime.ts");
const ITEM_QUERIES: &str = include_str!("../../../../features/catalog-items/read-model/queries.ts");
const ITEM_WORDS: &str =
    include_str!("../../../../features/catalog-items/ui/localization/locales/en/messages.ts");
const ITEM_AGENTS: &str = include_str!("../../../../features/catalog-items/api/mcp.ts");
const BLUEPRINT_AGENTS: &str = include_str!("../../../../features/blueprints/api/mcp.ts");
const CATEGORY_AGENTS: &str = include_str!("../../../../features/categories/api/mcp.ts");
const CONTENT_AGENTS: &str = include_str!("../../../../features/product-contents/api/mcp.ts");
const FIELD_AGENTS: &str = include_str!("../../../../features/fields/api/mcp.ts");
const RECORD_AGENTS: &str = include_str!("../../../../features/reference-data/api/mcp.ts");
const DISCOVERY_AGENTS: &str =
    include_str!("../../../../features/provider-scope-discovery/api/mcp.ts");
const MAPPING_AGENTS: &str = include_str!("../../../../features/provider-scope-mapping/api/mcp.ts");
const SCOPE_AGENTS: &str = include_str!("../../../../features/scope-registry/api/mcp.ts");
const OBSERVATION_AGENTS: &str =
    include_str!("../../../../features/source-observations/api/mcp.ts");
const MEASURE_AGENTS: &str = include_str!("../../../../features/product-measures/api/mcp.ts");
const BATCH_AGENTS: &str = include_str!("../../../../features/scope-sync-batches/api/mcp.ts");
const GTINS: &str = include_str!("../../../../../../contracts/primitives/gtin.ts");
const CONTENT_ROUTES: &str = include_str!("../../../../features/product-contents/api/route.ts");
const CONTENT_RUNTIME: &str = include_str!("../../../../features/product-contents/api/runtime.ts");
const CONTENT_QUERIES: &str =
    include_str!("../../../../features/product-contents/read-model/queries.ts");
const TEMPLATES: &str = include_str!("../../../../features/display-templates/domain/domain.ts");
const TEMPLATE_CHECK: &str =
    include_str!("../../../../features/display-templates/api/validation.ts");
const TEMPLATE_ROUTES: &str = include_str!("../../../../features/display-templates/api/route.ts");
const TEMPLATE_RUNTIME: &str =
    include_str!("../../../../features/display-templates/api/runtime.ts");
const TEMPLATE_QUERIES: &str =
    include_str!("../../../../features/display-templates/read-model/queries.ts");
const TEMPLATE_WORDS: &str =
    include_str!("../../../../features/display-templates/ui/localization/locales/en/messages.ts");
const REFERENCES: &str = include_str!("../../../../features/reference-data/domain/domain.ts");
const REFERENCE_ROUTES: &str = include_str!("../../../../features/reference-data/api/route.ts");
const REFERENCE_RUNTIME: &str = include_str!("../../../../features/reference-data/api/runtime.ts");
const REFERENCE_QUERIES: &str =
    include_str!("../../../../features/reference-data/read-model/queries.ts");
const REFERENCE_WORDS: &str =
    include_str!("../../../../features/reference-data/ui/localization/locales/en/messages.ts");
const RELEASE_DATE: &str =
    include_str!("../../../../features/reference-data/domain/release-date.ts");
const DATES: &str = include_str!("../../../runtime-support/catalog-dates.ts");
const INSTANTS: &str = include_str!("../../../../../../contracts/primitives/iso-utc-timestamp.ts");
const PERMISSIONS: &str = include_str!("../../../request-support/permission-middleware.ts");
const COMMON: &str = include_str!("../../../runtime-support/common.ts");
const BULK: &str = include_str!("../../../runtime-support/bulk-lifecycle.ts");
const EVERY_ID: &str = include_str!("../../../runtime-support/filtered-ids.ts");
const TIMES: &str = include_str!("../../../runtime-support/iso-utc-timestamp.ts");
const LOCALIZATION: &str = include_str!("../../../../../../contracts/localization/core.ts");
const IDS: &str = include_str!("../../../../../../contracts/http/typed-id.ts");
const REFUSALS: &str = include_str!("../../../../../../contracts/http/responses.ts");
const LISTS: &str =
    include_str!("../../../../../../infrastructure/event-core-postgres/list-query.ts");
const SCOPE_ROUTES: &str = include_str!("../../../../features/scope-registry/api/route.ts");
const JOURNEY: &str = include_str!("../../../../features/scope-registry/api/scope-journey.ts");
const SCOPE_QUERIES: &str =
    include_str!("../../../../features/scope-registry/read-model/queries.ts");
const SCOPE_STATUS: &str =
    include_str!("../../../../features/scope-registry/domain/scope-row-status.ts");
const SCOPE_CONTRACT: &str = include_str!("../../../../features/scope-registry/domain/contract.ts");
const SCOPE_WORDS: &str =
    include_str!("../../../../features/scope-registry/ui/localization/locales/en.ts");
const CARD_COUNTS: &str =
    include_str!("../../../../features/source-observations/read-model/scope-candidate-counts.ts");
const OBSERVATION_QUERIES: &str =
    include_str!("../../../../features/source-observations/read-model/queries.ts");
const OBSERVED_KINDS: &str =
    include_str!("../../../../features/source-observations/domain/reference-observation-kinds.ts");
const ALIAS_ROUTES: &str = include_str!("../../../../features/alias-equivalence/api/route.ts");
const ALIAS_REVIEW: &str =
    include_str!("../../../../features/alias-equivalence/api/alias-review-admin-contracts.ts");
const ALIAS_QUERIES: &str =
    include_str!("../../../../features/alias-equivalence/read-model/queries.ts");
const ALIAS_STATES: &str = include_str!("../../../../features/alias-equivalence/domain/alias.ts");
const ALIASES: &str = include_str!("../../../../features/alias-equivalence/domain/domain.ts");
const ALIAS_REFUSALS: &str =
    include_str!("../../../../features/alias-equivalence/ui/localization/locales/en.ts");
const ALIAS_WORDS: &str = include_str!(
    "../../../../features/alias-equivalence/ui/localization/locales/en/evidence-labels.ts"
);
const ALIAS_SOURCES: &str = include_str!(
    "../../../../features/source-observations/api/governance/catalog-integration-data-governance.ts"
);
const MAPPING_ROUTES: &str =
    include_str!("../../../../features/provider-scope-mapping/api/route.ts");
const MAPPINGS: &str = include_str!("../../../../features/provider-scope-mapping/domain/domain.ts");
const MAPPING: &str = include_str!("../../../../features/provider-scope-mapping/domain/mapping.ts");
const MAPPING_WORDS: &str = include_str!(
    "../../../../features/provider-scope-mapping/ui/localization/locales/en/messages.ts"
);
const MAPPING_REVIEW: &str = include_str!(
    "../../../../features/provider-scope-mapping/api/scope-coverage-admin-contracts.ts"
);
const MAPPING_QUERIES: &str = include_str!(
    "../../../../features/provider-scope-mapping/read-model/scope-coverage-queries.ts"
);
const MAPPING_ROWS: &str =
    include_str!("../../../../features/provider-scope-mapping/read-model/queries.ts");
const MAPPING_RUNTIME: &str =
    include_str!("../../../../features/provider-scope-mapping/api/runtime.ts");
const SYNC_PLANNER: &str = include_str!(
    "../../../../features/source-observations/api/providers/catalog-sync-scope-planner.ts"
);
const SET_NAMES: &str =
    include_str!("../../../../features/operator-session/domain/extension/set-names/contract.ts");
const DISCOVERY_ROUTES: &str =
    include_str!("../../../../features/provider-scope-discovery/api/route.ts");
const DISCOVERY_STORE: &str =
    include_str!("../../../../features/provider-scope-discovery/api/refresh-schedule-store.ts");
const PROPOSAL_QUERIES: &str =
    include_str!("../../../../features/provider-scope-discovery/read-model/proposal-queries.ts");
const ACCEPTANCE: &str =
    include_str!("../../../../features/provider-scope-discovery/api/proposal-acceptance.ts");
const PROPOSALS: &str = include_str!(
    "../../../../features/provider-scope-discovery/api/scope-record-proposal-store.ts"
);
const CREATIONS: &str =
    include_str!("../../../../features/provider-scope-discovery/api/proposal-bulk-creation.ts");
const DISCOVERY_RUNTIME: &str =
    include_str!("../../../../features/provider-scope-discovery/api/runtime.ts");
const DISCOVERY_TARGETS: &str =
    include_str!("../../../../features/provider-scope-discovery/api/discovery-targets.ts");
const MATCHER: &str =
    include_str!("../../../../features/provider-scope-discovery/api/scope-observation-matcher.ts");
const DISCOVERY_WORDS: &str =
    include_str!("../../../../features/provider-scope-discovery/ui/localization/locales/en.ts");
const JOBS: &str = include_str!("../../bulk-authoring-jobs.ts");
const JOB_STORE: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/durable-job-store.ts");
const JOB_UNITS: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/durable-job-work-units.ts");
const OWN_WORDS: &str = include_str!("../../localization/locales/en.ts");
const ATTENTION: &str = include_str!("../../../../features/attention-queue/domain/dismissal.ts");
const ATTENTION_ROUTES: &str = include_str!("../../../../features/attention-queue/api/route.ts");
const ATTENTION_ITEMS: &str =
    include_str!("../../../../features/attention-queue/read-model/attention-item.ts");
const ATTENTION_WORDS: &str =
    include_str!("../../../../features/attention-queue/ui/localization/locales/en.ts");
const QUEUE: &str = include_str!("../../../../features/attention-queue/api/runtime.ts");
const QUEUE_CONTRACT: &str = include_str!("../../../../features/attention-queue/api/contracts.ts");
const QUEUE_ITEMS: &str =
    include_str!("../../../../features/attention-queue/read-model/collectors.ts");
const QUEUE_DRAFTS: &str =
    include_str!("../../../../features/attention-queue/read-model/missing-field-queries.ts");
const QUEUE_ASIDE: &str =
    include_str!("../../../../features/attention-queue/read-model/dismissal-queries.ts");
const DIMENSION_SEED: &str = include_str!("../../../../features/dimensions/api/seed.ts");
const FIELD_SEED: &str = include_str!("../../../../features/fields/api/seed.ts");
const REFERENCE_SEED: &str = include_str!("../../../../features/reference-data/api/seed.ts");
const COMPONENT_SEED: &str = include_str!("../../../../features/components/api/seed.ts");
const BLUEPRINT_SEED: &str = include_str!("../../../../features/blueprints/api/seed.ts");
const CATEGORY_SEED: &str = include_str!("../../../../features/categories/api/seed.ts");
const SEEDS: &str = include_str!("../../../../support/authoring-support/seed.ts");
const SEED_STATE: &str = include_str!("../../../../support/seed-support/aggregate-state.ts");
const TEMPLATE_SEED: &str = include_str!("../../../../features/display-templates/api/seed.ts");
const CONTENT_COMMANDS: &str = include_str!("../../../../features/product-contents/api/runtime.ts");
const NAMES_AGAIN: &str =
    include_str!("../../../../features/catalog-items/read-model/display-identity-recompute.ts");
const SHARED_SEED_STATE: &str = include_str!(
    "../../../../../../infrastructure/bounded-context-runtime/seed-aggregate-state.ts"
);
const SEED_IDS: &str = include_str!("../../../../../../contracts/catalog-seed/ids.ts");
const OBSERVATION_ROUTES: &str =
    include_str!("../../../../features/source-observations/api/route.ts");
const OBSERVATION_REVIEW_ROUTES: &str = include_str!(
    "../../../../features/source-observations/api/route-modules/source-observation-review-routes.ts"
);
const CANDIDATE_ROUTES: &str = include_str!(
    "../../../../features/source-observations/api/route-modules/catalog-merge-candidate-routes.ts"
);
const BULK_JOB_ROUTES: &str = include_str!(
    "../../../../features/source-observations/api/route-modules/bulk-review-job-routes.ts"
);
const SCOPE_PROMOTION_ROUTES: &str = include_str!(
    "../../../../features/source-observations/api/route-modules/scope-promotion-routes.ts"
);
const OPTION_ROUTES: &str = include_str!(
    "../../../../features/source-observations/api/route-modules/provider-options-routes.ts"
);
const PROFILE_ROUTES: &str = include_str!(
    "../../../../features/source-observations/api/route-modules/provider-profile-routes.ts"
);
const PROMOTION_ROUTES: &str = include_str!(
    "../../../../features/source-observations/api/route-modules/promotion-review-routes.ts"
);
const IMPORT_ROUTES: &str = include_str!(
    "../../../../features/source-observations/api/route-modules/integration-job-routes.ts"
);
const WORKBENCH_ROUTES: &str = include_str!(
    "../../../../features/source-observations/api/route-modules/primary-workbench-surface-routes.ts"
);
const OBSERVATION_ACCESS: &str =
    include_str!("../../../../features/source-observations/api/admin/admin-control-plane-rbac.ts");
const EVIDENCE: &str = include_str!(
    "../../../../features/source-observations/api/admin/source-observation-evidence-read.ts"
);
const EVIDENCE_SHEET: &str = include_str!(
    "../../../../features/source-observations/ui/primary-workbench-source-observation-review.ts"
);
const OBSERVATION_JOBS: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-bulk-review-job-runtime.ts"
);
const SET_IMPORTS: &str =
    include_str!("../../../../features/source-observations/api/source-observation-set-imports.ts");
const CANDIDATE_JOBS: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-merge-candidate-bulk-job-runtime.ts"
);
const JOB_SHAPES: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-job-serialization.ts"
);
const JOB_MODES: &str = include_str!(
    "../../../../features/source-observations/api/governance/catalog-integration-control-plane-readiness.ts"
);
const OBSERVATION_REFUSALS: &str = include_str!(
    "../../../../features/source-observations/ui/localization/locales/en/api-detail-mapping.ts"
);
const EVIDENCE_WORDS: &str = include_str!(
    "../../../../features/source-observations/ui/localization/locales/en/workbench-operations.ts"
);
const EXTENSION_JOBS: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-set-name-requests.ts"
);
const IMPORT_JOBS: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-integration-job-runtime.ts"
);
const SCOPE_PROMOTION: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-scope-promotion.ts"
);
const PROFILE_BLOCKING: &str = include_str!(
    "../../../../features/source-observations/read-model/profile-lifecycle-blocking-jobs.ts"
);
const JOB_CONTRACTS: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-runtime-contracts.ts"
);
const JOB_STREAMS: &str =
    include_str!("../../../../features/source-observations/api/route-modules/route-helpers.ts");
const SYNC_RUNS: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-catalog-sync-run-runtime.ts"
);
const EXTENSION_ANSWERS: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-sealed-request-answer.ts"
);
const BATCH_ROUTES: &str = include_str!("../../../../features/scope-sync-batches/api/route.ts");
const BATCH_RUNTIME: &str = include_str!("../../../../features/scope-sync-batches/api/runtime.ts");
const BATCH_TURNS: &str =
    include_str!("../../../../features/scope-sync-batches/api/count-runtime.ts");
const BATCH_RULES: &str = include_str!("../../../../features/scope-sync-batches/domain/batch.ts");
const BATCH_CREDITS: &str =
    include_str!("../../../../features/scope-sync-batches/domain/import-credits.ts");
const BATCH_IMPORTS: &str =
    include_str!("../../../../features/scope-sync-batches/read-model/import-credits.ts");
const BATCHES: &str = include_str!("../../../../features/scope-sync-batches/read-model/store.ts");
const HELD_FILE: &str =
    include_str!("../../../../features/scope-sync-batches/domain/held-set-export.ts");
const HELD_UPLOAD: &str =
    include_str!("../../../../features/scope-sync-batches/api/held-set-upload.ts");
const HELD_SETS: &str =
    include_str!("../../../../features/scope-sync-batches/api/held-set-resolution.ts");
const TCGPLAYER: &str =
    include_str!("../../../../features/source-observations/api/providers/tcgplayer/adapter.ts");
const BATCH_WORDS: &str =
    include_str!("../../../../features/scope-sync-batches/ui/localization/locales/en.ts");
const SCOPE_PLANS: &str = include_str!(
    "../../../../features/source-observations/api/providers/catalog-sync-scope-planner.ts"
);
const IMPACTS: &str = include_str!(
    "../../../../features/source-observations/api/governance/catalog-integration-impact-analysis.ts"
);
const PREVIEWS: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-integration-engine-runtime.ts"
);
const SCOPE_STATES: &str = include_str!("../../../../features/scope-sync-state/domain/state.ts");
const SCOPE_STATE_ROWS: &str =
    include_str!("../../../../features/scope-sync-state/read-model/queries.ts");
const PROFILE_CONTRACT: &str = include_str!(
    "../../../../features/source-observations/api/providers/provider-integration-mapping-contract.ts"
);
const PROFILE_FIXTURES: &str = include_str!(
    "../../../../features/source-observations/api/governance/catalog-integration-fixture-lifecycle.ts"
);
const PROFILE_FORMS: &str = include_str!(
    "../../../../features/source-observations/api/providers/provider-profile-section-registry.ts"
);
const PROFILE_EDIT: &str = include_str!(
    "../../../../features/source-observations/api/providers/provider-profile-section-edit.ts"
);
const NORMALIZER: &str = include_str!(
    "../../../../features/source-observations/api/promotion/provider-source-observation-normalizer.ts"
);
const PROFILE_REVIEW: &str = include_str!(
    "../../../../features/source-observations/api/providers/provider-profile-review.ts"
);
const PROFILE_REVISIONS: &str = include_str!(
    "../../../../features/source-observations/api/providers/provider-profile-section-fingerprint.ts"
);
const PROFILE_RULES: &str =
    include_str!("../../../../features/source-observations/api/providers/registry.ts");
const PROFILE_SECTIONS: &str = include_str!(
    "../../../../features/source-observations/api/providers/provider-profile-sections.ts"
);
const PROFILE_STORE: &str = include_str!(
    "../../../../features/source-observations/api/providers/provider-integration-profile-store.ts"
);
const PROFILE_TABLES: &str = include_str!(
    "../../../../features/source-observations/api/providers/provider-profile-section-projection.ts"
);
const MEASURES: &str = include_str!("../../../../features/product-measures/domain/profile.ts");
const MEASURE_ROUTES: &str = include_str!("../../../../features/product-measures/api/route.ts");
const MEASURE_BODIES: &str =
    include_str!("../../../../features/product-measures/api/profile-input.ts");
const MEASURE_COMMANDS: &str =
    include_str!("../../../../features/product-measures/api/profiles.ts");
const MEASURE_IMPACT: &str =
    include_str!("../../../../features/product-measures/read-model/profile-impact.ts");
const MEASURE_ROWS: &str =
    include_str!("../../../../features/product-measures/read-model/profile-rows.ts");
const MEASURE_QUERIES: &str =
    include_str!("../../../../features/product-measures/read-model/queries.ts");
const MEASURE_MATCHES: &str = include_str!("../../../../features/product-measures/api/runtime.ts");
const UNITS: &str =
    include_str!("../../../../features/source-observations/api/governance/integration-unit.ts");
const CONTEXT_JSON: &str = include_str!("../../../../context.json");
const OBSERVATIONS: &str =
    include_str!("../../../../features/source-observations/domain/domain.ts");
const MERGING: &str =
    include_str!("../../../../features/source-observations/domain/catalog-merge-candidate.ts");
const MERGE_RUNTIME: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-merge-candidate-runtime.ts"
);
const SPLITTING: &str = include_str!(
    "../../../../features/source-observations/api/promotion/catalog-merge-candidate-review-command-payloads.ts"
);
const REVIEW_RUNTIME: &str = include_str!(
    "../../../../features/source-observations/api/source-observation-promotion-reapply-runtime.ts"
);
const OBSERVATION_RUNTIME: &str =
    include_str!("../../../../features/source-observations/api/runtime.ts");
const OBSERVATION_BODIES: &str =
    include_str!("../../../../features/source-observations/api/route-modules/route-helpers.ts");
const WORKERS: &str = include_str!("../../../../tests/worker-graph.contract.json");

/// From the one place where a source says `from` to where it next says `to`, or to its end.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = match to {
        "" => rest.len(),
        to => rest.find(to).unwrap_or_else(|| panic!("no end of {from}")),
    };
    format!("{from}{}", &rest[..length])
}

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let bulk = "const bulkLifecycle = createBulkLifecycleOperations<";
    let pins = [
        (
            ITEM_AGENTS,
            "const itemId = z.string()",
            "\nconst selection = ",
            0x84a8_7bba_03eb_8803,
        ),
        (
            ITEM_AGENTS,
            "      \"catalog.search-items\": async (",
            "\n      \"catalog.create-item\": ",
            0xf202_b754_1849_47ff,
        ),
        (
            BLUEPRINT_AGENTS,
            "const query = z.strictObject(",
            "\nconst selection = ",
            0x1c96_1b5f_bb25_f62e,
        ),
        (
            BLUEPRINT_AGENTS,
            "  handlers[\"catalog.list-blueprints\"] = ",
            "\n  handlers[\"catalog.preview-bulk-blueprint-lifecycle\"]",
            0x55fc_5829_0abf_5005,
        ),
        (
            BLUEPRINT_AGENTS,
            "  handlers[\"catalog.get-authoring-job\"] = ",
            "\n  return { toolHandlers",
            0xeebe_4d3d_f89d_5f1a,
        ),
        (
            CATEGORY_AGENTS,
            "const query = z.strictObject(",
            "\nconst selection = ",
            0x354c_2d7e_db6a_ba6d,
        ),
        (
            CATEGORY_AGENTS,
            "function categorySnapshot(",
            "\n}\n",
            0xa34b_9c17_71a2_2a9a,
        ),
        (
            CATEGORY_AGENTS,
            "      \"catalog.list-categories\": async (",
            "\n      \"catalog.preview-bulk-category-lifecycle\": ",
            0xc826_982d_1ca2_9d51,
        ),
        (
            ITEM_AGENTS,
            "const write = {",
            "\nfunction operator(",
            0x82d4_e907_81fb_2472,
        ),
        (
            ITEM_AGENTS,
            "  function command<",
            "\n  return {\n    toolHandlers",
            0x0f2f_1c2f_ea8e_7d8e,
        ),
        (
            ITEM_AGENTS,
            "      \"catalog.create-item\": ",
            "\n      \"catalog.detach-promotion-target-reference\": ",
            0x6626_6afb_5e7e_6212,
        ),
        (
            ITEM_AGENTS,
            "      // Publication hints from the frozen contract",
            "\n      \"catalog.preview-bulk-publish-catalog-items\": ",
            0x90d6_9fd1_a224_adbc,
        ),
        (
            BLUEPRINT_AGENTS,
            "const blueprintId = z.string()",
            "\nconst query = ",
            0x3f16_d2ac_23d9_eccc,
        ),
        (
            BLUEPRINT_AGENTS,
            "  function command<",
            "\n  handlers[\"catalog.list-blueprints\"]",
            0x81f3_099c_f14d_166b,
        ),
        (
            CATEGORY_AGENTS,
            "const categoryId = z.string()",
            "\nconst marketplaceFacts = ",
            0x0564_50d2_a30f_71c3,
        ),
        (
            CATEGORY_AGENTS,
            "const write = {",
            "\nfunction operator(",
            0x258e_28e8_f6ec_67ca,
        ),
        (
            CATEGORY_AGENTS,
            "function categoryMetadata(",
            "\n}\n",
            0xd1fc_1431_4452_9d40,
        ),
        (
            CATEGORY_AGENTS,
            "  function command<",
            "\n      \"catalog.list-categories\": ",
            0x5c26_532c_82ed_cc43,
        ),
        (
            ITEM_AGENTS,
            "const selection = z\n",
            "\nconst write = {",
            0x0d73_7fec_393c_1d2d,
        ),
        (
            ITEM_AGENTS,
            "      \"catalog.preview-bulk-publish-catalog-items\": ",
            "\n    },\n  };\n",
            0x948c_ab84_e100_a403,
        ),
        (
            BLUEPRINT_AGENTS,
            "const selection = ",
            "\nfunction operator(",
            0xb5b2_8f85_87a0_2f36,
        ),
        (
            BLUEPRINT_AGENTS,
            "  handlers[\"catalog.preview-bulk-blueprint-lifecycle\"] = ",
            "\n  handlers[\"catalog.get-authoring-job\"]",
            0x245e_2db7_bd03_ded3,
        ),
        (
            BLUEPRINT_AGENTS,
            "  async function resolveSelection(",
            "\n  }\n",
            0xd19f_f093_7b4a_ff52,
        ),
        (
            BLUEPRINT_AGENTS,
            "function normalizeSelection(",
            "\n}\n",
            0x2dc2_be35_3ff7_9975,
        ),
        (
            CATEGORY_AGENTS,
            "const selection = ",
            "\nconst write = {",
            0x7253_c395_a6a3_d452,
        ),
        (
            CATEGORY_AGENTS,
            "      \"catalog.preview-bulk-category-lifecycle\": ",
            "\n    },\n  };\n",
            0x6482_0725_8b3c_afb2,
        ),
        (
            CATEGORY_AGENTS,
            "  async function resolveSelection(",
            "\n  }\n",
            0xc3f6_c0ca_21fc_7040,
        ),
        (
            CONTENT_AGENTS,
            "const container = z.strictObject(",
            "\nconst replace = ",
            0xf04e_e102_a2e7_a693,
        ),
        (
            CONTENT_AGENTS,
            "function listResponse<T>(",
            "\n      \"catalog.replace-product-contents\": ",
            0x8837_a68a_e1f7_60fd,
        ),
        (
            FIELD_AGENTS,
            "const query = z.strictObject(",
            "",
            0x9cf2_c8d9_feb7_637f,
        ),
        (
            RECORD_AGENTS,
            "const listQuery = z.strictObject(",
            "\nfunction operator(",
            0x8ad2_c061_dd03_9980,
        ),
        (
            RECORD_AGENTS,
            "function required(",
            "\n}\n",
            0xd3e1_48de_0309_a8ea,
        ),
        (
            RECORD_AGENTS,
            "  const create: McpToolHandler = ",
            "\n  const list: McpToolHandler = ",
            0xef34_4ff9_bba5_bda7,
        ),
        (
            RECORD_AGENTS,
            "  const list: McpToolHandler = ",
            "",
            0xf9c5_2d97_dae8_a288,
        ),
        (
            DISCOVERY_AGENTS,
            "  const listRefreshSchedules: McpToolHandler = ",
            "\n  const runProviderRefresh: ",
            0x0a2e_5e03_e39a_1b4a,
        ),
        (
            DISCOVERY_AGENTS,
            "  const listScopeObservations: McpToolHandler = ",
            "\n  const createScopes: ",
            0x3132_b716_9d58_dc20,
        ),
        (
            MAPPING_AGENTS,
            "function stringArg(",
            "\n  const propose: McpToolHandler",
            0x50e4_e519_a5ee_4928,
        ),
        (
            SCOPE_AGENTS,
            "function operator(",
            "",
            0x57b4_1d29_a639_dee9,
        ),
        (
            OBSERVATION_AGENTS,
            "function operator(",
            "\n  const cancelJob: McpToolHandler",
            0x464b_0ea3_09fe_fb1f,
        ),
        (
            MEASURE_AGENTS,
            "      \"catalog.list-product-measure-profiles\": async (",
            "\n      \"catalog.preview-product-measure-profile\": ",
            0x38b4_d552_dd2b_b194,
        ),
        (
            BATCH_AGENTS,
            "  const get: McpToolHandler = ",
            "\n  const action =",
            0xfe95_23a0_7c45_e45b,
        ),
        // What they do with single records and with work that somebody stops.
        (
            CONTENT_AGENTS,
            "const replace = containerRead.extend(",
            "\n});\n",
            0x0420_030f_7f6d_2357,
        ),
        (
            CONTENT_AGENTS,
            "      \"catalog.replace-product-contents\": ",
            "",
            0x6d06_206d_0486_e19e,
        ),
        (
            DISCOVERY_AGENTS,
            "  const setPaused =",
            "\n  const listScopeObservations: ",
            0x5571_682a_c652_067b,
        ),
        (
            MAPPING_AGENTS,
            "  const propose: McpToolHandler = ",
            "",
            0x9c24_8f0a_ba54_6a0b,
        ),
        (
            OBSERVATION_AGENTS,
            "  const cancelJob: McpToolHandler = ",
            "",
            0xcbb2_9804_632f_c99a,
        ),
        (
            MEASURE_AGENTS,
            "  const write =",
            "\n  return {",
            0xf9b2_4ae0_ec56_4713,
        ),
        (
            MEASURE_AGENTS,
            "      \"catalog.preview-product-measure-profile\": ",
            "",
            0xec44_bd4a_f08e_3e19,
        ),
        (
            BATCH_AGENTS,
            "function required(",
            "\n}\n",
            0xd3e1_48de_0309_a8ea,
        ),
        (BATCH_AGENTS, "  const action =", "", 0x7bf3_b790_b80a_9658),
        (
            DIMENSIONS,
            "export const decideDimension:",
            "",
            0x78ac_25f5_e40f_d00b,
        ),
        (
            DIMENSION_ROUTES,
            "export function dimensionRoutes(",
            "",
            0x2d75_b8e7_28a9_0ae1,
        ),
        (
            DIMENSION_RUNTIME,
            bulk,
            "\n  return {",
            0x8f1e_b01d_7e12_e558,
        ),
        (
            DIMENSION_QUERIES,
            "function dimensionListQuery(",
            "\nexport type ",
            0xf4ef_3eb5_539a_f75a,
        ),
        (
            FIELDS,
            "export const decideField:",
            "",
            0xeab5_d5c4_d38c_4773,
        ),
        (
            FIELD_ROUTES,
            "export function fieldRoutes(",
            "",
            0x4057_faaa_8351_b5ed,
        ),
        (FIELD_RUNTIME, bulk, "\n  return {", 0x63fc_c2bf_77c5_7d46),
        (
            FIELD_QUERIES,
            "function fieldListQuery(",
            "",
            0x67bd_3a83_de26_e746,
        ),
        (
            COMPONENTS,
            "export const initialComponentState:",
            "\n};",
            0x71dd_b24a_7334_cb74,
        ),
        (
            COMPONENTS,
            "export const decideComponent:",
            "",
            0x3df3_3f02_70b6_f45f,
        ),
        (
            COMPONENT_ROUTES,
            "export function componentRoutes(",
            "",
            0xa23d_f7c5_6c68_cf5c,
        ),
        (
            COMPONENT_RUNTIME,
            bulk,
            "\n  return {",
            0x6b55_26e3_02a7_a5de,
        ),
        (
            COMPONENT_QUERIES,
            "function componentListQuery(",
            "",
            0x69b3_48b4_ca11_9927,
        ),
        (
            BLUEPRINTS,
            "export const initialBlueprintState:",
            "\n};",
            0xdd36_4a0c_c537_7acd,
        ),
        (
            BLUEPRINTS,
            "export const decideBlueprint:",
            "",
            0xc658_fdfb_3bc4_679a,
        ),
        (
            BLUEPRINT_ROUTES,
            "export function blueprintRoutes(",
            "",
            0x4a38_34ef_cbe8_3775,
        ),
        (
            BLUEPRINT_RUNTIME,
            bulk,
            "\n  return {",
            0x2336_5ff8_39f5_4efc,
        ),
        (
            BLUEPRINT_QUERIES,
            "function blueprintListQuery(",
            "\nexport async function getBlueprintProductResolutionRules(",
            0x716d_9b26_4167_ba5c,
        ),
        (
            CATEGORIES,
            "export const initialCategoryState:",
            "\n};",
            0xca47_4620_fd65_c7c6,
        ),
        (CATEGORIES, "const INT32_MIN", "", 0x0dbe_4ef1_7314_bfc3),
        (
            CATEGORY_ROUTES,
            "export function categoryRoutes(",
            "",
            0x88c3_7112_4d8d_668d,
        ),
        (
            CATEGORY_RUNTIME,
            "async function assertParentIsNotBelow(",
            "\n  const projectors",
            0x5a0f_3aa4_a849_f461,
        ),
        (
            CATEGORY_RUNTIME,
            bulk,
            "\n  return {",
            0xf7a1_a0df_67b7_a1d1,
        ),
        (
            CATEGORY_QUERIES,
            "function categoryListQuery(",
            "\n/** How far up a category's parents are read",
            0xc2ac_0256_409f_8ae5,
        ),
        (
            ITEMS,
            "export const initialCatalogItemState:",
            "\n};",
            0xa63f_6ce4_f0e5_7727,
        ),
        (
            ITEMS,
            "export const decideCatalogItem:",
            "",
            0x4a45_c010_6920_6172,
        ),
        (
            ITEM_ROUTES,
            "export function catalogItemRoutes(",
            "",
            0x5621_70a7_1e38_60c7,
        ),
        (
            ITEM_RUNTIME,
            "export type BulkPublishCandidateStatus =",
            "\nexport type BulkPublishPreview =",
            0xe19e_e96f_361f_6ce7,
        ),
        (
            ITEM_RUNTIME,
            "export function createCatalogItemRuntime(",
            "\nasync function publishBulk(",
            0xe43b_a6d1_7baf_eb1b,
        ),
        (
            ITEM_RUNTIME,
            "async function resolveBulkPublishItemIds(",
            "\nasync function removeDraftsBulk(",
            0x4941_ff99_6db8_53f2,
        ),
        (
            ITEM_RUNTIME,
            "async function resolveBulkEditItemIds(",
            "",
            0xa032_9078_0b0f_1a48,
        ),
        (
            ITEM_QUERIES,
            "const catalogItemListPageResponseColumns",
            "",
            0x4016_3569_9cdb_8357,
        ),
        (GTINS, "const GTIN_INPUT_LENGTHS", "", 0xdb13_b1b5_cb8f_1a9a),
        (
            CONTENT_ROUTES,
            "export function productContentRoutes(",
            "",
            0x0ec2_5099_20d9_95db,
        ),
        (
            CONTENT_RUNTIME,
            "const resolverVersion",
            "\n    projectors: [",
            0x43d7_80ed_0703_4015,
        ),
        (
            CONTENT_RUNTIME,
            "async function replaceProductContents(",
            "",
            0xf425_8b71_7ad1_55e6,
        ),
        (
            CONTENT_QUERIES,
            "export async function listProductContentTypes(",
            "",
            0x76cd_eb5c_c69e_3f9b,
        ),
        (
            TEMPLATES,
            "export const initialDisplayTemplateState:",
            "\n};",
            0x8435_bdcf_f36d_3a50,
        ),
        (
            TEMPLATES,
            "export const decideDisplayTemplate:",
            "",
            0x2f7c_810e_2502_272e,
        ),
        (
            TEMPLATE_CHECK,
            "export async function validatePublishedDisplayTemplate(",
            "",
            0x1d52_5cfd_d5e3_1f65,
        ),
        (
            TEMPLATE_ROUTES,
            "export function displayTemplateRoutes(",
            "",
            0xbd29_621b_d6cc_bb39,
        ),
        (
            TEMPLATE_RUNTIME,
            "const commandHandler: DisplayTemplateServices[",
            "\n  return {",
            0x6cc7_4364_905a_178b,
        ),
        (
            TEMPLATE_QUERIES,
            "export async function listDisplayTemplates(",
            "",
            0xaa53_e231_dfe8_1662,
        ),
        (
            REFERENCES,
            "export const initialReferenceTypeState:",
            "\n};",
            0x06ef_d9ce_4301_0258,
        ),
        (
            REFERENCES,
            "export const initialReferenceRecordState:",
            "\n};",
            0xa866_c2c9_9241_94e0,
        ),
        (
            REFERENCES,
            "export const decideReferenceType:",
            "",
            0x6f4c_8e0a_2a29_7e7f,
        ),
        (
            REFERENCE_ROUTES,
            "export function parseReferenceRecordCreateInput(",
            "",
            0x8546_8df0_87b2_ee85,
        ),
        (
            REFERENCE_RUNTIME,
            "const referenceTypeBulkLifecycle = createBulkLifecycleOperations<",
            "\n    listReferenceTypes:",
            0x91f6_1588_6b77_e1af,
        ),
        (
            REFERENCE_RUNTIME,
            "const decideRecord:",
            "\n  const projectionHandlers",
            0x59a2_8098_bcb4_a626,
        ),
        (
            RELEASE_DATE,
            "export function assertReleaseDateExists(",
            "",
            0xb95d_b367_13cc_8df5,
        ),
        (
            DATES,
            "export function isCatalogDate(",
            "",
            0x42b3_bdf4_3ed1_f5a6,
        ),
        (INSTANTS, "const ISO_INSTANT_RE", "", 0xd83e_ce28_ca7b_e0c0),
        (
            REFERENCE_QUERIES,
            "function referenceTypeListQuery(",
            "",
            0xa32d_dff0_c056_acd2,
        ),
        (
            API,
            "function withOperatorReferenceRecords(",
            "\n}\n",
            0x523a_8f2e_da1f_6910,
        ),
        (
            SERVICES,
            "export function createCatalogAuthoringPersistence(",
            "\n}\n",
            0x0c1a_63d9_bf40_435f,
        ),
        (DRAFTS, "const publishedUses", "", 0x7938_db34_6e98_0127),
        (
            RESPONSE,
            "export function commandSnapshotResponse<",
            "",
            0x3ecf_f09b_c126_73e7,
        ),
        (
            PERMISSIONS,
            "export async function ",
            "",
            0x021e_8181_fd35_40c9,
        ),
        (
            COMMON,
            "export function normalizeLocaleCode(",
            "\nexport function assertNever(",
            0x25f9_41c3_d730_5e8e,
        ),
        (
            COMMON,
            "export function ensureUniqueBy<",
            "",
            0x48bc_e31d_fb52_2a49,
        ),
        (
            BULK,
            "async function preview(",
            "\n  async function execute(",
            0xa696_6253_b16d_9a53,
        ),
        (
            BULK,
            "export function normalizeBulkSelection<",
            "\nfunction stateStatus(",
            0xad15_f99f_4ffe_9eb4,
        ),
        (
            EVERY_ID,
            "const generatedListSql",
            "",
            0x0043_3541_1972_8eac,
        ),
        (
            TIMES,
            "export function catalogIsoUtcTimestamp(",
            "",
            0x98db_21ce_9c8f_4596,
        ),
        (
            LOCALIZATION,
            "export function localizedTextMapFromString(",
            "\nexport function resolveLocalizedTextMap(",
            0xf815_bc98_e928_2bbe,
        ),
        (
            IDS,
            "export class TypedIdBoundaryDomainError ",
            "",
            0x87df_b078_87d5_1f9c,
        ),
        (LISTS, "const defaultListLimit", "", 0x2fc0_8bfd_251e_2a6d),
        (
            API,
            "export function buildCatalogAuthoringApi(",
            "\n  app.route(\"/dimensions\"",
            0xda9b_0bf3_66a6_4cc6,
        ),
        (
            SCOPE_ROUTES,
            "const catalogLifecycleStatuses = [",
            "",
            0x355d_7dcd_f3ff_6986,
        ),
        (
            JOURNEY,
            "export const CATALOG_SCOPE_CANONICAL_LANGUAGE_CODE =",
            "",
            0x2d2d_696c_5957_5828,
        ),
        (
            SCOPE_QUERIES,
            "export async function listCatalogScopeRecords(",
            "\nexport type CatalogScopeRecordAttentionRow",
            0xa8b0_8429_78e2_a1b6,
        ),
        (
            SCOPE_QUERIES,
            "export async function getCatalogScopeRecord(",
            "",
            0x137c_7308_f5ff_1907,
        ),
        (
            SCOPE_STATUS,
            "export const CATALOG_SCOPE_STALE_SYNC_MS =",
            "",
            0x81e3_7b40_1d7e_e810,
        ),
        (
            SCOPE_CONTRACT,
            "export const catalogScopeProductDomains =",
            "\n",
            0xca20_87e1_8f2c_9b72,
        ),
        (
            SCOPE_CONTRACT,
            "export const catalogScopeRecordKinds =",
            "\n",
            0x6328_915d_e22a_8f12,
        ),
        (
            OBSERVED_KINDS,
            "export const referenceObservationKinds:",
            "\n];",
            0x9e09_c467_99ce_c24e,
        ),
        (
            ALIAS_ROUTES,
            "const ALIAS_REVIEW_COMMAND_INTENTS =",
            "\n\ntype ",
            0xe48e_bcac_95c4_2737,
        ),
        (
            ALIAS_ROUTES,
            "function parseAliasHashes(",
            "\nexport function catalogAliasRoutes(",
            0x7d4b_30eb_f16a_4779,
        ),
        (
            ALIAS_ROUTES,
            "  app.post(\"/commands\", ",
            "",
            0x8cf4_2bde_f7f3_cd9d,
        ),
        (
            ALIASES,
            "export const CATALOG_ALIAS_STREAM_PREFIX =",
            "\nexport type ",
            0x1233_a92a_5de3_9a42,
        ),
        (
            ALIASES,
            "    case \"AcceptCatalogAlias\": {",
            "\n/**\n * Convenience",
            0x62bf_3c16_3e72_f42d,
        ),
        (
            ALIAS_QUERIES,
            "export async function getSourceObservationAliasCandidate(",
            "\n}\n",
            0x814a_46e4_1c83_b7b9,
        ),
        (ALIAS_REFUSALS, "export const ", "", 0x099e_584d_ec34_70d8),
        (
            MAPPING_ROUTES,
            "const MANUAL_PROPOSAL_CONFIDENCE_TIERS:",
            "\n// ---",
            0x5aa6_9ef8_c826_f683,
        ),
        (
            MAPPING_ROUTES,
            "const REVIEW_INTENTS =",
            "\nexport function providerScopeMappingRoutes(",
            0x2d82_c55e_2e4e_6f50,
        ),
        (
            MAPPING_ROUTES,
            "  app.post(\"/commands\", ",
            "\nexport function unmappedScopeInboxParams(",
            0x786e_dc33_b6bb_7e52,
        ),
        (
            MAPPING_ROUTES,
            "function reviewCommand(",
            "",
            0x22dc_8203_1a3c_5701,
        ),
        (
            MAPPINGS,
            "export const CATALOG_PROVIDER_SCOPE_MAPPING_POLICY_VERSION =",
            "\nexport type ",
            0x870c_d8b9_7f94_d7f4,
        ),
        (
            MAPPINGS,
            "export const decideProviderScopeMapping:",
            "\nexport { ",
            0x68f5_fbee_148b_ed33,
        ),
        (
            MAPPING,
            "const CONFIDENCE_TIERS:",
            "",
            0x2432_b147_2803_7c06,
        ),
        (MAPPING_WORDS, "export const ", "", 0x39a4_b088_af88_d838),
        (
            ALIAS_ROUTES,
            "function reviewFilterFromQuery(",
            "\nfunction parseAliasHashes(",
            0x7f47_fa07_47fe_b848,
        ),
        (
            ALIAS_ROUTES,
            "  app.get(\"/\", ",
            "\n  app.post(",
            0x7a54_c39e_ebd6_ad61,
        ),
        (
            ALIAS_REVIEW,
            "export const catalogAliasReviewContractVersion =",
            "\n",
            0xca8c_46e5_0975_ed89,
        ),
        (
            ALIAS_REVIEW,
            "export const catalogAliasReviewScopeKeys =",
            "\n]",
            0x4deb_2fbf_6987_1dc0,
        ),
        (
            ALIAS_REVIEW,
            "const ENGLISH_LANGUAGE_CODE =",
            "\nexport function isReferenceLevelAliasType(",
            0x8e61_2467_8221_ad2a,
        ),
        (
            ALIAS_QUERIES,
            "export async function listSourceObservationAliasCandidates(",
            "\nexport type CatalogAliasCandidateAttentionRow",
            0x1524_b692_d600_323c,
        ),
        (
            ALIAS_QUERIES,
            "export async function listCatalogItemAliasesForTargets(",
            "\n}\n",
            0x304e_d2f2_a233_508d,
        ),
        (
            ALIAS_QUERIES,
            "export async function listReferenceRecordAliasesForTargets(",
            "\n}\n",
            0xd363_f031_4365_2a7d,
        ),
        (
            ALIAS_QUERIES,
            "function normalizeLimit(",
            "",
            0xad87_d0fd_0ecf_1984,
        ),
        (
            ALIAS_STATES,
            "export const CATALOG_ALIAS_PUBLISHABLE_REVIEW_STATES:",
            "\n];",
            0x4805_afee_b9d3_6429,
        ),
        (
            ALIAS_SOURCES,
            "export const CATALOG_ALIAS_SOURCE_GOVERNANCE_POLICY_VERSION =",
            "\n",
            0x82b9_2ce9_1f8b_eb90,
        ),
        (
            ALIAS_SOURCES,
            "export const catalogAliasSourceGovernancePolicies =",
            "\n]",
            0x4b52_42ad_4f52_39b1,
        ),
        (
            ALIAS_SOURCES,
            "export function isRejectedNonEnglishLanguageCode(",
            "\n}\n",
            0x1326_caca_6925_9ab8,
        ),
        (
            ALIAS_SOURCES,
            "export function decideCatalogAliasAcceptance(",
            "\n}\n",
            0x94d6_beb8_0cd2_5fb0,
        ),
        (
            MAPPING_ROUTES,
            "  app.get(\"/inbox\"",
            "\n  app.",
            0x2001_12aa_7711_b582,
        ),
        (
            MAPPING_ROUTES,
            "export function unmappedScopeInboxParams(",
            "\nfunction reviewCommand(",
            0xa9d6_141b_20c7_6b41,
        ),
        (
            MAPPING_REVIEW,
            "export const scopeCoverageContractVersion =",
            "\nexport const scopeCoverageStates =",
            0x4900_0a5b_2230_86c2,
        ),
        (
            MAPPING_ROUTES,
            "  app.get(\"/coverage/:scopeRecordId\"",
            "\n  });",
            0x4640_554b_c9b5_6dd9,
        ),
        (
            MAPPING_REVIEW,
            "export const scopeCoverageStates =",
            "\nfunction readLanguageCoordinates(",
            0x04a9_c88f_d6d2_ab60,
        ),
        (
            MAPPING_QUERIES,
            "export async function getScopeRecordSummary(",
            "\nfunction normalizePositiveInt(",
            0xdc97_ca94_9503_495d,
        ),
        (
            MAPPING_ROWS,
            "export async function listProviderScopeMappingsByScopeRecord(",
            "\n}\n",
            0xbb04_867a_f7cc_177e,
        ),
        (
            MAPPING_ROWS,
            "export async function countScopeItemsWithProviderReference(",
            "",
            0xd0a5_6b2d_6da0_6b91,
        ),
        (
            MAPPING_RUNTIME,
            "    getScopeCoverageMatrix: async (scopeRecordId) => {",
            "\n    projectors: [",
            0x4c14_9939_02fe_7ba0,
        ),
        (
            MAPPING_RUNTIME,
            "async function coverageRequiredProviderUnits(",
            "",
            0xdc6a_76d5_db05_ccc1,
        ),
        (
            SYNC_PLANNER,
            "export function catalogSyncProviderProfileUnits(",
            "\nexport type CatalogSyncScopeReferenceKind =",
            0xf2be_f41d_54e1_d739,
        ),
        (
            SYNC_PLANNER,
            "function isActiveProviderProfileVersion(",
            "\n}\n",
            0x35cb_2303_742d_0329,
        ),
        (
            SYNC_PLANNER,
            "function unitMatchesCatalogSyncScope(",
            "\nfunction unitExplanation(",
            0x0321_beef_1577_a6cf,
        ),
        (
            SYNC_PLANNER,
            "function unitSupportsReferenceScope(",
            "\n}\n",
            0x31be_3d29_8355_d49e,
        ),
        (
            SYNC_PLANNER,
            "function unitMatchesProductDomain(",
            "\n}\n",
            0x566d_b773_9fad_c8d0,
        ),
        (
            SET_NAMES,
            "export const tcgplayerSetNameUnits:",
            "\n]);",
            0x7675_89fd_e8d7_ba28,
        ),
        (
            MAPPING_REVIEW,
            "function readLanguageCoordinates(",
            "",
            0xd145_9d4e_cbc0_5a25,
        ),
        (
            MAPPING_QUERIES,
            "export async function listUnmappedScopeInboxRows(",
            "\nexport async function getScopeRecordSummary(",
            0x8ce9_3456_5864_2ac2,
        ),
        (
            MAPPING_QUERIES,
            "function normalizePositiveInt(",
            "",
            0xbedc_117b_a12e_d0be,
        ),
        (
            DISCOVERY_ROUTES,
            "  app.get(\"/refresh-schedule\"",
            "\n  app.post(\"/refresh-schedule/:providerKey/run\"",
            0xcc0f_1535_30bc_d836,
        ),
        (
            DISCOVERY_ROUTES,
            "function providerNotFound(",
            "\n}\n",
            0xb123_5caf_3d57_ebfc,
        ),
        (
            DISCOVERY_ROUTES,
            "async function optionalJsonBody(",
            "\n}\n",
            0xa142_05a9_e756_8d61,
        ),
        (
            DISCOVERY_RUNTIME,
            "    listRefreshSchedules: async () => {",
            "\n    listScopeObservations:",
            0x7867_835a_98c8_ab5b,
        ),
        (
            DISCOVERY_STORE,
            "export async function reconcileProviderRefreshSchedules(",
            "\n// Atomically claim",
            0x70a4_8ca8_c8ed_6030,
        ),
        (
            DISCOVERY_STORE,
            "function toScheduleRecord(",
            "",
            0x622c_291b_7e6f_38e0,
        ),
        (
            DISCOVERY_ROUTES,
            "  app.get(\"/scope-observations\"",
            "\n  app.post(",
            0xd9ae_8857_bcfc_9829,
        ),
        (
            DISCOVERY_ROUTES,
            "function stringQueryValue(",
            "\nfunction requirePermission(",
            0xcf8d_491e_503b_6d8e,
        ),
        (
            DISCOVERY_ROUTES,
            "function positiveIntegerQueryValue(",
            "\n}\n",
            0x107c_a35f_b92c_d944,
        ),
        (
            DISCOVERY_STORE,
            "export async function listProviderScopeObservations(",
            "\nexport function hashProviderScopeObservation(",
            0x9fbc_be5d_b77e_54f5,
        ),
        (
            PROPOSAL_QUERIES,
            "const proposalColumns =",
            "\nexport async function listScopeRecordProposalsById(",
            0x9420_cf1d_ca44_e489,
        ),
        (
            PROPOSAL_QUERIES,
            "export type ScopeRecordProposalPageInput =",
            "\nexport async function listUnprojectedAcceptedScopes(",
            0x2632_4d13_d4f0_52fe,
        ),
        (
            DISCOVERY_ROUTES,
            "  app.post(\"/canonical-scope-record-proposals/:proposalId/accept\"",
            "\n  app.",
            0x8353_547d_4083_0746,
        ),
        (
            DISCOVERY_ROUTES,
            "const acceptRefusalMessageKeys =",
            "\ntype ScopeCreationOutcomes =",
            0xa289_6b2a_e2b7_ef4d,
        ),
        (
            DISCOVERY_ROUTES,
            "export function parseScopeRecordProposalAcceptRequest(",
            "\nfunction stringQueryValue(",
            0xc353_a68c_fd52_4fb6,
        ),
        (
            DISCOVERY_ROUTES,
            "function actorLabel(",
            "\n}\n",
            0xd2a9_9c88_0eba_a307,
        ),
        (
            ACCEPTANCE,
            "const MAX_CONCURRENCY_ATTEMPTS =",
            "",
            0xb282_484b_2d61_52ae,
        ),
        (
            PROPOSALS,
            "export async function getCanonicalScopeRecordProposal(",
            "\nexport function computeCanonicalScopeRecordProposalId(",
            0xa4c4_778b_241c_f0e5,
        ),
        (
            PROPOSALS,
            "export function normalizeScopeIdentifierKey(",
            "\nfunction normalizeProposal(",
            0xc33e_8982_66b6_3544,
        ),
        (
            PROPOSALS,
            "function toProposalRecord(",
            "",
            0xcfdf_3e3a_a37c_e3c2,
        ),
        (
            PROPOSAL_QUERIES,
            "export async function listUnprojectedAcceptedScopes(",
            "",
            0x8d00_049a_a2d7_c03d,
        ),
        (
            CREATIONS,
            "export function withScopeCreationLease<",
            "\n}\n",
            0x03f8_7306_4575_1e4d,
        ),
        (
            CREATIONS,
            "export const MAX_SCOPES_PER_CREATION =",
            "\n/** Why a mapping of a created",
            0x3e61_599b_69ec_67e2,
        ),
        (
            CREATIONS,
            "export async function createScopesFromProposals(",
            "",
            0xf5af_62e0_1255_b23e,
        ),
        (
            DISCOVERY_ROUTES,
            "  app.post(\"/canonical-scope-record-proposals/create\"",
            "\n  return app;",
            0xcf64_21b7_7cdd_8c7f,
        ),
        (
            DISCOVERY_ROUTES,
            "/** The answer for each set, in the order asked",
            "\n/**\n * Exactly one mode",
            0x9354_1a7a_c00b_2539,
        ),
        (
            DISCOVERY_RUNTIME,
            "    createScopesFromProposals: (input) =>",
            "\n  };\n",
            0xc67c_13b0_d0cd_b77b,
        ),
        (
            PROPOSAL_QUERIES,
            "export async function listScopeRecordProposalsById(",
            "\nexport type ScopeRecordProposalPageInput =",
            0xe411_5bfc_31c9_43e6,
        ),
        (
            MAPPING_ROWS,
            "export async function listOtherScopesMappedToProviderSet(",
            "\nexport async function getProviderScopeMapping(",
            0x3e82_609d_876b_e0f4,
        ),
        (
            DISCOVERY_RUNTIME,
            "    acceptCanonicalScopeRecordProposal: (input) =>",
            "\n    createScopesFromProposals:",
            0x1e00_5d43_9453_c7bb,
        ),
        (
            DISCOVERY_RUNTIME,
            "  async function answerWhenBusy<",
            "\n  }\n",
            0x30a5_23c9_0bca_5408,
        ),
        (
            DISCOVERY_TARGETS,
            "const SCOPE_DISCOVERY_QUERY_SCOPES:",
            "\nfunction discoveryLanguageCodes(",
            0x6be8_5f87_652f_7ad7,
        ),
        (
            MATCHER,
            "export function scopeRecordIdentityKeys(",
            "\nfunction isUnqualifiedLanguage(",
            0x8e64_ea5b_ee05_2d16,
        ),
        (
            SCOPE_CONTRACT,
            "export const catalogScopeProductDomainContracts:",
            "\n};\n",
            0x7e5b_7aa5_899c_87a7,
        ),
        (
            SCOPE_CONTRACT,
            "export function extractCatalogScopeRecordAttributes(",
            "\n}\n",
            0xd289_bc8c_9630_bd46,
        ),
        (
            SCOPE_CONTRACT,
            "function optionalStringAttribute(",
            "",
            0x58a5_6f12_566c_2b54,
        ),
        (
            MAPPING,
            "function normalizeCoordinates(",
            "",
            0xff37_eb81_92d3_cc9b,
        ),
        (
            REFERENCES,
            "export function isLegalReferenceRecordTransition(",
            "\nexport const evolveReferenceRecord:",
            0xf8d8_b4ed_bb88_7daa,
        ),
        (
            BULK,
            "    resolveSelection: async (selection) => ({",
            "\n    execute,",
            0xdbd6_a529_6938_711e,
        ),
        (
            JOBS,
            "const CATALOG_AUTHORING_WORK_UNIT_KINDS:",
            "\n];",
            0x7f2a_9b0c_1c0a_b067,
        ),
        (
            JOBS,
            "    enqueue: async (input) => {",
            "\n    get: async (jobId, context) =>",
            0xdf01_1d8d_2da4_8b4f,
        ),
        (
            JOBS,
            "function selectedTotal(",
            "\nfunction requireSelection(",
            0xa29c_3d7f_1c44_dba7,
        ),
        (
            JOBS,
            "function progress(",
            "\nfunction catalogAuthoringProgressOptions(",
            0xed12_d3ff_6967_9879,
        ),
        (
            JOBS,
            "function uniqueStrings(",
            "\nfunction readJsonValue<",
            0x458f_ce11_3829_18fe,
        ),
        (
            JOB_STORE,
            "  async function appendEvent(",
            "\n    claimNext: async (input) =>",
            0xb6b5_5e5f_55f4_b618,
        ),
        (
            JOB_STORE,
            "export async function emitDurableJobWorkSignal(",
            "\n}\n",
            0x2c11_2d8a_9573_7616,
        ),
        (
            JOB_UNITS,
            "    enqueue: async (input) => {",
            "\n    claimNext: async (input) =>",
            0xb5a1_c543_6c5b_8e25,
        ),
        (
            API,
            "function catalogAuthoringStreamLimitKey(",
            "\n}\n",
            0x469f_b1a3_a259_fa2c,
        ),
        (
            JOBS,
            "    get: async (jobId, context) => {",
            "\n    pruneRetention: (input = {}) =>",
            0xbb9e_037c_3e18_f738,
        ),
        (
            JOBS,
            "export function toCatalogAuthoringBulkJob(",
            "\nasync function executeCatalogAuthoringBulkJob(",
            0xd3f4_75ae_996e_438f,
        ),
        (
            JOB_STORE,
            "    get: async (jobId) => {",
            "\n    listActiveSnapshot:",
            0x5cc4_c469_3318_c022,
        ),
        (
            JOB_STORE,
            "const DURABLE_JOB_COLUMNS = `",
            "\nconst ",
            0x2725_6ccd_7c57_1085,
        ),
        (
            JOB_STORE,
            "function mapJobRow<",
            "\nexport function ",
            0xc977_d484_0078_65f2,
        ),
        (
            JOB_STORE,
            "function readJson<",
            "\nfunction sqlIdentifier(",
            0x30f1_0e1d_f259_328c,
        ),
        (
            OBSERVATION_REVIEW_ROUTES,
            "export function sourceObservationListParamsFromRecord(",
            "  app.post(\"/:id/reject\"",
            0x435b_4bf5_69ae_0cc8,
        ),
        (
            CANDIDATE_ROUTES,
            "export function catalogMergeCandidateListParamsFromQuery(",
            "  app.post(\"/merge-candidates/generate\"",
            0x2370_b120_c4fd_06ef,
        ),
        (
            CANDIDATE_ROUTES,
            "function positiveIntegerQuery(",
            "function isRecord(",
            0x5391_aa81_ea11_1a33,
        ),
        (
            BULK_JOB_ROUTES,
            "  app.get(\"/merge-candidate-bulk-jobs/failed\"",
            "  app.get(\"/bulk-jobs/:jobId/events\"",
            0xdcae_8ee4_721a_2b2a,
        ),
        (
            SCOPE_PROMOTION_ROUTES,
            "  app.get(\"/scopes/:scopeRecordId/promotion\"",
            "\n  return app;",
            0x652e_0e82_1e6f_4d52,
        ),
        (
            SCOPE_PROMOTION,
            "const promotionKinds =",
            "\n/**",
            0x719e_50ce_1268_f8e6,
        ),
        (
            SCOPE_PROMOTION,
            "    [\n      input.scopeRecordId,",
            "",
            0x4bf4_1794_0dbb_da63,
        ),
        (
            BULK_JOB_ROUTES,
            "function mergeCandidateBulkJobListFilter(",
            "\n}\n",
            0x1f9f_263f_e675_413e,
        ),
        (
            OBSERVATION_ACCESS,
            "export const catalogIntegrationControlPlaneActionPolicies =",
            "",
            0x447a_4f92_33c6_83e5,
        ),
        (
            OBSERVATION_QUERIES,
            "const sourceObservationListColumns =",
            "\nexport type ",
            0xb802_7e31_6c1b_86d5,
        ),
        (
            OBSERVATION_QUERIES,
            "export async function listSourceObservations(",
            "// The columns an attention-queue",
            0xcd9f_2ee3_8aa7_0176,
        ),
        (
            OBSERVATION_QUERIES,
            "export async function getSourceObservationDetail(",
            "\nasync function countSourceObservations(",
            0x25d0_5fa8_5acc_c456,
        ),
        (
            OBSERVATION_QUERIES,
            "function buildCatalogMergeCandidateObservationScopeCondition(",
            "\n}\n",
            0x13b3_73a3_f9e4_0bda,
        ),
        (
            OBSERVATION_QUERIES,
            "function buildSourceObservationFilter(",
            "\n}\n",
            0x6515_658c_4af0_6750,
        ),
        (
            OBSERVATION_QUERIES,
            "function buildCatalogMergeCandidateFilter(",
            "\n}\n",
            0xee34_3992_ad72_2139,
        ),
        (
            EVIDENCE,
            "export function productContentsEvidenceConfigFor(",
            "",
            0x2a28_3109_e04d_9b83,
        ),
        (
            EVIDENCE_SHEET,
            "export function sourceObservationEvidenceDetailFor(",
            "export function promotionPreviewFor(",
            0x5f72_402c_6a31_987e,
        ),
        (
            EVIDENCE_SHEET,
            "function promotionDispositionFor(",
            "function reviewFiltersFor(",
            0x878e_4bc2_dbee_0bf8,
        ),
        (
            EVIDENCE_SHEET,
            "function normalizedFactSummariesFor(",
            "function rowActionsFor(",
            0x61a1_0e2b_f3bf_0088,
        ),
        (
            EVIDENCE_SHEET,
            "function auditTrailFor(",
            "",
            0xc5b9_4ffd_21d3_b268,
        ),
        (
            ALIAS_SOURCES,
            "export function redactCatalogIntegrationProviderData(",
            "\n}\n",
            0x4d5a_c29d_73a4_6d6e,
        ),
        (
            ALIAS_SOURCES,
            "function redactValue(",
            "function stripProviderControlledCommerceFields(",
            0xad46_413a_68ab_8be6,
        ),
        (
            OBSERVATION_JOBS,
            "  async function readPromotionOutcome(",
            "    enqueueBulkReviewJob,",
            0xb93a_a13f_7b66_e336,
        ),
        (
            OBSERVATION_JOBS,
            "    listActiveBulkReviewJobs: async ({ context }) =>",
            "    processNextBulkReviewJob,",
            0xc123_c00a_bdd9_0653,
        ),
        (
            CANDIDATE_JOBS,
            "  async function getCatalogMergeCandidateBulkJob(",
            "  const services: CatalogMergeCandidateBulkJobServices",
            0x7576_34d0_147f_d3a0,
        ),
        (
            CANDIDATE_JOBS,
            "export function toCatalogMergeCandidateBulkJob(",
            "\n/**",
            0xb0eb_346d_bbf0_0ad4,
        ),
        (
            JOB_SHAPES,
            "export function toSourceObservationBulkJob(",
            "\nexport function ",
            0xe02c_cdbc_baa8_0c59,
        ),
        (
            JOB_SHAPES,
            "export function promotionOutcomeFromLastEvent(",
            "\nexport function jobMatchesContext(",
            0x33c1_1e5f_81ca_d8b6,
        ),
        (
            JOB_SHAPES,
            "export function jobMatchesContext(",
            "\n}\n",
            0x93c8_af01_9819_afbb,
        ),
        (
            JOB_SHAPES,
            "export function normalizeBulkJobScope(",
            "\n}\n",
            0x0528_61e4_4ae0_e08c,
        ),
        (
            JOB_MODES,
            "export function normalizeReapplyProfileMode(",
            "\n}\n",
            0xbe80_0538_8236_43f7,
        ),
        (
            CANDIDATE_JOBS,
            "function encodeCompletedJobCursor(",
            "",
            0xed86_abdc_acb5_9b42,
        ),
        (
            OBSERVATIONS,
            "    case \"RejectSourceObservation\":",
            "    case \"DeferSourceObservation\":",
            0x5ee7_6c05_14ce_b599,
        ),
        (
            REVIEW_RUNTIME,
            "    rejectObservation: async (",
            "\n    },\n",
            0xfbab_1b28_0d28_6531,
        ),
        (
            ATTENTION_ROUTES,
            "type AttentionCommandIntent = ",
            "export function catalogAttentionQueueRoutes(",
            0xdf45_3d71_01cc_c9ea,
        ),
        (
            ATTENTION_ROUTES,
            "  app.post(\"/commands\"",
            "",
            0xbc61_6649_baed_69ec,
        ),
        (
            BATCH_ROUTES,
            "  app.get(\"/:batchId\", async (c) => {",
            "\n  return app;\n",
            0x8110_c83d_6f09_3c53,
        ),
        (
            BATCH_RUNTIME,
            "  async function cancel(input: {",
            "\n  return {\n",
            0x61f1_83cc_fac7_a609,
        ),
        (
            BATCH_IMPORTS,
            "const activePaidImportsSql = ",
            "/** Whether a paid import belongs",
            0x27b7_3bbd_c916_8e03,
        ),
        (
            BATCH_TURNS,
            "  async function refuseOverlap(",
            "  const owner = ",
            0x176d_c811_e808_88a9,
        ),
        (
            BATCH_TURNS,
            "    cancelBatch: (",
            "    reserveBatch: (",
            0x6b8a_abd0_97f0_67af,
        ),
        (
            BATCHES,
            "  async function create(input: {",
            "  async function get(batchId: string",
            0x3a67_c5cd_01dc_925b,
        ),
        (
            BATCHES,
            "  async function findCompletedByFingerprint(",
            "  async function listUnits(",
            0x47cd_c5ac_df58_b085,
        ),
        (
            BATCHES,
            "  async function get(batchId: string",
            "  async function findCompletedByFingerprint(",
            0xa8a1_7e83_46fe_c5d1,
        ),
        (
            BATCHES,
            "  async function listUnits(",
            "  async function requireBatch(",
            0x407e_9ff4_3b0b_c352,
        ),
        (
            BATCHES,
            "  async function cancel(batchId: string",
            "  async function markBatchRunning(",
            0xc1a4_a9d1_55ca_b971,
        ),
        (
            BATCHES,
            "function unitSnapshot(row: UnitRow)",
            "",
            0xbc85_9eba_787f_bb17,
        ),
        (
            BATCH_CREDITS,
            "const costUnknown =",
            "",
            0x079b_5552_1353_ccd5,
        ),
        (
            BATCH_ROUTES,
            "  app.post(\"/resolve-held-sets\"",
            "  app.post(\"/preview\"",
            0x1fb3_e5c1_15bb_2a74,
        ),
        (
            HELD_FILE,
            "export const heldSetExportContract = ",
            "",
            0xd928_f4cf_5417_e42c,
        ),
        (
            HELD_UPLOAD,
            "async function readHeldSetMultipart(",
            "",
            0x1bc9_0bab_3b0c_0214,
        ),
        (
            HELD_SETS,
            "export async function resolveHeldSetExport(",
            "",
            0x5064_526c_433d_f570,
        ),
        (
            TCGPLAYER,
            "export const TCGPLAYER_POKEMON_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = ",
            "export const TCGPLAYER_ONE_PIECE_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY = ",
            0x3d6a_da0d_cf59_3b2d,
        ),
        (
            TCGPLAYER,
            "export const tcgplayerSingleCardUnitConstraints: ",
            "export function constraintsForTcgplayerUnit(",
            0x5b63_8ded_2ea1_809f,
        ),
        (
            ATTENTION,
            "export const decideCatalogAttentionDismissal: ",
            "",
            0xd692_244a_9385_1bca,
        ),
        (
            ATTENTION_ITEMS,
            "export const CATALOG_ATTENTION_ITEM_KINDS = ",
            "// A record with one entry",
            0x35a4_2111_7fa0_b0ed,
        ),
        (
            OBSERVATION_REVIEW_ROUTES,
            "  app.post(\"/:id/reject\"",
            "",
            0x3b60_a094_6d21_69ba,
        ),
        (
            MERGING,
            "    case \"CreateCatalogMergeCandidate\": {",
            "    case \"RefreshCatalogMergeCandidate\": {",
            0x5d14_0e81_11d3_e438,
        ),
        (
            MERGING,
            "    case \"PromoteCatalogMergeCandidate\": {",
            "    case \"PlanCatalogMergeCandidatePromotion\": {",
            0xf0da_fa1e_08a4_43f7,
        ),
        (
            MERGING,
            "export const evolveCatalogMergeCandidate:",
            "\nfunction requireApprovedForApplication(",
            0x9b96_5365_b297_dd4d,
        ),
        (
            MERGING,
            "function requireRefreshable(",
            "\nexport function snapshotWithConflictResolutions(",
            0xc049_0655_d7f1_ff36,
        ),
        (
            MERGING,
            "function normalizeReviewSnapshot(",
            "",
            0x4c49_63d0_3d4c_4234,
        ),
        (
            MERGE_RUNTIME,
            "  async function dispatchCatalogMergeCandidateCommand(",
            "  async function applyCatalogMergeCandidateReviewAtVersion(",
            0x9fac_c776_2a24_ce13,
        ),
        (
            MERGE_RUNTIME,
            "    promoteCatalogMergeCandidate: async (",
            "\n  };\n",
            0x36da_b976_0435_8f6d,
        ),
        (
            MERGE_RUNTIME,
            "function actionResult(",
            "const MATCHER_IDENTITY_FINGERPRINT =",
            0xf2b9_2501_6216_7292,
        ),
        (
            MERGE_RUNTIME,
            "function uniqueTrimmedIds(",
            "",
            0x4ddd_b04f_d1ec_e0d1,
        ),
        (
            SPLITTING,
            "export function planCatalogMergeCandidateSplit(",
            "\nfunction previewSplitCommand(",
            0x5c29_526d_d7be_ca02,
        ),
        (
            SPLITTING,
            "function splitSnapshotForMembers(",
            "\nfunction actionableBlockers(",
            0x1147_3a37_8693_702d,
        ),
        (
            SPLITTING,
            "function safeIdentifier(",
            "\n}\n",
            0xf80b_c6b2_a9d8_a25c,
        ),
        (
            CANDIDATE_ROUTES,
            "  app.post(\"/admin/merge-candidates/:candidateId/promote\"",
            "\n  return app;",
            0xe95a_8a75_a5d2_05b4,
        ),
        (
            CANDIDATE_ROUTES,
            "function isRecord(",
            "",
            0xf931_db2a_7007_a6c2,
        ),
        (
            BULK_JOB_ROUTES,
            "  app.post(\"/bulk-defer/jobs\"",
            "  app.post(\"/bulk-promote/jobs\"",
            0xf416_57b7_42b2_db96,
        ),
        (
            BULK_JOB_ROUTES,
            "  app.post(\"/bulk-reject\"",
            "  app.get(\"/merge-candidate-bulk-jobs/failed\"",
            0x0841_e400_edb2_8031,
        ),
        (
            BULK_JOB_ROUTES,
            "function hasExplicitBulkReviewScope(",
            "\n}\n",
            0x2c8e_8fda_5472_d438,
        ),
        (
            OBSERVATION_BODIES,
            "export function parsePromotionScope(",
            "\n}\n",
            0xa269_6d44_55a8_cb4b,
        ),
        (
            OBSERVATION_BODIES,
            "export async function readJsonObject(",
            "\nfunction stringArrayField(",
            0x764c_0d56_16d5_6c2f,
        ),
        (
            OBSERVATION_BODIES,
            "export function parseObservationIds(",
            "\n}\n",
            0xc2f0_b719_866b_4396,
        ),
        (
            OBSERVATION_JOBS,
            "  async function enqueueBulkReviewJobIn(",
            "  async function snapshotSelectedReapplyProfiles(",
            0x5f3e_0d81_9c6c_e12c,
        ),
        (
            OBSERVATION_JOBS,
            "  async function listSourceObservationIdsForBulkAction(",
            "  async function bulkReviewParentUpdateAfterWorkUnit(",
            0x198f_5f52_e29d_17d5,
        ),
        (
            SET_IMPORTS,
            "import type { PgQueryable } from",
            "",
            0x5889_50eb_b6e2_9964,
        ),
        (
            CANDIDATE_JOBS,
            "const enumeratedStatuses:",
            "export class CatalogMergeCandidateBulkJobCursorError",
            0xae9e_d39a_9ce8_0254,
        ),
        (
            CANDIDATE_JOBS,
            "  async function enqueueCatalogMergeCandidateBulkJob(",
            "  async function processNextCatalogMergeCandidateBulkJob(",
            0x3947_a7b4_5df3_a4e4,
        ),
        (
            CANDIDATE_JOBS,
            "  async function cancelCatalogMergeCandidateBulkJob(",
            "  async function reviewCandidate(",
            0x021b_e482_4e12_da45,
        ),
        (
            CANDIDATE_JOBS,
            "  async function parentUpdateFromWorkUnits(",
            "  async function getCatalogMergeCandidateBulkJob(",
            0xa941_88d3_5372_349d,
        ),
        (
            JOB_SHAPES,
            "export function isExplicitBulkJobScope(",
            "\n}\n",
            0x0ceb_6244_b7bc_5525,
        ),
        (
            OBSERVATION_QUERIES,
            "export async function listCatalogMergeCandidateIdsForScope(",
            "\n}\n",
            0xf06d_b4b9_9161_7fc1,
        ),
        (
            OBSERVATION_QUERIES,
            "export async function listSourceObservationIdsForPromotion(",
            "\n}\n",
            0x5bc5_cdd6_4bfe_0095,
        ),
        (
            OBSERVATION_QUERIES,
            "function reviewableStatusesForScope(",
            "\n}\n",
            0x2283_3dca_4301_9f43,
        ),
        (
            OBSERVATION_RUNTIME,
            "  const bulkReviewJobStore = createPostgresDurableJobStore<",
            "\n  );\n",
            0xd7e1_ef50_c627_5af3,
        ),
        (
            OBSERVATION_RUNTIME,
            "  const mergeCandidateBulkWorkUnitStore = createPostgresDurableJobWorkUnitStore<",
            "\n  );\n",
            0x553e_912f_a749_5e3e,
        ),
        (
            JOB_STORE,
            "    cancel: async (input) => {",
            "\n    waitForEvents:",
            0x6581_8115_5f33_ddf9,
        ),
        (
            PROFILE_ROUTES,
            "  app.get(\"/provider-profiles\", ",
            "\n  });\n",
            0x2bb1_608c_1c9d_47c7,
        ),
        (
            PROFILE_BLOCKING,
            "    [\n      input.providerKey",
            "",
            0x995d_3998_254b_1aa6,
        ),
        (
            PROFILE_REVIEW,
            "function assertNoActiveProfileLifecycleBlockingJobs(",
            "\n}\n",
            0xf61a_9491_dbcb_2b09,
        ),
        (
            PROFILE_ROUTES,
            "  app.onError(",
            "\n  });\n",
            0xde71_1c3e_3191_9d1c,
        ),
        (
            PROFILE_ROUTES,
            "  app.post(\"/provider-profiles/:providerKey/:profileVersion/clone\", ",
            "\n  });\n",
            0x271a_3319_6472_ff91,
        ),
        (
            PROFILE_ROUTES,
            "  app.post(\"/provider-profiles/:providerKey/:profileVersion/rollback\", ",
            "\n  });\n",
            0x1eb1_a9aa_6234_b8c5,
        ),
        (
            PROFILE_ROUTES,
            "  app.post(\"/provider-profiles/:providerKey/:profileVersion/retire\", ",
            "\n  });\n",
            0x6b6a_1f38_fd21_5cd4,
        ),
        (
            PROFILE_ROUTES,
            "  app.post(\"/provider-profiles/:providerKey/:profileVersion/deprecate\", ",
            "\n  });\n",
            0x5efd_64e0_4ca1_9942,
        ),
        (
            PROFILE_ROUTES,
            "async function requireLifecycleConfirmation(",
            "\n}\n",
            0x4541_6459_23bd_d703,
        ),
        (
            PROFILE_ROUTES,
            "function profileVersionSelectorFromRequest(",
            "// The section fingerprint travels",
            0x9551_0aeb_61f4_e56f,
        ),
        (
            OBSERVATION_BODIES,
            "export function authoringAuditFromContext(",
            "\n}\n",
            0xaced_811b_cc78_0e2e,
        ),
        (
            PROFILE_REVIEW,
            "export class CatalogProviderProfileVersionNotFoundError ",
            "export class CatalogProviderProfileActivationValidationError ",
            0x8b0b_04d7_9c56_070d,
        ),
        (
            PROFILE_REVIEW,
            "export class CatalogProviderProfileLifecycleConsistencyError ",
            "\n}\n",
            0x4815_179b_3059_f1c2,
        ),
        (
            PROFILE_REVIEW,
            "export async function listCatalogProviderProfileVersionReviews(",
            "\n}\n",
            0x6ee5_463f_1673_79c8,
        ),
        (
            PROFILE_REVIEW,
            "export async function deprecateCatalogProviderProfileVersionForReview(",
            "\n}\n",
            0x55e5_b5b2_85f9_436a,
        ),
        (
            PROFILE_REVIEW,
            "export async function cloneCatalogProviderProfileVersionForReview(",
            "\n}\n",
            0x7e1a_6605_0cf8_a9d3,
        ),
        (
            PROFILE_REVIEW,
            "export async function rollbackCatalogProviderProfileVersionForReview(",
            "\n}\n",
            0x5e4e_6b10_5410_9e4c,
        ),
        (
            PROFILE_REVIEW,
            "export async function retireCatalogProviderProfileVersionForReview(",
            "\n}\n",
            0x307c_c772_6f13_c7df,
        ),
        (
            PROFILE_REVIEW,
            "function toProfileVersionReview(",
            "function blockedDryRun(",
            0x413d_72dd_d0bd_fa7c,
        ),
        (
            PROFILE_STORE,
            "function isAdminAuthoredProfileVersion(",
            "async function upsertProfileVersion(",
            0x838a_6f33_8e6d_9f6c,
        ),
        (
            PROFILE_STORE,
            "async function assertSeededActiveProfileVersions(",
            "// Several profiles of one provider",
            0x2564_46f9_4a72_c3e9,
        ),
        (
            PROFILE_STORE,
            "async function getActiveProfileVersion(",
            "export async function lockActive",
            0x4029_65d1_ea7a_017f,
        ),
        (
            PROFILE_RULES,
            "export function selectActiveCatalogProviderProfileVersion(",
            "\n}\n",
            0x6fe0_ae2e_4ef5_25e1,
        ),
        (
            PROFILE_STORE,
            "async function upsertProfileVersion(",
            "async function assertSeededActiveProfileVersions(",
            0xbce4_9e1e_45ce_96a2,
        ),
        (
            PROFILE_STORE,
            "async function listProfileVersions(",
            "async function getActiveProfileVersion(",
            0x6981_dc8c_5ea5_416b,
        ),
        (
            PROFILE_STORE,
            "async function activateProfileVersion(",
            "class CatalogProviderProfileVersionWriteConflictError ",
            0xd776_b293_07ba_8605,
        ),
        (
            PROFILE_RULES,
            "export function getCatalogProviderIntegrationProfileVersion(",
            "\n}\n",
            0x8543_bcf0_cf51_dbcf,
        ),
        (
            PROFILE_RULES,
            "export function validateCatalogProviderIntegrationProfileVersion(",
            "export function rollbackCatalogProviderIntegrationProfileVersion(",
            0x4a4b_efa7_2450_2bd2,
        ),
        (
            PROFILE_RULES,
            "export function catalogProviderProfileVersionIngestionUnitKey(",
            "export function selectActiveCatalogProviderProfileVersion(",
            0x98c5_3eec_d411_da2e,
        ),
        (
            PROFILE_RULES,
            "export class CatalogProviderProfileVersionAmbiguousError ",
            "function inferCatalogProviderIngestionUnitKey(",
            0xb7a8_e084_a4b0_7340,
        ),
        (
            PROFILE_CONTRACT,
            "export const catalogProviderRequiredFixtureFlows = ",
            "] as const",
            0x48c5_7be3_658f_8a73,
        ),
        (
            PROFILE_CONTRACT,
            "export function validateCatalogProviderExecutableMappingContract(",
            "",
            0x9f00_126c_bacd_bf1f,
        ),
        (
            PROFILE_SECTIONS,
            "export function assembleCatalogProviderIngestionUnitProfileSections(",
            "export function catalogProviderProfileActivationReadinessInput(",
            0x8963_bb45_54a7_ebe9,
        ),
        (
            PROFILE_SECTIONS,
            "function inferCatalogProviderIngestionUnitProfileIdentity(",
            "function hasMigrationEvidence(",
            0x31d3_06e2_f2ac_4c41,
        ),
        (
            PROFILE_FORMS,
            "export const catalogProviderProfileEditableSectionKeys = ",
            "] as const",
            0xc9e4_83b1_6852_85d4,
        ),
        (
            PROFILE_FORMS,
            "export const catalogProviderProfileSectionRegistry = ",
            "export const catalogProviderProfileEditableSectionDefinitions ",
            0xacf8_ee8c_c44d_19f4,
        ),
        (
            PROFILE_REVISIONS,
            "export function catalogProviderProfileEditableSectionFingerprint(",
            "export function assertCatalogProviderProfileEditableSectionFingerprint(",
            0x7568_3197_b785_1dea,
        ),
        (
            PROFILE_ROUTES,
            "  app.patch(\"/provider-profiles/:providerKey/:profileVersion/sections/:section\", ",
            "\n  });\n",
            0xaabc_1a9b_86fe_2e9f,
        ),
        (
            PROFILE_ROUTES,
            "function sectionFingerprintFromIfMatch(",
            "\n}\n",
            0xbe66_e02c_0062_3703,
        ),
        (
            PROFILE_EDIT,
            "const defaultPromotionPlanKind = ",
            "",
            0xf604_92bc_f2fa_fd8d,
        ),
        (
            PROFILE_REVIEW,
            "function patchedProfileVersion(",
            "export async function rollbackCatalogProviderProfileVersionForReview(",
            0xbc4e_26aa_9d1d_a306,
        ),
        (
            PROFILE_REVIEW,
            "function isSourceObservationContract(",
            "function promotionCommandNames(",
            0xe1f1_f845_5632_563f,
        ),
        (
            PROFILE_FORMS,
            "export function getCatalogProviderProfileSectionDefinition(",
            "",
            0x32f5_9598_985b_35f2,
        ),
        (
            PROFILE_REVISIONS,
            "export function assertCatalogProviderProfileEditableSectionFingerprint(",
            "",
            0xc6eb_61f0_6db9_9a55,
        ),
        (NORMALIZER, "function hashJson(", "", 0x7e3e_399a_3916_99ac),
        (
            OBSERVATIONS,
            "export const catalogNaturalKeyNormalizationContract = ",
            "} as const",
            0x0916_c579_a192_c9da,
        ),
        (
            PROFILE_TABLES,
            "export function projectCatalogProviderProfileVersionSections(",
            "export async function listCatalogProviderProfileVersionSectionProjections(",
            0xf0f3_1e91_c739_1555,
        ),
        (
            PROFILE_TABLES,
            "export function catalogProviderProfileSectionFingerprint(",
            "function sectionProjectionFromRows(",
            0x056f_9f8a_6038_6467,
        ),
        (
            PROFILE_TABLES,
            "function lastEditedMetadata(",
            "function parseJsonField<",
            0xd6a8_dc76_5d7e_2f74,
        ),
        (
            PROFILE_FIXTURES,
            "function evaluateFixtureContract(",
            "\n}\n",
            0xe98f_87d2_2bff_6168,
        ),
        (
            UNITS,
            "const integrationUnitSegmentPattern = ",
            "\n",
            0x95ad_402e_2fc1_635c,
        ),
        (
            UNITS,
            "export function parseCatalogIntegrationUnitKey(",
            "",
            0x7069_68ec_00e3_a7a8,
        ),
        (
            ALIAS_SOURCES,
            "export const catalogAliasSourceGovernancePolicies = ",
            "] as const",
            0x4f01_077d_c8b8_18c1,
        ),
        (
            ALIAS_SOURCES,
            "export function decideCatalogAliasAcceptance(",
            "\n}\n",
            0x94d6_beb8_0cd2_5fb0,
        ),
        (
            ALIAS_SOURCES,
            "export function isRejectedNonEnglishLanguageCode(",
            "\n}\n",
            0x1326_caca_6925_9ab8,
        ),
        (
            JOB_SHAPES,
            "export function normalizeIntegrationJobScope(",
            "\n}\n",
            0x5313_8a31_5c3b_df2f,
        ),
        (
            JOB_SHAPES,
            "export function stableJsonStringify(",
            "\n}\n",
            0xbd4a_55f0_1cc4_9ec7,
        ),
        (
            JOB_SHAPES,
            "export function jobMatchesContext(",
            "\n}\n",
            0x93c8_af01_9819_afbb,
        ),
        (
            IMPORT_JOBS,
            "  const visibleJobKinds = ",
            "\n  const",
            0xf33d_bbdf_3086_c08e,
        ),
        (
            IMPORT_JOBS,
            "    listActiveIntegrationJobSnapshot: async ",
            "\n    listRecentIntegrationJobs:",
            0x3106_3be3_b58a_8afa,
        ),
        (
            EXTENSION_JOBS,
            "export const setNameRequestJobKind = ",
            "\n\n",
            0x641f_e83e_0eb2_637f,
        ),
        (
            JOB_STORE,
            "    listActiveSnapshot: async (input = {}) => {",
            "\n    listRecent:",
            0xc5b3_009a_bbbe_74cf,
        ),
        (
            IMPORT_ROUTES,
            "  app.get(\"/catalog-sync-scope/runs/:syncRunId\"",
            "\n  return app;",
            0x349b_8a62_d2d7_f607,
        ),
        (
            IMPORT_ROUTES,
            "function integrationJobLifecycleCommandErrorResponse(",
            "",
            0x3c6c_6272_6c9a_57ee,
        ),
        (
            BULK_JOB_ROUTES,
            "  app.get(\"/bulk-jobs/:jobId/events\"",
            "\n  return app;",
            0x0d2e_635a_bd4a_c054,
        ),
        (
            JOB_STREAMS,
            "export function streamBulkJobEvents(",
            "",
            0x3a57_cfa7_ac31_8dd4,
        ),
        (
            IMPORT_JOBS,
            "function assertProviderTransportNotRetired(",
            "\n}\n",
            0x6248_23d9_7728_b008,
        ),
        (
            IMPORT_JOBS,
            "  async function retryIntegrationJob(",
            "\n  // Every turn is a claim",
            0xd59a_3961_4143_c7d1,
        ),
        (
            IMPORT_JOBS,
            "    getIntegrationJob: async ",
            "    listActiveIntegrationJobSnapshot: async ",
            0xcfe0_a506_410a_9e02,
        ),
        (
            JOB_SHAPES,
            "export function toSourceObservationIntegrationJob(",
            "export function toCatalogSyncRunFanoutEventSnapshot(",
            0x5432_abce_f64f_d11d,
        ),
        (
            JOB_SHAPES,
            "export function catalogSyncRunChildStatus(",
            "\n}\n",
            0x1bbf_7103_a60e_f0f2,
        ),
        (
            JOB_SHAPES,
            "export function compactStringRecord(",
            "export function recordFromUnknownStringRecord(",
            0xb8d1_e9a1_658f_4eba,
        ),
        (
            JOB_SHAPES,
            "export function childExecutionScopesMatch(",
            "export function toClaimedSourceObservationIntegrationJob(",
            0x359a_cd0f_eaaf_2ab2,
        ),
        (
            JOB_SHAPES,
            "export function summarizeIntegrationJobOutcomes(",
            "\n}\n",
            0xe77b_567a_ea15_d30a,
        ),
        (
            SYNC_RUNS,
            "  async function recordCatalogScopeSyncStateForChildJob(",
            "  async function getCatalogScopeSyncState(",
            0x030a_12ab_9df5_daa8,
        ),
        (
            SYNC_RUNS,
            "  async function getCatalogSyncRun(",
            "  async function findReusableCatalogSyncRun(",
            0xc04a_99c7_bdd6_5779,
        ),
        (
            SYNC_RUNS,
            "  async function toCatalogSyncRun(",
            "\n  const services: ",
            0x6b2f_5fcc_0cf5_160d,
        ),
        (
            SCOPE_STATES,
            "export function deriveCatalogScopeSyncUnitState(",
            "\n}\n",
            0x7b33_9be3_279c_1068,
        ),
        (
            SCOPE_STATES,
            "export function computeCatalogSyncScopeKey(",
            "",
            0xf804_cab4_4c5e_7bb7,
        ),
        (
            SCOPE_STATE_ROWS,
            "export async function upsertCatalogScopeSyncUnitState(",
            "export async function failCatalogScopeSyncUnitsLinkedToJob(",
            0xf32a_b981_da3b_88a0,
        ),
        (
            JOB_STORE,
            "    requeue: async (input) => {",
            "    waitForEvents: async (input) => {",
            0x417c_2bb4_1d60_0c7a,
        ),
        (
            EXTENSION_JOBS,
            "  const lockExecution = ",
            "  async function assertLiveGrant(",
            0xeb01_ba57_7d81_c0e1,
        ),
        (
            EXTENSION_JOBS,
            "    cancel: (jobId: string) =>",
            "\n  };\n}\n",
            0xb3ea_74ce_4d03_de21,
        ),
        (
            EXTENSION_ANSWERS,
            "export async function discardSealedRequestPayloads(",
            "\n}\n",
            0x36d5_8da5_924f_8e50,
        ),
        (
            MEASURES,
            "export const productPhysicalFlags = ",
            "",
            0x521a_1545_f54b_3673,
        ),
        (
            MEASURE_ROUTES,
            "export function productMeasureProfileRoutes(",
            "",
            0x09a9_5a17_8cee_fd95,
        ),
        (MEASURE_BODIES, "const id = ", "", 0x6d5f_11f6_549c_7437),
        (
            MEASURE_COMMANDS,
            "const streamPrefix = ",
            "\n    seedProfiles: (profiles, context) =>",
            0x6df3_3dd9_fdce_08ce,
        ),
        (
            MEASURE_COMMANDS,
            "    seedProfiles: (profiles, context) =>",
            "\nfunction profileCommands(",
            0x9e2a_16d0_4a05_32ea,
        ),
        (
            MEASURE_COMMANDS,
            "function profileCommands(",
            "",
            0xfe2d_b230_744d_1a9e,
        ),
        (
            MEASURE_IMPACT,
            "/** What a change to one profile does",
            "",
            0x2aa4_a793_6b30_78dc,
        ),
        (
            MEASURE_ROWS,
            "export const activeByFieldStatus = ",
            "",
            0x49d4_665c_dfbe_f8b0,
        ),
        (
            MEASURE_QUERIES,
            "export const optionApplicabilitySql = ",
            "\nexport async function listResolved",
            0xb289_e5ec_5b21_7986,
        ),
        (
            MEASURE_QUERIES,
            "export function fieldValuesFromUnknown(",
            "",
            0xaba7_c995_4580_1bf1,
        ),
        (
            MEASURE_MATCHES,
            "function enumerateProducts(",
            "",
            0xc4eb_9ea1_0857_e0da,
        ),
        (
            IMPORT_ROUTES,
            "  app.post(\"/catalog-sync-scope/state\"",
            "  app.post(\"/catalog-sync-scope/runs\"",
            0x8d58_808d_04ae_5465,
        ),
        (
            JOB_STREAMS,
            "export function parseCatalogSyncScope(",
            "\n}\n",
            0xbe43_ba9d_c3c2_8002,
        ),
        (
            JOB_STREAMS,
            "function parseCatalogSyncScopeReferenceKind(value",
            "\n}\n",
            0x0683_2cc3_fe23_8b47,
        ),
        (
            SCOPE_PLANS,
            "export function normalizeCatalogSyncScope(",
            "\n}\n",
            0x6134_b75a_c925_e1cc,
        ),
        (
            JOB_SHAPES,
            "export function catalogScopeSyncStateDescriptor(",
            "\n}\n",
            0xd1cf_3584_35b1_433e,
        ),
        (
            SYNC_RUNS,
            "  async function getCatalogScopeSyncState(",
            "  async function getCatalogSyncRun(",
            0xddfb_606c_da89_5b41,
        ),
        (
            SCOPE_STATE_ROWS,
            "export async function listCatalogScopeSyncState(",
            "\n}\n",
            0xbda2_d75e_e5d5_8c5a,
        ),
        (
            PROFILE_ROUTES,
            "  app.get(\"/provider-profiles/:providerKey/:profileVersion/lifecycle-impact\"",
            "  app.post(\"/provider-profiles/:providerKey/:profileVersion/activate\"",
            0xdbe5_b759_96ac_fa5b,
        ),
        (
            PROFILE_ROUTES,
            "function parseLifecycleImpactOperation(value",
            "\n}\n",
            0xce19_3f28_f724_f93d,
        ),
        (
            PROMOTION_ROUTES,
            "  app.post(\"/reapply/preview\"",
            "\n  return app;\n",
            0x808d_a8cc_d6f9_59cc,
        ),
        (
            PREVIEWS,
            "  async function previewReplayReapplyImpact(",
            "  const services: ",
            0xb162_8902_b170_2954,
        ),
        (
            IMPACTS,
            "export function toCatalogAdminProfileVersionPointer(",
            "",
            0x9875_be25_3a5c_9094,
        ),
        (
            OBSERVATION_QUERIES,
            "export async function previewSourceObservationReapplyScope(",
            "export async function listSourceObservationIdsForReapply(",
            0xa4f1_e505_1326_73c2,
        ),
        (
            OBSERVATION_QUERIES,
            "async function countSourceObservations(",
            "\n}\n",
            0xc58d_a0e9_a077_0152,
        ),
        (
            OBSERVATION_QUERIES,
            "async function listImpactedCatalogItemIds(",
            "function buildCatalogMergeCandidateObservationScopeCondition(",
            0x49ee_cc60_cde0_5404,
        ),
        (
            OBSERVATION_QUERIES,
            "function reapplyStatusesForScope(scope: SourceObservationFilterScope): ",
            "\n}\n",
            0xbbe5_893d_8fb8_efd0,
        ),
        (
            ATTENTION_ROUTES,
            "  app.get(\"/\"",
            "  app.post(\"/commands\"",
            0x2e99_6b7b_8b86_ed05,
        ),
        (
            ATTENTION_ITEMS,
            "export const CATALOG_ATTENTION_SEVERITY_RANK: ",
            "export type CatalogAttentionResolutionMode = ",
            0x6286_ddd5_9a18_88e0,
        ),
        (
            ATTENTION_ITEMS,
            "export function sortCatalogAttentionItems(",
            "",
            0xab93_9711_1017_e1f1,
        ),
        (
            QUEUE,
            "  async function readObservedControlPlane(",
            "",
            0x763b_8706_f0da_42bb,
        ),
        (
            QUEUE_CONTRACT,
            "export function parseCatalogAttentionQueueWindow(",
            "",
            0xaaf4_40b5_df41_5f7d,
        ),
        (
            QUEUE_ITEMS,
            "function drawerResolution(",
            "",
            0x4bd1_1ac8_2ff5_230d,
        ),
        (
            QUEUE_DRAFTS,
            "export async function readCatalogMissingFieldAttentionRows(",
            "",
            0xbbb4_8ac6_82ea_aee1,
        ),
        (
            QUEUE_ASIDE,
            "function activeDismissalSql(",
            "export async function listAttentionDismissals(",
            0xcd4c_3dd0_f215_f317,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter_map(|(source, from, to, pin)| {
            let hash = hash(&part(source, from, to));
            (hash != *pin).then(|| format!("{hash:#018x} {from}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

/// What an agent is told, in the words it is told now.
#[test]
fn an_agent_is_refused_in_the_same_words() {
    for (source, words) in [
        (ITEM_AGENTS, agents::NO_ITEM),
        (BLUEPRINT_AGENTS, blueprints::NOT_FOUND),
        (BLUEPRINT_AGENTS, agents::NO_JOB),
        (CATEGORY_AGENTS, categories::NOT_FOUND),
        (MAPPING_AGENTS, agents::NO_SCOPE),
        (SCOPE_AGENTS, agents::NO_SCOPE),
        (BATCH_AGENTS, agents::NO_BATCH),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
}

/// What an operator writes of a record goes through the check of a set's key, which `keys.rs` is.
#[test]
fn an_operator_gives_a_set_a_key_that_is_free() {
    let mounted = "referenceDataRoutes(withOperatorReferenceRecords(services.referenceData), ";
    assert!(API.contains(mounted));
}

/// Where the uses of a draft are looked for is the same on both sides, besides how it is laid out.
#[test]
fn the_uses_of_a_draft_are_looked_for_where_the_typescript_does() {
    let source = DRAFTS.split_whitespace().collect::<Vec<_>>().join(" ");
    for (kind, sql) in [
        ("category", uses::CATEGORY),
        ("blueprint", uses::BLUEPRINT),
        ("item", uses::ITEM),
    ] {
        assert!(source.contains(&format!("{kind}: `{sql}`")), "{kind}");
    }
}

/// Two queries whose parts the TypeScript puts together, besides how they are laid out.
#[test]
fn the_names_and_the_cards_of_a_set_are_read_as_the_typescript_reads_them() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let quoted = |source: &str, from: &str, quote: &str| {
        let from = format!("{from}{quote}");
        let text = part(source, &from, quote);
        text[from.len()..].to_owned()
    };
    let status = quoted(ALIAS_QUERIES, "const candidateReviewStatus = ", "\"");
    let tables = quoted(ALIAS_QUERIES, "const candidateReviewFrom = ", "`");
    let source = quoted(ALIAS_QUERIES, "const candidateReviewSource = ", "`")
        .replace("${candidateReviewStatus}", &status)
        .replace("${candidateReviewFrom}", &tables);
    assert_eq!(flat(&source), aliases::CANDIDATES);
    let superseded = part(
        OBSERVATION_QUERIES,
        "export function supersededCatalogMergeCandidateSql(",
        "\n}\n",
    );
    let superseded = quoted(&superseded, "return ", "`").replace("${alias}", "c");
    let counts = quoted(
        CARD_COUNTS,
        "await db.query<CatalogScopeCandidateCounts>(\n    ",
        "`",
    );
    let counts = counts.replace("${supersededCatalogMergeCandidateSql(\"c\")}", &superseded);
    assert_eq!(flat(&counts), scopes::CARDS);
}

/// The statements of the attention queue, whose parts the TypeScript puts together, besides how they are
/// laid out and that the times they are given are said to be times.
#[test]
fn what_waits_for_an_operator_is_read_as_the_typescript_reads_it() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let quoted = |source: &str, from: &str| {
        let text = part(source, from, "`");
        text[from.len()..].to_owned()
    };
    let aside = |of: &str| {
        let text = quoted(QUEUE_ASIDE, "nowSql: string): string {\n  return `(");
        flat(&format!("({text}"))
            .replace("${alias}", of)
            .replace("${nowSql}", "$1::timestamptz")
    };
    let parked = |text: &str| {
        let whole = quoted(QUEUE_ASIDE, "return `EXISTS (");
        let whole = format!("EXISTS ({whole}").replace(
            "${activeDismissalSql(\"parked\", nowSql)}",
            &aside("parked"),
        );
        let (before, rest) = text
            .split_once("${catalogAttentionItemParkedSql(\"")
            .unwrap();
        let (key, after) = rest.split_once("\", \"$1\")}").unwrap();
        format!("{before}{}{after}", whole.replace("${itemKeySql}", key))
    };
    let timed = |text: &str| {
        let mut text = text.to_owned();
        while let Some((before, rest)) = text.split_once("${catalogIsoUtcTimestamp(\"") {
            let (named, after) = rest.split_once("\")}").unwrap();
            let (column, name) = named.split_once("\", \"").unwrap();
            text = format!("{before}{}{after}", iso_utc(column, name));
        }
        text
    };
    let status = part(ALIAS_QUERIES, "const candidateReviewStatus = \"", "\";");
    let status = status.split_once('"').unwrap().1;
    let from = quoted(ALIAS_QUERIES, "const candidateReviewFrom = `");
    let superseded = part(
        OBSERVATION_QUERIES,
        "export function supersededCatalogMergeCandidateSql(",
        "\n}\n",
    );
    let superseded = superseded.split('`').nth(1).unwrap();
    let superseded = superseded.replace("${alias}", "c");
    for (source, function, query) in [
        (
            MAPPING_ROWS,
            "readProposedProviderScopeMappingAttentionWindow",
            attention_queue::MAPPINGS,
        ),
        (
            OBSERVATION_QUERIES,
            "readCatalogMergeCandidateAttentionWindow",
            attention_queue::CANDIDATES,
        ),
        (
            ALIAS_QUERIES,
            "readPendingAliasCandidateAttentionWindow",
            attention_queue::ALIASES,
        ),
        (
            SCOPE_QUERIES,
            "readStaleActiveCatalogScopeRecordAttentionWindow",
            attention_queue::SCOPES,
        ),
    ] {
        let code = part(
            source,
            &format!("export async function {function}("),
            "\n}\n",
        );
        let texts: Vec<&str> = code.split('`').skip(1).step_by(2).collect();
        let [cohort, counted, told] = texts[..] else {
            panic!("{function}: {}", texts.len());
        };
        let cohort = parked(cohort)
            .replace("${candidateReviewFrom}", &from)
            .replace("${candidateReviewStatus}", status)
            .replace("${supersededCatalogMergeCandidateSql(\"c\")}", &superseded)
            .replace("updated_at < $2", "updated_at < $2::timestamptz");
        let put = |text: &str| {
            let text = text.replace("${cohort}", &cohort);
            flat(&timed(&text.replace("${candidateReviewStatus}", status)))
        };
        assert_eq!(put(counted), query.counted(), "{function}");
        assert_eq!(put(told), query.told(), "{function}");
    }
    let drafts = quoted(QUEUE_DRAFTS, "await db.query<DraftGroupRow>(\n    `");
    assert_eq!(flat(&timed(&drafts)), attention_queue::DRAFTS);
    let asked = quoted(QUEUE_ASIDE, "await db.query<{ item_key: string }>(\n    `");
    let asked = asked.replace(
        "${activeDismissalSql(\"dismissal\", \"$1\")}",
        &aside("dismissal"),
    );
    assert_eq!(flat(&asked), attention_queue::ASIDE);
    for (name, id) in ["set", "expansion"].iter().zip(attention_queue::SET_FIELDS) {
        let line = format!("{name}: \"{id}\" as SeedFieldId,");
        assert!(SEED_IDS.contains(&line), "{line}");
    }
    let [usual, most] = attention_queue::LIMITS;
    for line in [
        format!("CATALOG_ATTENTION_DEFAULT_WINDOW_LIMIT = {usual};"),
        format!("CATALOG_ATTENTION_MAX_WINDOW_LIMIT = {most};"),
    ] {
        assert!(ATTENTION_ITEMS.contains(&line), "{line}");
    }
}

/// What a change of a version would race is counted by the TypeScript's own query, besides how it is
/// laid out.
#[test]
fn the_jobs_a_change_of_a_version_would_race_are_counted_as_the_typescript_counts_them() {
    let sql = PROFILE_BLOCKING.split('`').nth(1).unwrap();
    let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(PROFILE_BLOCKING.contains("const ownJobLimit = 10;"));
    assert_eq!(sql.replace("${ownJobLimit}", "10"), profiles::RACING);
}

/// The same for the promotion of a set, with the jobs it looks at.
#[test]
fn how_far_the_promotion_of_a_set_is_is_asked_as_the_typescript_asks_it() {
    let (latest, newer) = SCOPE_PROMOTION
        .split_once("export async function countNewerPromotedCards")
        .unwrap();
    for (source, part, asked) in [
        (latest, 3, scope_promotion::LATEST),
        (newer, 1, scope_promotion::NEWER),
    ] {
        let sql = source.split('`').nth(part).unwrap();
        let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(sql, asked);
    }
    let [promotes, defers, applies] = scope_promotion::LATER;
    assert_eq!(scope_promotion::PROMOTING, [promotes, applies]);
    for (source, line) in [
        (
            JOB_CONTRACTS,
            format!("catalogMergeCandidateBulkJobKinds = [\"{promotes}\", \"{defers}\"] as const;"),
        ),
        (
            CANDIDATE_JOBS,
            format!("catalogMergeCandidatePromotionApplicationJobKind = \"{applies}\";"),
        ),
    ] {
        assert!(source.contains(&line), "{line}");
    }
}

const BASE: &str = "/api/catalog";

/// The features whose routes are here: where they are mounted, the function that registers them, and
/// the file that has it.
const FEATURES: [(&str, &str, &str); 17] = [
    ("/dimensions", "dimensionRoutes", DIMENSION_ROUTES),
    ("/fields", "fieldRoutes", FIELD_ROUTES),
    ("/components", "componentRoutes", COMPONENT_ROUTES),
    ("/blueprints", "blueprintRoutes", BLUEPRINT_ROUTES),
    ("/categories", "categoryRoutes", CATEGORY_ROUTES),
    ("/items", "catalogItemRoutes", ITEM_ROUTES),
    ("/product-contents", "productContentRoutes", CONTENT_ROUTES),
    (
        "/display-templates",
        "displayTemplateRoutes",
        TEMPLATE_ROUTES,
    ),
    ("/", "referenceDataRoutes", REFERENCE_ROUTES),
    ("/alias-review", "catalogAliasRoutes", ALIAS_ROUTES),
    (
        "/attention-queue",
        "catalogAttentionQueueRoutes",
        ATTENTION_ROUTES,
    ),
    (
        "/provider-scope-mappings",
        "providerScopeMappingRoutes",
        MAPPING_ROUTES,
    ),
    ("/scope-records", "catalogScopeRegistryRoutes", SCOPE_ROUTES),
    (
        "/provider-scope-discovery",
        "providerScopeDiscoveryRoutes",
        DISCOVERY_ROUTES,
    ),
    (
        "/source-observations",
        "sourceObservationRoutes",
        OBSERVATION_ROUTES,
    ),
    (
        "/product-measure-profiles",
        "productMeasureProfileRoutes",
        MEASURE_ROUTES,
    ),
    ("/scope-sync-batches", "scopeSyncBatchRoutes", BATCH_ROUTES),
];

/// What the routes of source observations are put together from.
const OBSERVATION_PARTS: [(&str, &str); 9] = [
    ("providerOptionRoutes", OPTION_ROUTES),
    ("providerProfileRoutes", PROFILE_ROUTES),
    ("promotionReviewRoutes", PROMOTION_ROUTES),
    ("bulkReviewJobRoutes", BULK_JOB_ROUTES),
    ("scopePromotionRoutes", SCOPE_PROMOTION_ROUTES),
    ("integrationJobRoutes", IMPORT_ROUTES),
    ("catalogMergeCandidateRoutes", CANDIDATE_ROUTES),
    ("primaryWorkbenchSurfaceRoutes", WORKBENCH_ROUTES),
    (
        "sourceObservationReadReviewRoutes",
        OBSERVATION_REVIEW_ROUTES,
    ),
];

/// The reads of source observations that are left: what asks a
/// provider or a setting of the API, and the pages made of all of it.
const OBSERVATION_READS_LEFT: [&str; 7] = [
    "/integration-options",
    "/integration-control-plane/readiness",
    "/workbench-surfaces/daily/import-preview",
    "/workbench-surfaces/daily/source-options",
    "/workbench-surfaces/{surface}",
    "/integration-control-plane/rollout-evidence",
    "/integration-control-plane/overview",
];

/// What else of source observations is left: promotions, imports and what they are set up with.
const OBSERVATION_CHANGES_LEFT: [(&str, &str); 7] = [
    ("POST", "/bulk-promote/jobs"),
    ("POST", "/bulk-promote/preview"),
    ("POST", "/catalog-sync-scope/runs"),
    ("POST", "/integration-jobs"),
    ("POST", "/merge-candidates/generate"),
    (
        "POST",
        "/provider-profiles/{providerKey}/{profileVersion}/activate",
    ),
    ("POST", "/reapply"),
];

/// What this crate leaves of these features. `catalog-promotions-api` answers the second, and
/// `catalog-providers-api` the last.
const LEFT: [(&str, &str); 4] = [
    ("GET", "/api/catalog/attention-queue"),
    (
        "POST",
        "/api/catalog/items/{id}/detach-promotion-target-references",
    ),
    (
        "POST",
        "/api/catalog/provider-scope-discovery/refresh-schedule/{providerKey}/run",
    ),
    (
        "POST",
        "/api/catalog/provider-scope-discovery/canonical-scope-record-proposals/create",
    ),
];

/// What is left of the batches of sets: whatever plans one or counts what it would cost.
const BATCHES_LEFT: [(&str, &str); 5] = [
    ("POST", "/counts/quote"),
    ("POST", "/counts/acquire"),
    ("GET", "/counts/quote/{quoteId}"),
    ("POST", "/preview"),
    ("POST", "/confirm"),
];

/// Whether a rule takes the requests of a route.
fn is_taken(method: &str, path: &str) -> bool {
    let mut relayed = CONTEXT.mount.relayed.iter();
    if relayed.any(|one| one.asked.is_none() && one.method == method && one.path == path) {
        return false;
    }
    CONTEXT.mount.rules.iter().any(|rule| {
        let (wanted, given) = (rule.path.split('/'), path.split('/'));
        rule.method == method
            && wanted.clone().count() == given.clone().count()
            && wanted
                .zip(given)
                .all(|(wanted, given)| wanted.starts_with('{') || wanted == given)
    })
}

/// The routes a feature registers, as rules write them.
fn offered(mount: &str, function: &str, source: &str) -> Vec<(String, String)> {
    let mounted = format!("app.route(\"{mount}\",{function}(");
    let api: String = API.split_whitespace().collect();
    assert_eq!(api.matches(&mounted).count(), 1, "{mounted}");
    registered(mount, function, source)
}

/// The routes a function registers itself.
fn registered(mount: &str, function: &str, source: &str) -> Vec<(String, String)> {
    let code = part(source, &format!("export function {function}("), "\n}\n");
    // A long registration has its path on the next line.
    let code = code.replace("(\n    \"/", "(\"/");
    let registered = code.split("\n  app.").skip(1);
    registered
        .filter(|rest| {
            !["route(", "onError(", "use("]
                .iter()
                .any(|one| rest.starts_with(one))
        })
        .map(|rest| {
            let (method, rest) = rest.split_once("(\"").unwrap();
            let (path, _) = rest.split_once('"').unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            let mount = mount.trim_end_matches('/');
            let path = format!("{BASE}{mount}{}", path.trim_end_matches('/'));
            (method.to_uppercase(), path)
        })
        .collect()
}

/// What the records themselves say is compared in support/seed-support/native-first-records.test.ts.
#[test]
fn the_first_records_are_made_as_the_bootstrap_makes_them() {
    for (source, from, to, expected) in [
        (
            TEMPLATE_SEED,
            "export async function seedDisplayTemplates(",
            "type ExistingSeedDisplayTemplateRow ",
            0x17a2_8f22_f20e_c6d4,
        ),
        (
            TEMPLATE_SEED,
            "function seedDefinitionMatches(",
            "function seedProjectionMatches(",
            0x7170_021e_1494_2d8b,
        ),
        (
            CONTENT_COMMANDS,
            "async function upsertContentType(",
            "async function replaceProductContents(",
            0xfd00_3aab_1edd_dc93,
        ),
        (
            NAMES_AGAIN,
            "export async function enqueueAllCatalogItemDisplayIdentityRecomputeWork(",
            "\n}\n",
            0x70f0_039e_760b_92d2,
        ),
        (
            NAMES_AGAIN,
            "export async function enqueueDisplayTemplateTargetRecomputeWork(",
            "\n}\n",
            0x9db6_1cff_c9a0_1509,
        ),
        (
            DIMENSION_SEED,
            "export async function seedDimensions(",
            "",
            0x83c1_6709_02f3_b808,
        ),
        (
            FIELD_SEED,
            "export async function seedFields(",
            "\nfunction l10n(",
            0xec55_94f0_3f15_89a0,
        ),
        (
            REFERENCE_SEED,
            "export async function seedReferenceData(",
            "\n}\n",
            0x784b_4b95_8577_b27b,
        ),
        (
            REFERENCE_SEED,
            "async function createReferenceType(",
            "\nfunction staticReferenceIds(",
            0x5c81_0690_4789_9b5a,
        ),
        (
            REFERENCE_SEED,
            "async function reconcileReferenceType(",
            "/** A seeded Pokemon expansion",
            0x9ba5_a24a_06df_231f,
        ),
        (
            REFERENCE_SEED,
            "async function seedOnePieceReferenceAliases(",
            "",
            0x1d2f_156c_2c5d_4401,
        ),
        (
            COMPONENT_SEED,
            "export async function seedComponents(",
            "\nexport async function seedMagicComponents(",
            0x7950_4843_be31_f1e5,
        ),
        (
            COMPONENT_SEED,
            "async function componentExists(",
            "",
            0xd387_8839_c1aa_3a72,
        ),
        (
            BLUEPRINT_SEED,
            "export async function seedBlueprints(",
            "\nexport async function seedMagicBlueprints(",
            0x114a_ac06_c258_7adc,
        ),
        (
            BLUEPRINT_SEED,
            "async function blueprintExists(",
            "",
            0x3689_fec9_c99a_6065,
        ),
        (
            CATEGORY_SEED,
            "async function seedCategoryDefinitions(",
            "",
            0x9ac1_99a8_f597_1d44,
        ),
        (
            SEEDS,
            "export async function seedTcgdexCatalogIntegrationProfile(",
            "\n}\n",
            0x17ac_8c39_01c0_3cd1,
        ),
        (
            SEED_STATE,
            "export async function loadSeedAggregateState<",
            "",
            0x6fc2_0844_7d40_d319,
        ),
        (
            SHARED_SEED_STATE,
            "export async function loadSeedAggregateState<",
            "export async function countSeedStreamEvents(",
            0xb35d_cc65_866d_a211,
        ),
    ] {
        assert_eq!(hash(&part(source, from, to)), expected, "{from}");
    }
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_route_is_here_but_the_ones_that_are_left() {
    let mut expected = registered("", "buildCatalogAuthoringApi", API);
    for (mount, function, source) in FEATURES {
        expected.extend(offered(mount, function, source));
    }
    for (function, source) in OBSERVATION_PARTS {
        let named = format!("app.route(\"/\",{function}(");
        let routes: String = OBSERVATION_ROUTES.split_whitespace().collect();
        assert_eq!(routes.matches(&named).count(), 1, "{function}");
        expected.extend(registered("/source-observations", function, source));
    }
    let mut left = Vec::new();
    expected.retain(|(method, path)| {
        let Some(rest) = path.strip_prefix(observations::ALL) else {
            return true;
        };
        let reads = OBSERVATION_READS_LEFT.map(|path| ("GET", path));
        let mut all = reads.iter().chain(&OBSERVATION_CHANGES_LEFT);
        let is_left = all.any(|one| *one == (method.as_str(), rest));
        assert_eq!(is_taken(method, path), !is_left, "{method} {path}");
        if is_left {
            left.push(format!("{method} {rest}"));
        }
        !is_left
    });
    let all = OBSERVATION_READS_LEFT.len() + OBSERVATION_CHANGES_LEFT.len();
    assert_eq!(left.len(), all, "{left:#?}");
    let batches =
        BATCHES_LEFT.map(|(method, path)| (method, format!("{BASE}/scope-sync-batches{path}")));
    let of_batches = batches
        .iter()
        .map(|(method, path)| (*method, path.as_str()));
    for (method, path) in LEFT.into_iter().chain(of_batches) {
        let count = expected.len();
        expected.retain(|(a, b)| (a.as_str(), b.as_str()) != (method, path));
        assert_eq!(expected.len(), count - 1, "{method} {path}");
        assert!(!is_taken(method, path), "{method} {path}");
    }
    let rules = CONTEXT.mount.rules.iter();
    let mut here: Vec<(String, String)> = rules
        .map(|rule| (rule.method.to_string(), rule.path.to_owned()))
        .collect();
    here.sort_unstable();
    expected.sort_unstable();
    assert_eq!(here, expected);
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

/// What a read can wait for is what the workers run for the context, its reaction included. None of
/// it is applied inside a request, which this host could not do. A read that waited in vain names
/// what is behind, first the ones that run first.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let mut runners: Vec<&Value> = graph["runners"].as_array().unwrap().iter().collect();
    runners.sort_by_key(|runner| runner["order"].as_u64().unwrap());
    let run: Vec<[&str; 4]> = runners
        .into_iter()
        .map(|runner| {
            assert_eq!(runner["inlineApply"], false);
            let names = [
                "targetContextName",
                "projectionName",
                "sourceContextName",
                "checkpointKey",
            ];
            names.map(|name| runner[name].as_str().unwrap())
        })
        .collect();
    let followed: Vec<[&str; 4]> = CONTEXT
        .mount
        .projections
        .iter()
        .flat_map(|it| {
            it.subscriptions
                .iter()
                .map(|of| [it.context, it.name, of.source, of.checkpoint])
        })
        .collect();
    assert_eq!(followed, run);
}

/// `context.json` names the tables that some reads need. Any other read waits for every projection.
#[test]
fn a_read_waits_for_the_tables_the_context_names() {
    let context = json(CONTEXT_JSON);
    let list = |value: &Value| value.as_array().unwrap().clone();
    let mounts = list(&context["apiMounts"]);
    let mount = mounts.iter().find(|mount| mount["mountPath"] == BASE);
    let routes = list(&mount.unwrap()["readFreshnessRoutes"]);
    let groups = list(&context["projectionGroups"]);
    let mut named = 0;
    for rule in CONTEXT.mount.rules {
        if rule.method != Method::GET {
            continue;
        }
        let is_named = |route: &&Value| {
            let wanted = route["routePath"].as_str().unwrap().split('/');
            let path = rule.path[BASE.len()..].split('/');
            wanted.clone().count() == path.clone().count()
                && wanted
                    .zip(path)
                    .all(|(wanted, given)| wanted.starts_with(':') || wanted == given)
        };
        let Some(route) = routes.iter().find(is_named) else {
            assert_eq!(rule.waits, Waits::All, "{}", rule.path);
            continue;
        };
        named += 1;
        let needed = list(&route["dependencies"]).into_iter().map(|needed| {
            if let Some(name) = needed["projectionName"].as_str() {
                return name.to_owned();
            }
            let owns =
                |group: &&Value| list(&group["ownedTables"]).contains(&needed["readModelTable"]);
            let group = groups.iter().find(owns).unwrap();
            group["projectionName"].as_str().unwrap().to_owned()
        });
        let Waits::On(waits) = rule.waits else {
            panic!("{} waits for {:?}", rule.path, rule.waits);
        };
        // Several tables can be of one projection.
        let mut names: Vec<String> = Vec::new();
        for name in needed {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        assert_eq!(names, waits, "{}", rule.path);
    }
    assert_eq!(named, 4);
}

/// What a list can be held to, and what is said of where a name came from.
#[test]
fn the_names_there_are_to_choose_from_are_the_same() {
    let named = |code: &str| -> Vec<String> {
        let names = code.split('"').skip(1).step_by(2);
        names.map(str::to_owned).collect()
    };
    let list = |source, from| named(&part(source, from, "]"));
    assert_eq!(
        list(SCOPE_CONTRACT, "export const catalogScopeProductDomains ="),
        scopes::PRODUCT_DOMAINS
    );
    assert_eq!(
        list(SCOPE_CONTRACT, "export const catalogScopeRecordKinds ="),
        scopes::KINDS
    );
    assert_eq!(
        list(
            OBSERVED_KINDS,
            "export const referenceObservationKinds: readonly SourceObservationNormalizedKind[] ="
        ),
        scopes::REFERENCE_KINDS
    );
    assert_eq!(
        list(
            MAPPING_REVIEW,
            "const HIGH_CONFIDENCE_TIERS: readonly ProviderScopeMappingConfidenceTier[] ="
        ),
        mappings::LIKELY
    );
    for (source, from, version) in [
        (
            MAPPING_REVIEW,
            "export const scopeCoverageContractVersion =",
            mappings::SCHEMA,
        ),
        (
            ALIAS_REVIEW,
            "export const catalogAliasReviewContractVersion =",
            aliases::SCHEMA,
        ),
        (
            ALIAS_SOURCES,
            "export const CATALOG_ALIAS_SOURCE_GOVERNANCE_POLICY_VERSION =",
            aliases::POLICY,
        ),
    ] {
        assert_eq!(named(&part(source, from, "\n")), [version]);
    }
    let policies = part(
        ALIAS_SOURCES,
        "export const catalogAliasSourceGovernancePolicies =",
        "\n]",
    );
    let told = |name: &str| -> Vec<&str> {
        let line = format!("    {name}: \"");
        let values = policies.split(&line).skip(1);
        values.map(|rest| rest.split('"').next().unwrap()).collect()
    };
    assert_eq!(told("category"), aliases::SOURCES.map(|(key, ..)| key));
    assert_eq!(
        told("displayName"),
        aliases::SOURCES.map(|(_, name, _)| name)
    );
}

#[test]
fn a_caller_reads_the_same_words() {
    let said = |words: &str, line: &str| assert_eq!(words.matches(line).count(), 1, "{line}");
    let missing = |feature: &str, one: &str, told: &str| {
        format!("\"catalog.features.{feature}.api.route.{one}.not.found\": \"{told}\"")
    };
    let told = dimensions::NOT_FOUND;
    said(DIMENSION_WORDS, &missing("dimensions", "dimension", told));
    said(FIELD_WORDS, &missing("fields", "field", fields::NOT_FOUND));
    let told = components::NOT_FOUND;
    said(COMPONENT_WORDS, &missing("components", "component", told));
    let told = blueprints::NOT_FOUND;
    said(BLUEPRINT_WORDS, &missing("blueprints", "blueprint", told));
    let told = categories::NOT_FOUND;
    said(CATEGORY_WORDS, &missing("categories", "category", told));
    for (one, told) in [
        ("gtin.was", items::GTIN_NOT_FOUND),
        ("catalog.item", publishing::NOT_FOUND),
    ] {
        said(ITEM_WORDS, &missing("catalogItems", one, told));
    }
    let told = templates::NOT_FOUND;
    said(
        TEMPLATE_WORDS,
        &missing("displayTemplates", "display.template", told),
    );
    for (one, told) in [
        ("reference.type", references::types::NOT_FOUND),
        ("reference.record", references::records::NOT_FOUND),
    ] {
        said(REFERENCE_WORDS, &missing("referenceData", one, told));
    }
    said(
        SCOPE_WORDS,
        &format!(
            "\"catalog.features.scopeRegistry.api.route.scope.record.not.found\": \"{}\"",
            scopes::NOT_FOUND
        ),
    );
    said(
        MAPPING_WORDS,
        &format!(
            "\"catalog.features.providerScopeMapping.api.route.scope.record.not.found\": \"{}\"",
            coverage::NOT_FOUND
        ),
    );
    said(
        OWN_WORDS,
        &format!(
            "\"catalog.support.authoringSupport.api.bulk.authoring.job.not.found\": \"{}\"",
            jobs::NOT_FOUND
        ),
    );
    let told = import_changes::CANCELLED;
    said(
        JOB_CONTRACTS,
        &format!("INTEGRATION_IMPORT_MESSAGE = \"{told}\";"),
    );
    let words = ATTENTION_WORDS.replace('\r', "").replace(":\n    ", ": ");
    for (one, [_, told]) in [
        ("invalidIntent", attention::UNKNOWN),
        ("itemRequired", attention::NO_ITEM),
        ("kindRequired", attention::NO_KIND),
        ("reasonRequired", attention::NO_REASON),
        ("deferTimeRequired", attention::NO_TIME),
        ("unknownKind", attention_queue::UNKNOWN),
    ] {
        let line = format!("\"catalog.features.attentionQueue.api.route.{one}\": \"{told}\",");
        said(&words, &line);
    }
    let told = batches::still_importing("${batchId}");
    said(BATCH_RULES, &format!("`{told}`"));
    said(
        BATCH_WORDS,
        &format!(
            "\"catalog.features.scopeSyncBatches.api.route.not.found\": \"{}\",",
            batches::NOT_FOUND
        ),
    );
    let words = OBSERVATION_REFUSALS
        .replace("\r", "")
        .replace(":\n    ", ": ");
    for (key, told) in [
        ("source.observation.not.found", observations::NOT_FOUND),
        ("bulk.job.not.found", observations::JOB_NOT_FOUND),
        ("catalog.sync.run.not.found", imports::RUN_NOT_FOUND),
        (
            "profile.section.fingerprint.required",
            crate::profiles::UNREAD,
        ),
        ("profile.section.changed", crate::profiles::CHANGED),
        ("integration.job.not.found", imports::NOT_FOUND),
        (
            "integration.job.lifecycle.unsupported",
            import_changes::UNSUPPORTED,
        ),
        (
            "import.again.credit.limit.required",
            import_changes::NO_LIMIT,
        ),
        ("bulk.job.invalid.filter", observations::FILTER),
        ("bulk.job.invalid.cursor", observations::CURSOR),
        (
            "merge.candidate.bulk.job.failed.scope.required",
            observations::SCOPE,
        ),
    ] {
        let key = format!("catalog.features.sourceObservations.api.route.{key}");
        said(&words, &format!("\"{key}\": \"{told}\""));
    }
    for (key, told) in [
        (
            "route.impact.lifecycle.operation.invalid",
            impact::OPERATION,
        ),
        ("route.impact.profile.version.required", impact::NO_VERSION),
        (
            "catalogIntegrationImpactAnalysis.reapply.ineligible",
            impact::INELIGIBLE,
        ),
        (
            "catalogIntegrationImpactAnalysis.reapply.jobs",
            impact::OVERLAPS,
        ),
        (
            "catalogIntegrationImpactAnalysis.lifecycle.jobs",
            impact::HOLDS,
        ),
        (
            "catalogIntegrationImpactAnalysis.lifecycle.retirement.references",
            impact::REFERENCED,
        ),
    ] {
        let key = format!("catalog.features.sourceObservations.api.{key}");
        said(&words, &format!("\"{key}\": \"{told}\""));
    }
    // What the tests of the routes and of a split read in an answer.
    for told in [
        "Rejection requires a reason.",
        "Bulk deferral requires selected observations or an explicit review scope.",
        "Bulk rejection requires a reason.",
        "Bulk rejection requires selected observations or an explicit review scope.",
        "Expected a JSON object request body.",
        "Expected a valid JSON object request body.",
        "Submit a JSON object with a supported candidate job kind and a scope record ID.",
        "This job already ended, so there was nothing to cancel.",
        "Promotion requires a reason.",
        "Split requires a reason.",
        "Update requires a reason.",
        "Ignore requires a reason.",
        "Deferral requires a reason.",
        "Promote, update and split require expectedVersion: the candidate version the page read.",
        "Split requires splitObservationIds: the Source Observations to split off.",
        "Update requires an edit: promotionIntent, catalogItemId, productIds, factOverrides or dropped reference indexes.",
        "The candidate changed after this page read it. Read it again before acting on it.",
        crate::revised::NOT_EDITABLE.1,
        crate::revised::NOT_MEMBERS.1,
        crate::revised::NONE_LEFT.1,
        crate::revised::NO_REFERENCE.1,
    ] {
        said(&words, &format!(": \"{told}\""));
    }
    let words = EVIDENCE_WORDS.replace("\r", "").replace(":\n    ", ": ");
    for (key, told) in observations::WORDS {
        said(
            &words,
            &format!("\"{}{key}\": \"{told}\"", observations::WORDS_OF),
        );
    }
    said(
        &words,
        &format!(
            "command.feedback.confirmation.required\": \"{}\"",
            crate::profiles::UNCONFIRMED
        ),
    );
    said(DISCOVERY_WORDS, crate::schedule::NOT_FOUND);
    for (code, told) in acceptance::tests::reasons() {
        said(DISCOVERY_WORDS, told);
        assert!(ACCEPTANCE.contains(&format!("\"{code}\"")), "{code}");
    }
    for told in crate::creating::tests::words() {
        said(DISCOVERY_WORDS, &told);
    }
    let words = part(ALIAS_WORDS, "export const ", "");
    let labels: Vec<&str> = words
        .split(": \"")
        .skip(1)
        .map(|rest| rest.split('"').next().unwrap())
        .collect();
    assert_eq!(labels, aliases::LABELS.map(|(_, label)| label));
    for rule in CONTEXT.mount.rules {
        let refusals = [
            ("authenticationRequiredResponse", rule.refusals.signed_out),
            ("forbiddenResponse", rule.refusals.forbidden),
        ];
        for (function, told) in refusals {
            let code = part(REFUSALS, &format!("export function {function}("), "\n}\n");
            said(&code, &format!("\"{}\"", told.unwrap()));
        }
    }
}
