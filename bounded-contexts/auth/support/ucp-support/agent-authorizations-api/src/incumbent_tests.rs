//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or
//! see that nothing here depends on it, and then take the hash the failure names.

use crate::{
    CONTEXT, activity, clients, codes, consents, ending, grants, leading_number, limits, release,
    revocation, tokens, webhooks,
};
use chase_sets_auth_request_actor::oauth;
use serde_json::{Map, Value, json};

const OAUTH: &str = include_str!("../../oauth.ts");
const REGISTRATION: &str = include_str!("../../agent-webhooks/agent-webhook-registration.ts");
const SIGNING: &str = include_str!("../../agent-webhooks/webhook-signing.ts");
const PROBLEM: &str = include_str!("../../agent-webhooks/agent-webhook-delivery-problem.ts");
const DISPATCHER: &str = include_str!("../../agent-webhooks/agent-webhook-dispatcher.ts");
const OUTBOX: &str = include_str!("../../agent-webhooks/agent-webhook-outbox.ts");
const GRANTS: &str =
    include_str!("../../../../../identity/support/ucp-support/linked-platform-authorizations.ts");
const REVOCATION: &str =
    include_str!("../../../../../identity/features/agent-grants/api/revocation.ts");
const RELEASE: &str =
    include_str!("../../../../../identity/features/agent-grants/api/revocation-release.ts");
const STEPS: &str = include_str!("../../../../features/agent-grants/api/revocation.ts");
const GUARDRAILS: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/agent-guardrails.ts");
const AUDIT: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/mcp-audit-log.ts");
const REASONS: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/mcp-activity-reasons.ts");
const REPEATS: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/idempotency.ts");
const LIMITER: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/mcp-tool-call-limiter.ts");
const ACTORS: &str = include_str!("../../../../../../contracts/auth-context/index.ts");
const EPOCHS: &str = include_str!(
    "../../../../../../bounded-contexts/identity/features/accounts/api/owner-epochs.ts"
);
const COUNTS: &str = include_str!(
    "../../../../../../bounded-contexts/auth/features/sign-in/read-model/attempt-counts.ts"
);
const RATES: &str =
    include_str!("../../../../../../bounded-contexts/auth/features/sign-in/api/rate-limits.ts");
const STORE: &str =
    include_str!("../../../../../../bounded-contexts/auth/support/auth-support/store.ts");
const ADAPTERS: &str =
    include_str!("../../../../../../bounded-contexts/auth/support/auth-support/adapters.ts");
const CONFIG: &str = include_str!("../../../../../../deployables/platform-api/src/config.ts");
const SCHEMA: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/config-schema.ts");
const APP: &str = include_str!("../../../../../../deployables/platform-api/src/app.ts");

