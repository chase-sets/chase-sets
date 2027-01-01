//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, addresses, admission, analytics, campaign, cohort, emails, first_policies, joining,
    message, promo, referral, routes, signup, standing, waitlist, waves,
};
use chase_sets_api_mounts::{Access, Waits};
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../../../api.ts");
const CONTEXT_JSON: &str = include_str!("../../../../context.json");
const WORKERS: &str = include_str!("../../../../tests/worker-graph.contract.json");
const WORDS: &str =
    include_str!("../../../../../../contracts/localization/locales/en/public-presence.ts");
const ADDRESSES: &str = include_str!("../../../../../../contracts/http/rate-limit.ts");
const RESOLVER: &str = include_str!("../../../../../../infrastructure/platform-policy/resolver.ts");
const DOCUMENTS: &str = include_str!("../../../../../../infrastructure/platform-policy/queries.ts");
const ERRORS: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/error-handler.ts");
const LISTS: &str =
    include_str!("../../../../../../infrastructure/event-core-postgres/list-query.ts");

const METRICS: &str = include_str!("../../../../../../infrastructure/observability/index.ts");
const HOST: &str = include_str!("../../../../../../deployables/platform-api/src/main.ts");

macro_rules! feature {
    ($path:literal) => {
        include_str!(concat!("../../../../features/", $path))
    };
}
const ARTICLES: &str = feature!("help/api/public-policy-values.ts");
const PUBLIC: &str = feature!("help/domain/public-policy-value-whitelist.mjs");
const ANALYTICS: &str = feature!("waitlist/api/analytics.ts");
const EVENTS: &str = feature!("waitlist/ui/analytics.ts");
const RUNTIME: &str = feature!("waitlist/api/runtime.ts");
const COMMON: &str = feature!("waitlist/domain/common.ts");
const SIGNUP: &str = feature!("waitlist/domain/domain.ts");
const ADDRESS: &str = feature!("waitlist/domain/signup-address.ts");
const CHOICE: &str = feature!("waitlist/domain/email-choice.ts");
const CHOICES: &str = feature!("waitlist/read-model/email-choices.ts");
const EMAILS: &str = feature!("waitlist/domain/email-policy.ts");
const LINKS: &str =
    feature!("waitlist/integrations/transactional-email/transactional-email-intents.ts");
