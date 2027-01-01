//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, alerts, decisions, flows, moderation, operators, participants, parties,
    policies::{self, Policy},
    policy_console, queue, remedies, remedy_policy, remedy_rules, remedy_terms, reported, saying,
    steps,
};
use chase_sets_api_mounts::{Access, Waits};
use chase_sets_policy_documents::{Definition, reads::Policy as _};
use http::Method;
use serde_json::Value;

mod attachments;
mod cases;
mod console;
mod evidence;
mod opening;

const API: &str = include_str!("../../../../api.ts");
const CONTEXT_JSON: &str = include_str!("../../../../context.json");
const WORKERS: &str = include_str!("../../../../tests/worker-graph.contract.json");
const SERVICES: &str = include_str!("../../services.ts");
const ERRORS: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/error-handler.ts");
macro_rules! words {
    ($file:literal) => {
        include_str!(concat!(
            "../../../../../../contracts/localization/locales/en/",
            $file
        ))
    };
}
const WORDS: &str = words!("experience.ts");
const LIMIT_WORDS: &str = words!("platform-operations.ts");
const DEADLINE_WORDS: &str = words!("support.ts");

macro_rules! feature {
    ($path:literal) => {
        include_str!(concat!("../../../../features/", $path))
    };
}
const EXPERIENCE: &str = feature!("platform-feedback/api/http.ts");
const FEEDBACK: &str = feature!("platform-feedback/api/runtime.ts");
const FEEDBACK_WORDS: &str = feature!("platform-feedback/domain/common.ts");
const FEEDBACK_RULES: &str = feature!("platform-feedback/domain/domain.ts");
const FEEDBACK_ROWS: &str = feature!("platform-feedback/read-model/queries.ts");
const REPORTED: &str = feature!("reported-content/api/http.ts");
const REPORT_SERVICES: &str = feature!("reported-content/api/runtime.ts");
const REPORT_ACTIONS: &str = feature!("reported-content/api/contracts.ts");
const REPORTS_TAKEN: &str = feature!("reported-content/api/acknowledgement.ts");
const ACTIONS: &str = include_str!("../../operator-action.ts");
const REPORTED_ROWS: &str = feature!("reported-content/read-model/queries.ts");
const ALERTS: &str = feature!("risk-alerts/api/http.ts");
const ALERT_SERVICES: &str = feature!("risk-alerts/api/runtime.ts");
const ALERT_ACTIONS: &str = feature!("risk-alerts/api/contracts.ts");
const ALERT_ROWS: &str = feature!("risk-alerts/read-model/queries.ts");
const TERMS: &str = feature!("commercial-terms-attention/api/routes.ts");
const DOC_REVIEWS: &str = feature!("public-doc-reviews/api/routes.ts");
const DOC_REVIEW_SERVICES: &str = feature!("public-doc-reviews/api/runtime.ts");
const DOC_REVIEW_ROWS: &str = feature!("public-doc-reviews/read-model/queries.ts");
const TERMS_ROWS: &str = feature!("commercial-terms-attention/read-model/queries.ts");
const DASHBOARD: &str = feature!("insights-dashboards/api/ops-http.ts");
const DASHBOARD_ROWS: &str = feature!("insights-dashboards/read-model/ops-queries.ts");
const SUPPORT: &str = feature!("support-requests/api/http.ts");
const LIMITS: &str = feature!("rate-limit-policy/api/rate-limit-policy-route.ts");
const LIMIT_VALUES: &str = feature!("rate-limit-policy/domain/rate-limit-policy.ts");
const DEADLINES: &str = feature!("support-requests/api/deadline-policy-route.ts");
const DEADLINE_VALUES: &str = feature!("support-requests/domain/support-deadline-policy.ts");
const CONSOLE: &str = feature!("policy-console/api/policy-console-route.ts");
const FLOWS: &str = feature!("support-requests/domain/flow-catalog.ts");
const CASES: &str = feature!("support-requests/api/route.ts");
const CASE_AGENTS: &str = feature!("support-requests/api/mcp.ts");
const CASE_ROWS: &str = feature!("support-requests/read-model/queries.ts");
const CASE_SERVICES: &str = feature!("support-requests/api/runtime.ts");
const CASE_ANSWERS: &str = feature!("support-requests/api/support-flow-projection.ts");
const CASE_PARTIES: &str = feature!("support-requests/read-model/party-request.ts");
const CASE_RULES: &str = feature!("support-requests/domain/domain.ts");
const CASE_WORDS: &str = feature!("support-requests/domain/common.ts");
const ATTEMPTS: &str = feature!("support-requests/domain/participant-attempt.ts");
const ATTEMPT_SERVICES: &str = feature!("support-requests/api/participant-runtime.ts");
const RETURN_HOURS: &str = feature!("support-requests/domain/return-flow-policy.ts");
const RETURNS: &str = feature!("support-requests/domain/return-ending.ts");
const APPROVALS: &str = feature!("support-requests/domain/remedy-approval.ts");
const REMEDIES: &str = feature!("support-requests/domain/remedy.ts");
const REMEDY_POLICY: &str = feature!("support-requests/domain/platform-remedy-policy.ts");
const ALERT_POLICY: &str = feature!("risk-alerts/domain/risk-alert-threshold-policy.ts");
const COHORT_POLICY: &str =
    feature!("seller-compliance-cohorts/domain/seller-compliance-cohort-policy.ts");
const REMEDY_OFFERS: &str = feature!("support-requests/domain/remedy-offer.ts");
macro_rules! contract {
    ($path:literal) => {
        include_str!(concat!("../../../../../../contracts/", $path))
    };
}
const COMMAND_KEYS: &str = contract!("primitives/command-key.ts");
const TYPED_IDS: &str = contract!("http/typed-id.ts");
const COVERAGE_FACTS: &str = contract!("event-core/platform-coverage-facts.ts");
const COVERAGE: &str = contract!("primitives/platform-coverage.ts");
const MONEY: &str = contract!("primitives/money.ts");
const FINDINGS: &str = feature!("support-requests/domain/responsibility.ts");
const LISTS: &str =
    include_str!("../../../../../../infrastructure/event-core-postgres/list-query.ts");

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

