//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, activity, agents, bulk, cancel, dry_runs, health, market, market_pages, policy,
    recommendations, requests, upload,
};
use chase_sets_api_mounts::{Access, Waits};
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../../../../api.ts");
const POLICY_ROUTES: &str = include_str!("../../route.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const ACTIVATION: &str = include_str!("../../activation.ts");
const CONFIGURATION: &str = include_str!("../../configuration.ts");
const SHIPPING_TERMS: &str = include_str!("../../shipping-terms.ts");
const RECEIPT: &str = include_str!("../../../domain/configuration-receipt.ts");
const INSTALLED: &str = include_str!("../../../domain/configuration-state.ts");
const DOMAIN: &str = include_str!("../../../domain/domain.ts");
const HALT: &str = include_str!("../../../domain/halt.ts");
const BOUNDS: &str = include_str!("../../../domain/policy-bounds.ts");
const EVIDENCE_FLOOR: &str = include_str!("../../../domain/guardrails/market-evidence-floor.ts");
const FORECAST_HOLD: &str = include_str!("../../../domain/guardrails/hopeless-forecast-hold.ts");
const THRESHOLD: &str = include_str!("../../../domain/guardrails/shipping-threshold-snap.ts");
const GOALS: &str = include_str!("../../../domain/goals/registry.ts");
const NET_SHIPPING: &str = include_str!("../../../../market-trades/domain/net-shipping.ts");
const EVIDENCE: &str = include_str!("../../../../market-trades/read-model/shipping-evidence.ts");
const ENGINE: &str = include_str!("../../../../repricing-engine/domain/policy.ts");
const CONTROLS: &str = include_str!("../../../read-model/controls.ts");
const ACTIVITY_ROUTES: &str = include_str!("../../../../repricing-engine/api/activity-route.ts");
const ACTIVITY: &str = include_str!("../../../../repricing-engine/api/activity.ts");
const NAMED: &str = include_str!("../../../../repricing-engine/api/activity-listings.ts");
const BENEFIT: &str = include_str!("../../../../repricing-engine/api/shipping-benefit.ts");
const POLICY_QUERIES: &str = include_str!("../../../read-model/queries.ts");
const MARKETPLACE_NAMES: &str =
    include_str!("../../../../../../marketplace/features/listings/read-model/listing-names.ts");
const MANAGEMENT: &str = include_str!("../../../../repricing-engine/domain/management-policy.ts");
const LABELS: &str = include_str!("../../../domain/category-labels.ts");
const INTENT: &str = include_str!("../../../domain/authoring-intent.ts");
const ADOPTION: &str = include_str!("../../../../forecast-ledger/domain/adoption-gate.ts");
const CATALOG_CATEGORIES: &str =
    include_str!("../../../../../../catalog/features/categories/read-model/queries.ts");
const DRY_RUNS: &str = include_str!("../../../../repricing-engine/api/dry-run.ts");
const DRY_RUN_ROUTES: &str = include_str!("../../../../repricing-engine/api/dry-run-route.ts");
const HEALTH_ROUTES: &str = include_str!("../../../../pricing-health/api/route.ts");
const HEALTH_SERVICES: &str = include_str!("../../../../pricing-health/api/services.ts");
const COMPARISON: &str = include_str!("../../../../pricing-health/api/goal-comparison.ts");
const HEALTH_QUERIES: &str = include_str!("../../../../pricing-health/read-model/queries.ts");
const GRADES: &str = include_str!("../../../../pricing-health/api/grades.ts");
const WHAT_IF: &str = include_str!("../../../../pricing-health/api/portfolio-what-if.ts");
const CYCLE: &str = include_str!("../../../domain/portfolio/capital-cycle.ts");
const ASSEMBLE: &str = include_str!("../../../domain/portfolio/assemble.ts");
const SOLVER: &str = include_str!("../../../domain/portfolio/policy.ts");
const LEDGER: &str = include_str!("../../../../forecast-ledger/domain/policy.ts");
const LEDGER_RULES: &str = include_str!("../../../../forecast-ledger/domain/grade-ledger.ts");
const LEDGER_QUERIES: &str = include_str!("../../../../forecast-ledger/read-model/queries.ts");
const LEDGER_RUNTIME: &str = include_str!("../../../../forecast-ledger/api/runtime.ts");
const RECOMMENDATION_ROUTES: &str = include_str!("../../../../recommendations/api/route.ts");
const RECOMMENDATION_AGENTS: &str = include_str!("../../../../recommendations/api/mcp.ts");
const CALLED: &str = include_str!("../../../../../../../infrastructure/platform-runtime/mcp.ts");
const RECOMMENDATION_RUNTIME: &str = include_str!("../../../../recommendations/api/runtime.ts");
const RECOMMENDATION_QUERIES: &str =
    include_str!("../../../../recommendations/read-model/queries.ts");
const ECONOMICS_ROUTES: &str = include_str!("../../../../economics/api/route.ts");
const ECONOMICS_REQUESTS: &str = include_str!("../../../../economics/api/contracts.ts");
const OVERRIDE_RUNTIME: &str = include_str!("../../../../economics/api/override-runtime.ts");
const OVERRIDES: &str = include_str!("../../../../economics/domain/overrides.ts");
const ECONOMICS: &str = include_str!("../../../../economics/domain/contracts.ts");
const RECOMMENDATION: &str = include_str!("../../../../recommendations/domain/domain.ts");
const ROLLUP_ROUTES: &str = include_str!("../../../../market-rollups/api/route.ts");
const ROLLUP_RUNTIME: &str = include_str!("../../../../market-rollups/api/runtime.ts");
const ROLLUP_QUERIES: &str = include_str!("../../../../market-rollups/read-model/queries.ts");
const ECONOMICS_POLICY: &str = include_str!("../../../../economics/domain/policy.ts");
const CURVE_POLICY: &str =
    include_str!("../../../../market-estimates/domain/demand-curve-policy.ts");
const ESTIMATE_POLICY: &str =
    include_str!("../../../../market-estimates/domain/estimate-policy.ts");
const SIGNAL_POLICY: &str = include_str!("../../../../price-signals/domain/price-signal-policy.ts");
const OBSERVATION_POLICY: &str =
    include_str!("../../../../price-signals/domain/provider-observation-policy.ts");
const DISPLAY: &str = include_str!("../../../../market-rollups/domain/display-policy.ts");
const HYGIENE: &str = include_str!("../../../../market-trades/domain/stat-hygiene-policy.ts");
const MARKET_PAGE_RUNTIME: &str = include_str!("../../../../public-market-pages/api/runtime.ts");
const MARKET_PAGE_QUERIES: &str =
    include_str!("../../../../public-market-pages/read-model/queries.ts");
const MARKET_PAGE_ROUTES: &str = include_str!("../../../../public-market-pages/api/route.ts");
const BULK_ROUTES: &str = include_str!("../../../../bulk-reprice-ingestion/api/route.ts");
const BULK_RUNTIME: &str = include_str!("../../../../bulk-reprice-ingestion/api/runtime.ts");
const BULK_POLICY: &str = include_str!("../../../../bulk-reprice-ingestion/domain/policy.ts");
const BULK_QUERIES: &str = include_str!("../../../../bulk-reprice-ingestion/read-model/queries.ts");
const BULK_OUTCOMES: &str = include_str!("../../../../bulk-reprice-ingestion/api/wave-outcomes.ts");
const BULK_CSV: &str = include_str!("../../../../bulk-reprice-ingestion/domain/csv.ts");
const SCHEMA: &str = include_str!("../../../read-model/schema.ts");
const ENGINE_QUERIES: &str = include_str!("../../../../repricing-engine/read-model/queries.ts");
const JOBS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/durable-job-store.ts");
const WORK_UNITS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/durable-job-work-units.ts");
const ACTOR: &str = include_str!("../../../../../../../infrastructure/platform-runtime/auth.ts");
const RESOLVER: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/resolver.ts");
const DOCUMENTS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/pricing.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const WORKERS: &str = include_str!("../../../../../tests/worker-graph.contract.json");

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
    let pins = [
        (
            ECONOMICS_POLICY,
            "export const ECONOMICS_LAUNCH_POLICY_VALUE",
            "\nexport type ResolvedEconomicsPolicy",
            0x9769_df02_c665_3eb8,
        ),
        (
            ECONOMICS_POLICY,
            "function assertExactKeys(",
            "",
            0xa889_a9a2_b6b8_eefe,
        ),
        (
            CURVE_POLICY,
            "export const DEMAND_CURVE_LAUNCH_POLICY_VALUE",
            "",
            0x96f6_e297_e339_ea66,
        ),
        (
            ESTIMATE_POLICY,
            "export const MARKET_ESTIMATE_LAUNCH_POLICY_VALUE",
            "",
            0xc3c8_7626_0eae_fead,
        ),
        (
            SIGNAL_POLICY,
            "export function decodePriceSignalPolicyValue(",
            "\nexport type PriceSignalPolicyRevision",
            0x0475_2746_e38c_cf83,
        ),
        (
            SIGNAL_POLICY,
            "export function boundedPassSize(",
            "\nexport function requiredInstant(",
            0x86f9_db69_e549_dd8e,
        ),
        (
            OBSERVATION_POLICY,
            "const ROOT_KEYS =",
            "\nexport type ProviderObservationPolicyRevision",
            0x35d7_4766_67cf_f13d,
        ),
        (
            OBSERVATION_POLICY,
            "function requiredCurrency(",
            "",
            0x77ec_253e_aeb4_d126,
        ),
        (
            CALLED,
            "export function ensureMcpActorAccount(",
            "\n}\n",
            0x07f6_7b6a_0c09_1dee,
        ),
        (
            RECOMMENDATION_AGENTS,
            "function readRequiredString(",
            "  const readRecommendationResource: McpResourceHandler",
            0x8cac_6157_666d_e5b8,
        ),
        (
            RECOMMENDATION_AGENTS,
            "  const readRecommendationResource: McpResourceHandler",
            "\n  };\n",
            0xd81c_06a7_9cd5_53aa,
        ),
        (
            RECOMMENDATION_QUERIES,
            "export async function recommendAccountPrice(",
            "\n}\n",
            0xd0ec_96fa_eb39_befc,
        ),
        (
            RECOMMENDATION_QUERIES,
            "export async function explainAccountPricingSignals(",
            "\n}\n",
            0x7718_e400_58b3_1bbc,
        ),
        (
            POLICY_ROUTES,
            "  app.use(\"*\", async (c, next) => {",
            "\n  });\n",
            0x8724_0f9e_6d10_2674,
        ),
        (
            POLICY_ROUTES,
            "  app.get(\"/budget\", async (c) => {",
            "\n  });\n",
            0x1a96_69b0_194d_0ff0,
        ),
        (
            POLICY_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xfefb_a43c_7703_a076,
        ),
        (
            POLICY_ROUTES,
            "  app.get(\"/halt\", async (c) => {",
            "\n  });\n",
            0xbe0e_7db6_f8b2_8a7a,
        ),
        (
            POLICY_ROUTES,
            "  app.get(\"/configuration-requests\", async (c) =>",
            "\n  );\n",
            0x14c3_a05d_bd7d_fee4,
        ),
        (
            POLICY_ROUTES,
            "  app.get(\"/:policyId\", async (c) => {",
            "\n  });\n",
            0x32cb_56e5_db09_a806,
        ),
        (
            POLICY_QUERIES,
            "export async function listAccountRepricingPolicies(",
            "\n}\n",
            0x6d0b_d8d8_db94_4885,
        ),
        (
            RUNTIME,
            "  const loadOwnedRepricingPolicy = async (",
            "\n  const requireHaltReleased =",
            0x653f_7352_1653_9610,
        ),
        (RUNTIME, "    getHalt: async (", "\n", 0x57f4_c9be_4504_663c),
        (
            RUNTIME,
            "    getPolicyConfigurationStatus: async (",
            "\n    retryPolicyConfiguration:",
            0x20d5_a5eb_dd25_e7f4,
        ),
        (
            RUNTIME,
            "    shippingCoverage: async (",
            "\n    getAuthoringPrerequisites:",
            0xa1a1_7762_2011_9332,
        ),
        (
            CONFIGURATION,
            "export const repricingPolicyConfigurationKey =",
            "\nexport const repricingStandingKey",
            0xb891_5edc_929b_1fec,
        ),
        (
            CONFIGURATION,
            "  async function head(",
            "\n  async function requestRow(",
            0xb486_51c8_f911_62aa,
        ),
        (
            CONFIGURATION,
            "  function receipt<State>(",
            "\n  async function captureAccount(",
            0x99e4_7427_93b8_4474,
        ),
        (
            CONFIGURATION,
            "    async list(accountId) {",
            "\n    async retry<State>(",
            0xd24a_8794_deca_daf8,
        ),
        (
            CONFIGURATION,
            "    async status<State>(",
            "\n    },\n",
            0x3c62_2bdc_a1e4_387a,
        ),
        (
            RECEIPT,
            "export function configurationRevision(",
            "",
            0xfea0_32e4_f241_0b16,
        ),
        (INSTALLED, "function timestamp(", "", 0xea17_55a3_8583_ba8d),
        (
            DOMAIN,
            "function normalizeMoneyAmount(",
            "\n// -- Scope",
            0xf09c_18be_bccb_b7e8,
        ),
        (
            DOMAIN,
            "function normalizeScope(",
            "\n// -- Rule pipeline vocabulary",
            0xb7b0_06ad_06e3_e0a6,
        ),
        (
            DOMAIN,
            "function normalizeAnchorChain(",
            "\n// -- Aggregate state",
            0x4044_6ae7_2fa7_2388,
        ),
        (
            DOMAIN,
            "export const initialRepricingPolicyState",
            "\n};\n",
            0x6e1c_0983_ba5d_e807,
        ),
        (
            DOMAIN,
            "    case \"CreateRepricingPolicy\": {",
            "\n    case \"ReviseRepricingPolicy\": {",
            0x5605_71eb_58cb_f657,
        ),
        (
            DOMAIN,
            "export const evolveRepricingPolicy:",
            "",
            0x273a_4073_4677_1961,
        ),
        (
            HALT,
            "export const initialRepricingHaltState",
            "\nexport const decideRepricingHalt",
            0x406a_ed32_f2d7_073c,
        ),
        (
            HALT,
            "export const evolveRepricingHalt:",
            "",
            0xd1af_79f1_f896_4b56,
        ),
        (
            BOUNDS,
            "export const REPRICING_POLICY_RULE_CAP",
            "",
            0x34a8_87fb_6ad6_8a0b,
        ),
        (
            EVIDENCE_FLOOR,
            "  validateParameters(parameters) {",
            "\n  },\n",
            0xe1d9_a0a2_1a57_f39d,
        ),
        (
            FORECAST_HOLD,
            "  validateParameters: (parameters) =>",
            "\n  apply(context) {",
            0xf32a_afd7_6551_aa3f,
        ),
        (
            THRESHOLD,
            "const settings = z.strictObject({",
            "\n});\n",
            0x15d5_5797_a766_4e1c,
        ),
        (
            THRESHOLD,
            "export function nearbyShippingSamples(",
            "\n}\n",
            0xcc7f_a752_913e_239f,
        ),
        (
            THRESHOLD,
            "  validateParameters(raw) {",
            "\n  },\n",
            0xaaf6_8e3e_d9c0_6439,
        ),
        (
            GOALS,
            "export function validateParameters(",
            "\n}\n",
            0x154b_ce25_8bbd_1e44,
        ),
        (
            GOALS,
            "    lifecycle: specification.lifecycle ??",
            "\n",
            0x54bb_3315_dbaa_d08e,
        ),
        (
            SHIPPING_TERMS,
            "const shipping = (rule: RepricingRule) =>",
            "\nconst amount = z",
            0x0733_7c6a_aae8_da3d,
        ),
        (
            NET_SHIPPING,
            "function meanCents(",
            "",
            0xf11e_1082_ae91_9e20,
        ),
        (
            EVIDENCE,
            "export async function readShippingEvidencePage(",
            "",
            0x9252_6282_15e4_d504,
        ),
        (
            ENGINE,
            "export const REPRICING_ENGINE_LAUNCH_POLICY_VALUE =",
            "",
            0x109c_f00a_ad4b_cfda,
        ),
        (
            CONTROLS,
            "export async function getRepricingBudget(",
            "\n}\n",
            0xf3b1_3c5e_4c74_9283,
        ),
        (
            ACTIVITY_ROUTES,
            "    attention: async (",
            "\n  };\n",
            0xc98d_8ec5_f3ed_1404,
        ),
        (
            ACTIVITY_ROUTES,
            "  const requirePricingView: ",
            "\n  app.get(\"/:policyId/activity\"",
            0x8ef8_1b8b_5ba2_7669,
        ),
        (
            ACTIVITY,
            "export async function getRepricingAttentionSummary(",
            "\n}\n",
            0xa612_0e6b_f4a6_bc54,
        ),
        (
            ACTIVITY_ROUTES,
            "    activity: async (",
            "\n    attention: async (",
            0x9d34_fac4_1d8f_4900,
        ),
        (
            ACTIVITY_ROUTES,
            "  app.get(\"/:policyId/activity\", async (c) => {",
            "\n  });\n",
            0xf8e9_2796_eac1_a900,
        ),
        (
            ACTIVITY,
            "const activityFromSql =",
            "\nexport async function getRepricingAttentionSummary(",
            0x27dc_1338_6abe_d41b,
        ),
        (
            NAMED,
            "export async function withListingNames<",
            "",
            0xa916_2ac9_1921_7646,
        ),
        (
            BENEFIT,
            "export function withShippingBenefit(",
            "",
            0x54c2_818e_d751_d2f6,
        ),
        (
            POLICY_QUERIES,
            "export async function getAccountRepricingPolicy(",
            "\n}\n",
            0x1a26_d15d_70f2_6630,
        ),
        (
            MARKETPLACE_NAMES,
            "export async function readSellerListingNames(",
            "",
            0x3475_a8cf_8c4b_5905,
        ),
        (
            MANAGEMENT,
            "export const REPRICING_MANAGEMENT_LAUNCH_POLICY_VALUE",
            "",
            0xc499_cf61_5d66_d300,
        ),
        (
            POLICY_ROUTES,
            "  app.get(\"/categories\", async (c) =>",
            ";\n",
            0xe8e5_061a_82a3_a7d0,
        ),
        (
            POLICY_ROUTES,
            "  app.get(\"/authoring-prerequisites\", async (c) => {",
            "\n  });\n",
            0x84e2_5000_da1a_e9ae,
        ),
        (
            RUNTIME,
            "const CATEGORY_ANCESTRY_TIMEOUT_MS =",
            "\n",
            0x32dc_d9bd_cc35_3b0c,
        ),
        (
            RUNTIME,
            "  const readCategoryAncestry = async (",
            "\n  };\n",
            0x6f8b_28dc_35b7_433f,
        ),
        (
            RUNTIME,
            "    listCategories: async (accountId) => {",
            "\n    },\n",
            0x3bef_a221_0e2c_61e0,
        ),
        (
            RUNTIME,
            "    getAuthoringPrerequisites: async (accountId) => {",
            "\n    },\n",
            0xcf31_efff_3e70_2aff,
        ),
        (
            CONTROLS,
            "export async function getRepricingAuthoringFacts(",
            "\n}\n",
            0x2cd5_c2d7_16e4_cea5,
        ),
        (
            CONTROLS,
            "export async function listRepricingCategories(",
            "\n}\n",
            0x220e_94fc_cb07_c14b,
        ),
        (
            LABELS,
            "/** A name as its words,",
            "",
            0xa185_bd89_a777_f9b6,
        ),
        (
            CATALOG_CATEGORIES,
            "const CATEGORY_ANCESTOR_LIMIT =",
            "\n}\n",
            0x8602_470e_0419_011a,
        ),
        (
            INTENT,
            "export const repricingPresetKnobs:",
            "\nexport type AuthoringBody =",
            0x400f_609c_d131_c031,
        ),
        (
            INTENT,
            "function canonical(",
            "\nexport function bindGoalAuthoringIntent<",
            0x401a_1f6c_d3a9_3ac7,
        ),
        (
            ADOPTION,
            "export function goalAdoptions(",
            "",
            0xb4de_282c_18c6_631b,
        ),
        (
            DRY_RUN_ROUTES,
            "  app.use(\"*\", async (c, next) => {",
            "\n  });\n",
            0x8724_0f9e_6d10_2674,
        ),
        (
            DRY_RUN_ROUTES,
            "  app.post(\"/\", async (c) => {",
            "\n  });\n",
            0xaecd_a677_b3c0_79bc,
        ),
        (
            DRY_RUN_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x42ab_cf6f_e48e_2ad4,
        ),
        (
            DRY_RUN_ROUTES,
            "  app.get(\"/:dryRunId\", async (c) => {",
            "\n  app.get(\"/:dryRunId/events\"",
            0xdceb_8b62_499a_8d1c,
        ),
        (
            DRY_RUN_ROUTES,
            "function parseLimit(",
            "",
            0x87d3_73c0_553a_28be,
        ),
        (
            DRY_RUNS,
            "function publicDryRun(",
            "\n}\n",
            0x2eca_cd54_17b7_27e5,
        ),
        (DRY_RUNS, "const columns =", "\n\n", 0xe68f_ed76_68a7_5860),
        (
            DRY_RUNS,
            "export function validateRepricingDryRunBody(",
            "\n}\n",
            0xc30c_a8b7_5fa2_f76a,
        ),
        (
            DRY_RUNS,
            "  const enqueueDryRun = async (",
            "\n  };\n",
            0x26fd_ab3e_7881_79c1,
        ),
        (
            DRY_RUNS,
            "  const getDryRun = async (",
            "\n  };\n",
            0x7936_f059_1d12_9207,
        ),
        (
            DRY_RUNS,
            "  const listDryRuns = async (",
            "\n  const listDryRunEvents =",
            0xdd07_f598_c9e3_75bc,
        ),
        (
            RECOMMENDATION_ROUTES,
            "function requireRecommendationAccess(",
            "\n}\n",
            0xce9b_d815_1f84_d606,
        ),
        (
            RECOMMENDATION_ROUTES,
            "  app.get(\"/recommendations\", async (c) => {",
            "\n  });\n",
            0x1e81_9fd5_6d5c_c5e9,
        ),
        (
            RECOMMENDATION_ROUTES,
            "  app.get(\"/recommendations/:id\", async (c) => {",
            "\n  });\n",
            0xb224_039d_df79_2ee6,
        ),
        (
            RECOMMENDATION_ROUTES,
            "  app.get(\"/recommendation-jobs/:jobId\", async (c) => {",
            "\n  });\n",
            0x4578_a0a1_79d9_18de,
        ),
        (
            RECOMMENDATION_RUNTIME,
            "export function toPricingRecommendationJobStatus(",
            "\n}\n",
            0xbce9_4a58_ab24_c666,
        ),
        (
            RECOMMENDATION_QUERIES,
            "function mapAccountRecommendation(",
            "\nexport async function listAccountRecommendationsByIds(",
            0x4287_6835_01a9_ac38,
        ),
        (
            ROLLUP_ROUTES,
            "const ROLLUP_GRANULARITIES",
            "",
            0xcf26_12e0_5613_1334,
        ),
        (
            ROLLUP_RUNTIME,
            "    getProductRollupSeries: async (params) =>",
            "\n    getMarketStateSnapshotSeries:",
            0x2f12_cdaa_2b52_58f7,
        ),
        (
            ROLLUP_RUNTIME,
            "    getProductMarketStatsSnapshot: async (params) => {",
            "\n    },\n",
            0xf477_64ca_35af_2e88,
        ),
        (
            ROLLUP_QUERIES,
            "export async function getProductRollupSeries(",
            "\nexport type MarketStateSnapshotPoint =",
            0x2e08_0968_1d3d_0bc8,
        ),
        (
            ROLLUP_QUERIES,
            "export async function getLatestMarketStateSnapshot(",
            "\nexport type ProductMarketAggregate =",
            0x429b_2c18_9f02_0d34,
        ),
        (
            ROLLUP_QUERIES,
            "export async function getProductMarketAggregate(",
            "\n}\n",
            0x8d6a_139c_70b3_c98c,
        ),
        (
            HYGIENE,
            "export const MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE",
            "",
            0x97d6_7bf8_aab8_96ca,
        ),
        (
            DISPLAY,
            "export const MARKET_ANALYTICS_DISPLAY_LAUNCH_POLICY_VALUE",
            "",
            0x6298_2042_ea5b_89ee,
        ),
        (
            MARKET_PAGE_ROUTES,
            "  app.get(\"/:slug\", async (c) => {",
            "\n  return app;",
            0xe556_5ed5_247f_5c7e,
        ),
        (
            MARKET_PAGE_RUNTIME,
            "    getPublicMarketPage: async (slugOrId) => {",
            "\n    },\n",
            0x031c_2e3c_c21a_99f0,
        ),
        (
            MARKET_PAGE_QUERIES,
            "export async function getPricingCatalogItemBySlugOrId(",
            "",
            0xae99_322d_6c9b_e0e7,
        ),
        (
            BULK_ROUTES,
            "function requireBulkRepriceAccess(",
            "\n}\n",
            0xc32b_da13_a17f_e63d,
        ),
        (
            BULK_ROUTES,
            "  app.use(\"*\", async (c, next) => {",
            "\n  app.get(\"/template.csv\"",
            0x715c_588a_2368_fa9e,
        ),
        (
            BULK_ROUTES,
            "  app.get(\"/jobs/:jobId\", async (c) => {",
            "\n  });\n",
            0x7636_27b4_25a9_2066,
        ),
        (
            BULK_RUNTIME,
            "/** The counts of an ended job",
            "\nconst BULK_REPRICE_CANCELLED_ERROR",
            0x11cf_24cd_789b_815f,
        ),
        (
            BULK_RUNTIME,
            "function endedJobMessage(",
            "\n}\n",
            0xc040_7426_497e_6ccb,
        ),
        (
            BULK_RUNTIME,
            "  async function withRowCounts(",
            "\n  async function settleCancelledRows(",
            0xa11d_e636_8e5a_8625,
        ),
        (
            BULK_POLICY,
            "export const BULK_REPRICE_INGESTION_LAUNCH_POLICY_VALUE",
            "",
            0x4058_cc5f_0544_128b,
        ),
        (
            BULK_QUERIES,
            "export async function summarizeBulkRepriceRowOutcomes(",
            "\n}\n",
            0xcdd3_efde_98c6_36ee,
        ),
        (
            JOBS,
            "export function toDurableJobPublicSnapshot<",
            "\n}\n",
            0x1f55_e585_a726_27bf,
        ),
        (
            RESOLVER,
            "  async function resolvePolicy<Value>(",
            "\n  }\n",
            0xecf8_65a7_db55_cf30,
        ),
        (
            RESOLVER,
            "export function pickEffectiveCandidate<",
            "",
            0x1811_7bf3_7274_a71d,
        ),
        (
            DOCUMENTS,
            "export async function listActivePolicyDocuments(",
            "\n}\n",
            0xb3fb_1f97_1f82_6e34,
        ),
        (
            HEALTH_ROUTES,
            "  app.use(\"*\", async (c, next) => {",
            "\n  });\n",
            0xd03b_dcbd_ec94_8823,
        ),
        (
            HEALTH_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x4a57_110f_7077_62e8,
        ),
        (
            HEALTH_ROUTES,
            "  app.post(\"/:policyId/compute\", async (c) => {",
            "\n  app.post(\"/:policyId/apply-goal\"",
            0x1ade_7319_6773_7621,
        ),
        (
            HEALTH_SERVICES,
            "    compute: async (",
            "\n    applyGoal: async (",
            0xe2ae_cb1b_745e_6a5d,
        ),
        (
            HEALTH_SERVICES,
            "  const readWhatIf = async (",
            "\n  };\n",
            0x78a8_8cdb_83db_8bdc,
        ),
        (
            HEALTH_SERVICES,
            "  const currentTarget = async (",
            "\n  return {\n",
            0xc34d_152e_af8c_982a,
        ),
        (
            HEALTH_SERVICES,
            "    getHealth: async (",
            "\n    compute: async (",
            0xe316_8bfe_1563_8793,
        ),
        (
            HEALTH_SERVICES,
            "function createRequestScopedEconomicsResolver(",
            "\nexport type PricingHealthData =",
            0x0c52_4e83_b2c1_c376,
        ),
        (
            COMPARISON,
            "export const attentionOrder =",
            "\n",
            0x896b_7c45_779d_29e3,
        ),
        (
            COMPARISON,
            "export function selectableGoalChoices(",
            "",
            0xe5d3_743b_b02b_58a2,
        ),
        (
            HEALTH_QUERIES,
            "export async function readComparisonFacts(",
            "",
            0xcdfa_d302_1565_8f83,
        ),
        (
            GRADES,
            "export function discloseForecastGrade(",
            "",
            0x514b_4191_edde_d47f,
        ),
        (
            WHAT_IF,
            "export function createPricingHealthWhatIfAdapter(",
            "",
            0x4419_895f_1a45_bc19,
        ),
        (
            CYCLE,
            "export function capitalCycle(",
            "",
            0x251a_2889_566a_178b,
        ),
        (
            ASSEMBLE,
            "export async function assemblePortfolio",
            "",
            0x9079_7afe_9659_d906,
        ),
        (
            LEDGER,
            "export const FORECAST_LEDGER_LAUNCH_POLICY_VALUE",
            "",
            0x5937_ddbc_4f73_9f01,
        ),
        (
            LEDGER_RULES,
            "export function gradingRulesVersion(",
            "\n}\n",
            0xc522_e40c_9b4e_bf1e,
        ),
        (
            LEDGER_QUERIES,
            "export async function listForecastGrades(",
            "\n}\n",
            0xf965_7d4a_1e7f_d029,
        ),
        (
            LEDGER_RUNTIME,
            "  const listGoalAdoptions = async (",
            "\n  };\n",
            0x8e81_9566_4f22_f06b,
        ),
        (
            LEDGER_RUNTIME,
            "export function latestGradePair(",
            "\n}\n",
            0x72e6_8f69_e4d6_68df,
        ),
        (
            DRY_RUNS,
            "export function canonicalJson(",
            "\n}\n",
            0xe1bc_0561_ade2_f94e,
        ),
        (
            DRY_RUNS,
            "export function hashRepricingDryRunBody(",
            "\n}\n",
            0x62a7_0755_1840_4341,
        ),
        (
            RECOMMENDATION_QUERIES,
            "export async function readCatalogItemProductLineInputs(",
            "\n}\n",
            0x4060_1269_253f_c675,
        ),
        (
            ECONOMICS_ROUTES,
            "  // Everything here changes",
            "\n  });\n",
            0x9ccc_9629_384d_24f0,
        ),
        (
            ECONOMICS_ROUTES,
            "  app.post(\"/overrides/set\", async",
            "\n  return app;",
            0x063e_3345_2d6e_a9a3,
        ),
        (
            ECONOMICS_ROUTES,
            "async function executeOverride(",
            "",
            0x2282_f551_3b3d_bac5,
        ),
        (
            ECONOMICS_REQUESTS,
            "export function parseAuthenticatedSetEconomicsOverrideRequest(",
            "",
            0x2c69_8a41_8820_35fd,
        ),
        (
            OVERRIDE_RUNTIME,
            "    execute: async ({ key, command, context }) => {",
            "\n    loadAt: ",
            0x29ef_e564_e541_4840,
        ),
        (
            OVERRIDE_RUNTIME,
            "export function economicsOverrideStreamId(",
            "",
            0x2209_92bd_84ea_cdf6,
        ),
        (
            OVERRIDES,
            "export function initialEconomicsOverridesState(",
            "\nexport function applyEconomicsOverrides(",
            0xe11b_7fff_32a0_6eee,
        ),
        (OVERRIDES, "function event(", "", 0x253e_bf73_2f41_a305),
        (
            ECONOMICS,
            "export function parseEconomicsScope(",
            "\nexport function parseMoney(",
            0x413f_c995_c905_28b7,
        ),
        (
            ECONOMICS,
            "export function requireRfc3339Instant(",
            "\nexport function requireBasisPoints(",
            0xceeb_af12_29fc_230c,
        ),
        (
            ECONOMICS,
            "export function requireClosedRecord<",
            "\nfunction assertEconomicsFact<",
            0xa523_e89b_6988_07ca,
        ),
        (
            RECOMMENDATION_ROUTES,
            "function errorMessage(",
            "\n}\n",
            0xc41f_2208_4053_af36,
        ),
        (
            RECOMMENDATION_ROUTES,
            "const MAX_RECOMMENDATIONS_PER_REQUEST = 250;",
            "\nexport function createAccountRecommendationRoutes(",
            0xad92_9101_6101_e12c,
        ),
        (
            RECOMMENDATION_ROUTES,
            "  app.post(\"/recommendations/:id/publish\", async (c) => {",
            "\n  app.get(\"/recommendation-jobs/:jobId\"",
            0x1950_8a88_6f07_8e58,
        ),
        (
            RECOMMENDATION_RUNTIME,
            "const JOB_KINDS: ",
            "\n};\n",
            0x4744_e246_2696_c2db,
        ),
        (
            RECOMMENDATION_RUNTIME,
            "    publishRecommendation: async (",
            "\n    },\n",
            0x4020_f131_9e24_66ed,
        ),
        (
            RECOMMENDATION_RUNTIME,
            "    enqueueRecommendationJob: async (",
            "\n    },\n",
            0x5f86_5d51_6f44_6803,
        ),
        (
            RECOMMENDATION_RUNTIME,
            "function pricingJobProgress(",
            "\n}\n",
            0xb1bc_c638_1655_8fa5,
        ),
        (
            RECOMMENDATION_RUNTIME,
            "function pricingRecommendationCommandSnapshot(",
            "\n}\n",
            0x4660_d89d_4e2a_98d2,
        ),
        (
            RECOMMENDATION_RUNTIME,
            "function createPricingRecommendationJobId(",
            "\n}\n",
            0x4258_3691_065c_b8d6,
        ),
        (
            RECOMMENDATION_RUNTIME,
            "function uniqueRecommendationIds(",
            "\n}\n",
            0xddf1_b757_5652_1c84,
        ),
        (
            RECOMMENDATION,
            "export const initialPricingRecommendationState",
            "\n};\n",
            0x919f_2860_dd72_f184,
        ),
        (
            RECOMMENDATION,
            "    case \"PublishRecommendation\":\n",
            "\n    case \"ProposeRecommendation\": {",
            0x1ec4_b7a0_1508_1387,
        ),
        (
            RECOMMENDATION,
            "export const evolvePricingRecommendation:",
            "",
            0x81be_f712_a3eb_2ee4,
        ),
        (
            JOBS,
            "  async function appendEvent(",
            "\n  return {\n    enqueue:",
            0xf88e_c7e7_78fc_489f,
        ),
        (
            JOBS,
            "    enqueue: async (input) => {",
            "\n    claimNext:",
            0xc2ac_a4e1_d5d2_83e5,
        ),
        (
            JOBS,
            "export async function emitDurableJobWorkSignal(",
            "\n}\n",
            0x2c11_2d8a_9573_7616,
        ),
        (
            WORK_UNITS,
            "    enqueue: async (input) => {",
            "\n    claimNext:",
            0xb5a1_c543_6c5b_8e25,
        ),
        (
            ACTOR,
            "export function createActorEventStoreContext(",
            "\n}\n",
            0xbffd_d5fe_f99b_bd9e,
        ),
        (
            POLICY_ROUTES,
            "  app.post(\"/presets/compile\", async (c) => {",
            "\n  app.post(\"/\", async (c) => {",
            0xd62d_0d46_125a_5555,
        ),
        (
            POLICY_ROUTES,
            "function presetInput(",
            "",
            0x91e0_9849_63c2_5f3e,
        ),
        (
            CONTROLS,
            "export async function previewRepricingScope(",
            "",
            0xabf5_1519_722a_b058,
        ),
        (
            SCHEMA,
            "export function scopeMatchSql(",
            "\nexport const pricingRepricingHaltSchemaSql",
            0x90bf_42d9_cf90_509e,
        ),
        (
            ENGINE_QUERIES,
            "export const repricingCandidateCte =",
            "\nconst productKeysCte",
            0xe126_6530_1e74_6b0d,
        ),
        (
            BULK_ROUTES,
            "  app.get(\"/template.csv\", (c) =>",
            "\n  );\n",
            0x0a5d_3668_c529_5b41,
        ),
        (
            BULK_ROUTES,
            "  app.get(\"/jobs/:jobId/results.csv\", async (c) => {",
            "\n  });\n",
            0xffb3_c30c_9411_b30f,
        ),
        (
            BULK_RUNTIME,
            "  /** The rows of an ended job include",
            "\n  const processNextBulkRepriceJob:",
            0xb082_5437_44b8_af86,
        ),
        (
            BULK_OUTCOMES,
            "export function unresolvedBulkRepriceRow(",
            "\n}\n",
            0xcf57_4a85_1a4b_80e6,
        ),
        (
            BULK_CSV,
            "export const BULK_REPRICE_CSV_HEADERS =",
            "\n",
            0x064b_88dd_5236_f726,
        ),
        (
            BULK_CSV,
            "export function buildBulkRepriceCsvTemplate(",
            "\nfunction validateRow(",
            0xe35f_566d_cc5d_7e7a,
        ),
        (
            BULK_CSV,
            "function csvCell(",
            "\nfunction parseRecords(",
            0xaf54_560e_5bf4_526d,
        ),
        (
            BULK_QUERIES,
            "export async function listBulkRepriceRows(",
            "\n}\n",
            0xb059_2a4e_9346_99bd,
        ),
        (
            BULK_ROUTES,
            "function refusalResponse(",
            "\n}\n",
            0x754a_ae1e_6675_1557,
        ),
        (
            BULK_ROUTES,
            "async function parseCreateJobRequest(",
            "\n}\n",
            0x47f8_ac24_3f62_996a,
        ),
        (
            BULK_ROUTES,
            "  app.post(\"/\", async (c) => {",
            "\n  });\n",
            0x1535_dd96_1ad9_ae06,
        ),
        (
            BULK_ROUTES,
            "  app.post(\"/jobs/:jobId/cancel\", async (c) => {",
            "\n  });\n",
            0x5627_28ba_d471_2f9c,
        ),
        (
            BULK_RUNTIME,
            "const BULK_REPRICE_ATTEMPT_KEY =",
            "\n/** One target attempt per job row",
            0xa593_313c_8150_ef07,
        ),
        (
            BULK_RUNTIME,
            "const ACTIVE_JOB_INDEX_NAME =",
            "\nfunction isEligibleListingStatus(",
            0xd3b0_51fb_2435_a509,
        ),
        (
            BULK_RUNTIME,
            "  async function loadInputRows(",
            "\n  /** An ended job",
            0xca83_0c03_98aa_1cd1,
        ),
        (
            BULK_RUNTIME,
            "  async function settleCancelledRows(",
            "\n  /** The rows of an ended job include",
            0x3e8e_f2a2_c54c_39aa,
        ),
        (
            BULK_OUTCOMES,
            "export function storableMoneyOrNull(",
            "",
            0x6b77_e4fc_eb11_1bfb,
        ),
        (
            BULK_CSV,
            "const MONEY_PATTERN =",
            "\n",
            0xaf7b_b66c_adc8_9d47,
        ),
        (
            BULK_CSV,
            "function validateRow(",
            "\nfunction csvCell(",
            0x4305_0d82_8393_f050,
        ),
        (
            BULK_CSV,
            "function parseRecords(",
            "",
            0x6d95_d91f_85bc_2133,
        ),
        (
            BULK_QUERIES,
            "export async function upsertBulkRepriceRows(",
            "\n}\n",
            0xf5e8_b860_ddca_8b47,
        ),
        (
            BULK_QUERIES,
            "export async function listSettledBulkRepriceRowNumbers(",
            "\n}\n",
            0x59cd_7757_b5ce_b438,
        ),
        (
            BULK_QUERIES,
            "export async function checkBulkRepriceCreateRateLimit(",
            "\n}\n",
            0x9edd_e6cf_827b_94d6,
        ),
        (
            JOBS,
            "    cancel: async (input) => {",
            "\n    waitForEvents:",
            0x6581_8115_5f33_ddf9,
        ),
        (
            POLICY_ROUTES,
            "  app.onError((error, c) => {",
            "\n  });\n",
            0xaf3f_6e24_063b_ac4a,
        ),
        (
            POLICY_ROUTES,
            "  app.post(\"/halt\", async (c) => {",
            "\n  });\n",
            0x7594_03b5_d3f7_5b54,
        ),
        (
            POLICY_ROUTES,
            "  app.post(\"/\", async (c) => {",
            "\n  });\n",
            0xabcb_4e95_6326_7d0f,
        ),
        (
            POLICY_ROUTES,
            "  app.post(\"/:policyId/shipping-terms\", async (c) => {",
            "\n}\n",
            0x8244_ee8c_f245_7801,
        ),
        (
            RUNTIME,
            "  const policyAggregate = (",
            "\n  const loadOwnedRepricingPolicy =",
            0xcda9_f563_f075_b2d9,
        ),
        (
            RUNTIME,
            "  const requireHaltReleased = (",
            "\n  });\n",
            0x4d89_b65d_b0fa_cd01,
        ),
        (
            RUNTIME,
            "    executeOwnedRepricingPolicy: async ({",
            "\n    getPolicyConfigurationStatus: async (",
            0xb64c_01f0_2614_a853,
        ),
        (
            RUNTIME,
            "    retryPolicyConfiguration: (accountId,",
            "\n    getBudget:",
            0xe2f2_c0b4_a5cc_e6ca,
        ),
        (
            ACTIVATION,
            "  const codec = createPassthroughDomainEventCodec<",
            "\n}\n",
            0x5fe7_7515_c0c9_c690,
        ),
        (
            CONFIGURATION,
            "const sourceIncarnation =",
            "\ntype RequestRow =",
            0x31a8_c067_0801_c4b8,
        ),
        (
            CONFIGURATION,
            "export const repricingStandingKey =",
            "\nexport async function restoreClosedRepricingStanding(",
            0xdcf8_80a3_787c_f754,
        ),
        (
            CONFIGURATION,
            "export function createRepricingConfigurationEpochStore(",
            "\n  async function head(",
            0xdff5_5153_8ba5_607d,
        ),
        (
            CONFIGURATION,
            "const CLEARS_UNSTORABLE =",
            "\n}\n",
            0x511d_511f_158e_28d8,
        ),
        (
            CONFIGURATION,
            "  async function waitingRequest(",
            "\n  return {\n    captureAccount,",
            0x0df0_0f01_659a_22cb,
        ),
        (
            CONFIGURATION,
            "    async retry<State>(",
            "\n    async status<State>(",
            0xa459_a7ba_40ff_a8ce,
        ),
        (
            DOMAIN,
            "function isPolicyBodyUnchanged(",
            "\n}\n",
            0xbbaf_e71d_5b2f_038e,
        ),
        (
            DOMAIN,
            "    case \"ReviseRepricingPolicy\": {",
            "\nexport const evolveRepricingPolicy:",
            0xc656_cc64_9e7e_5e13,
        ),
        (
            HALT,
            "export const decideRepricingHalt:",
            "\nexport const evolveRepricingHalt:",
            0x2adb_5001_3e36_412b,
        ),
        (
            SHIPPING_TERMS,
            "const amount = z",
            "",
            0x01ed_48b8_5f57_af31,
        ),
        (
            INTENT,
            "export function bindGoalAuthoringIntent<",
            "",
            0x210d_3b8f_3d19_bf64,
        ),
        (
            HEALTH_ROUTES,
            "  app.post(\"/:policyId/apply-goal\", async (c) => {",
            "",
            0xf51d_c664_784c_debb,
        ),
        (
            BULK_ROUTES,
            "  app.get(\"/jobs/:jobId/events\", async (c) => {",
            "\n  });\n",
            0x5f27_3194_1890_98e8,
        ),
        (
            BULK_RUNTIME,
            "    listJobEvents: (jobId,",
            "\n    cancelJob,",
            0xd233_8f1c_520b_d236,
        ),
        (
            RECOMMENDATION_ROUTES,
            "  app.get(\"/recommendation-jobs/:jobId/events\", async (c) => {",
            "\n  });\n",
            0xe086_1a48_f691_e398,
        ),
        (
            RECOMMENDATION_RUNTIME,
            "    listRecommendationJobEvents: (jobId,",
            "\n",
            0xad49_5bd4_c98a_fc27,
        ),
        (
            DRY_RUN_ROUTES,
            "  app.get(\"/:dryRunId/events\", async (c) => {",
            "\n  });\n",
            0x6e11_c7e2_c25c_954b,
        ),
        (
            DRY_RUNS,
            "  const listDryRunEvents = async (",
            "\n  const processNextDryRunJob =",
            0x1118_7aa4_c841_20d1,
        ),
        (
            JOBS,
            "    listEvents: async (jobId, afterSequence = 0) => {",
            "\n    },\n",
            0x51a3_471b_ecde_444f,
        ),
        (
            HEALTH_SERVICES,
            "    applyGoal: async (",
            "\nfunction createRequestScopedEconomicsResolver(",
            0xaf64_932b_d970_dedd,
        ),
    ];
    let moved: Vec<String> = pins
        .iter()
        .filter_map(|&(source, from, to, pin)| {
            let now = hash(&part(source, from, to));
            (now != pin).then(|| format!("{pin:#x} {from} {now:#018x}"))
        })
        .collect();
    assert_eq!(moved, [""; 0]);
}

