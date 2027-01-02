//! The TypeScript this host follows. When one of these parts changes, carry the change over, or see that nothing
//! here depends on it, and then take the hash the failure names.

use crate::wakes::ACTIVE;

const APP: &str = include_str!("../../src/app.ts");
const REVOCATION: &str = include_str!("../../scripts/activate-agent-grant-revocation.mts");
const REVOCATION_FLOOR: &str = include_str!(
    "../../../../bounded-contexts/identity/features/agent-grants/api/revocation-floor.ts"
);
const CONFIG: &str = include_str!("../../src/config.ts");
const MAIN: &str = include_str!("../../src/main.ts");
const AGENT_ANSWERS: &str =
    include_str!("../../../../infrastructure/platform-runtime/agent-answers.ts");
const AUTH_CONTEXT: &str = include_str!("../../src/middleware/auth-context.ts");
const OBJECTS: &str = include_str!("../../../../infrastructure/object-storage/index.ts");
const OBSERVABILITY: &str = include_str!("../../../../infrastructure/observability/index.ts");
const PREVIEW: &str = include_str!("../../src/preview-postgres.ts");
const QUIESCE: &str =
    include_str!("../../../../infrastructure/helm/platform/scripts/bootstrap-quiesce.mjs");
const SESSION_CAPABILITY: &str =
    include_str!("../../scripts/report-session-generation-capability.mts");
const SESSION_GENERATION: &str = include_str!(
    "../../../../bounded-contexts/auth/features/sessions/domain/session-generation.ts"
);
const WAKES: &str =
    include_str!("../../../../infrastructure/platform-runtime/source-context-wake-registry.ts");

/// Each context with its entry in the wake registry.
macro_rules! entries {
    ($($context:literal)*) => {
        [$((
            $context,
            include_str!(concat!(
                "../../../../infrastructure/platform-runtime/source-context-wake-registry/",
                $context,
                ".ts"
            )),
        )),*]
    };
}