const ROUTE: &str = "\n  });\n";
const FUNCTION: &str = "\n}\n";

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            CASE_AGENTS,
            "function readRequiredString(",
            "",
            0xca1c_ba22_9078_1fcc,
        ),
        (
            EXPERIENCE,
            "function requireActor(",
            FUNCTION,
            0xff78_6a3e_32b6_2e20,
        ),
        (
            EXPERIENCE,
            "function relatedEntitiesFromQuery(",
            FUNCTION,
            0x31b4_dab9_8313_a295,
        ),
        (
            EXPERIENCE,
            "app.get(\"/prompt\", async (c) => {",
            ROUTE,
            0xf03c_2d19_55bf_4b35,
        ),
        (
            EXPERIENCE,
            "app.get(\"/\", async (c) => {",
            ROUTE,
            0x8c3a_7715_6138_31be,
        ),
        (
            EXPERIENCE,
            "app.get(\"/metrics\", async (c) => {",
            ROUTE,
            0x83de_a1c2_2735_6967,
        ),
        (
            EXPERIENCE,
            "function csvCell(",
            FUNCTION,
            0xe55c_f458_b7c2_18d8,
        ),
        (
            EXPERIENCE,
            "app.get(\"/export\", async (c) => {",
            ROUTE,
            0x3e6b_576d_0621_5cef,
        ),
        (
            EXPERIENCE,
            "app.get(\"/:id\", async (c) => {",
            ROUTE,
            0x055d_c4d5_4259_997c,
        ),
        (
            EXPERIENCE,
            "const CUSTOMER_IDENTITY_OVERRIDE_FIELDS =",
            "\nfunction relatedEntitiesFromQuery(",
            0x3fa0_a4d9_cf01_43d5,
        ),
        (
            EXPERIENCE,
            "function feedbackIdsFromBody(",
            FUNCTION,
            0xb535_ed01_5af0_7bd1,
        ),
        (
            EXPERIENCE,
            "function changeRefused(",
            FUNCTION,
            0xba79_471e_be2d_81a4,
        ),
        (
            EXPERIENCE,
            "function bodyRecord(",
            FUNCTION,
            0x7abc_5389_0c9a_c758,
        ),
        (
            EXPERIENCE,
            "app.post(\"/\", async (c) => {",
            ROUTE,
            0x352f_0f19_5abf_a37d,
        ),
        (
            EXPERIENCE,
            "app.post(\"/dismiss\", async (c) => {",
            ROUTE,
            0xac68_4796_1ce6_e304,
        ),
        (
            EXPERIENCE,
            "app.post(\"/bulk/review\", async (c) => {",
            ROUTE,
            0x34a5_18b2_a843_d151,
        ),
        (
            EXPERIENCE,
            "app.post(\"/bulk/archive\", async (c) => {",
            ROUTE,
            0xbc21_c504_84fb_fadb,
        ),
        (
            EXPERIENCE,
            "app.post(\"/:id/notes\", async (c) => {",
            ROUTE,
            0xcab5_3790_c048_1159,
        ),
        (
            EXPERIENCE,
            "app.post(\"/:id/review\", async (c) => {",
            ROUTE,
            0x4bb7_c3fc_8e57_eb2f,
        ),
        (
            EXPERIENCE,
            "app.post(\"/:id/archive\", async (c) => {",
            ROUTE,
            0x9c62_aaf2_d526_edd3,
        ),
        (
            FEEDBACK,
            "const SEVEN_DAYS_MS =",
            "\n",
            0x3862_f2bd_f577_b4a0,
        ),
        (
            FEEDBACK,
            "function snoozedUntil(",
            "\nexport function createPlatformFeedbackRuntime(",
            0x5fdb_6f17_aeec_f7f2,
        ),
        (
            FEEDBACK,
            "  async function ensureSubmissionAllowed(",
            "\n  }\n",
            0x8df0_9fb6_2910_558c,
        ),
        (
            FEEDBACK,
            "    const uniqueIds =",
            "\n  }\n",
            0x04c2_5a8a_9724_9769,
        ),
        (
            FEEDBACK,
            "    async submitPlatformFeedback(",
            "\n    async getPromptEligibility(",
            0x038b_a19d_6b36_3f3f,
        ),
        (
            FEEDBACK,
            "    async markReviewed(",
            "\n    listPlatformFeedback:",
            0x4308_1b39_044f_a795,
        ),
        (
            FEEDBACK_WORDS,
            "export function normalizeRequiredText(",
            "\nexport function normalizeWorkflow(",
            0xeb4e_d635_60c3_17fb,
        ),
        (
            FEEDBACK_RULES,
            "function normalizeOperatorNoteBody(",
            "",
            0xe481_07f3_5b05_3dae,
        ),
        (
            FEEDBACK,
            "const THIRTY_DAYS_MS =",
            "\n",
            0x1651_fcb3_a72e_0479,
        ),
        (
            FEEDBACK,
            "function submissionWindowStart(",
            FUNCTION,
            0x9aa3_0fc4_e195_56bf,
        ),
        (
            FEEDBACK,
            "async getPromptEligibility(",
            "\n    },\n",
            0xebf7_7140_faa3_f288,
        ),
        (
            FEEDBACK_WORDS,
            "export const platformFeedbackWorkflows =",
            ";\n",
            0x320f_7ea7_eda5_1f9e,
        ),
        (
            FEEDBACK_WORDS,
            "export function normalizeWorkflow(",
            FUNCTION,
            0x1e73_1b7b_1c63_0769,
        ),
        (
            FEEDBACK_WORDS,
            "export function normalizeRelatedEntities(",
            "",
            0x6835_bcf6_42d5_d563,
        ),
        (
            FEEDBACK_ROWS,
            "export const platformFeedbackExportColumns =",
            "",
            0xcce3_e2e2_0622_a36d,
        ),
        (
            REPORTED,
            "function requireActor(",
            FUNCTION,
            0x66dc_c0f7_50e3_14c5,
        ),
        (
            REPORTED,
            "app.get(\"/\", async (c) => {",
            ROUTE,
            0x919e_a76f_f77f_9f88,
        ),
        (
            REPORTED,
            "app.get(\"/metrics\", async (c) => {",
            ROUTE,
            0xa75b_6fd4_81c2_355e,
        ),
        (
            REPORTED,
            "app.get(\"/:targetType/:targetId\", async (c) => {",
            ROUTE,
            0xe1f0_1556_054e_0a64,
        ),
        (
            REPORTED,
            "const actionBodyKeys:",
            FUNCTION,
            0xa6ef_397c_02db_c7c6,
        ),
        (
            REPORTED,
            "function rejected(",
            FUNCTION,
            0x577a_d0ed_8caa_e781,
        ),
        (
            REPORTED,
            "app.post(\"/:targetType/:targetId/actions\", async (c) => {",
            ROUTE,
            0x4692_31e2_1cba_b54e,
        ),
        (
            REPORTED,
            "app.post(\"/:targetType/:targetId/acknowledge\", async (c) => {",
            ROUTE,
            0x5aa6_9c78_0cd3_1846,
        ),
        (
            REPORT_SERVICES,
            "function hasUnseenModerationAction(",
            "",
            0x534e_933e_1d34_c1f2,
        ),
        (
            REPORTS_TAKEN,
            "export function parseReportedContentAcknowledgement(",
            "",
            0xcadf_7d3f_6927_336d,
        ),
        (
            REPORT_ACTIONS,
            "export function parseReportedContentModerationCommand(",
            "\n/** Minimum reporter evidence",
            0xa066_53db_daf0_1a0c,
        ),
        (
            ACTIONS,
            "/** The header in which a page sends the id",
            "",
            0xd2f0_ba5a_b83f_d8d1,
        ),
        (
            REPORTED_ROWS,
            "const queuedRow =",
            "",
            0xf1f7_8698_9ef1_65ca,
        ),
        (
            ALERTS,
            "function requireActor(",
            FUNCTION,
            0xda14_fbe0_a1bc_b788,
        ),
        (
            ALERTS,
            "app.get(\"/\", async (c) => {",
            ROUTE,
            0xf3d2_fa8c_7b43_2da0,
        ),
        (
            ALERTS,
            "app.get(\"/metrics\", async (c) => {",
            ROUTE,
            0xa4f3_cd46_edd7_d43d,
        ),
        (
            ALERTS,
            "app.get(\"/:alertId\", async (c) => {",
            ROUTE,
            0xeb1d_b6bf_e0fd_31a1,
        ),
        (
            ALERTS,
            "function normalizeActionBody(",
            "\n/** Why the operator's",
            0x3aaa_5c37_c411_f246,
        ),
        (
            ALERTS,
            "function rejectionAnswer(",
            "\nexport function createRiskAlertRoutes(",
            0x12fb_bb60_240f_06b7,
        ),
        (
            ALERTS,
            "app.post(\"/:alertId/actions\", async (c) => {",
            ROUTE,
            0x9473_7013_73b9_c6bb,
        ),
        (
            ALERT_SERVICES,
            "async function hasUnseenAlertAction(",
            "",
            0xb379_c544_ffa4_1134,
        ),
        (
            ALERT_ROWS,
            "function pageParams(",
            "",
            0x4769_293c_05bf_e21a,
        ),
        (
            TERMS,
            "app.get(\"/\", async (c) => {",
            ROUTE,
            0x57c5_4df7_52ff_782c,
        ),
        (TERMS_ROWS, "function dateOnly(", "", 0x843a_b3a9_fc5b_e4f3),
        (
            DOC_REVIEWS,
            "function requireAccess(",
            "",
            0x0b3c_3e92_34e5_2b3d,
        ),
        (
            DOC_REVIEW_SERVICES,
            "export function createPublicDocReviewRuntime(",
            "",
            0xc12d_d5db_8a7a_a7ee,
        ),
        (
            DOC_REVIEW_ROWS,
            "function toQueueItem(",
            "",
            0x168b_14bc_b38e_d676,
        ),
        (
            DASHBOARD,
            "function requireActor(",
            FUNCTION,
            0xe9cc_5774_579e_b7e9,
        ),
        (
            DASHBOARD,
            "app.get(\"/reconciliation-runs\", async (c) => {",
            ROUTE,
            0x9f4b_7987_5d55_9940,
        ),
        (
            DASHBOARD_ROWS,
            "export async function listGmvReconciliationRuns(",
            "",
            0xefb9_8c89_6394_f567,
        ),
        (
            LIMITS,
            "function requireAccess(",
            FUNCTION,
            0x4c68_01c7_73a8_3670,
        ),
        (
            LIMITS,
            "app.get(\"/\", async (c) => {",
            ROUTE,
            0x3cb7_546d_aa6c_93c4,
        ),
        (
            LIMITS,
            "app.get(\"/:id\", async (c) => {",
            ROUTE,
            0x85a0_7bd3_e21b_cceb,
        ),
        (
            LIMITS,
            "function policyValueFromBody(",
            FUNCTION,
            0xb028_5939_cfbd_4bce,
        ),
        (
            LIMITS,
            "function documentCommandBody(",
            FUNCTION,
            0x27fe_a8c8_e55a_282f,
        ),
        (
            LIMITS,
            "app.post(\"/\", async (c) => {",
            ROUTE,
            0xe9f7_2613_821d_ef6f,
        ),
        (
            LIMITS,
            "app.put(\"/:id\", async (c) => {",
            ROUTE,
            0xfd9f_09ee_80c5_ab54,
        ),
        (
            DEADLINES,
            "function policyValueFromBody(",
            FUNCTION,
            0xfd5d_0f05_0fc0_ae46,
        ),
        (
            DEADLINES,
            "function documentCommandBody(",
            FUNCTION,
            0x27fe_a8c8_e55a_282f,
        ),
        (
            DEADLINES,
            "app.post(\"/\", async (c) => {",
            ROUTE,
            0x52a8_3e9f_bcfe_989e,
        ),
        (
            DEADLINES,
            "app.put(\"/:id\", async (c) => {",
            ROUTE,
            0x65b9_949f_aef4_fc55,
        ),
        (
            LIMIT_VALUES,
            "export const RATE_LIMIT_POLICY_DEFAULT_VALUE:",
            "\n/**\n * Applies",
            0xad1b_c9bd_37aa_e4d8,
        ),
        (
            DEADLINES,
            "function requireAccess(",
            FUNCTION,
            0x045f_f549_8ed3_fd18,
        ),
        (
            DEADLINES,
            "app.get(\"/\", async (c) => {",
            ROUTE,
            0xaed0_e27e_fe06_3615,
        ),
        (
            DEADLINES,
            "app.get(\"/:id\", async (c) => {",
            ROUTE,
            0x7bfd_7b0b_4d09_95ec,
        ),
        (
            DEADLINE_VALUES,
            "export const MIN_SUPPORT_DEADLINE_HOURS =",
            "\nfunction withCompiledOpenWindows(",
            0x2cbb_37e3_9f1b_0643,
        ),
        (ERRORS, "function isDomainError(", "", 0xfa5d_d11b_1c18_ba7f),
        (
            CASES,
            "function requireSupportAccess(",
            FUNCTION,
            0x9fab_7776_7227_2677,
        ),
        (
            CASES,
            "app.get(\"/ops\", async (c) => {",
            ROUTE,
            0xdbc1_d5c1_e820_74a7,
        ),
        (
            CASE_ROWS,
            "function operatorDeadline(",
            FUNCTION,
            0x43d4_5e2f_6b3f_a6eb,
        ),
        (
            CASE_ROWS,
            "const contestedCaseSql =",
            "\nconst detailSelect =",
            0x8be1_a705_f8c2_1e48,
        ),
        (
            CASE_ROWS,
            "function normalizePageParams(",
            "\nfunction withoutBuyerReturnLabel<",
            0x75b5_edf9_4775_1d34,
        ),
        (
            CASE_ROWS,
            "const SUPPORT_OPERATIONS_QUEUE_STATUSES =",
            "\nexport type SupportRequestReferenceRow =",
            0x8f32_47da_7525_80db,
        ),
        (
            APPROVALS,
            "export function remedyApprovalExpired(",
            "",
            0xd337_999e_cd49_fe9f,
        ),
        (
            FINDINGS,
            "export function normalizeSupportResolutionForReplay(",
            "",
            0x8650_52f7_bdcc_df5b,
        ),
        (
            LISTS,
            "export function escapeLikePattern(",
            FUNCTION,
            0x98c7_f3e3_e71a_a15c,
        ),
        (
            CASES,
            "app.get(\"/flows\", async (c) => {",
            ROUTE,
            0x3e5c_a85d_4571_bab2,
        ),
        (
            CASES,
            "app.get(\"/purchases\", async (c) => {",
            ROUTE,
            0xccfa_7425_1a4b_f158,
        ),
        (
            CASES,
            "app.get(\"/sales\", async (c) => {",
            ROUTE,
            0xe168_7e2c_e5ef_1cca,
        ),
        (
            CASES,
            "app.get(\"/:id\", async (c) => {",
            ROUTE,
            0x70ff_11b0_81a6_eca5,
        ),
        (
            CASE_SERVICES,
            "const resolveFlowDefinitions = async () => {",
            "\n  };\n",
            0xe3ec_3717_ac6b_c4f6,
        ),
        (
            CASE_SERVICES,
            "export function accountRoleForSupportRequest(",
            FUNCTION,
            0x8ad9_eef8_adab_b69a,
        ),
        (
            CASE_SERVICES,
            "    listFlowDefinitions: async () => {",
            "\n    getSupportOrderContext:",
            0xbb4f_66d4_5727_36e1,
        ),
        (
            CASE_SERVICES,
            "    listBuyerSupportRequests: (params) =>",
            "\n    getSupportOperationsRequest:",
            0x993a_5c6e_296d_1940,
        ),
        (
            DEADLINE_VALUES,
            "export function resolveSupportFlowDeadlineHours(",
            FUNCTION,
            0x2aab_9f27_965d_2526,
        ),
        (
            CASE_ANSWERS,
            "export function projectSupportFlow(",
            "",
            0xef75_30be_2789_8395,
        ),
        (
            CASE_ROWS,
            "function customerListRow(",
            FUNCTION,
            0x61c8_adcd_8c72_ed46,
        ),
        (
            CASE_ROWS,
            "const detailSelect =",
            "\nfunction normalizePageParams(",
            0x2bc6_7e95_1915_eed9,
        ),
        (
            CASE_ROWS,
            "function withoutBuyerReturnLabel<",
            "\nconst SUPPORT_OPERATIONS_QUEUE_STATUSES =",
            0x3197_92c7_201f_442d,
        ),
        (
            CASE_ROWS,
            "export async function findAccountSupportRequestRecord(",
            "\nexport async function getSupportOperationsRequest(",
            0x4cac_d645_c2d5_c3d6,
        ),
        (CASE_PARTIES, "function pick<", "", 0x8c7d_766e_3bea_d426),
        (
            CASE_RULES,
            "export function projectCustomerRemedyStatus(",
            FUNCTION,
            0x3ec1_9f73_87dd_a7a5,
        ),
        (RETURNS, "const DAY_MS =", "", 0x6bb3_1a20_4e9a_0cae),
        (
            CASES,
            "function errorMessage(",
            FUNCTION,
            0xe46c_4503_6610_d1ab,
        ),
        (
            CASES,
            "  async function executeParticipantCommand(",
            "\n  }\n",
            0xfb68_d1fe_03b6_3d59,
        ),
        (
            CASES,
            "app.post(\"/ops/escalate-overdue\", async (c) => {",
            ROUTE,
            0x00b1_d9d6_adf6_c8c9,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/escalate\", async (c) => {",
            ROUTE,
            0x59b7_0844_8abb_c7b9,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/return-delivery\", async (c) => {",
            ROUTE,
            0xe640_6b46_6db4_27d8,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/close\", async (c) => {",
            ROUTE,
            0x2fd4_ff48_2a89_48f2,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/cancel\", async (c) => {",
            ROUTE,
            0x47ab_2f7c_1a0d_e9af,
        ),
        (
            CASE_SERVICES,
            "async function requireMutableSupportRequest(",
            FUNCTION,
            0x200b_b2d0_8750_57dc,
        ),
        (
            CASE_SERVICES,
            "    escalateSupportRequest: async (",
            "\n    },\n",
            0x2ae8_ce16_f896_5983,
        ),
        (
            CASE_SERVICES,
            "    closeSupportRequest: async (",
            "\n    },\n",
            0x25a0_9f2b_f135_3625,
        ),
        (
            CASE_SERVICES,
            "    cancelSupportRequest: async (",
            "\n    },\n",
            0xffed_6608_3780_2be7,
        ),
        (
            CASE_SERVICES,
            "    recordReturnDelivery: async (",
            "\n    },\n",
            0x48bf_e55b_bfc9_bc56,
        ),
        (
            CASE_SERVICES,
            "    escalateOverdueSupportRequests: async (",
            "\n    },\n",
            0xc5df_41ff_5d55_e258,
        ),
        (
            ATTEMPTS,
            "export function closedObject(",
            "\nfunction ids(",
            0x46a6_4296_260f_c06a,
        ),
        (
            ATTEMPTS,
            "export function canonicalParticipantRequest(",
            "\nexport function parseParticipantLookup(",
            0xf7fe_6e52_4af1_146a,
        ),
        (
            ATTEMPT_SERVICES,
            "function digest(",
            "\ntype NormalizedPayload =",
            0xe1b2_56ba_925f_403a,
        ),
        (
            ATTEMPT_SERVICES,
            "export function participantOpenSupportRequestId(",
            "\nexport function createParticipantRuntime(",
            0x4e72_f268_446c_229f,
        ),
        (
            ATTEMPT_SERVICES,
            "export function createParticipantRuntime(",
            "\n    lookup: async (",
            0xe020_8a56_827d_108f,
        ),
        (
            CASE_RULES,
            "function addHours(",
            FUNCTION,
            0x9a65_9dbd_c380_8928,
        ),
        (
            CASE_RULES,
            "    case \"DeclineSupportOffer\": {",
            "\n    }\n",
            0xf3a4_b761_09ea_ee89,
        ),
        (
            CASE_RULES,
            "    case \"EscalateSupportRequest\": {",
            "\n    }\n",
            0x6072_2489_d280_0cff,
        ),
        (
            CASE_RULES,
            "    case \"CloseSupportRequest\": {",
            "\n    }\n",
            0x22cd_521b_b063_f0cf,
        ),
        (
            CASE_RULES,
            "    case \"CancelSupportRequest\": {",
            "\n    }\n",
            0xa346_a7c7_d078_2050,
        ),
        (
            CASE_RULES,
            "    case \"RecordReturnDelivery\": {",
            "\n    }\n",
            0x21ed_2a55_6a39_ba2f,
        ),
        (
            CASE_RULES,
            "    case \"DisputeReturnCondition\": {",
            "\n    }\n",
            0x56ed_400c_ae27_9f26,
        ),
        (
            CASES,
            "function refundDecisionFailure(",
            FUNCTION,
            0x8c30_ab3e_f33b_205f,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/responses\", async (c) => {",
            ROUTE,
            0x9555_5500_af6b_627c,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/resolve\", async (c) => {",
            ROUTE,
            0xc29a_2507_8e01_b949,
        ),
        (
            CASES,
            "app.post(\"/:id/resolve\", async (c) => {",
            ROUTE,
            0x7d79_b619_86e2_ce0a,
        ),
        (
            CASE_SERVICES,
            "async function requireAccountSupportRequest(",
            FUNCTION,
            0x3c26_511c_e0d4_7911,
        ),
        (
            CASE_SERVICES,
            "function isOfferResponseType(",
            FUNCTION,
            0x9c76_7ac6_1557_d65a,
        ),
        (
            CASE_SERVICES,
            "export function accountRoleForSupportRequest(",
            FUNCTION,
            0x8ad9_eef8_adab_b69a,
        ),
        (
            CASE_SERVICES,
            "  async function refundBasisFor(",
            "\n  }\n",
            0x7bb6_3a3f_8fb3_b0bc,
        ),
        (
            CASE_SERVICES,
            "    recordResponse: async (",
            "\n    },\n",
            0x57cc_0be1_ebba_0925,
        ),
        (
            CASE_SERVICES,
            "    resolveSupportRequest: async (",
            "\n    },\n",
            0x9f19_b251_94b9_2935,
        ),
        (
            ATTEMPTS,
            "function ids(",
            "\n// The same versioned",
            0xfc67_fa34_f4c2_8294,
        ),
        (
            CASE_RULES,
            "const AUTO_CLOSE_DAYS_AFTER_RESOLUTION =",
            FUNCTION,
            0xecc8_15ce_aed3_ade9,
        ),
        (
            CASE_RULES,
            "function requiredChecklistSatisfied(",
            "\nfunction normalizeOrderReturnContext(",
            0x13e4_d40c_7d72_5cac,
        ),
        (
            CASE_RULES,
            "function selectAffectedLineItems(",
            "\nfunction normalizeEvidence(",
            0xfdba_9d8f_1235_a7bf,
        ),
        (
            CASE_RULES,
            "function normalizeResponse(",
            "\n/** The refund of a case with a remedy",
            0x6001_ac9d_3a30_06bc,
        ),
        (
            CASE_RULES,
            "function resolutionsMatch(",
            FUNCTION,
            0x8fb4_8402_e085_d242,
        ),
        (
            CASE_RULES,
            "    case \"RecordSupportResponse\": {",
            "\n    }\n",
            0x7228_d1a5_2be6_d54b,
        ),
        (
            CASE_RULES,
            "    case \"AcceptSupportOffer\": {",
            "\n    }\n",
            0x23a9_409a_0e61_3edc,
        ),
        (
            CASE_RULES,
            "    case \"ResolveSupportRequest\": {",
            "\n    }\n",
            0x7e44_ef07_e13d_3126,
        ),
        (
            CASE_WORDS,
            "export function normalizeMoneyAmount(",
            "\nexport function normalizeRequesterRole(",
            0x3758_059c_c7b6_7d2c,
        ),
        (
            CASE_WORDS,
            "export function normalizeResponseType(",
            "\nexport function normalizeAttachments(",
            0xa919_f788_d7c3_6a5b,
        ),
        (
            FINDINGS,
            "function normalizeResponsibility(",
            "\nexport function sellerSilenceResponsibilityFact(",
            0xa5d3_20db_5ef6_c53e,
        ),
        (
            RETURN_HOURS,
            "  returnRefundInspectionWindowHours: ",
            ",\n",
            0x6076_cca5_cc5c_6b69,
        ),
        (
            CASES,
            "function remedyCommandKey(",
            FUNCTION,
            0xbb6e_4685_52ae_bf0b,
        ),
        (
            CASES,
            "function remedyTerms(",
            FUNCTION,
            0x1733_0b76_2d51_ff6e,
        ),
        (
            CASES,
            "function stringList(",
            FUNCTION,
            0xa8a2_92ea_39b8_f03f,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/return-refund/release\", async (c) => {",
            ROUTE,
            0x8ac8_7ecd_0c39_ed14,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/remedy-proposals/preview\", async (c) => {",
            ROUTE,
            0xad2c_d003_2322_1fcd,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/remedy-proposals\", async (c) => {",
            ROUTE,
            0xae9f_e535_0ffc_c325,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/remedy-proposals/approve\", async (c) => {",
            ROUTE,
            0xc0fa_68b0_0df0_6c6b,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/remedies/:remedyId/effects/:effect/retry\", async (c) => {",
            ROUTE,
            0xece3_7fd7_0fa4_baae,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/remedy-corrections\", async (c) => {",
            ROUTE,
            0x7cbe_9336_700c_a3e5,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/remedies/:remedyId/effects\", async (c) => {",
            ROUTE,
            0x1cc5_db41_bc8d_642c,
        ),
        (
            CASES,
            "app.post(\"/ops/:id/remedies/:remedyId/effects/:effect/override\", async (c) => {",
            ROUTE,
            0x3afd_3f4e_9951_d1e3,
        ),
        (
            CASE_SERVICES,
            "  async function resolvePlatformRemedyPolicy(",
            "\n  }\n",
            0xcd82_8c4a_14d4_3e72,
        ),
        (
            CASE_SERVICES,
            "  async function evaluatePlatformRemedyProposal(",
            "\n  }\n",
            0x3586_3a7a_914d_6172,
        ),
        (
            CASE_SERVICES,
            "    previewRemedyProposal: async (",
            "\n    proposeRemedy: async (",
            0x1e3c_a610_fb12_9038,
        ),
        (
            CASE_SERVICES,
            "    proposeRemedy: async (",
            "\n    },\n",
            0x7a52_95e2_3b7f_c4f5,
        ),
        (
            CASE_SERVICES,
            "    approveRemedy: async (",
            "\n    },\n",
            0xfa54_4d19_5710_4e01,
        ),
        (
            CASE_SERVICES,
            "    retryRemedyEffect: async (",
            "\n    },\n",
            0x46b1_c60d_cc93_138d,
        ),
        (
            CASE_SERVICES,
            "    requestRemedyCorrection: async (",
            "\n    },\n",
            0xaaca_20f3_d99a_5f00,
        ),
        (
            CASE_SERVICES,
            "    recordRemedyEffect: async (",
            "\n    },\n",
            0x5cbe_23e1_8d15_c236,
        ),
        (
            CASE_SERVICES,
            "    overrideRemedyEffect: async (",
            "\n    },\n",
            0x61de_3a2d_b442_2af0,
        ),
        (
            CASE_SERVICES,
            "    releaseReturnRefund: async (",
            "\n    },\n",
            0x6cda_8d1c_6e1b_6ae5,
        ),
        (
            CASE_RULES,
            "function appendAutomaticRemedyEvents(",
            FUNCTION,
            0x1d27_b28e_b55b_1417,
        ),
        (
            CASE_RULES,
            "/** The refund of a case with a remedy",
            "\nfunction resolutionsMatch(",
            0x6a7a_8341_a616_c94f,
        ),
        (
            CASE_RULES,
            "    case \"ProposeSupportRemedy\": {",
            "\n    }\n",
            0xfadd_f6a3_d5ac_e566,
        ),
        (
            CASE_RULES,
            "    case \"ApproveSupportRemedy\": {",
            "\n    }\n",
            0xa0d2_862f_f5f0_6161,
        ),
        (
            CASE_RULES,
            "    case \"RetrySupportRemedyEffect\": {",
            "\n    }\n",
            0xc883_074f_b064_6c31,
        ),
        (
            CASE_RULES,
            "    case \"RequestSupportRemedyCorrection\": {",
            "\n    }\n",
            0xc0c1_eafb_43e4_6345,
        ),
        (
            CASE_RULES,
            "    case \"RecordSupportRemedyEffect\": {",
            "\n    }\n",
            0x880d_0f1e_e197_5ac8,
        ),
        (
            CASE_RULES,
            "    case \"OverrideSupportRemedyEffect\": {",
            "\n    }\n",
            0x5c36_28f9_a928_5a17,
        ),
        (
            CASE_RULES,
            "    case \"ReleaseReturnRefund\": {",
            "\n    }\n",
            0x42a2_0439_d239_85cf,
        ),
        (
            CASE_RULES,
            "    case \"support.support-request.remedy-proposed\":",
            "\n    case supportCsatOutcomeFactEventType:",
            0x83ea_48b1_770c_5c10,
        ),
        (
            APPROVALS,
            "function requiredText(",
            "\nconst reservationDrivenStatuses:",
            0xa3c4_856a_2676_121b,
        ),
        (
            APPROVALS,
            "function decidedBy(",
            "export function createRemedyApproval(",
            0x07ca_c650_dc39_c997,
        ),
        (
            APPROVALS,
            "export function createRemedyApproval(",
            FUNCTION,
            0xf342_eb99_37cd_17ad,
        ),
        (
            REMEDIES,
            "const financialEffectKinds =",
            "\nfunction requiredEffectKinds(",
            0x06c8_ba1e_dc23_96c8,
        ),
        (
            REMEDIES,
            "export function normalizeRemedyEffectFact(",
            "\nexport function remedyClosureBlockingReasons(",
            0x0785_7c08_818a_eb57,
        ),
        (
            REMEDY_POLICY,
            "export const platformRemedyCapabilities =",
            "",
            0x3562_2add_1a4c_50ee,
        ),
        (
            ALERT_POLICY,
            "const MIN_WINDOW_DAYS = 1;",
            "",
            0x994f_c559_71aa_ca86,
        ),
        (
            COHORT_POLICY,
            "const interpretiveFields",
            "",
            0xa740_4fe7_8c7e_6ede,
        ),
        (
            REMEDY_OFFERS,
            "export const REMEDY_EFFECT_ACTION_KEY_MAX_LENGTH =",
            ";\n",
            0x7c04_7cd7_da71_76e4,
        ),
        (
            COMMAND_KEYS,
            "export const COMMAND_KEY_MAX_LENGTH =",
            "",
            0x5f95_0a37_38a3_e36e,
        ),
        (
            TYPED_IDS,
            "    const message = ",
            ";\n",
            0x397c_adb6_4582_7a3b,
        ),
        (
            TYPED_IDS,
            "export function parseTypedIdBoundary<",
            FUNCTION,
            0x6848_9291_50d0_3423,
        ),
        (
            COVERAGE_FACTS,
            "function assertNonEmpty(",
            "\nexport function normalizeSupportRequestPlatformCoverageRequestedV1(",
            0x8ea2_7d25_03dd_dca0,
        ),
        (
            COVERAGE,
            "export function normalizePlatformCoverageCurrencyCode(",
            "\n// Coverage rejection",
            0x5e0a_d530_097c_fcc8,
        ),
        (
            MONEY,
            "function parseMoneyCents(",
            FUNCTION,
            0xddbe_4904_70d7_d78f,
        ),
        (
            MONEY,
            "export function moneyToCents(",
            FUNCTION,
            0x9f77_05fa_7368_5f28,
        ),
        (
            MONEY,
            "export function signedMoneyToCents(",
            FUNCTION,
            0xc716_50bd_b8bb_e491,
        ),
        (
            MONEY,
            "export function centsToMoneyAmount(",
            FUNCTION,
            0xdef9_8b91_f491_1f8a,
        ),
        (
            MONEY,
            "export function compareMoneyAmounts(",
            FUNCTION,
            0x1625_622a_8012_ffc5,
        ),
    ];
    let moved: Vec<String> = pins
        .iter()
        .filter_map(|&(source, from, to, pin)| {
            let now = hash(&part(source, from, to));
            (now != pin).then(|| format!("{from} {now:#018x}"))
        })
        .collect();
    assert_eq!(moved, [""; 0]);
}