/// What an agent is told of an address that names no card, and of a card for nobody's account.
#[test]
fn an_agent_is_refused_in_the_same_words() {
    for words in [agents::UNSUPPORTED, agents::NO_ACCOUNT] {
        let thrown = format!("throw new Error(\"{words}\");");
        assert!(RECOMMENDATION_AGENTS.contains(&thrown), "{words}");
    }
}

const BASE: &str = "/api/marketplace";

/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 9] = [
    ("createPricingHealthRoutes", HEALTH_ROUTES),
    ("createRepricingDryRunRoutes", DRY_RUN_ROUTES),
    ("createRepricingActivityRoutes", ACTIVITY_ROUTES),
    ("createRepricingPolicyRoutes", POLICY_ROUTES),
    ("createAccountRecommendationRoutes", RECOMMENDATION_ROUTES),
    ("createEconomicsRoutes", ECONOMICS_ROUTES),
    ("createMarketRollupsRoutes", ROLLUP_ROUTES),
    ("createPublicMarketPageRoutes", MARKET_PAGE_ROUTES),
    ("createBulkRepriceIngestionRoutes", BULK_ROUTES),
];

/// The paths a function registers for a method, with its parameters as a rule writes them.
fn registered(method: &str, under: &str, code: &str) -> Vec<String> {
    let registered = code.split(method).skip(1);
    registered
        .map(|rest| {
            let path = rest.split('"').nth(1).unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            format!("{BASE}{under}{}", path.trim_end_matches('/'))
        })
        .collect()
}

