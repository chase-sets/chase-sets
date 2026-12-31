//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::CONTEXT;
use chase_sets_api_mounts::Waits;
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../../../../api.ts");
const DASHBOARD_ROUTES: &str = include_str!("../../admin-http.ts");
const CONTRACT: &str = include_str!("../../analytics-contract.ts");
const DASHBOARD: &str = include_str!("../../runtime.ts");
const QUEUE: &str = include_str!("../../../read-model/queries.ts");
const ANALYTICS: &str = include_str!("../../../read-model/analytics-query.ts");
const METRIC: &str = include_str!("../../../domain/csat-metric.ts");
const SURVEY: &str = include_str!("../../../domain/survey.ts");
const ATTENTION_ROUTES: &str = include_str!("../../../../attention/api/route.ts");
const ATTENTION_ACCESS: &str = include_str!("../../../../attention/api/access.ts");
const ATTENTION_QUERIES: &str = include_str!("../../../../attention/read-model/queries.ts");
const ATTENTION: &str = include_str!("../../../../attention/domain/attention.ts");
const CASES: &str = include_str!("../../../../cases/api/runtime.ts");
const CASE: &str = include_str!("../../../../cases/domain/feedback-case-decider.ts");
const CASE_QUERIES: &str = include_str!("../../../../cases/read-model/queries.ts");
const CASE_WORDS: &str = include_str!("../../../../cases/domain/feedback-case.ts");
const PRIVACY_ROUTES: &str = include_str!("../../../../privacy/api/route.ts");
const PRIVACY_RUNTIME: &str = include_str!("../../../../privacy/api/runtime.ts");
const PRIVACY: &str = include_str!("../../../../privacy/domain/policy.ts");
const INVITATION: &str = include_str!("../../../domain/invitation-decider.ts");
const LEASE: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/row-lease.ts");
const COMMAND_KEY: &str = include_str!("../../../../../../../contracts/primitives/command-key.ts");
const POLICIES: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");
const RESOLVER: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/resolver.ts");
const TYPED_ID: &str = include_str!("../../../../../../../contracts/http/typed-id.ts");
const DASHBOARD_WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/experience.ts");
const ATTENTION_WORDS: &str = include_str!("../../../../attention/api/localization/locales/en.ts");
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