/// Where each function that builds routes has them, by the mount and the function that mounts it.
const PARTS: [(&str, &str, &str, &str); 14] = [
    (
        "/api/platform",
        API,
        "createProviderConnectionsRoutes",
        feature!("provider-connections/api/routes.ts"),
    ),
    ("/api/platform", API, "createRateLimitPolicyRoutes", LIMITS),
    (
        "/api/platform",
        API,
        "createSupportDeadlinePolicyRoutes",
        DEADLINES,
    ),
    ("/api/platform", API, "createPolicyConsoleRoutes", CONSOLE),
    (
        "/api/platform",
        API,
        "createPublicDocReviewRoutes",
        DOC_REVIEWS,
    ),
    (
        "/api/platform",
        API,
        "createCommercialTermsAttentionRoutes",
        TERMS,
    ),
    (
        "/api/platform",
        API,
        "createSupportReferenceLookupRoutes",
        feature!("support-reference-lookup/api/route.ts"),
    ),
    (
        "/api/platform",
        API,
        "createOperationsAttentionRoutes",
        feature!("operations-attention-queue/api/route.ts"),
    ),
    ("/api/platform", API, "createOpsDashboardRoutes", DASHBOARD),
    (
        "/api/platform",
        API,
        "createOfferEconomicsRoutes",
        feature!("offer-economics/api/offer-economics-http.ts"),
    ),
    (
        "/api/experience",
        EXPERIENCE,
        "createPlatformFeedbackRoutes",
        EXPERIENCE,
    ),
    (
        "/api/experience",
        EXPERIENCE,
        "createReportedContentRoutes",
        REPORTED,
    ),
    (
        "/api/experience",
        EXPERIENCE,
        "createRiskAlertRoutes",
        ALERTS,
    ),
    (
        "/api/marketplace",
        SUPPORT,
        "createAccountSupportRequestRoutes",
        CASES,
    ),
];