type Pin = (&'static str, &'static str, &'static str, u64);
const PINS: [Pin; 106] = [
    (
        REVOCATION,
        "export function revocationBacklogAge(",
        "\n}\n",
        0x8943_ca03_9594_ce77,
    ),
    (
        REVOCATION,
        "export function readAgentGrantRevocationStatus(",
        "\n}\n",
        0x1513_fe85_0350_ac63,
    ),
    (
        RELEASE,
        "  const readActivation = ",
        "\n  };\n",
        0xc292_b0af_3f18_5c67,
    ),
    (
        OAUTH,
        "async function consumeAuthorizationCode(",
        "\n}\n",
        0xdde3_3dc4_1fa6_a9c4,
    ),
    (
        OAUTH,
        "function scopesContainOperatorScope(",
        "\n}\n",
        0x70eb_b12a_42d8_ade7,
    ),
    (OAUTH, "function pkceS256(", "\n}\n", 0xd680_7835_55ac_4d21),
    (
        STORE,
        "export async function readSignInClock(",
        "\n}\n",
        0x2ebe_06da_aad4_7113,
    ),
    (
        STORE,
        "export function evidenceOf(",
        "\n}\n",
        0x1425_7e91_2e1c_a867,
    ),
    (
        GRANTS,
        "    grant: (params) =>",
        "\n      }),\n",
        0x3b25_2b52_7a47_3f0b,
    ),
    (
        OAUTH,
        "function isInteractiveSessionActor(",
        "\n}\n",
        0x6b02_2afe_b3b4_6af9,
    ),
    (
        OAUTH,
        "  app.post(\"/introspect\", async",
        "\n  });\n",
        0xa61d_853e_8a00_72a8,
    ),
    (
        OAUTH,
        "  app.get(\"/authorizations\", async",
        "\n  });\n",
        0x3008_6217_84b7_8268,
    ),
    (
        OAUTH,
        "  app.get(\"/authorizations/:id\", async",
        "\n  });\n",
        0x9a61_abe6_3d1e_f0ec,
    ),
    (
        OAUTH,
        "  app.get(\"/authorizations/:id/activity\", async",
        "\n  });\n",
        0x002c_1a56_4b08_23a5,
    ),
    (
        OAUTH,
        "  app.get(\"/authorizations/:id/webhook\", async",
        "\n  });\n",
        0x4664_041a_0e77_a6c0,
    ),
    (
        OAUTH,
        "  app.put(\"/authorizations/:id/webhook\", async",
        "\n  });\n",
        0xb9a4_089d_a94a_fae7,
    ),
    (
        OAUTH,
        "  app.get(\"/authorizations/:id/webhook-deliveries\", async",
        "\n  });\n",
        0xe23b_de23_f2bc_2244,
    ),
    (
        OAUTH,
        "  app.get(\"/authorizations/:id/revocation/:attemptId\", async",
        "\n  });\n",
        0x69dc_e051_6eff_171c,
    ),
    (
        OAUTH,
        "  app.put(\"/authorizations/:id/mandate\", async",
        "\n  });\n",
        0x509c_37c4_c235_d6ba,
    ),
    (
        OAUTH,
        "function sessionRevocationBinding(",
        "\n}\n",
        0xc717_8028_b29d_3b25,
    ),
    (
        OAUTH,
        "function revocationReceipt(",
        "\n}\n",
        0x6ff3_a60a_212d_d270,
    ),
    (
        OAUTH,
        "async function resolveAccountAuthorization(",
        "\n}\n",
        0xf884_b5de_88e6_78b6,
    ),
    (
        OAUTH,
        "async function resolveWebhookClient(",
        "type ClientDisplayInfo",
        0x2018_5255_9068_894a,
    ),
    (
        OAUTH,
        "async function authorizationToJson(",
        "async function refreshAccessToken(",
        0xd9a3_6b78_45d1_0ca1,
    ),
    (
        OAUTH,
        "async function readFormOrJson(",
        "function scopesContainOperatorScope(",
        0x566c_e117_69ec_d1c1,
    ),
    (
        OAUTH,
        "function readObject(",
        "function isTrustedHttpUrl(",
        0x1f65_15a5_e7e2_7cc5,
    ),
    (
        REGISTRATION,
        "export function isAcceptedAgentWebhookCallbackUrl(",
        "\n}\n",
        0xf0e8_df0d_7c68_26b9,
    ),
    (
        REGISTRATION,
        "export function parseWebhookRegistration(",
        "\n}\n",
        0xc776_ff11_d771_97c2,
    ),
    (
        REGISTRATION,
        "export function parseWebhookConfiguration(",
        "\n}\n",
        0xeafa_a9a5_912a_ce8f,
    ),
    (
        SIGNING,
        "export function generateAgentWebhookSigningSecret(",
        "\n}\n",
        0xa893_9487_a353_c6c9,
    ),
    (
        SIGNING,
        "export function previewAgentWebhookSigningSecret(",
        "\n}\n",
        0xdd40_fa40_2916_b01d,
    ),
    (
        PROBLEM,
        "export const AGENT_WEBHOOK_PROBLEM_DELIVERIES",
        "\n\n",
        0xa13f_ad76_0212_7e71,
    ),
    (
        PROBLEM,
        "const REDIRECT_STATUSES",
        "\n\n",
        0x0c50_2481_d968_c098,
    ),
    (
        PROBLEM,
        "export function agentWebhookDeliveryProblem(",
        "\n}\n",
        0x1669_2a09_2ed5_5e2d,
    ),
    (
        PROBLEM,
        "function problemReason(",
        "\n}\n",
        0xdccb_299e_71ba_dfb6,
    ),
    (
        OUTBOX,
        "    async listForClient(",
        "\n    },\n",
        0xfc6d_2f7b_6409_c9bb,
    ),
    (
        OUTBOX,
        "function rowToSummary(",
        "\n}\n",
        0x6de4_2ba1_9eee_0857,
    ),
    (
        GRANTS,
        "    resolveToken: async",
        "\n    },\n",
        0x892c_2325_868a_93ad,
    ),
    (
        GRANTS,
        "    listForAccount: async",
        "\n    },\n",
        0xc5e0_546b_4ade_4e01,
    ),
    (
        REVOCATION,
        "const UUID = ",
        "\nconst MAX_HISTORY_BYTES",
        0x88b0_6bde_7da1_d5d4,
    ),
    (
        REVOCATION,
        "function attemptStream(",
        "export function createAgentGrantRevocations(",
        0x0bb9_ad63_632b_5ef3,
    ),
    (
        REVOCATION,
        "  const load = async",
        "  return {\n",
        0x67fe_aa78_c76c_2db2,
    ),
    (
        REVOCATION,
        "    withActiveGrant: (",
        "    activate:",
        0x0034_5acd_3a3d_e16c,
    ),
    (
        REVOCATION,
        "    read: (binding) =>",
        "    advance:",
        0x0c8f_8a27_8679_8ebd,
    ),
    (
        GUARDRAILS,
        "export const AGENT_GRANT_RAILS",
        "\n\n",
        0x370b_c370_16ac_7ce5,
    ),
    (
        GUARDRAILS,
        "export const HANDOFF_ONLY_SPENDING_MANDATE",
        "\n};\n",
        0xa492_021a_f61a_a041,
    ),
    (
        GUARDRAILS,
        "const DAILY_WINDOW_MS",
        "\n\n",
        0x7f3f_2eae_024b_746e,
    ),
    (
        GUARDRAILS,
        "export function createPostgresAgentGrantConsentDirectory(",
        "\n}\n",
        0x6ca9_3b44_5d25_e95c,
    ),
    (
        GUARDRAILS,
        "export function normalizeMandate(",
        "function agentGrantRateLimitKey(",
        0xf871_f5b3_d80a_7ed0,
    ),
    (
        GUARDRAILS,
        "function normalizeNonNegativeIntegerOrNull(",
        "\n}\n",
        0x6590_fb0a_dfb9_27fe,
    ),
    (
        AUDIT,
        "const DEFAULT_ACTIVITY_PAGE_LIMIT",
        "\n\n",
        0xac3a_7793_fdda_2323,
    ),
    (
        AUDIT,
        "    listForGrant: async",
        "\n    },\n",
        0xb078_f795_779f_dbe2,
    ),
    (
        AUDIT,
        "function mapAuditLogRow(",
        "\n}\n",
        0xa2d6_a25c_72fb_7103,
    ),
    (
        AUDIT,
        "function isAuditOutcome(",
        "\n}\n",
        0x1baa_62e8_4c87_6cb9,
    ),
    (
        REASONS,
        "const operatorAuthorityReasons",
        "/**\n * Reads",
        0x5c8d_cbaa_ee23_e590,
    ),
    (
        REASONS,
        "export function agentActivityReason(",
        "\n}\n",
        0xae31_b12c_260d_47fc,
    ),
    (
        LIMITER,
        "export const MCP_PRINCIPAL_BUSY_REASON",
        "\n\n",
        0xb826_c049_df9c_5fd9,
    ),
    (
        ACTORS,
        "const AGENT_OAUTH_SCOPE_SET",
        "\nconst",
        0x987b_30a4_8ad6_d5d4,
    ),
    (
        ACTORS,
        "export function normalizeAgentOAuthScopes(",
        "\n}\n",
        0x8f25_b413_a948_6949,
    ),
    (
        APP,
        "    app.use(\"/ucp/oauth/*\"",
        "    app.use(\"/ucp/v1/*\"",
        0x7399_271d_0a4b_f120,
    ),
    (
        OAUTH,
        "  app.post(\"/register\", async",
        "\n  });\n",
        0xc74a_ae64_530f_1519,
    ),
    (
        OAUTH,
        "  app.get(\"/authorize\", async",
        "\n  });\n",
        0xf45a_5987_0eec_ea96,
    ),
    (
        OAUTH,
        "  app.get(\"/consent\", async",
        "\n  });\n",
        0xdab2_1fc9_3d55_7614,
    ),
    (
        OAUTH,
        "  app.post(\"/authorize\", async",
        "\n  });\n",
        0xf5f8_44dd_b497_391c,
    ),
    (
        OAUTH,
        "  app.use(\"/token\", async",
        "\n  });\n",
        0x7ab8_ac87_898a_cafc,
    ),
    (
        OAUTH,
        "  app.post(\"/token\", async",
        "\n  });\n",
        0x3762_89ea_5751_a0c6,
    ),
    (
        OAUTH,
        "const ucpOAuthRegistrationIpRateLimiter",
        "function oauthRateLimitResponse(",
        0x0e4c_ca7d_d2e6_d7c3,
    ),
    (
        OAUTH,
        "function oauthRateLimitResponse(",
        "\n}\n",
        0x947e_1091_d9e9_9bc8,
    ),
    (
        OAUTH,
        "async function checkOAuthRateLimit(",
        "\n}\n",
        0xebf1_c664_e249_32bb,
    ),
    (
        OAUTH,
        "export const MAX_CLIENT_METADATA_URL_LENGTH",
        "\n\n",
        0x0ee5_dee6_1545_1cff,
    ),
    (
        OAUTH,
        "async function takeCimdPlace(",
        "const MAX_CLIENT_NAME_LENGTH",
        0xeb77_8731_d4c1_e9de,
    ),
    (
        OAUTH,
        "const UCP_OAUTH_DEFAULT_SCOPES",
        "export const UCP_OAUTH_SCOPE_FAMILIES",
        0xcf92_5aba_6908_a197,
    ),
    (
        OAUTH,
        "async function readConsentRequest(",
        "export function resolveUcpScopedPermissions(",
        0xf74a_f063_be71_0ea4,
    ),
    (
        OAUTH,
        "  const marketplaceUrl = URL.parse(",
        "  app.post(\"/register\", async",
        0x459f_2c51_f528_8d33,
    ),
    (
        OAUTH,
        "async function refreshAccessToken(",
        "async function revokeActivatedGrant(",
        0x891d_ee66_ca8b_7f44,
    ),
    (
        OAUTH,
        "function normalizeScopes(",
        "function parseClientRegistrationMetadata(",
        0x48d2_46d9_d7d7_1639,
    ),
    (
        OAUTH,
        "function parseClientRegistrationMetadata(",
        "async function readInjectedClientIdMetadata(",
        0x79ed_4c9e_f7d5_5856,
    ),
    (
        OAUTH,
        "async function fetchPinnedClientIdMetadata(",
        "function normalizeRequestedScopes(",
        0x789a_dc59_d329_189d,
    ),
    (
        OAUTH,
        "function normalizeRequestedScopes(",
        "function readObject(",
        0x860b_dc12_b51b_176c,
    ),
    (
        OAUTH,
        "function readString(",
        "function pkceS256(",
        0x66c0_1377_3b73_5050,
    ),
    (
        OAUTH,
        "function requestOrigin(",
        "\n}\n",
        0x36ce_c8e4_bffb_5655,
    ),
    (
        GRANTS,
        "    rotateRefreshToken: (params)",
        "\n      }),\n",
        0x600c_2a71_0346_3236,
    ),
    (
        EPOCHS,
        "  async function enrollDelegation(",
        "  return {",
        0xf57b_6a53_3b69_0c6b,
    ),
    (
        EPOCHS,
        "          if (key.startsWith(\"delegation/\")) {",
        "\n          }\n",
        0x2194_0592_5ccf_ae62,
    ),
    (
        COUNTS,
        "export function attemptCountKey(",
        "export async function uncountAttempts(",
        0x8a74_ffc3_fda2_c55e,
    ),
    (
        RATES,
        "function configured(",
        "async function uncount(",
        0xad55_6e31_9d86_4827,
    ),
    (
        RATES,
        "export function createAuthRateLimit(",
        "\n}\n",
        0x4908_83fa_9b10_21ae,
    ),
    (
        STORE,
        "export async function isEndedByFirstProof(",
        "\n}\n",
        0xc5e5_d178_c6c2_5466,
    ),
    (
        ADAPTERS,
        "    issueOpaqueToken: (prefix) =>",
        "\n    verifySecret",
        0x7b57_4893_e392_a5d9,
    ),
    (
        ACTORS,
        "export function resolveRecentAuthenticationStatus(",
        "\n}\n",
        0x2bd0_be97_19b4_167a,
    ),
    (
        ACTORS,
        "export const AGENT_OAUTH_OPERATOR_SCOPE_FAMILY",
        "} as const",
        0x7934_39c7_2372_ce24,
    ),
    (
        ACTORS,
        "export function isAgentOAuthOperatorScope(",
        "\n}\n",
        0x267b_0d80_43aa_93e0,
    ),
    (
        CONFIG,
        "    ucpAccessTokenTtlMs:",
        "\n  };\n",
        0x1215_a8a9_1d10_6a8a,
    ),
    (
        SCHEMA,
        "export function getBoundedDurationEnv(",
        "\n}\n",
        0xe77e_2cd0_ce0f_2883,
    ),
    (
        OAUTH,
        "  app.post(\"/revoke\", async",
        "\n  });\n",
        0x7713_2665_0815_c3a8,
    ),
    (
        OAUTH,
        "  app.post(\"/authorizations/:id/revoke\", async",
        "\n  });\n",
        0xf54a_c9fe_f004_bb0c,
    ),
    (
        OAUTH,
        "function legacyRevocationAttempt(",
        "function sessionRevocationBinding(",
        0x3f18_8779_d445_7ccd,
    ),
    (
        OAUTH,
        "async function revokeActivatedGrant(",
        "\n}\n",
        0x4c71_c489_c3e0_e2e5,
    ),
    (
        OAUTH,
        "function createAgentGrantRevocationContext(",
        "\n}\n",
        0x8bbb_423b_ac96_12a7,
    ),
    (
        REVOCATION,
        "    admit: (binding, context) =>",
        "    read: (binding) =>",
        0x484c_1508_6b8b_182f,
    ),
    (
        REVOCATION,
        "export function adoptedRevocationReason(",
        "\n}\n",
        0xf35d_3694_e2b6_0f97,
    ),
    (
        REVOCATION,
        "function adoptionContext(",
        "\n}\n",
        0x0d6a_d5d7_3769_4452,
    ),
    (
        RELEASE,
        "    requireActivated: async",
        "    activationProof:",
        0x2316_103e_fb32_c59f,
    ),
    (
        RELEASE,
        "    withMode: async",
        "    activate:",
        0x70b6_154d_6adc_f044,
    ),
    (
        STEPS,
        "export async function resumeAgentGrantRevocation(",
        "\n}\n",
        0x0266_9e41_e972_25f7,
    ),
    (
        GRANTS,
        "    resolveRevocationToken: async",
        "\n    },\n",
        0xf876_b341_29a5_7b2a,
    ),
];

/// From the one place where a source says `from` to where it next says `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = rest.find(to).unwrap_or_else(|| panic!("no end of {from}"));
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
    let changed: Vec<String> = PINS
        .into_iter()
        .map(|(source, from, to, pin)| (from, hash(&part(source, from, to)), pin))
        .filter(|(_, found, pin)| found != pin)
        .map(|(from, found, _)| format!("{found:#018x} {from}"))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn each_route_is_here() {
    let oauth = OAUTH.replace('\r', "");
    let theirs: Vec<String> = oauth
        .split("\n  app.")
        .skip(1)
        .filter_map(|route| {
            let (method, rest) = route.split_once("(\"")?;
            let (path, _) = rest.split_once('"')?;
            let path = path
                .split('/')
                .map(|part| match part.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => part.to_owned(),
                })
                .collect::<Vec<_>>()
                .join("/");
            Some(format!("{method} {path}"))
        })
        // The document at `/.well-known` is another mount's.
        .filter(|route| route != "get /oauth-authorization-server" && !route.starts_with("use "))
        .collect();
    let ours = CONTEXT.mount.rules.iter().map(|rule| {
        let path = rule.path.strip_prefix("/ucp/oauth").unwrap();
        format!("{} {path}", rule.method.as_str().to_lowercase())
    });
    let mut known: Vec<String> = ours.collect();
    let mut theirs = theirs;
    known.sort();
    theirs.sort();
    assert_eq!(known, theirs);
}