/// A route the TypeScript gains must be moved here.
#[test]
fn every_route_is_here() {
    let mounts = part(API, "export function buildPricingApi(", "\n}\n");
    let mounts: String = mounts.split_whitespace().collect();
    let (mut offered, mut changes) = (Vec::new(), Vec::new());
    let mut mounted = Vec::new();
    for route in mounts.split("app.route(\"").skip(1) {
        let (under, rest) = route.split_once("\",").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        let mut parts = PARTS.iter();
        let (_, source) = parts
            .find(|(name, _)| *name == function)
            .unwrap_or_else(|| panic!("{function} is not known here"));
        let code = part(source, &format!("export function {function}("), "\n}\n");
        // Another way to register a route would go unseen.
        for unseen in [
            "app.on(",
            "app.all(",
            "app.put(",
            "app.patch(",
            "app.delete(",
            ".basePath(",
        ] {
            assert!(!code.contains(unseen), "{function} {unseen}");
        }
        offered.extend(registered("app.get(", under, &code));
        changes.extend(registered("app.post(", under, &code));
        mounted.push(function);
    }
    assert_eq!(mounted, PARTS.map(|(name, _)| name));
    let mount = CONTEXT.mount;
    for (method, mut offered) in [(Method::GET, offered), (Method::POST, changes)] {
        offered.sort_unstable();
        let rules = mount.rules.iter().filter(|rule| rule.method == method);
        let mut here: Vec<&str> = rules.map(|rule| rule.path).collect();
        here.sort_unstable();
        assert_eq!(here, offered);
    }
    let known = [Method::GET, Method::POST];
    assert!(mount.rules.iter().all(|rule| known.contains(&rule.method)));
}