/// The reads that are left to the TypeScript. The README says why, and what is said of the changes.
const LEFT: [&str; 2] = [
    "/api/marketplace/support-requests/ops/{id}/attachments/access-audit",
    "/api/platform/provider-connections",
];

/// The reads over several contexts, which the mount `platform-control` answers.
const ELSEWHERE: [&str; 5] = [
    "/api/platform/insights/offer-economics/summary",
    "/api/platform/insights/ops/series",
    "/api/platform/insights/ops/summary",
    "/api/platform/operations-attention",
    "/api/platform/support-reference-lookup/{reference}",
];

/// The texts between quotes in a piece of code.
fn quoted(code: &str) -> impl Iterator<Item = &str> {
    code.split('"').skip(1).step_by(2)
}

/// The paths a file registers a `GET` for, with its parameters as a rule writes them.
fn reads(under: &str, code: &str) -> Vec<String> {
    let mut paths = Vec::new();
    let mut before = "";
    for registered in code.split("app.get(") {
        if before.is_empty() {
            before = registered;
            continue;
        }
        match registered.strip_prefix("path,") {
            // One handler for every path of a loop around it.
            Some(_) => {
                let (_, list) = before.rsplit_once("for (const path of [").unwrap();
                paths.extend(quoted(list.split(']').next().unwrap()));
            }
            None => paths.extend(quoted(registered).next()),
        }
        before = registered;
    }
    let as_rule = |path: &str| {
        let segments = path.split('/').map(|one| match one.strip_prefix(':') {
            Some(name) => format!("{{{name}}}"),
            None => one.to_owned(),
        });
        let path = segments.collect::<Vec<_>>().join("/");
        format!("{under}{}", path.trim_end_matches('/'))
    };
    paths.into_iter().map(as_rule).collect()
}