const ROUTE: &str = "\n  });\n";
const FUNCTION: &str = "\n}\n";

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            DASHBOARD_ROUTES,
            "function csvCell(",
            FUNCTION,
            0x46e5_0333_e761_1b8f,
        ),
        (
            DASHBOARD_ROUTES,
            "app.get(\"/export\", async (c) => {",
            "\n  return app;\n",
            0x3ce6_7f08_a87a_2fc4,
        ),
        (
            DASHBOARD_ROUTES,
            "async function createExportArtifact(",
            "",
            0x7739_1042_97c4_5801,
        ),
        (
            DASHBOARD,
            "  const resolveRetentionPolicy = async (",
            "\n  const invitationCodec",
            0x478b_24d9_88b2_7c1b,
        ),
        (
            DASHBOARD,
            "    recordAdminExport: async (",
            "\n    getByPublicReference:",
            0x09a4_9020_d8bd_1b6c,
        ),
        (
            ATTENTION_ROUTES,
            "app.get(\"/attention/export\", async (c) => {",
            ROUTE,
            0x6184_04bf_66ca_4400,
        ),
        (
            ATTENTION_ROUTES,
            "function csvCell(",
            FUNCTION,
            0x46e5_0333_e761_1b8f,
        ),
        (
            PRIVACY_ROUTES,
            "export function buildCustomerFeedbackPrivacyApi(",
            "",
            0xb830_c3cf_96ea_3cfc,
        ),
        (
            PRIVACY_RUNTIME,
            "const retentionLeaseTtlMs =",
            "",
            0xad26_aff6_f343_86ad,
        ),
        (
            PRIVACY,
            "export const customerFeedbackPrivacyPolicyVersion =",
            "\n\n",
            0x9687_4ca6_6398_8bea,
        ),
        (
            PRIVACY,
            "export const customerFeedbackRedactionScopes =",
            "\n\n",
            0xd982_50c5_a3b0_fedb,
        ),
        (
            INVITATION,
            "    case \"PlaceCsatResponsePrivacyHold\": {",
            "\n    default:",
            0x55b0_6719_4f43_9f9b,
        ),
        (
            INVITATION,
            "    case \"customer-feedback.invitation.eligible\":",
            "\n    default:",
            0x2a1d_fbf5_12df_bf73,
        ),
        (
            INVITATION,
            "function requireInvitation(",
            FUNCTION,
            0x6639_c921_d258_1c18,
        ),
        (
            INVITATION,
            "function scopeAlreadyRedacted(",
            "\nfunction requireTimestamp(",
            0x38bc_83b0_e21e_f48a,
        ),
        (
            DASHBOARD,
            "    executePrivacyByInvitationId: async (",
            "\n    recordPresentation:",
            0x4b1e_b9e7_4cb6_1f4a,
        ),
        (
            QUEUE,
            "export async function getCsatInvitationStreamIdByInvitationId(",
            FUNCTION,
            0xff82_d189_49e4_ffba,
        ),
        (
            LEASE,
            "export async function tryWithRowLease",
            "",
            0x1ad0_9dc6_d839_4034,
        ),
        (
            COMMAND_KEY,
            "export const COMMAND_KEY_MAX_LENGTH =",
            "",
            0x5f95_0a37_38a3_e36e,
        ),
        (
            PRIVACY,
            "const retentionDefaultValue:",
            "\nexport const customerFeedbackDataClasses",
            0xa3f6_9957_aa11_c355,
        ),
        (
            PRIVACY,
            "export function privacyPermission(",
            FUNCTION,
            0x7d4b_4184_9c0c_2fd1,
        ),
        (
            PRIVACY,
            "export function normalizePrivacyReason(",
            "",
            0xb488_c179_f200_7ca7,
        ),
        (
            POLICIES,
            "export async function listActivePolicyDocuments(",
            FUNCTION,
            0xb3fb_1f97_1f82_6e34,
        ),
        (
            RESOLVER,
            "export function pickEffectiveCandidate<",
            "",
            0x1811_7bf3_7274_a71d,
        ),
        (
            DASHBOARD_ROUTES,
            "function accessFor(",
            FUNCTION,
            0x2be1_0492_57a5_0c45,
        ),
        (
            DASHBOARD_ROUTES,
            "function refusal(",
            FUNCTION,
            0xd3ff_60b0_f600_0972,
        ),
        (
            DASHBOARD_ROUTES,
            "function listParam(",
            FUNCTION,
            0x8556_804c_707c_376a,
        ),
        (
            DASHBOARD_ROUTES,
            "function filtersFromQuery(",
            FUNCTION,
            0x5eed_4131_2fad_2219,
        ),
        (
            DASHBOARD_ROUTES,
            "function analyticsQuery(",
            FUNCTION,
            0xd433_34b7_60f8_b251,
        ),
        (
            DASHBOARD_ROUTES,
            "function queueQuery(",
            FUNCTION,
            0xdcb4_6eb6_162a_42ea,
        ),
        (
            DASHBOARD_ROUTES,
            "app.get(\"/\", async (c) => {",
            ROUTE,
            0xdde7_87e0_e39e_e36b,
        ),
        (
            CONTRACT,
            "export const csatTrendGranularities",
            "\n/**",
            0xf1c8_2ce7_75eb_ebfa,
        ),
        (
            DASHBOARD,
            "async function readCsatProjectionReadiness(",
            FUNCTION,
            0x28a1_c950_c4c8_91cd,
        ),
        (QUEUE, "const adminQueuePageSize", "", 0xfbb3_6f0e_a4b5_f2d1),
        (
            ANALYTICS,
            "type AnalyticsFactRow =",
            "",
            0x2051_6649_6a2c_9c9e,
        ),
        (
            METRIC,
            "export const csatWindows",
            "\n",
            0x15f7_7db4_f8ea_f551,
        ),
        (
            METRIC,
            "export const csatSatisfiedThreshold",
            "",
            0x9ff5_2e02_199b_1682,
        ),
        (
            SURVEY,
            "export const transactionalCsatV1:",
            "\n};\n",
            0xba82_e5f6_a264_7d5b,
        ),
        (
            SURVEY,
            "export const surveyDefinitionRegistry",
            "",
            0xf2ce_7422_a4b2_ba60,
        ),
        (
            ATTENTION_ROUTES,
            "app.get(\"/attention\", async (c) => {",
            ROUTE,
            0xf4b7_4669_0cb4_c07e,
        ),
        (
            ATTENTION_ROUTES,
            "const attentionSlaColumns:",
            "",
            0x1045_ba08_e815_1a24,
        ),
        (
            ATTENTION_ROUTES,
            "app.post(\"/cases/:caseId/follow-up\", async (c) => {",
            ROUTE,
            0xe68d_9950_e13d_1c79,
        ),
        (
            ATTENTION_ROUTES,
            "app.post(\"/cases/:caseId/reopen\", async (c) => {",
            ROUTE,
            0x8ca5_c2a5_eebf_985d,
        ),
        (
            ATTENTION_ROUTES,
            "function caseCommandSnapshot(",
            "\nfunction csvCell(",
            0x2166_1894_8011_a097,
        ),
        (
            CASES,
            "    executeByCaseId: async (",
            "\n    getByCaseId:",
            0xb952_0d91_fc79_78ad,
        ),
        (
            CASE_QUERIES,
            "export async function getFeedbackCaseStreamId(",
            FUNCTION,
            0xce22_f4a0_88d3_c87b,
        ),
        (
            CASE,
            "    case \"RequestFeedbackCaseFollowUp\":",
            "\n    case \"MarkFeedbackCaseFollowUpSent\":",
            0x050c_5418_cbe4_8482,
        ),
        (
            CASE,
            "    case \"ReopenFeedbackCase\": {",
            "\n};\n",
            0x3688_cca5_f920_10dd,
        ),
        (
            CASE,
            "export const evolveFeedbackCase:",
            "\n};\n",
            0xc816_4fec_a97e_5ad8,
        ),
        (
            CASE,
            "function requireCase(",
            "\nfunction requireOpen(",
            0x67e0_4650_2a8a_dafb,
        ),
        (
            CASE,
            "function requireStatus(",
            FUNCTION,
            0x7d54_e151_ff93_a836,
        ),
        (
            CASE,
            "function requireFollowUpConsent(",
            "\nfunction normalizeWorkItem(",
            0x6af1_448b_ff4b_4fc8,
        ),
        (
            CASE,
            "function attributed<",
            "\nfunction requireText(",
            0xf942_009f_df20_bfd2,
        ),
        (
            CASE_WORDS,
            "export const feedbackCaseFollowUpChannels",
            "\n",
            0x4aa9_2b1b_0e03_83e5,
        ),
        (
            CASE_WORDS,
            "export const feedbackCaseEventTypes",
            "",
            0x5c8a_7b68_e902_2aed,
        ),
        (
            ATTENTION_ACCESS,
            "export function canAccessFeedbackAttention(",
            FUNCTION,
            0x0135_8120_320d_57d4,
        ),
        (
            ATTENTION_QUERIES,
            "export function feedbackTriageDeadlineSql(",
            "",
            0x1aba_42a8_d233_fbbb,
        ),
        (
            ATTENTION,
            "export const feedbackAttentionRule =",
            "\n} as const;\n",
            0x1570_7f24_43dd_313f,
        ),
        (
            ATTENTION,
            "export function triageDueAt(",
            FUNCTION,
            0x1020_4c4e_61a8_af81,
        ),
        (
            ATTENTION,
            "export function feedbackCaseSlaState(",
            FUNCTION,
            0x678e_1bcb_db0b_3a77,
        ),
        (
            TYPED_ID,
            "export class TypedIdBoundaryDomainError",
            "\nexport function parseTypedIdArrayBoundary",
            0xbbe3_39ff_aa9f_2d89,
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

const BASE: &str = "/api/customer-feedback";

/// The function that registers the routes of each part under the name the mount gives it, and the file
/// that has it.
const PARTS: [(&str, &str, &str); 3] = [
    (
        "buildCsatAdminApi",
        "buildCustomerFeedbackApi",
        DASHBOARD_ROUTES,
    ),
    (
        "buildCustomerFeedbackAttentionApi",
        "buildCustomerFeedbackAttentionApi",
        ATTENTION_ROUTES,
    ),
    (
        "buildCustomerFeedbackPrivacyApi",
        "buildCustomerFeedbackPrivacyApi",
        PRIVACY_ROUTES,
    ),
];

/// What a function registers, each with its method, and with its parameters as a rule writes them.
fn routes(code: &str) -> Vec<String> {
    let registered = code.split("\n  app.").skip(1);
    registered
        .map(|rest| {
            let (method, rest) = rest.split_once('(').unwrap();
            let method = method.to_uppercase();
            let path = rest.split('"').nth(1).unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            format!("{method} {BASE}{}", path.trim_end_matches('/'))
        })
        .collect()
}

/// A route the TypeScript gains must be moved here.
#[test]
fn every_route_is_here() {
    let mounts = part(API, "export function buildCustomerFeedbackApi(", FUNCTION);
    let mounts: String = mounts.split_whitespace().collect();
    let mut offered = Vec::new();
    let mut mounted = Vec::new();
    for route in mounts.split("app.route(\"").skip(1) {
        let (under, rest) = route.split_once("\",").unwrap();
        assert_eq!(under, "/");
        let (name, _) = rest.split_once('(').unwrap();
        let mut parts = PARTS.iter();
        let (_, function, source) = parts
            .find(|(known, ..)| *known == name)
            .unwrap_or_else(|| panic!("{name} is not known here"));
        let code = part(source, &format!("export function {function}("), FUNCTION);
        offered.extend(routes(&code));
        mounted.push(name.to_owned());
    }
    assert_eq!(mounted, PARTS.map(|(name, ..)| name));
    offered.sort_unstable();
    let rules = CONTEXT.mount.rules.iter();
    let mut known: Vec<String> = rules
        .map(|rule| format!("{} {}", rule.method, rule.path))
        .collect();
    known.sort_unstable();
    assert_eq!(known, offered);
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

/// `context.json` names nothing that a read waits for, so every read waits for everything. A change
/// waits for nothing.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let [mount] = list(&context["apiMounts"]) else {
        panic!("one mount");
    };
    assert_eq!(mount["mountPath"], BASE);
    assert_eq!(mount["requiresAuth"], true);
    assert!(mount["readFreshnessRoutes"].is_null());
    for rule in CONTEXT.mount.rules {
        let is_read = rule.method == Method::GET;
        let waits = if is_read { Waits::All } else { Waits::None };
        assert_eq!(rule.waits, waits, "{}", rule.path);
    }
}