const CODES: &str = feature!("waitlist/domain/public-referral-code.ts");
const SYNTHETIC: &str = feature!("waitlist/domain/synthetic-signup.ts");
const WAVES: &str = feature!("waitlist/domain/wave-policy.ts");
const SEED: &str = feature!("waitlist/api/seed.ts");
const ROWS: &str = feature!("waitlist/read-model/queries.ts");
const LINE: &str = feature!("waitlist/read-model/referral-queue-policy.ts");
const COHORT: &str = feature!("waitlist/read-model/wave-cohort-policy.ts");
const BAR: &str = feature!("waitlist/read-model/campaign-admission-bar-policy.ts");
const PROMO: &str = feature!("promo-bar/read-model/queries.ts");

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
            SEED,
            "const seedContext: EventStoreContext = {",
            "",
            0x402e_44d4_37c6_eeaa,
        ),
        (
            WAVES,
            "export const BETA_WAVE_LAUNCH_POLICY_VALUE:",
            "\n};\n",
            0x32fd_31d5_15a1_64e5,
        ),
        (
            WAVES,
            "export const betaWavePolicy:",
            "\n});\n",
            0x4ce5_b729_24f3_2d26,
        ),
        (
            API,
            "const RATE_LIMIT_WINDOW_MS =",
            "\n",
            0xf9b1_aa54_70c4_cfd0,
        ),
        (
            API,
            "const REFERRAL_SUMMARY_RATE_LIMIT_MAX =",
            "\n",
            0xd0ef_2929_bbc2_7cb8,
        ),
        (
            API,
            "const waitlistReferralSummaryRateLimiter =",
            "});\n",
            0x2f20_ccd4_7c0b_7e66,
        ),
        (
            API,
            "const waitlistSignupIdPattern =",
            "\n",
            0xfa63_650c_69c6_c828,
        ),
        (
            API,
            "function isReferralSummaryRateLimited(",
            FUNCTION,
            0xb855_56bc_1746_99fd,
        ),
        (
            API,
            "const waitlistEmailChoiceRateLimiter =",
            "});\n",
            0x19fb_3332_9462_ac3b,
        ),
        (
            API,
            "app.post(\"/waitlist/emails\", async (c) => {",
            ROUTE,
            0x7329_862b_2cd9_2edc,
        ),
        (
            CHOICE,
            "export const WAITLIST_EMAILS_STOPPED =",
            "",
            0xe716_2e41_9060_9335,
        ),
        (
            CHOICES,
            "/**\n * The address an unsubscribe link belongs to,",
            "",
            0xbc07_d269_1709_2702,
        ),
        (
            EMAILS,
            "export function decodeWaitlistEmailPolicyValue(",
            FUNCTION,
            0xacd9_dbb9_7166_c25d,
        ),
        (
            LINKS,
            "export function waitlistUnsubscribeLink(",
            FUNCTION,
            0xe4ae_da93_3761_dcc4,
        ),
        (
            RUNTIME,
            "    async setWaitlistEmails({ linkKey, wanted }, context) {",
            "\n    },\n",
            0x5f2f_858a_53f5_62de,
        ),
        (
            API,
            "function requireActor(",
            FUNCTION,
            0xf8e4_ee90_22c8_99a1,
        ),
        (
            API,
            "app.get(\"/waitlist/count\", async (c) => {",
            ROUTE,
            0xc78c_cbad_62c9_e79f,
        ),
        (
            API,
            "app.get(\"/waitlist/:signupId/referral-summary\", async (c) => {",
            ROUTE,
            0x8731_8fd4_bdf2_72cf,
        ),
        (
            API,
            "const waitlistCohortQualityRateLimiter =",
            "});\n",
            0xa39a_df64_0383_3f4c,
        ),
        (
            API,
            "function publicEventStoreContext(",
            FUNCTION,
            0xc7a8_e341_adfc_c93d,
        ),
        (
            API,
            "function actorEventStoreContext(",
            FUNCTION,
            0x6337_60be_1fb1_faa6,
        ),
        (
            API,
            "app.post(\"/waitlist/:signupId/cohort-quality\", async (c) => {",
            ROUTE,
            0x533e_4977_45bf_2b29,
        ),
        (
            API,
            "app.post(\"/waitlist/waves/:waveNumber/admit\", async (c) => {",
            ROUTE,
            0x61b1_0601_f1f9_d209,
        ),
        (
            API,
            "app.post(\"/waitlist/referral-link/provision\", async (c) => {",
            ROUTE,
            0xf931_e859_e231_9cdb,
        ),
        (
            RUNTIME,
            "    async provisionReferralLink(params, context) {",
            "\n    },\n",
            0x19b3_d81c_1838_f06a,
        ),
        (
            CODES,
            "const publicReferralCodePattern =",
            "\nexport type",
            0xb147_7fb4_187b_5472,
        ),
        (
            CODES,
            "export function generateReferralLinkProvisioningId(",
            FUNCTION,
            0x4182_d5dc_c1d4_9110,
        ),
        (
            CODES,
            "export function normalizeReferralLinkProvisioningRequest(",
            FUNCTION,
            0x1805_193e_bcf5_2992,
        ),
        (
            CODES,
            "export function buildReferralLink(",
            FUNCTION,
            0xd79e_e88b_b433_17c6,
        ),
        (
            CODES,
            "export function createReferralLinkProvisioningReceipt(",
            FUNCTION,
            0x7ccf_d536_20e0_eb45,
        ),
        (
            CODES,
            "export function sha256Jcs(",
            "",
            0xdc0b_096a_d8f1_f073,
        ),
        (
            API,
            "app.post(\"/waitlist\", async (c) => {",
            ROUTE,
            0x9723_a4b2_973f_26d5,
        ),
        (
            API,
            "  const waitlistSignupRateLimiter =",
            ");\n",
            0x2321_fc5c_f369_8711,
        ),
        (
            RUNTIME,
            "  async function findSignup(",
            "\n  }\n",
            0x6033_e65e_043a_c43e,
        ),
        (
            RUNTIME,
            "    async submitWaitlistSignup(params, context) {",
            "\n    },\n",
            0xba41_fdad_14df_01c5,
        ),
        (
            SIGNUP,
            "function normalizeCohortQuality(",
            FUNCTION,
            0xd9b9_f897_0353_96c5,
        ),
        (
            SIGNUP,
            "    case \"RecordWaitlistSignup\": {",
            "\n    case \"ProvideWaitlistCohortQuality\": {",
            0x05c8_3ed8_ffab_46df,
        ),
        (
            COMMON,
            "export function normalizeWaitlistCommerceIntent(",
            "\nexport function ensureIsoTimestamp(",
            0x7509_5395_47bd_6df8,
        ),
        (
            COMMON,
            "export function normalizeSource(",
            "\n/**",
            0x5f7e_7f8a_39ae_a9b8,
        ),
        (
            COMMON,
            "export function normalizeReferralCode(",
            FUNCTION,
            0xb0e4_507b_81d9_c8bd,
        ),
        (
            ADDRESS,
            "const SIGNUP_ID_BYTES =",
            "\nexport type",
            0xe140_baf5_6a92_2205,
        ),
        (
            ADDRESS,
            "export function generateWaitlistSignupId(",
            FUNCTION,
            0x4b38_b41f_caa1_a2b1,
        ),
        (
            ADDRESS,
            "export function generateWaitlistAnswersKey(",
            FUNCTION,
            0x0a53_71e3_d7f7_92e7,
        ),
        (
            CODES,
            "export function generatePublicReferralCode(",
            FUNCTION,
            0x6073_8d29_ca50_e0d5,
        ),
        (
            CODES,
            "export function publicReferralCodeReservationStreamId(",
            FUNCTION,
            0x7e70_49f7_6ca6_ade2,
        ),
        (
            API,
            "export function createPublicPromoBarRoutes(",
            FUNCTION,
            0x3d64_ea6e_b0a1_f761,
        ),
        (
            API,
            "app.get(\"/waitlist\", async (c) => {",
            ROUTE,
            0xf58e_2a47_cb98_7da5,
        ),
        (
            API,
            "app.get(\"/waitlist/export\", async (c) => {",
            ROUTE,
            0x34d3_5ab5_a433_2fb4,
        ),
        (API, "function csvCell(", "\n}\n", 0x90e3_b5c5_e43b_81ff),
        (
            API,
            "app.get(\"/waitlist/metrics\", async (c) => {",
            ROUTE,
            0xa972_1fc7_c294_c458,
        ),
        (
            API,
            "app.get(\"/waitlist/campaign-analytics\", async (c) => {",
            ROUTE,
            0xc6f2_1d88_ea08_c019,
        ),
        (
            API,
            "export function createAdminPromoBarRoutes(",
            FUNCTION,
            0x726c_5901_b68a_6cc1,
        ),
        (
            API,
            "function readPromoBarMessageBody(",
            FUNCTION,
            0xc24c_005f_e8b4_bdb4,
        ),
        (
            API,
            "function converted<Value>(",
            FUNCTION,
            0x1747_dc7c_c231_5d1b,
        ),
        (
            API,
            "function refusalMessage(",
            FUNCTION,
            0x6bd7_26b2_e442_36fa,
        ),
        (
            API,
            "async function readJsonObject(",
            FUNCTION,
            0xe3ee_98aa_4a06_7eeb,
        ),
        (
            ADDRESS,
            "export function waitlistAddressStreamId(",
            FUNCTION,
            0xd233_a8ff_c5cf_3cf7,
        ),
        (
            ADDRESS,
            "export function holdsAnswersKey(",
            FUNCTION,
            0x4100_9e4e_ae0b_7323,
        ),
        (
            CODES,
            "export function sha256Hex(",
            FUNCTION,
            0xac48_87ac_2831_9e23,
        ),
        (
            COMMON,
            "export function normalizeEmail(",
            FUNCTION,
            0xb725_eef8_d6f4_dc36,
        ),
        (
            RUNTIME,
            "  async function readAddressReservation(",
            "\n  }\n",
            0x8103_2314_1f7e_186b,
        ),
        (
            ADDRESSES,
            "const MAX_KEPT_KEY_LENGTH =",
            FUNCTION,
            0x8c9b_4929_f703_907d,
        ),
        (
            ADDRESSES,
            "function normalizedBucketKey(",
            FUNCTION,
            0xf2d8_5959_1b63_988f,
        ),
        (
            ADDRESSES,
            "function makeRoom(",
            FUNCTION,
            0xc33b_f41e_75b5_db01,
        ),
        (
            ADDRESSES,
            "function decideBucket(",
            FUNCTION,
            0xbdb9_4c4b_c0f3_dd9b,
        ),
        (
            ADDRESSES,
            "export function createInMemoryRateLimiter(",
            FUNCTION,
            0x2d79_206e_f828_c92d,
        ),
        (
            RUNTIME,
            "    async provideWaitlistCohortQuality(params, context) {",
            "\n    },\n",
            0x921c_6272_8b70_da60,
        ),
        (
            RUNTIME,
            "    async admitWave(params, context) {",
            "\n    },\n",
            0x6123_dce1_8689_65f1,
        ),
        (
            RUNTIME,
            "    async getWaitlistMetrics() {",
            "\n    },\n",
            0x35de_4908_1944_43d5,
        ),
        (
            RUNTIME,
            "    async getWaitlistReferralSummary(signupId) {",
            "\n    },\n",
            0x4ccf_6114_c194_313e,
        ),
        (
            RUNTIME,
            "    async getWaveOneAdmissionBarStatus() {",
            "\n    },\n",
            0xd8a7_5a0b_1964_8f16,
        ),
        (
            RUNTIME,
            "    async getWaitlistCounter() {",
            "\n    },\n",
            0x66dc_6453_43d4_1a32,
        ),
        (
            SIGNUP,
            "const emptyCohortQuality:",
            "\nfunction normalizeCohortQuality(",
            0xa133_9763_9c0a_daa9,
        ),
        (
            SIGNUP,
            "    case \"ProvideWaitlistCohortQuality\": {",
            "\n    default:",
            0x88a2_5311_4bc8_bbd5,
        ),
        (
            SIGNUP,
            "export const evolveWaitlistSignup:",
            "\n};\n",
            0x2f19_975d_1886_30ae,
        ),
        (
            COMMON,
            "const waitlistGameSet =",
            "\nexport function normalizeSource(",
            0x92dc_6585_f2b0_0a55,
        ),
        (
            COMMON,
            "export function roundDownWaitlistCounterForDisplay(",
            FUNCTION,
            0x73f8_c84f_a155_78d2,
        ),
        (
            SYNTHETIC,
            "export const SYNTHETIC_WAITLIST_EMAIL_PREFIX =",
            "",
            0x8b14_4316_5421_621e,
        ),
        (
            WAVES,
            "function integer(",
            "\nexport const betaWavePolicy:",
            0x958c_ce45_571d_247d,
        ),
        (
            ROWS,
            "const everySignupSql =",
            "\nexport async function getWaitlistReferralSummary(",
            0xc382_0f84_c45d_2fef,
        ),
        (
            ROWS,
            "export async function getWaitlistReferralSummary(",
            FUNCTION,
            0x2043_d8d1_8df1_c738,
        ),
        (
            ROWS,
            "export async function getWaitlistSignupCount(",
            "",
            0x367f_a011_6790_73dc,
        ),
        (
            LINE,
            "export const WAITLIST_REFERRAL_QUEUE_POLICY =",
            "",
            0xb3c4_e627_c8fc_f4f3,
        ),
        (
            COHORT,
            "function qualifiedSeller(",
            "",
            0x5de5_e6d1_a6a9_08ef,
        ),
        (
            BAR,
            "export function evaluateWaveOneAdmissionBar(",
            "",
            0x27ac_4e2a_4775_71fa,
        ),
        (
            PROMO,
            "const tones =",
            "\nfunction isoInstant(",
            0xada6_f32b_592e_5f83,
        ),
        (
            PROMO,
            "export async function createPromoBarMessage(",
            "",
            0x329c_efc4_a7e3_e85e,
        ),
        (
            PROMO,
            "function isoInstant(",
            "\nexport async function createPromoBarMessage(",
            0x4d72_4a95_e7fe_5ccc,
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
            FUNCTION,
            0xd1a5_7d83_b724_5c94,
        ),
        (
            DOCUMENTS,
            "const policyDocumentColumns =",
            ";\n",
            0xfbf9_2a5c_b53d_ed71,
        ),
        (
            DOCUMENTS,
            "export async function listActivePolicyDocuments(",
            FUNCTION,
            0xb3fb_1f97_1f82_6e34,
        ),
        (
            ARTICLES,
            "export const PUBLIC_POLICY_PROPAGATION_SECONDS =",
            "",
            0x4886_2b22_f871_1745,
        ),
        (
            PUBLIC,
            "export const publicPolicyValueWhitelist = [",
            "",
            0x6553_5b55_a758_b103,
        ),
        (
            RESOLVER,
            "export function createFreshPolicyWindowSource<",
            FUNCTION,
            0x320d_f092_d936_25b6,
        ),
        (
            ANALYTICS,
            "export type WaitlistAnalyticsPayload =",
            "}>;\n",
            0x0328_d3b3_9949_9010,
        ),
        (
            ANALYTICS,
            "app.post(\"/analytics/waitlist\", async (c) => {",
            ROUTE,
            0x726b_712d_fdc1_cdee,
        ),
        (
            ANALYTICS,
            "export function parseWaitlistAnalyticsPayload(",
            "",
            0x3dc2_fe3e_4749_e2d4,
        ),
        (
            METRICS,
            "export function publicPresenceWaitlistAnalyticsAttributes(",
            FUNCTION,
            0xe144_a97a_bcc1_a318,
        ),
        (
            METRICS,
            "function boundedMetricLabel(",
            FUNCTION,
            0x52df_9c09_27c4_b53c,
        ),
        (
            HOST,
            "const waitlistAnalyticsRecorder = {",
            "\n  };\n",
            0x8018_9679_3b7d_9f0f,
        ),
        (ERRORS, "function isDomainError(", "", 0xfa5d_d11b_1c18_ba7f),
        (
            LISTS,
            "export function escapeLikePattern(",
            FUNCTION,
            0x98c7_f3e3_e71a_a15c,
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

/// The texts between quotes in a piece of code.
fn quoted(code: &str) -> impl Iterator<Item = &str> {
    code.split('"').skip(1).step_by(2)
}

/// The number a constant or a field is given.
fn given(source: &str, name: &str) -> i64 {
    let (_, rest) = source.split_once(name).unwrap();
    let number = rest.split([';', ',']).next().unwrap();
    number.trim().replace('_', "").parse().unwrap()
}

/// The functions that build the routes of each mount, in the order they are mounted.
const PARTS: [(&str, &str, &str); 6] = [
    (
        "buildPublicPresencePublicApi",
        "createWaitlistAnalyticsRoutes",
        ANALYTICS,
    ),
    (
        "buildPublicPresencePublicApi",
        "createPublicWaitlistRoutes",
        API,
    ),
    (
        "buildPublicPresencePublicApi",
        "createPublicPromoBarRoutes",
        API,
    ),
    (
        "buildPublicPresencePublicApi",
        "createPublicPolicyValuesRoutes",
        ARTICLES,
    ),
    (
        "buildPublicPresenceAdminApi",
        "createAdminWaitlistRoutes",
        API,
    ),
    (
        "buildPublicPresenceAdminApi",
        "createAdminPromoBarRoutes",
        API,
    ),
];

/// What is left to the TypeScript. The README says why.
const LEFT: [&str; 0] = [];

/// What a function registers below `base`, each with its method, and with its parameters as a rule writes
/// them.
fn routes_of(base: &str, code: &str) -> Vec<String> {
    let registered = code.split("\n  app.").skip(1);
    let told = registered.filter_map(|rest| {
        let (method, rest) = rest.split_once('(').unwrap();
        // `app.all` answers every other method, and here says that there is none.
        if method == "all" {
            assert!(rest.split("});").next().unwrap().contains("405"), "{rest}");
            return None;
        }
        let segments = quoted(rest).next().unwrap().split('/').map(|segment| {
            let parameter = segment.strip_prefix(':');
            parameter.map_or(segment.to_owned(), |name| format!("{{{name}}}"))
        });
        let path = segments.collect::<Vec<_>>().join("/");
        Some(format!("{} {base}{path}", method.to_uppercase()))
    });
    told.collect()
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_route_is_here_or_left_on_purpose() {
    let (mut offered, mut mounted) = (Vec::new(), Vec::new());
    for (base, build) in [
        ("/api/public-presence", "buildPublicPresencePublicApi"),
        ("/api/public-presence/admin", "buildPublicPresenceAdminApi"),
    ] {
        let mounts = part(API, &format!("export function {build}("), FUNCTION);
        assert_eq!(routes_of(base, &mounts.replace("app.route(", "")), [""; 0]);
        for route in mounts.split("app.route(").skip(1) {
            let (name, _) = route
                .strip_prefix("\"/\", ")
                .unwrap()
                .split_once('(')
                .unwrap();
            let mut parts = PARTS.iter();
            let (.., source) = parts
                .find(|part| part.0 == build && part.1 == name)
                .unwrap_or_else(|| panic!("{name} is not known here"));
            let code = part(source, &format!("export function {name}("), FUNCTION);
            offered.extend(routes_of(base, &code));
            mounted.push(name.to_owned());
        }
    }
    assert_eq!(mounted, PARTS.map(|(_, name, _)| name));
    offered.sort_unstable();
    let rules = CONTEXT.mount.rules.iter();
    let here = rules.map(|rule| format!("{} {}", rule.method, rule.path));
    let mut known: Vec<String> = here.chain(LEFT.map(str::to_owned)).collect();
    known.sort_unstable();
    assert_eq!(known, offered);
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, and none of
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

/// `context.json` lets anyone read below the first path and no one unknown below the second, and names
/// what one path waits for. Every other read waits for everything.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let mounts = list(&context["apiMounts"]).iter().map(|mount| {
        let path = mount["mountPath"].as_str().unwrap();
        let needs = mount["requiresAuth"].as_bool().unwrap();
        (path, needs, mount["readFreshnessRoutes"].to_string())
    });
    let named = r#"[{"routePath":"/waitlist","methods":["GET","HEAD"],"dependencies":[{"readModelTable":"public_presence_waitlist_signups"}]}]"#;
    let wanted = [
        ("/api/public-presence", false, "null".to_owned()),
        ("/api/public-presence/admin", true, named.to_owned()),
    ];
    assert!(mounts.eq(wanted));
    for rule in CONTEXT.mount.rules {
        let is_for_staff = rule.path.starts_with("/api/public-presence/admin/");
        let access = match rule.path {
            "/api/public-presence/admin/waitlist/waves/{waveNumber}/admit" => {
                Access::Permission("public-presence.manage")
            }
            // Its handler asks for the permission, and says of a refusal too that nobody keeps it.
            "/api/public-presence/admin/waitlist/referral-link/provision" => Access::Optional,
            _ if is_for_staff => Access::Permission("public-presence.view"),
            _ => Access::Open,
        };
        assert_eq!(rule.access, access, "{}", rule.path);
        let waits = match rule.path {
            _ if rule.method != Method::GET => Waits::None,
            "/api/public-presence/admin/waitlist" => {
                Waits::On(&["public-presence-waitlist-projection"])
            }
            _ => Waits::All,
        };
        assert_eq!(rule.waits, waits, "{}", rule.path);
    }
}