/// A read the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_read_is_here_or_left_on_purpose() {
    let mut offered = Vec::new();
    let mut mounted = Vec::new();
    for (base, source, build) in [
        ("/api/platform", API, "buildPlatformOperationsApi"),
        ("/api/experience", EXPERIENCE, "buildExperienceApi"),
        ("/api/marketplace", SUPPORT, "buildSupportApi"),
    ] {
        let mounts = part(source, &format!("export function {build}("), FUNCTION);
        assert!(!mounts.contains("app.get("), "{build}");
        for route in mounts.split("app.route(\"").skip(1) {
            let (under, rest) = route.split_once("\", ").unwrap();
            let (name, _) = rest.split_once('(').unwrap();
            let known = |part: &&(&str, &str, &str, &str)| part.0 == base && part.2 == name;
            let mut parts = PARTS.iter();
            let (.., code) = parts
                .find(known)
                .unwrap_or_else(|| panic!("{name} is not known here"));
            offered.extend(reads(&format!("{base}{under}"), code));
            mounted.push(name.to_owned());
        }
    }
    assert_eq!(mounted, PARTS.map(|(_, _, name, _)| name));
    offered.sort_unstable();
    let console = policy_console::MOUNT.rules;
    let rules = CONTEXT.mount.rules.iter().chain(console);
    let here = rules.filter(|rule| rule.method == Method::GET);
    let here = here.map(|rule| rule.path);
    let mut known: Vec<&str> = here.chain(LEFT).chain(ELSEWHERE).collect();
    known.sort_unstable();
    assert_eq!(known, offered);
    // No path of a read here would match one of those.
    assert!(CONTEXT.mount.relayed.is_empty());
}