/// Whether a path is one a pattern stands for, whose parameters begin with a brace or a colon.
fn takes(pattern: &str, path: &str) -> bool {
    let (wanted, given) = (pattern.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(['{', ':']) || wanted == given)
}

/// A filter the TypeScript gains or changes is one here as well.
#[test]
fn the_filters_ask_what_the_typescript_asks() {
    let skips = part(ACTIVITY, "const skipFilterSql = {", "\n}");
    let others = part(ACTIVITY, "export const activityFilterSql = {", "\n}");
    let written = skips.lines().chain(others.lines()).filter_map(|line| {
        let (name, sql) = line.trim().split_once(": \"")?;
        let sql = sql.strip_suffix("\",")?;
        Some((name.trim_matches('"').to_owned(), sql.to_owned()))
    });
    let mut written: Vec<(String, String)> = written.collect();
    let here = activity::filters().map(|(name, sql)| (name.to_owned(), sql));
    let mut here: Vec<(String, String)> = here.collect();
    written.sort_unstable();
    here.sort_unstable();
    assert_eq!(here, written);
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, its reactions included. None of
/// it is applied inside a request, which this host could not do. Their order is the one
/// `sortSubscriptionRunners` gives them, in which an answer names those that are behind.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let mut runners: Vec<&Value> = list(&graph["runners"]).iter().collect();
    runners.sort_by_key(|runner| {
        let name = |key: &str| runner[key].as_str().unwrap();
        let order = runner["order"].as_i64().unwrap();
        (order, name("sourceContextName"), name("projectionName"))
    });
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

/// A read waits for the projections that `context.json` names for its path by a table, and for all
/// of them where it names none. A change waits for none: it reads what it needs of the streams.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let [mount] = list(&context["apiMounts"]) else {
        panic!("one mount");
    };
    assert_eq!(mount["mountPath"], BASE);
    let routes = list(&mount["readFreshnessRoutes"]);
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    for rule in CONTEXT.mount.rules {
        let path = rule.path.strip_prefix(BASE).unwrap();
        if rule.method == Method::POST {
            assert_eq!(rule.waits, Waits::None, "{path}");
            continue;
        }
        let mut routes = routes.iter();
        let route = routes.find(|route| takes(route["routePath"].as_str().unwrap(), path));
        let Some(route) = route else {
            assert_eq!(rule.waits, Waits::All, "{path}");
            continue;
        };
        let Waits::On(on) = rule.waits else {
            panic!("{path}");
        };
        let owners = list(&route["dependencies"]).iter().map(|one| {
            assert!(one["targetContextName"].is_null(), "{path}");
            owner(&one["readModelTable"])
        });
        assert_eq!(on, owners.collect::<Vec<_>>(), "{path}");
    }
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    for (key, told) in [
        (
            "bulkRepriceIngestion.api.route.authentication.required",
            bulk::SIGNED_OUT,
        ),
        ("bulkRepriceIngestion.api.route.forbidden", bulk::FORBIDDEN),
        (
            "bulkRepriceIngestion.api.route.rate.limited",
            upload::LIMITED,
        ),
        (
            "bulkRepriceIngestion.api.route.request.failed",
            upload::UNREAD,
        ),
        (
            "bulkRepriceIngestion.api.route.job.not.found",
            bulk::NOT_FOUND,
        ),
        (
            "recommendations.api.route.authentication.required",
            bulk::SIGNED_OUT,
        ),
        ("recommendations.api.route.forbidden", bulk::FORBIDDEN),
        (
            "recommendations.api.route.recommendation.not.found",
            recommendations::NOT_FOUND,
        ),
        (
            "recommendations.api.route.job.not.found",
            recommendations::JOB_NOT_FOUND,
        ),
        (
            "marketRollups.api.route.currency.required",
            market::CURRENCY,
        ),
        (
            "marketRollups.api.route.from.and.to.must.be.iso.calendar",
            market::DAYS,
        ),
        (
            "marketRollups.api.route.invalid.granularity",
            market::GRANULARITY,
        ),
        (
            "publicMarketPages.api.route.market.page.not.found",
            market_pages::NOT_FOUND,
        ),
    ] {
        let line = format!("\"pricing.features.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    let requests = "\"pricing.features.recommendations.api.route";
    let most = requests::MOST;
    for (key, told) in [
        ("approved.prices.required", requests::UNAPPROVED.to_owned()),
        (
            "too.many",
            requests::TOO_MANY.replace(&most.to_string(), "{max}"),
        ),
    ] {
        let line = format!("{requests}.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    let line = format!("const MAX_RECOMMENDATIONS_PER_REQUEST = {most};");
    assert_eq!(RECOMMENDATION_ROUTES.matches(&line).count(), 1);
    for (source, told) in [
        (RECOMMENDATION_RUNTIME, requests::NONE),
        (RECOMMENDATION_RUNTIME, requests::QUEUED),
        (RECOMMENDATION_RUNTIME, requests::UNTOLD),
        (RECOMMENDATION, requests::UNKNOWN),
        (RECOMMENDATION, requests::NO_TIME),
        (DRY_RUN_ROUTES, dry_runs::REFUSED),
        (HEALTH_ROUTES, health::UNPARSED),
        (HEALTH_ROUTES, health::ONLY_GOALS),
        (BULK_RUNTIME, upload::EMPTY),
        (BULK_RUNTIME, upload::UNNAMED),
        (BULK_RUNTIME, upload::USED),
        (BULK_RUNTIME, upload::ACTIVE),
        (BULK_RUNTIME, upload::QUEUED),
        (BULK_RUNTIME, cancel::CANCELLED),
        (BULK_RUNTIME, cancel::CANCELLED_PROGRESS),
        (BULK_RUNTIME, cancel::CANCELLED_ROW),
        (BULK_RUNTIME, cancel::NOT_CANCELLED),
        (BULK_OUTCOMES, cancel::UNCONFIRMED_ROW),
    ] {
        assert_eq!(source.matches(&format!("\"{told}\"")).count(), 1, "{told}");
    }
    let runtime = BULK_RUNTIME.split_whitespace().collect::<Vec<_>>();
    let runtime = runtime.join(" ");
    for (name, told) in [
        ("BULK_REPRICE_UNCONFIRMED_ERROR", bulk::UNCONFIRMED),
        ("BULK_REPRICE_STOPPED_ERROR", bulk::STOPPED),
        ("BULK_REPRICE_SETTLED_ERROR", bulk::SETTLED),
    ] {
        let line = format!("const {name} = \"{told}\";");
        assert_eq!(runtime.matches(&line).count(), 1, "{name}");
    }
    for (source, key) in [
        (BULK_POLICY, policy::BULK),
        (MANAGEMENT, policy::MANAGEMENT),
        (ENGINE, policy::ENGINE),
        (HYGIENE, policy::HYGIENE),
        (DISPLAY, policy::DISPLAY),
        (LEDGER, policy::LEDGER),
    ] {
        let line = format!("policyKey: \"{key}\",");
        assert_eq!(source.matches(&line).count(), 1, "{key}");
    }
}

#[test]
fn a_stock_is_read_by_the_same_pages() {
    let line = format!("\n  pageSize: {},\n", crate::health::what_if::PAGE);
    assert_eq!(SOLVER.matches(&line).count(), 1);
}

/// Bulk prices refuse for themselves, and of the rest recommendations alone say why.
#[test]
fn a_refusal_has_a_message_where_the_typescript_has_one() {
    for rule in CONTEXT.mount.rules {
        let path = rule.path.strip_prefix(BASE).unwrap();
        let has_words = path.starts_with("/account/recommendation");
        let told = |message| has_words.then_some(message);
        assert_eq!(rule.refusals.signed_out, told(bulk::SIGNED_OUT), "{path}");
        assert_eq!(rule.refusals.forbidden, told(bulk::FORBIDDEN), "{path}");
        let is_bulk = path.starts_with("/account/bulk-reprice");
        assert_eq!(rule.access == Access::Optional, is_bulk, "{path}");
        let is_public = !path.starts_with("/account/");
        assert_eq!(rule.access == Access::Open, is_public, "{path}");
    }
}
