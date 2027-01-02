//! The TypeScript this crate follows. When one of these parts changes, carry the change over, or see that nothing
//! here depends on it, and then take the hash the failure names.

const API_MOUNTS: &str = include_str!("../../api-mounts.ts");
const JOB_EVENTS: &str = include_str!("../../../platform-runtime/durable-job-events.ts");
const HTTP: &str = include_str!("../../../platform-runtime/http.ts");
const AGENT_ANSWERS: &str = include_str!("../../../platform-runtime/agent-answers.ts");
const HANDLED: &str = include_str!("../../handled-event-waits.ts");
const EVENT_STORE: &str = include_str!("../../../event-core-postgres/event-store.ts");
const SUBSCRIPTIONS: &str = include_str!("../../subscription-store.ts");
const RESPONSES: &str = include_str!("../../../../contracts/http/responses.ts");
const AUTH_CONTEXT: &str = include_str!("../../../../contracts/auth-context/index.ts");
const RATE_LIMIT: &str = include_str!("../../../../contracts/http/rate-limit.ts");
const RATE_LIMIT_POLICY: &str = include_str!(
    "../../../../bounded-contexts/platform-operations/features/rate-limit-policy/domain/rate-limit-policy.ts"
);
const PRODUCTS: &str = include_str!("../../../../contracts/product-selection/index.ts");
const INSTANT: &str = include_str!("../../../../contracts/primitives/iso-utc-timestamp.ts");
const POLICY_CACHE: &str = include_str!("../../../platform-policy/cache.ts");
const POLICY_QUERIES: &str = include_str!("../../../platform-policy/queries.ts");
const POLICY_RESOLVER: &str = include_str!("../../../platform-policy/resolver.ts");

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
    let pins = [
        (
            part(
                AGENT_ANSWERS,
                "const secretField =",
                "\n/**\n * Applies `stringifyAgentAnswer`",
            ),
            0xe7d9_3fb2_1760_bc94,
        ),
        (
            part(HTTP, "function firstForwardedValue(", "\n}\n"),
            0x413f_0458_7dc3_d2a0,
        ),
        (
            part(HTTP, "function isLocalHost(", "\n}\n"),
            0x2371_a646_6c4e_8166,
        ),
        (
            part(HTTP, "export function trustForwardedHeaders(", "\n}\n"),
            0x741f_ba9b_a638_2da4,
        ),
        (
            part(HTTP, "export function resolvePublicRequestOrigin(", "\n}\n"),
            0xcf4e_f1c5_b53f_e89b,
        ),
        (
            part(HTTP, "function forwardedValues(", "\n}\n"),
            0xe5d0_3d3f_7017_aec0,
        ),
        (
            part(HTTP, "function trustedForwardedClientAddress(", "\n}\n"),
            0x5c45_9c42_1ff1_1516,
        ),
        (
            part(HTTP, "function isPrivateNetworkAddress(", "\n}\n"),
            0xbfbb_07b3_afbd_48d5,
        ),
        (
            part(HTTP, "export function resolveClientAddress(", "\n}\n"),
            0x85e2_15dc_1b39_df04,
        ),
        (
            part(
                JOB_EVENTS,
                "const DEFAULT_POLL_INTERVAL_MS =",
                "\nlet defaultStreamLimiter",
            ),
            0x3e8a_03b9_9fe8_4e9b,
        ),
        (
            part(
                JOB_EVENTS,
                "export async function createDurableJobEventStream<T>(",
                "\n}\n",
            ),
            0xf4c2_9376_e0fe_7691,
        ),
        (
            part(
                JOB_EVENTS,
                "export function readDurableJobEventCursor(",
                "\nfunction durableJobStreamLimitKey(",
            ),
            0x3f7a_f2a7_55b8_0aa2,
        ),
        // `origin`
        (
            part(HTTP, "function resolvePublicRequestOrigin(", "\n}\n"),
            0xf388_ec95_2d09_370f,
        ),
        (
            part(HTTP, "function isLocalHost(", "\n}\n"),
            0x2371_a646_6c4e_8166,
        ),
        (
            part(HTTP, "function firstForwardedValue(", "\n}\n"),
            0x413f_0458_7dc3_d2a0,
        ),
        (
            part(HTTP, "function trustForwardedHeaders(", "\n}\n"),
            0xfa4c_06fe_5f9c_7f28,
        ),
        // `Call::address`
        (
            part(
                RATE_LIMIT,
                "export function publicClientRequestKey(",
                "\n}\n",
            ),
            0x717d_c838_f922_b84c,
        ),
        // `Commits::told`
        (
            part(
                RESPONSES,
                "export function createPostWriteTokenPayloadFromSources(",
                "\n}\n",
            ),
            0x3eaa_14cb_ded6_0217,
        ),
        // Where a context asks another for its caller, from `nearest_address`.
        (
            part(HTTP, "export function createForwardedAuthHeaders(", "\n}\n"),
            0xf498_552c_58ae_7513,
        ),
        // `product_selection`
        (
            part(
                PRODUCTS,
                "export function getOrderedProductSelectionDimensions(",
                "\n/** Whether a dimension is in play",
            ),
            0xdcfc_36cf_1dd4_908c,
        ),
        (
            part(
                PRODUCTS,
                "export function productSelectionEntriesToRecord(",
                "\n/** Ready-to-render field description",
            ),
            0xb27a_680d_f285_f4cf,
        ),
        // `coerce::is_guest`
        (
            part(AUTH_CONTEXT, "export function isGuestOwnerId(", "\n}\n"),
            0xc6af_0608_2f59_2761,
        ),
        // `Acting::is_platform_admin`
        (
            part(
                AUTH_CONTEXT,
                "export function actsAsPlatformAdmin(",
                "\n}\n",
            ),
            0x8824_1289_cd6f_9ee2,
        ),
        (
            part(
                AUTH_CONTEXT,
                "export function resolveRecentAuthenticationStatus(",
                "\n}\n",
            ),
            0x2bd0_be97_19b4_167a,
        ),
        (
            part(
                API_MOUNTS,
                "export function attachWriteConsistencyMiddleware(",
                "\nasync function waitForNextFreshnessCheck(",
            ),
            0x900d_d542_425c_e776,
        ),
        (
            part(
                API_MOUNTS,
                "async function findPendingProjectionFreshness(",
                "\nfunction recordReadConsistencyAudit(",
            ),
            0x0f6d_1d57_8d5f_9f28,
        ),
        (
            part(API_MOUNTS, "function createRouteTuningMatcher(", "\n}\n"),
            0xe0db_71a2_f137_ebc5,
        ),
        (
            part(
                API_MOUNTS,
                "function resolveRouteTuningForRequest(",
                "\n}\n",
            ),
            0xfca7_d0b4_2c14_3f3e,
        ),
        (
            part(
                API_MOUNTS,
                "function compileMountRelativeRoutePattern(",
                "\n}\n",
            ),
            0xa83b_a307_6cdf_ade5,
        ),
        (
            part(HANDLED, "function isKnown(", "\n}\n"),
            0x5b99_49a4_4c02_29b6,
        ),
        (
            part(
                HANDLED,
                "export async function findHandledEventRequirements<",
                "\nasync function readHealthyCheckpoints<",
            ),
            0xe91e_496f_fb6a_8399,
        ),
        (
            part(HANDLED, "function selects(", "\n}\n"),
            0x9a92_0e63_28a8_cdd0,
        ),
        (
            part(EVENT_STORE, "function gapSafeHeadSql(", "\n}\n"),
            0xa678_1540_a6b0_4b59,
        ),
        (
            part(
                API_MOUNTS,
                "function resolveReadConsistencyDependency(",
                "\n}\n",
            ),
            0x1fee_5b1d_4611_4a90,
        ),
        (
            part(
                SUBSCRIPTIONS,
                "function parseSubscriptionCheckpointRecoveryState(",
                "\n}\n",
            ),
            0x752c_24ae_e600_a5ec,
        ),
        (
            part(
                SUBSCRIPTIONS,
                "function loadSubscriptionCheckpoint(",
                "\n}\n",
            ),
            0x9991_aad2_1a2b_cc0d,
        ),
        (
            part(
                SUBSCRIPTIONS,
                "async function readConsistencySourceEvents(",
                "\n/**\n * Whether a projection has applied one event",
            ),
            0x14ed_ad93_9004_2b00,
        ),
        (
            part(
                SUBSCRIPTIONS,
                "export async function readOutputApplicationStatus(",
                "\n}\n",
            ),
            0x4869_5945_a5b5_bf1e,
        ),
        (
            part(
                SUBSCRIPTIONS,
                "function loadProjectionErrorSummary(",
                "\n}\n",
            ),
            0x8a17_b3b3_269b_0c82,
        ),
        (
            part(
                SUBSCRIPTIONS,
                "function refreshSubscriptionStatus(",
                "\n}\n",
            ),
            0x5c10_6d23_e0c4_5b5d,
        ),
        (
            part(
                RESPONSES,
                "export const DEFAULT_FRESH_WRITE_MAX_AGE_MS",
                ";\n",
            ),
            0x9d93_0e84_9df3_8729,
        ),
        (
            part(RESPONSES, "const DEFAULT_FRESH_WRITE_CLOCK_SKEW_MS", ";\n"),
            0x65ac_5d20_ffcf_c560,
        ),
        (
            part(
                RESPONSES,
                "export const CHASE_SETS_COMMIT_RECEIPT_HEADER",
                "\n\n",
            ),
            0xdfa0_d1a2_6f20_f5f8,
        ),
        (
            part(
                RESPONSES,
                "function isSourceCommitPosition(",
                "\nexport function encodeFreshWriteReceipt(",
            ),
            0x656e_5a0a_3f85_cd87,
        ),
        (
            part(
                RESPONSES,
                "function validFreshWriteState(",
                "\nexport function decodeFreshWriteReceipt(",
            ),
            0x0c6c_f7db_79bb_3bb9,
        ),
        (
            part(
                RESPONSES,
                "const MAX_COMMIT_EVENT_IDS_LENGTH",
                "\nfunction freshWriteReceiptFromMetadataSources(",
            ),
            0x964a_d46f_5fea_82f2,
        ),
        (
            // `keptKey`: here every key is kept as its digest.
            part(RATE_LIMIT, "const MAX_KEPT_KEY_LENGTH =", "\n}\n"),
            0x8c9b_4929_f703_907d,
        ),
        (
            part(
                RATE_LIMIT,
                "function normalizedBucketKey(",
                "\nexport function createInMemoryRateLimiter(",
            ),
            0xd34a_c4dc_888f_c11f,
        ),
        (
            part(
                RATE_LIMIT,
                "function createPolicyBackedRateLimiter(",
                "\n}\n",
            ),
            0x80d9_088c_ce91_1f3a,
        ),
        // `Limit::configured`
        (
            part(
                RATE_LIMIT,
                "export function createConfiguredInMemoryRateLimiter(",
                "\nexport function recordRateLimitExceeded(",
            ),
            0xf1ac_a7a3_6c5a_63e2,
        ),
        (
            part(RATE_LIMIT, "function positiveNumberEnv(", "\n}\n"),
            0xdd03_6b82_196c_5bbb,
        ),
        (
            part(RATE_LIMIT, "function booleanEnv(", "\n}\n"),
            0xd85b_2bfc_206e_9841,
        ),
        (
            part(
                RATE_LIMIT_POLICY,
                "export const RATE_LIMIT_POLICY_DEFAULT_VALUE",
                "\nexport const rateLimitPolicy:",
            ),
            0x58c7_f4b1_fdbc_f9c1,
        ),
        (
            part(RATE_LIMIT_POLICY, "function applyRateLimitPolicy(", "\n}\n"),
            0xb0bd_7d61_fe38_e03e,
        ),
        (
            part(INSTANT, "const ISO_INSTANT_RE =", "\n/** A day"),
            0xd53d_cca9_9a29_6405,
        ),
        (
            part(INSTANT, "export function isCalendarDate(", "\n}\n"),
            0x8289_affa_5bb8_b3f1,
        ),
        (
            part(INSTANT, "export function isIsoInstant(", "\n}\n"),
            0x1936_ec3c_c8f7_8f1d,
        ),
        (
            part(POLICY_CACHE, "export const POLICY_CACHE_MAX_AGE_MS", ";\n"),
            0x9f05_5452_3c0d_15f0,
        ),
        (
            part(
                POLICY_QUERIES,
                "function listActivePolicyDocuments(",
                "\n}\n",
            ),
            0x666d_3f37_eee1_6d48,
        ),
        (
            part(POLICY_RESOLVER, "function createPolicyResolver(", "\n}\n"),
            0xd63d_861a_67b2_c6c9,
        ),
        (
            part(
                POLICY_RESOLVER,
                "export function pickEffectiveCandidate<",
                "\n}\n",
            ),
            0xd1a5_7d83_b724_5c94,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}