/// Every route of the feedback, with who may use it, is in the one list the TypeScript keeps of them.
#[test]
fn the_feedback_is_open_to_the_same_people() {
    let list = part(
        EXPERIENCE,
        "export const PLATFORM_FEEDBACK_ROUTE_SURFACES:",
        "] as const;",
    );
    let given = |line: &str, name: &str| {
        let (_, rest) = line.split_once(&format!("{name}: ")).unwrap();
        let value = rest.split([',', ' ']).next().unwrap();
        value.trim_matches('"').to_owned()
    };
    let base = "/api/experience/platform-feedback";
    let mut wanted: Vec<[String; 2]> = list
        .lines()
        .filter(|line| line.contains("{ verb: "))
        .map(|line| {
            let path = given(line, "path").replace(":id", "{id}");
            let path = path.trim_end_matches('/');
            let route = format!("{} {base}{path}", given(line, "verb"));
            [route, given(line, "capability")]
        })
        .collect();
    let rules = CONTEXT.mount.rules.iter();
    let rules = rules.filter(|rule| rule.path.starts_with(base));
    let mut told: Vec<[String; 2]> = rules
        .map(|rule| {
            let needs = match rule.access {
                Access::SignedIn => "null",
                Access::Permission(permission) => permission,
                _ => panic!("{} is open to others", rule.path),
            };
            [format!("{} {}", rule.method, rule.path), needs.to_owned()]
        })
        .collect();
    wanted.sort_unstable();
    told.sort_unstable();
    assert_eq!(told, wanted);
}