/// From the one place where a source says `from` to where it next says `to`.
pub fn part(source: &str, from: &str, to: &str) -> String {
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
        (PREVIEW.replace('\r', ""), 0xa082_da8b_8348_b01c),
        (
            part(QUIESCE, "export function parseQuiesceOptions(", "\n}\n"),
            0x49ef_8bf9_348a_464d,
        ),
        (
            part(
                QUIESCE,
                "export async function runQuiescedBootstrap(",
                "\n}\n",
            ),
            0x39b8_8312_da70_5096,
        ),
        (
            part(QUIESCE, "export function createKubernetesClient(", "\n}\n"),
            0x9938_9f5f_638b_b511,
        ),
        (
            part(QUIESCE, "export function spawnShellCommand(", "\n}\n"),
            0xdac5_df3c_aacb_28f7,
        ),
        // `agent_grant_revocation.rs`
        (
            part(REVOCATION, "function statusFailure(", "\n}\n"),
            0x3337_9652_27ed_fdfd,
        ),
        (
            part(REVOCATION, "export function activationDiagnostic(", "\n}\n"),
            0x10bb_60a2_7f8c_e94e,
        ),
        (
            part(REVOCATION, "async function main() {", "\n}\n"),
            0x2dba_065f_0627_9733,
        ),
        (
            part(
                REVOCATION_FLOOR,
                "export const AGENT_GRANT_REVOCATION_SUPPORT_VERSION",
                "\n",
            ),
            0x03f3_9269_513f_c7a3,
        ),
        // `session_capability.rs`
        (
            part(
                SESSION_GENERATION,
                "export const SESSION_GENERATION_CAPABILITY_VERSION",
                "\n",
            ),
            0x6355_a411_9b26_a5c2,
        ),
        (
            part(
                SESSION_GENERATION,
                "export function sessionGenerationCapabilityReport(",
                "\n}\n",
            ),
            0xf415_a396_374b_d11b,
        ),
        (
            part(
                SESSION_CAPABILITY,
                "export function readSessionGenerationCapability(",
                "\n}\n",
            ),
            0xad20_0c60_daf9_68dc,
        ),
        (
            part(CONFIG, "function loadPlatformAdminConfig(): ", "\n}\n"),
            0x468a_1ec2_11f3_dc91,
        ),
        (
            part(
                APP,
                "  app.onError(errorHandler);",
                "\n  const connectorChannels",
            ),
            0xc07d_b8b7_3f84_c56c,
        ),
        (
            part(
                APP,
                "  attachApiMountMiddleware(\n    app,\n    apiMounts\n      .filter((mount) => mount.requiresAuth",
                "\n  assertApiRouteTableHasNoCollisions(",
            ),
            0x79cc_a17c_a9c3_5ca7,
        ),
        (
            part(
                AGENT_ANSWERS,
                "export function createAgentAnswerMiddleware(",
                "\n}\n",
            ),
            0x6e5e_01db_5be2_11b8,
        ),
        // Where a listing's photos are served from: `Base::configured` of the public gallery.
        (
            part(CONFIG, "function loadListingPhotoStorageConfig(", "\n}\n"),
            0x6fe9_cc81_5193_1f62,
        ),
        (
            part(
                CONFIG,
                "  const listingPhotoStorage = loadListingPhotoStorageConfig(",
                "\n",
            ),
            0x4ad8_1c38_0e0b_8b29,
        ),
        (
            part(CONFIG, "  const providerRequired = ", "\n"),
            0x50ad_f898_773d_486a,
        ),
        (
            part(MAIN, "  const listingPhotoStorage = {", "\n  };\n"),
            0xf480_a7c5_0589_a061,
        ),
        // `local_files.rs`
        (
            part(MAIN, "  function mountLocalCatalogAssetRoute(", "\n  }\n"),
            0xc202_6f0c_0e42_3b2c,
        ),
        (
            part(MAIN, "  function mountLocalListingPhotoRoute(", "\n  }\n"),
            0xa519_6a09_d2d6_e914,
        ),
        (
            part(OBJECTS, "function contentTypeFromKey(", "\n}\n"),
            0x4ac5_a88c_c88d_9ff2,
        ),
        (
            part(OBJECTS, "export function normalizeObjectKey(", "\n}\n"),
            0x1434_1206_73c7_36cf,
        ),
        (
            part(AUTH_CONTEXT, "function isAnonymousAllowed(", "\n}\n"),
            0xe11e_3527_2d66_bab1,
        ),
        (
            part(
                AUTH_CONTEXT,
                "function createPlatformActorMiddleware(",
                "\n}\n",
            ),
            0xc0cf_53e3_1c04_7c9b,
        ),
        (
            part(
                WAKES,
                "export const PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED_ENV",
                "\n\n",
            ),
            0x29f8_72f5_4a30_758b,
        ),
        // The metrics of freshness.rs and of the event store in observe.rs.
        (
            part(
                OBSERVABILITY,
                "export function projectionFreshnessAuditMetricRecords(",
                "\nexport function projectionInlineApplyOutcomeMetricRecord(",
            ),
            0xcfcf_1332_0019_033b,
        ),
        (
            part(
                OBSERVABILITY,
                "export function recordPlatformPolicyStaleServed(",
                "\n}\n",
            ),
            0x13ff_cd95_ded9_8e64,
        ),
        (
            part(
                OBSERVABILITY,
                "const projectionFreshnessEvaluationCounter =",
                "\nconst projectionFreshnessWakeRequestCounter =",
            ),
            0x96e5_3de7_d4c1_3ab4,
        ),
        (
            part(
                OBSERVABILITY,
                "async function observeOperation<T>(",
                "\n}\n",
            ),
            0x62ee_7444_0443_1134,
        ),
        (
            part(
                WAKES,
                "export function isEventStoreWakeNotificationEmissionEnabled(",
                "\n}\n",
            ),
            0xe8be_e216_2107_f10a,
        ),
        (
            part(
                WAKES,
                "export function isProjectionWakeSourceContextEnabled(",
                "\n}\n",
            ),
            0x87e0_e82b_3994_3952,
        ),
        (
            part(
                WAKES,
                "export function createEventStoreWakeNotificationConfigForSourceContext(",
                "\n}\n",
            ),
            0x1b1c_8a43_71b3_34af,
        ),
    ];
    unchanged(&pins);
}

/// Fails with the hashes that are no longer those given.
pub fn unchanged(pins: &[(String, u64)]) {
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn the_contexts_the_registry_turns_on_are_the_ones_announced() {
    let entries = entries!(
        "auth" "authenticity" "catalog" "channels" "checkout" "collections" "commercial-terms"
        "customer-feedback" "discovery" "fulfillment" "identity" "inventory" "marketplace"
        "notifications" "ordering" "payments" "platform-operations" "pricing" "public-presence"
        "settlement"
    );
    let listed = WAKES
        .matches("from \"./source-context-wake-registry/")
        .count();
    assert_eq!(entries.len(), listed, "a context came or went");
    let on: Vec<&str> = entries
        .iter()
        .filter(|(context, entry)| {
            assert!(entry.contains(&format!("sourceContextName: \"{context}\"")));
            entry.contains("eventStoreWakeNotifications: true")
        })
        .map(|(context, _)| *context)
        .collect();
    assert_eq!(on, ACTIVE);
}