#[test]
fn a_caller_reads_the_same_words() {
    let word = |key: &str| {
        let (_, text) = WORDS
            .split_once(&format!("\"publicPresence.api.{key}\":"))
            .unwrap();
        quoted(text).next().unwrap()
    };
    for rule in CONTEXT.mount.rules {
        let told = [rule.refusals.signed_out, rule.refusals.forbidden];
        let wanted = match rule.access {
            Access::Open => [None, None],
            _ => ["authentication.required", "forbidden"].map(|key| Some(word(key))),
        };
        assert_eq!(told, wanted, "{}", rule.path);
    }
    assert_eq!(routes::TOO_MANY, word("rate.limited"));
    assert_eq!(standing::NO_ID, word("request.failed"));
    assert_eq!(standing::NOT_FOUND, word("waitlist.signup.not.found"));
    assert_eq!(emails::NO_LINK, word("waitlist.emails.link.not.found"));
    assert_eq!(promo::NOT_FOUND, word("promoBar.notFound"));
}

/// The words a message is refused with, the tones it can have, and how long each of its texts can be.
#[test]
fn a_message_is_refused_with_the_same_words() {
    let told = part(PROMO, "function optionalText(", "\n// PostgreSQL");
    for words in [
        message::NO_TITLE,
        message::NO_TIME,
        message::BACKWARDS,
        message::NO_LINK,
        message::NO_ORDER,
        message::NO_TEXT,
    ] {
        let said = format!("\"{words}\"");
        assert_eq!(told.matches(&said).count(), 1, "{words}");
    }
    let thrown = told.matches("throw new PublicPresenceDomainError(").count();
    assert_eq!((thrown, told.matches("throw ").count()), (6, 6));
    let tones = part(PROMO, "const tones =", ";\n");
    assert!(quoted(&tones).eq(message::TONES));
}