/// What is said of the site is refused in the same words, and speaks of the same things.
#[test]
fn what_is_said_is_refused_with_the_same_words() {
    let store = include_str!("../../../../../../infrastructure/event-core-postgres/event-store.ts");
    for (source, words) in [
        (EXPERIENCE, saying::NOT_YOURS),
        (FEEDBACK_WORDS, saying::NO_TOPIC),
        (FEEDBACK_WORDS, saying::NO_WORKFLOW),
        (FEEDBACK_WORDS, saying::NOT_WHOLE),
        (FEEDBACK_WORDS, saying::OUT_OF_RANGE),
        (FEEDBACK_WORDS, saying::LONG_COMMENT),
        (FEEDBACK, saying::AGAIN),
        (FEEDBACK, saying::NOT_FOUND),
        (FEEDBACK, saying::NONE_CHANGED),
        (FEEDBACK_RULES, saying::SAID),
        (FEEDBACK_RULES, saying::NO_PATH),
        (FEEDBACK_RULES, saying::NOT_SUBMITTED),
        (FEEDBACK_RULES, saying::IS_ARCHIVED),
        (FEEDBACK_RULES, saying::NO_NOTE),
        (FEEDBACK_RULES, saying::LONG_NOTE),
        (store, saying::BEHIND),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
    let names = |source, list: &str| {
        let list = part(source, &format!("const {list} ="), "] as const");
        quoted(&list).map(str::to_owned).collect::<Vec<_>>()
    };
    assert_eq!(
        names(FEEDBACK_WORDS, "platformFeedbackTopics"),
        saying::TOPICS
    );
    let identity = names(EXPERIENCE, "CUSTOMER_IDENTITY_OVERRIDE_FIELDS");
    assert_eq!(identity, saying::IDENTITY);
}

/// An action is refused for the same reasons, in the same words, and asks for the same.
#[test]
fn an_action_is_refused_with_the_same_words() {
    const CONTRACT: &str = include_str!(
        "../../../../../../contracts/event-core/public-event-payloads/platform-operations.ts"
    );
    let names = |source, list: &str| {
        let list = part(source, &format!("const {list} = ["), "] as const");
        quoted(&list).map(str::to_owned).collect::<Vec<_>>()
    };
    let reports = moderation::REFUSALS.map(|refusal| refusal.told());
    let codes = names(REPORT_ACTIONS, "reportedContentActionRejectionCodes");
    assert_eq!(codes, reports.map(|(code, _)| code));
    let alerts = alerts::REFUSALS.map(|refusal| refusal.told());
    let codes = names(ALERT_ACTIONS, "riskAlertActionRejectionCodes");
    assert_eq!(codes, alerts.map(|(code, _)| code));
    let told = reports.map(|told| ("reported.content", told)).into_iter();
    for (about, (code, sentence)) in told.chain(alerts.map(|told| ("risk.alert", told))) {
        let words = code.split('-').enumerate().map(|(n, word)| match n {
            0 => word.to_owned(),
            _ => word[..1].to_uppercase() + &word[1..],
        });
        let key = words.collect::<String>();
        let key = format!("\"experience.api.{about}.action.rejected.{key}\":");
        let (_, text) = WORDS.split_once(&key).unwrap();
        assert_eq!(quoted(text).next(), Some(sentence), "{code}");
    }
    let noted = "platformOperationsReportedContentActionsRequiringNote";
    assert_eq!(names(CONTRACT, noted), moderation::NOTED);
    let table = "const platformOperationsReportedContentActionsByTargetType = {";
    let table = part(CONTRACT, table, "\n} as const").replace('"', "");
    let targets = table
        .lines()
        .skip(1)
        .filter_map(|line| line.split_once(": ["));
    assert!(
        targets
            .map(|(target, _)| target.trim())
            .eq(moderation::TARGETS)
    );
}

/// What becomes of a support request is refused with the same words, by the rules and before them.
#[test]
fn a_step_is_refused_with_the_same_words() {
    for (source, words) in [
        (CASE_RULES, steps::NOT_OPENED),
        (CASE_RULES, steps::NO_DECLINE),
        (CASE_RULES, steps::NO_OFFER),
        (CASE_RULES, steps::NOT_THEIRS),
        (CASE_RULES, steps::NO_ESCALATION),
        (CASE_RULES, steps::WHY_ESCALATE),
        (CASE_RULES, steps::NOT_RESOLVED),
        (CASE_RULES, steps::REMEDY_OPEN),
        (CASE_RULES, steps::NO_CANCEL),
        (CASE_RULES, steps::WHY_CANCEL),
        (CASE_RULES, steps::NO_DELIVERY),
        (CASE_RULES, steps::WHICH_TIME),
        (CASE_RULES, steps::NO_INSPECTION),
        (CASE_RULES, steps::WHY_DISPUTE),
        (CASE_RULES, steps::USUAL_DECLINE),
        (CASE_WORDS, decisions::NO_RESPONSE_TYPE),
        (CASE_WORDS, decisions::NO_RESOLUTION_TYPE),
        (CASE_RULES, decisions::NO_RESPONSE),
        (CASE_RULES, decisions::WHAT_RESPONSE),
        (CASE_RULES, decisions::OTHER_RESPONSE),
        (CASE_RULES, decisions::NOT_ANSWERING),
        (CASE_RULES, decisions::WITH_SUPPORT),
        (CASE_RULES, decisions::OFFER_OPEN),
        (CASE_RULES, decisions::CHALLENGED),
        (CASE_RULES, decisions::NO_OFFERED_RESOLUTION),
        (CASE_RULES, decisions::NO_OFFERED_AMOUNT),
        (CASE_RULES, decisions::OTHER_OFFER),
        (CASE_RULES, decisions::NOT_OFFERED),
        (CASE_RULES, decisions::ONLY_PARTIAL),
        (CASE_RULES, decisions::NO_LINES),
        (CASE_RULES, decisions::WHICH_LINES),
        (CASE_RULES, decisions::LINES_TWICE),
        (CASE_RULES, decisions::OTHER_LINE),
        (CASE_RULES, decisions::ONE_CURRENCY),
        (CASE_RULES, decisions::OTHER_CURRENCY),
        (CASE_RULES, decisions::NOTHING),
        (CASE_RULES, decisions::NO_TOTAL),
        (CASE_RULES, decisions::ABOVE_LINES),
        (CASE_RULES, decisions::ABOVE_ORDER),
        (CASE_RULES, decisions::NOTHING_LEFT),
        (CASE_RULES, decisions::NO_ACCEPTANCE),
        (CASE_RULES, decisions::TAKEN),
        (CASE_RULES, decisions::NO_EVIDENCE),
        (CASE_RULES, decisions::HIGH_VALUE),
        (CASE_RULES, decisions::NO_RESOLUTION),
        (CASE_RULES, decisions::OTHER_RESOLUTION),
        (CASE_RULES, decisions::ONLY_SUPPORT),
        (CASE_RULES, decisions::NOT_SUPPORT),
        (CASE_RULES, decisions::NO_FINDING),
        (CASE_RULES, decisions::WHAT_RESOLUTION),
        (CASE_RULES, decisions::RESOLVED_OTHERWISE),
        (CASE_RULES, decisions::CONFIRMED),
        (FINDINGS, decisions::NO_RESPONSIBILITY),
        (FINDINGS, decisions::NO_BASIS),
        (FINDINGS, decisions::NO_REFERENCE),
        (FINDINGS, decisions::NO_REASON),
        (FINDINGS, decisions::OTHER_REASON),
        (FINDINGS, decisions::OTHER_RESPONSIBILITY),
        (FINDINGS, decisions::UNSURE),
        (FINDINGS, decisions::LEGACY),
        (DEADLINE_WORDS, saying::TRY_AGAIN),
        (CASE_SERVICES, saying::UNSETTLED),
        (CASE_SERVICES, operators::NOT_FOUND),
        (CASE_SERVICES, operators::LATE),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
    for refusal in participants::REFUSALS {
        let (status, code) = refusal.told();
        let thrown = format!("ParticipantAttemptError({}, \"{code}\")", status.as_u16());
        let answered = format!("message: \"{code}\" }} }},\n        503,");
        let is_thrown = [ATTEMPTS, ATTEMPT_SERVICES, CASES]
            .iter()
            .any(|source| source.contains(&thrown) || source.replace('\r', "").contains(&answered));
        assert!(is_thrown, "{code}");
    }
}

/// What becomes of a remedy is refused with the same words, wherever the TypeScript has them.
#[test]
fn a_remedy_is_refused_with_the_same_words() {
    for (source, words) in [
        (CASE_SERVICES, remedies::NO_DECISION),
        (CASES, remedies::ONLY_RELEASE),
        (CASES, remedies::NO_TIME),
        (REMEDY_POLICY, remedy_policy::KEY),
        (REMEDY_POLICY, remedy_policy::PROPOSE),
        (REMEDY_POLICY, remedy_policy::APPROVE),
        (APPROVALS, remedy_policy::APPROVE_ELEVATED),
        (REMEDY_POLICY, remedy_policy::OVERRIDE_RETURN),
        (REMEDY_POLICY, remedy_policy::RETRY),
        (REMEDY_POLICY, remedy_policy::WAIVE),
        (REMEDY_POLICY, remedy_policy::CORRECT),
        (REMEDY_POLICY, remedy_policy::NO_AMOUNT),
        (REMEDY_POLICY, remedy_policy::NO_ELIGIBLE),
        (REMEDY_POLICY, remedy_policy::UNKNOWN_TRIGGER),
        (REMEDY_POLICY, remedy_policy::NO_HOURS),
        (CASE_RULES, remedy_rules::NO_RETURN),
        (CASE_RULES, remedy_rules::WITH_REMEDY),
        (CASE_RULES, remedy_rules::NOT_DECIDED),
        (CASE_RULES, remedy_rules::NO_MONEY),
        (CASE_RULES, remedy_rules::HAS_REMEDY),
        (CASE_RULES, remedy_rules::OTHER_CASE),
        (CASE_RULES, remedy_rules::OTHER_PROPOSAL),
        (CASE_RULES, remedy_rules::RETURNED),
        (APPROVALS, remedy_rules::WHY_PROPOSE),
        (APPROVALS, remedy_rules::NO_EVIDENCE),
        (APPROVALS, remedy_rules::MUCH_EVIDENCE),
        (APPROVALS, remedy_rules::WHY_KEEP),
        (CASE_SERVICES, remedy_rules::NOT_PROPOSED),
        (APPROVALS, remedy_rules::NOT_RESERVED),
        (APPROVALS, remedy_rules::RUN_OUT),
        (APPROVALS, remedy_rules::ONE_EACH),
        (APPROVALS, remedy_rules::NOT_THE_SAME),
        (APPROVALS, remedy_rules::WHICH_APPROVAL),
        (APPROVALS, remedy_rules::WHY_APPROVE),
        (CASE_RULES, remedy_rules::NO_RETRY),
        (CASE_RULES, remedy_rules::NO_TRAIL),
        (CASE_RULES, remedy_rules::OTHER_RETRY),
        (CASE_RULES, remedy_rules::NOT_RETRYABLE),
        (CASE_RULES, remedy_rules::WHICH_RETRY),
        (CASE_RULES, remedy_rules::WHY_RETRY),
        (CASE_RULES, remedy_rules::NO_CORRECTION),
        (CASE_RULES, remedy_rules::NO_PROOF),
        (CASE_RULES, remedy_rules::WHICH_CORRECTION),
        (CASE_RULES, remedy_rules::WHY_CORRECT),
        (REMEDIES, remedy_rules::WHICH_RELEASE),
        (CASE_RULES, remedy_rules::OTHER_EFFECT),
        (CASE_RULES, remedy_rules::NOT_REQUIRED),
        (CASE_RULES, remedy_rules::NO_OVERRIDE),
        (CASE_RULES, remedy_rules::OTHER_OVERRIDE),
        (REMEDIES, remedy_rules::EMPTY_EVIDENCE),
        (REMEDIES, remedy_rules::NO_WAIVER_EVIDENCE),
        (REMEDIES, remedy_rules::WHICH_WAIVER),
        (REMEDIES, remedy_rules::WHY_WAIVE),
        (CASE_SERVICES, remedy_terms::NOT_ELIGIBLE),
        (REMEDY_POLICY, remedy_terms::WHO_PAYS),
        (REMEDY_POLICY, remedy_terms::OTHER_PAYS),
        (CASE_SERVICES, remedy_terms::NO_SPLIT),
        (CASE_SERVICES, remedy_terms::NO_TRIGGER),
        (CASE_SERVICES, remedy_terms::OTHER_AMOUNT),
        (CASE_SERVICES, remedy_terms::MAY_NOT_KEEP),
        (CASE_SERVICES, remedy_terms::NO_EXCEPTION),
        (COVERAGE, remedy_terms::NO_CURRENCY),
        (COVERAGE, remedy_terms::NOTHING),
        (COVERAGE, remedy_terms::TWO_CURRENCIES),
        (COVERAGE, remedy_terms::OTHER_SUM),
        (COVERAGE_FACTS, remedy_terms::NEEDS_COVERAGE),
        (COVERAGE_FACTS, remedy_terms::NO_COVERAGE),
        (CASES, remedy_terms::SELLER),
        (CASE_SERVICES, remedy_terms::KEEP),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
}

/// What a party can do is the same, is told the same and has the same path.
#[test]
fn a_party_can_do_the_same() {
    let list = part(
        ATTEMPTS,
        "export const participantActions = {",
        "} as const;",
    );
    let mut rest = list.as_str();
    let mut paths = Vec::new();
    for [name, fact, status] in participants::ACTIONS {
        let (before, after) = rest.split_once("path: \"").unwrap();
        let key = before.trim_end().trim_end_matches('{').trim_end();
        let key = key.trim_end_matches(':').trim_matches('"');
        assert!(key.ends_with(name), "{name}");
        let (path, after) = after.split_once('"').unwrap();
        let mut told = quoted(after);
        assert_eq!([told.next(), told.next()], [Some(fact), Some(status)]);
        paths.push((path, name));
        rest = after;
    }
    assert!(!rest.contains("path: "));
    for rule in CONTEXT.mount.rules {
        if rule.access != Access::Permission("support.manage") {
            continue;
        }
        let (_, path) = rule.path.split_once("/support-requests").unwrap();
        let path = match path {
            "" => "/".to_owned(),
            path => path.replace('{', ":").replace('}', ""),
        };
        // A party that decides a case itself is refused by the rules, and leaves no attempt. Photos that come
        // before their case belong to one, and have a handler of their own.
        let others = [
            "/:id/resolve",
            "/participant-attempts/:attemptId/attachments",
        ];
        if others.contains(&&*path) {
            continue;
        }
        let (_, name) = paths.iter().find(|(known, _)| *known == path).unwrap();
        let handled =
            format!("app.post(\"{path}\", (c) => executeParticipantCommand(\"{name}\", c));");
        assert!(CASES.contains(&handled), "{path}");
    }
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, its reactions included. None of
/// it is applied inside a request, which this host could not do. Their order is the one
/// `sortProjectionGroups` gives them, by the first of the runners of each, and an answer names those
/// that are behind in it.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let mut runners: Vec<&Value> = list(&graph["runners"]).iter().collect();
    let order = |runner: &Value| runner["order"].as_i64().unwrap();
    let first = |name: &Value| {
        let runners = list(&graph["runners"]).iter();
        let own = runners.filter(|runner| runner["projectionName"] == *name);
        own.map(order).min()
    };
    runners.sort_by_key(|runner| {
        let name = |key: &str| runner[key].as_str().unwrap();
        (
            first(&runner["projectionName"]),
            name("projectionName"),
            order(runner),
            name("sourceContextName"),
        )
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

/// An action on an alert asks how far the queue has read the actions, by the name the workers keep that under.
#[test]
fn the_queue_of_alerts_has_the_same_checkpoint() {
    let name = "risk-alert-queue-projection";
    let mut projections = CONTEXT.mount.projections.iter();
    let queue = projections.find(|it| it.name == name).unwrap();
    let mut read = queue.subscriptions.iter();
    let own = read.find(|of| of.source == crate::NAME).unwrap();
    assert_eq!(own.checkpoint, alerts::CHECKPOINT);
    let key = format!(
        "projectionName: \"{name}\",\n  sourceContextName: \"{}\",",
        own.source
    );
    assert!(ALERT_SERVICES.replace('\r', "").contains(&key));
}

/// The first path of `context.json` that a read's own fits names what it waits for. One step below a
/// queue is any path there, its totals too. Every other read waits for everything, and a change for nothing.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let mut named = Vec::new();
    for mount in list(&context["apiMounts"]) {
        assert_eq!(mount["requiresAuth"], true);
        let base = mount["mountPath"].as_str().unwrap();
        for route in mount["readFreshnessRoutes"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let path = route["routePath"].as_str().unwrap();
            named.push((format!("{base}{path}"), list(&route["dependencies"])));
        }
    }
    let fits = |pattern: &str, path: &str| {
        pattern.split('/').count() == path.split('/').count()
            && pattern
                .split('/')
                .zip(path.split('/'))
                .all(|(wanted, given)| wanted.starts_with(':') || wanted == given)
    };
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    let mut narrow = 0;
    for rule in CONTEXT.mount.rules {
        if rule.method != Method::GET {
            assert_eq!(rule.waits, Waits::None, "{}", rule.path);
            continue;
        }
        let mut routes = named.iter();
        let Some((_, on)) = routes.find(|(pattern, _)| fits(pattern, rule.path)) else {
            assert_eq!(rule.waits, Waits::All, "{}", rule.path);
            continue;
        };
        let Waits::On(waits) = rule.waits else {
            panic!("{} waits for everything", rule.path);
        };
        let owners: Vec<&str> = on
            .iter()
            .map(|one| {
                assert!(one["targetContextName"].is_null(), "{}", rule.path);
                owner(&one["readModelTable"])
            })
            .collect();
        assert_eq!(waits, owners, "{}", rule.path);
        narrow += 1;
    }
    assert_eq!(narrow, 8 + 5);
}

#[test]
fn a_caller_reads_the_same_words() {
    let told = |source: &'static str, key: &str| {
        let (_, text) = source.split_once(&format!("\"{key}\":")).unwrap();
        quoted(text).next().unwrap()
    };
    let word = |key: &str| told(WORDS, &format!("experience.api.{key}"));
    let limits = |key: &str| {
        let route = "platformOperations.features.rateLimitPolicy.api.route";
        told(LIMIT_WORDS, &format!("{route}.{key}"))
    };
    let deadlines = |key: &str| {
        let route = "support.features.supportRequests.api.deadlinePolicyRoute";
        told(DEADLINE_WORDS, &format!("{route}.{key}"))
    };
    let cases = |key: &str| {
        let route = "support.features.support_requests.api.route";
        told(DEADLINE_WORDS, &format!("{route}.{key}"))
    };
    for rule in CONTEXT.mount.rules {
        let told = [rule.refusals.signed_out, rule.refusals.forbidden];
        let wanted = match rule.path {
            "/api/platform/commercial-terms-attention"
            | "/api/platform/public-doc-reviews"
            | "/api/platform/public-doc-reviews/{locale}/{articleSlug}/{policyKey}/confirm" => {
                [None, None]
            }
            "/api/platform/rate-limit-policy" | "/api/platform/rate-limit-policy/{id}" => {
                ["authentication.required", "forbidden"].map(|key| Some(limits(key)))
            }
            "/api/platform/support-deadline-policy"
            | "/api/platform/support-deadline-policy/{id}" => {
                ["authentication.required", "forbidden"].map(|key| Some(deadlines(key)))
            }
            path if path.starts_with("/api/marketplace/support-requests") => {
                ["authentication.required", "forbidden"].map(|key| Some(cases(key)))
            }
            path => {
                let forbidden = if path.contains("/reported-content") {
                    "reported.content.forbidden"
                } else if path.contains("/risk-alerts") {
                    "risk.alert.forbidden"
                } else if path.contains("/insights/ops/") {
                    "ops.dashboard.forbidden"
                } else {
                    "forbidden"
                };
                ["authentication.required", forbidden].map(|key| Some(word(key)))
            }
        };
        assert_eq!(told, wanted, "{}", rule.path);
    }
    assert_eq!(reported::NOT_FOUND, word("reported.content.not.found"));
    assert_eq!(
        alerts::HOLD_CHANGED,
        word("risk.alert.action.rejected.conflict")
    );
    assert_eq!(alerts::NO_HOLDS, word("risk.alert.payoutReview.forbidden"));
    assert_eq!(
        crate::feedback::NOT_FOUND,
        word("platform.feedback.not.found")
    );
    assert_eq!(
        crate::feedback::CUT,
        word("platform.feedback.export.cut").replace("{count}", "50,000")
    );
    assert_eq!(policies::LIMITS_NOT_FOUND, limits("document.not.found"));
    assert_eq!(
        policies::DEADLINES_NOT_FOUND,
        deadlines("document.not.found")
    );
    assert_eq!(parties::NOT_FOUND, cases("support_request.not.found"));
}

/// The parties of a case read these columns as they are stored, and no other.
#[test]
fn the_parties_read_the_same_columns() {
    let columns = part(CASE_PARTIES, "const partyColumns = [", "] as const");
    assert!(quoted(&columns).eq(parties::COLUMNS));
}

/// The kinds of case are told whole, so they are the text of the TypeScript.
#[test]
fn the_kinds_of_case_are_those_of_the_catalog() {
    let value = |name: &str, end: &str| {
        let text = part(FLOWS, &format!("const {name} = "), end);
        text.split_once(" = ").unwrap().1.to_owned()
    };
    let mut catalog = value("supportFlowCatalog", " as const satisfies");
    for (name, end) in [
        ("buyerAttestation", " as const;"),
        ("sellerAttestation", " as const;"),
        ("ITEM_PROBLEM_OPEN_WINDOW_DAYS", ";"),
    ] {
        catalog = catalog.replace(name, &value(name, end));
    }
    let lines = catalog.lines().map(|line| {
        let line = line.trim();
        match line.split_once(':') {
            Some((key, value)) if key.bytes().all(|it| it.is_ascii_alphanumeric()) => {
                format!("\"{key}\":{value}")
            }
            _ => line.to_owned(),
        }
    });
    let catalog = lines.collect::<String>();
    let catalog = json(&catalog.replace(",]", "]").replace(",}", "}"));
    let told = flows::all(&Policy::Deadlines.launch()).unwrap();
    assert_eq!(serde_json::json!(told).to_string(), catalog.to_string());
}

/// What the queue can be asked for is what the TypeScript knows.
#[test]
fn the_queue_knows_the_same_filters() {
    let known = |name: &str| {
        let set = part(
            CASE_ROWS,
            &format!("const SUPPORT_OPERATIONS_QUEUE_{name} ="),
            "]);",
        );
        quoted(&set).map(str::to_owned).collect::<Vec<_>>()
    };
    assert_eq!(known("STATUSES")[1..], queue::STATUSES);
    assert_eq!(known("PRIORITIES"), queue::PRIORITIES);
    assert_eq!(known("FLOW_TYPES"), queue::flows());
}

#[test]
fn a_policy_is_declared_the_same_way() {
    for (policy, source, name) in [
        (Policy::Limits, LIMIT_VALUES, "rateLimitPolicy"),
        (Policy::Deadlines, DEADLINE_VALUES, "supportDeadlinePolicy"),
    ] {
        let declared = part(source, &format!("export const {name}:"), "\n});\n");
        let Definition {
            context,
            key,
            schema,
            source,
        } = policy.definition();
        for told in [key, context, schema] {
            assert!(declared.contains(&format!("\"{told}\",")), "{told}");
        }
        // It names no source for the next read, so that is told the name of the streams.
        assert!(SERVICES.contains("= createPolicyRuntime({ eventStore, db });"));
        assert_eq!(source, chase_sets_policy_documents::SOURCE);
    }
}

/// The deadlines at launch are those of the catalog of cases, in its order.
#[test]
fn the_deadlines_at_launch_are_those_of_the_catalog() {
    let (_, catalog) = FLOWS
        .split_once("export const supportFlowCatalog = [")
        .unwrap();
    let flows = catalog.split("    flowType: \"").skip(1).map(|flow| {
        let (name, _) = flow.split_once('"').unwrap();
        let hours = |key: &str| {
            let (_, hours) = flow.split_once(&format!("\n    {key}: ")).unwrap();
            json(hours.split_once(',').unwrap().0)
        };
        let [seller, support] = ["sellerResponseHours", "supportReviewHours"].map(hours);
        let told =
            serde_json::json!({ "sellerResponseHours": seller, "supportReviewHours": support });
        (name.to_owned(), told)
    });
    let flows = Value::Object(flows.collect());
    assert_eq!(Policy::Deadlines.launch().to_string(), flows.to_string());
}