/// Those that are not the TypeScript's, because they ask for several or for fewer columns, are held to
/// it by the pins and by the parity spec.
#[test]
fn the_statements_are_the_same() {
    let one_line = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    for (ours, theirs) in [
        (activity::PAGE, AUDIT),
        (activity::TOTAL, AUDIT),
        (webhooks::CLIENT, OAUTH),
        (crate::HOLD, REVOCATION),
        (revocation::LOCK, REVOCATION),
        (release::TURN, RELEASE),
        (release::UNFINISHED, REVOCATION),
        (release::OLDEST, REVOCATION),
        (ending::ADD_WORK, REVOCATION),
        (ending::ATTEMPTS, REVOCATION),
        (clients::REGISTERED, OAUTH),
        (consents::HELD, OAUTH),
        (consents::USE, OAUTH),
        (consents::MEMBERSHIPS, OAUTH),
        (consents::KEEP_CODE, OAUTH),
        (codes::USE, OAUTH),
        (oauth::ENDED, STORE),
        (tokens::FOUND, GRANTS),
        (limits::DELETE_ENDED, COUNTS),
    ] {
        // Node's driver leaves it to the database what a time is.
        let ours = one_line(ours).replace("proven_at >= $2::timestamptz", "proven_at >= $2");
        assert!(one_line(theirs).contains(&ours), "{ours}");
    }
}