#[test]
fn a_caller_reads_the_same_words() {
    let told = |path: &str| {
        let mut rules = CONTEXT.mount.rules.iter();
        let refusals = rules.find(|rule| rule.path == path).unwrap().refusals;
        [refusals.signed_out, refusals.forbidden]
    };
    let word = |source: &'static str, key: &str| {
        let words: Vec<_> = source.lines().map(str::trim).collect();
        let key = format!("\"{key}\": \"");
        let mut found = words.into_iter().filter_map(|line| line.strip_prefix(&key));
        found.next().unwrap().strip_suffix("\",").unwrap()
    };
    let forbidden = word(DASHBOARD_WORDS, "experience.api.csat.forbidden");
    assert_eq!(told(BASE), [None, Some(forbidden)]);
    let forbidden = word(DASHBOARD_WORDS, "experience.api.csat.export.forbidden");
    for path in ["export", "export/{exportId}"] {
        assert_eq!(told(&format!("{BASE}/{path}")), [None, Some(forbidden)]);
    }
    let attention = ["authentication.required", "forbidden"].map(|key| {
        Some(word(
            ATTENTION_WORDS,
            &format!("customer-feedback.api.{key}"),
        ))
    });
    for path in [
        "attention",
        "attention/export",
        "cases/{caseId}/follow-up",
        "cases/{caseId}/reopen",
    ] {
        assert_eq!(told(&format!("{BASE}/{path}")), attention);
    }
}