/// The words a signup is refused with, and what its events are called.
#[test]
fn a_signup_is_refused_with_the_same_words() {
    let decided = part(SIGNUP, "export const decideWaitlistSignup:", "\n};\n");
    let admits = part(
        RUNTIME,
        "    async admitWave(params, context) {",
        "\n    },\n",
    );
    let tells = part(
        RUNTIME,
        "    async provideWaitlistCohortQuality(params, context) {",
        "\n    },\n",
    );
    let route = part(API, "app.post(\"/waitlist/waves/", ROUTE);
    let makes = part(API, "app.post(\"/waitlist/referral-link/", ROUTE);
    let store = include_str!("../../../../../../infrastructure/event-core-postgres/event-store.ts");
    for (source, words) in [
        (&*tells, cohort::UNMATCHED),
        (ADDRESS, signup::RESERVED),
        (&*decided, admission::NOBODY),
        (&*decided, admission::CHECK),
        (&*decided, admission::ELSEWHERE),
        (COMMON, joining::NO_EMAIL),
        (COMMON, joining::NO_ROLE),
        (COMMON, joining::NO_INTEREST),
        (&*decided, joining::NOT_JOINED),
        (&*decided, joining::RECORDED),
        (&*decided, joining::UPDATED),
        (RUNTIME, joining::CODE_RESERVED),
        (RUNTIME, joining::CODE_ISSUED),
        (&*decided, signup::PROVIDED),
        (&*decided, signup::ADMITTED),
        (&*admits, admission::TOO_FEW),
        (&*admits, admission::NOT_READY),
        (&*admits, emails::NO_ADDRESS),
        (EMAILS, emails::NO_TEXT),
        (EMAILS, emails::POLICY),
        (CHOICE, emails::STOPPED),
        (CHOICE, emails::RESUMED),
        (CHOICES, emails::ENDED),
        (&*route, admission::NO_WAVE),
        (&*makes, referral::NO_PROOF),
        (&*makes, referral::NOT_MADE),
        (RUNTIME, referral::PROVISIONED),
        (CODES, referral::VERSION),
        (store, signup::BEHIND),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
}

/// The statements of an address's choice are those of the TypeScript.
#[test]
fn a_choice_is_stored_by_the_same_statements() {
    let choices = CHOICES.replace('\r', "");
    for sql in [emails::FIND, emails::CHOOSE, emails::END] {
        assert_eq!(choices.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
}

/// What a visitor can have done, and how it is counted and logged.
#[test]
fn what_a_visitor_did_is_told_in_the_same_words() {
    let events = part(EVENTS, "export const waitlistAnalyticsEventNames =", "];");
    assert!(quoted(&events).eq(analytics::EVENTS));
    let counted = part(
        METRICS,
        "export function publicPresenceWaitlistAnalyticsAttributes(",
        FUNCTION,
    );
    let named = counted.split("event.").skip(1);
    let named = named.map(|rest| rest.split(')').next().unwrap());
    let labels = analytics::LABELS;
    assert!(named.eq(["event"].into_iter().chain(labels.map(|(name, _)| name))));
    let told = part(
        EVENTS,
        "export const waitlistAnalyticsLabels = {",
        "} as const",
    );
    assert_eq!(told.matches(": [").count(), labels.len());
    for (name, known) in labels {
        let said = part(&told, &format!("  {name}: ["), "],\n");
        assert!(quoted(&said).eq(known.iter().copied()), "{name}");
    }
    let told = part(HOST, "const waitlistAnalyticsRecorder = {", "\n  };\n");
    for (source, words) in [
        (ANALYTICS, analytics::REFUSED),
        (ANALYTICS, analytics::OTHER),
        (METRICS, analytics::COUNTED),
        (&*told, analytics::LOGGED),
        (&*told, analytics::SAID),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
    for name in analytics::SOURCES {
        assert!(told.contains(&format!("{name}: event.{name},")), "{name}");
    }
}

#[test]
fn the_numbers_are_those_of_the_typescript() {
    let names = |list: &str| {
        let list = part(COMMON, &format!("export const {list}:"), "];");
        quoted(&list).map(str::to_owned).collect::<Vec<_>>()
    };
    assert_eq!(names("WAITLIST_GAMES"), campaign::GAMES);
    assert_eq!(names("WAITLIST_INVENTORY_SIZES"), campaign::SIZES);
    assert_eq!(given(COMMON, "WAITLIST_REFERRAL_GOAL ="), standing::GOAL);
    let longest = given(EMAILS, "const POSTAL_ADDRESS_MAX_LENGTH =");
    assert_eq!(usize::try_from(longest), Ok(emails::LONGEST));
    let choosing = part(API, "const waitlistEmailChoiceRateLimiter =", "});\n");
    assert_eq!(given(&choosing, "max:"), i64::from(addresses::CHOSEN));
    let limit = "ANALYTICS_RATE_LIMIT_MAX =";
    assert_eq!(given(ANALYTICS, limit), i64::from(addresses::DONE));
    assert!(ANALYTICS.contains("ANALYTICS_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;"));
    assert_eq!(addresses::WINDOW_MS, 10 * 60 * 1000);
    let bucket = given(COMMON, "export const WAITLIST_COUNTER_DISPLAY_BUCKET =");
    assert_eq!(bucket, waitlist::BUCKET);
    assert_eq!(given(RUNTIME, "WAITLIST_COUNTER_CACHE_TTL_MS ="), 60_000);
    let tries = given(RUNTIME, "const REFERRAL_WRITE_ATTEMPT_LIMIT =");
    assert_eq!(usize::try_from(tries), Ok(referral::TRIES));
    let allowed = part(COMMON, "const allowedInterests =", "]);");
    let mut interests: Vec<&str> = quoted(&allowed).collect();
    interests.sort_unstable();
    assert_eq!(interests, joining::INTERESTS);
    let (surface, limit) = routes::JOINING;
    assert!(API.contains(&format!(
        "WAITLIST_SIGNUP_RATE_LIMIT_SURFACE = \"{surface}\";"
    )));
    assert_eq!(given(API, "const RATE_LIMIT_MAX ="), i64::from(limit.max));
    assert!(API.contains("const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;"));
    assert_eq!(limit.window_ms, 10 * 60 * 1000);
    let bar = part(BAR, "export const WAVE_ONE_ADMISSION_BAR:", "});");
    for (name, wanted) in [
        ("minQualifiedSellers:", campaign::QUALIFIED_SELLERS),
        (
            "minQualifiedSellersPerGame:",
            campaign::QUALIFIED_SELLERS_PER_GAME,
        ),
        ("minTotalSignups:", campaign::SIGNUPS),
    ] {
        assert_eq!(given(&bar, name), wanted, "{name}");
    }
}

/// The value at launch is the text of the TypeScript.
#[test]
fn the_waves_at_launch_are_those_of_the_typescript() {
    let value = part(WAVES, "export const BETA_WAVE_LAUNCH_POLICY_VALUE:", ";\n");
    let (_, value) = value.split_once(" = ").unwrap();
    let mut keyed = String::new();
    for (place, piece) in value.split_inclusive(['{', ',', '\n']).enumerate() {
        let trimmed = piece.trim_start();
        let key = trimmed.split_once(':').map(|(key, _)| key);
        match key.filter(|key| place > 0 && key.bytes().all(|it| it.is_ascii_alphabetic())) {
            Some(key) => keyed += &format!("\"{key}\"{}", &trimmed[key.len()..]),
            None => keyed += trimmed,
        }
    }
    let keyed: String = keyed.split_whitespace().collect();
    let stored = json(&keyed.replace(",}", "}").replace(",]", "]"));
    assert_eq!(stored, first_policies::launch());
}