#[test]
fn the_scopes_are_all_there_are() {
    let mut theirs: Vec<&str> = ACTORS
        .lines()
        .filter_map(|line| line.trim().strip_prefix("scope: \"")?.strip_suffix("\","))
        .collect();
    theirs.sort_unstable();
    assert_eq!(theirs, grants::SCOPES);
    let held = json!(["support:write", "none", 5, "account:read", "support:write"]);
    assert_eq!(grants::scopes(&held), ["account:read", "support:write"]);
    assert!(grants::scopes(&json!("account:read")).is_empty());
}

/// Every text the TypeScript has for a reason is one here, but for those it takes from elsewhere.
#[test]
fn the_reasons_are_all_there_are() {
    let table = part(REASONS, "const deniedReasons:", "/**\n * Reads");
    let texts = table
        .split("[\"")
        .skip(1)
        .filter_map(|rest| rest.split_once('"'));
    let theirs: Vec<&str> = texts.map(|(text, _)| text).collect();
    let ours: Vec<&str> = activity::DENIED
        .iter()
        .chain(&activity::DENIED_FOR)
        .map(|(text, _)| *text)
        .collect();
    assert_eq!(theirs.len(), 18);
    for text in theirs {
        assert!(ours.contains(&text), "{text}");
    }
    for (source, named) in [
        (LIMITER, "MCP_PRINCIPAL_BUSY_REASON ="),
        (LIMITER, "MCP_TOOL_CALLS_BUSY_REASON ="),
        (REPEATS, "IDEMPOTENCY_OUTCOME_UNKNOWN ="),
        (REPEATS, "IDEMPOTENCY_KEY_TOO_OLD ="),
    ] {
        let text = part(source, &format!("export const {named}"), "\";");
        let (_, text) = text.split_once('"').unwrap();
        assert!(ours.contains(&text), "{text}");
    }
}

#[test]
fn what_stopped_a_delivery_is_named_alike() {
    for told in [
        "AGENT_WEBHOOK_DESTINATION_REFUSED = \"callback_destination_refused\"",
        "AGENT_WEBHOOK_TRANSPORT_UNAVAILABLE = \"delivery_transport_unavailable\"",
        "AGENT_WEBHOOK_OUTCOME_UNKNOWN = \"delivery_outcome_unknown\"",
    ] {
        assert!(DISPATCHER.contains(told), "{told}");
    }
}

#[test]
fn a_number_is_read_as_far_as_it_goes() {
    for (text, number) in [
        ("50", Some(50.0)),
        (" +4x", Some(4.0)),
        ("-3", Some(-3.0)),
        ("7.9", Some(7.0)),
        ("0x10", Some(0.0)),
        ("1e2", Some(1.0)),
        ("", None),
        ("x", None),
        ("- 3", None),
    ] {
        assert_eq!(leading_number(text), number, "{text}");
    }
}

fn fields(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

#[test]
fn a_cap_is_a_whole_number_of_cents() {
    let read = |cap: &str| {
        let sent = format!(r#"{{"daily_cap_cents":{cap},"allowed_rails":["stored-pm"]}}"#);
        let sent: Map<String, Value> = serde_json::from_str(&sent).unwrap();
        let [_, daily, _] = grants::Mandate::read(Some(&sent))?.caps;
        Ok::<_, &str>(daily)
    };
    for (sent, kept) in [
        ("null", None),
        ("0", Some("0")),
        ("-0", Some("0")),
        ("2.0", Some("2")),
    ] {
        assert_eq!(read(sent).unwrap().as_deref(), kept, "{sent}");
    }
    for refused in ["-1", "0.5", "\"1\"", "true", "[]"] {
        assert!(read(refused).is_err(), "{refused}");
    }
}

#[test]
fn a_secret_is_known_by_its_last_four_letters() {
    assert_eq!(webhooks::preview("whsec_abcdefgh"), "whsec_\u{2026}efgh");
    assert_eq!(webhooks::preview(" abcdefgh "), "whsec_\u{2026}");
    assert_eq!(webhooks::preview("abcdefghi"), "whsec_\u{2026}fghi");
}

#[test]
fn the_newest_result_at_the_saved_address_counts() {
    let sent = |at: &str, to: &str, status: &str, error: Option<&str>, answer: Option<i32>| {
        fields(json!({
            "updated_at": at,
            "callback_url": to,
            "status": status,
            "last_error": error,
            "last_response_status": answer,
        }))
    };
    let failed = sent(
        "2026-12-02T00:00:00.000Z",
        "a",
        "failed",
        Some("x"),
        Some(302),
    );
    let arrived = sent("2026-12-03T00:00:00.000Z", "a", "sent", None, Some(200));
    let elsewhere = sent(
        "2026-12-04T00:00:00.000Z",
        "b",
        "failed",
        Some("x"),
        Some(500),
    );
    let under_way = sent(
        "2026-12-05T00:00:00.000Z",
        "a",
        "sending",
        Some("x"),
        Some(500),
    );
    let redirected = json!({
        "reason": "redirected",
        "response_status": 302,
        "at": "2026-12-02T00:00:00.000Z",
    });
    let all = [failed.clone(), elsewhere, under_way];
    assert_eq!(webhooks::problem(&all, "a", None), Some(redirected));
    let after = Some("2026-12-02T00:00:00.001Z");
    assert_eq!(webhooks::problem(&all, "a", after), None);
    assert_eq!(webhooks::problem(&[failed, arrived], "a", None), None);
}
