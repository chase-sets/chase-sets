//! The TypeScript the realtime stream follows; `crate::incumbent_tests` says what to do when it changes.
//! Each path is written out, because CI reads from it which changes run these tests.

use crate::incumbent_tests::{part, unchanged};

const APP: &str = include_str!("../../../src/app.ts");
const COMPOSITION: &str = include_str!("../../../src/realtime-composition.ts");

const ROUTES: &str = include_str!("../../../../../infrastructure/platform-runtime/realtime.ts");
const CURSOR: &str =
    include_str!("../../../../../infrastructure/platform-runtime/realtime-cursor.ts");
const POLICY: &str =
    include_str!("../../../../../infrastructure/platform-runtime/realtime-topic-policy.ts");
const OUTBOX: &str =
    include_str!("../../../../../infrastructure/platform-runtime/realtime-outbox-store.ts");
const HTTP: &str = include_str!("../../../../../infrastructure/platform-runtime/http.ts");

const CATALOG: &str =
    include_str!("../../../../../bounded-contexts/catalog/support/realtime-support/topics.ts");
const DISCOVERY: &str =
    include_str!("../../../../../bounded-contexts/discovery/support/realtime-support/topics.ts");
const MARKETPLACE: &str =
    include_str!("../../../../../bounded-contexts/marketplace/support/realtime-support/topics.ts");
const PRICING: &str = include_str!(
    "../../../../../bounded-contexts/pricing/features/market-rollups/read-model/realtime-topics.ts"
);
const ATTENTION: &str = include_str!(
    "../../../../../bounded-contexts/platform-operations/features/operations-attention-queue/api/realtime-topics.ts"
);

const END: &str = "\n}\n";
const LIST_END: &str = "\n} ";

#[test]
fn the_typescript_is_the_one_this_follows() {
    unchanged(&[
        // How it is mounted.
        (
            part(APP, "      \"/api/realtime\",", "\n    );"),
            0xb59b_747e_5fcc_bd1b,
        ),
        (
            part(COMPOSITION, "const owners = new Map", "\n);\n"),
            0xaad0_12b8_1d87_cdb0,
        ),
        (
            part(COMPOSITION, "export function bindRealtimeRouteStores(", END),
            0x3cd8_2b15_7588_cd9b,
        ),
        // The stream.
        (
            part(ROUTES, "const DEFAULT_BATCH_SIZE = ", "\n\n"),
            0xd082_8b6c_acb3_ebf7,
        ),
        (
            part(ROUTES, "export function resolveRealtimeRouteConfig(", END),
            0x57cc_d9f7_d752_350c,
        ),
        (
            part(ROUTES, "export function createRealtimeRoutes(", END),
            0x05ca_eb5e_5178_403c,
        ),
        (
            part(ROUTES, "async function writeRealtimeHeartbeat(", END),
            0x0dcd_6176_c771_bcf7,
        ),
        (
            part(ROUTES, "function readRealtimeTopicQueryValues(", END),
            0xbc75_c2f6_9e74_8eda,
        ),
        (
            part(ROUTES, "function areTopicsAllowedForEndpointMode(", END),
            0x83d3_ee69_71d4_ad98,
        ),
        (
            part(ROUTES, "function cursorBeforePatches(", END),
            0x4dc1_0ff9_897a_4e1f,
        ),
        (
            part(ROUTES, "async function writeRealtimeSyncRequired(", END),
            0xf09e_7622_8f40_e1e8,
        ),
        (
            part(ROUTES, "function resolveRealtimeConnectionKey(", END),
            0x9a1b_d91d_44d2_3595,
        ),
        // Where it goes on, and what it may tell.
        (CURSOR.replace('\r', ""), 0xceca_8265_a715_e013),
        (
            part(POLICY, "export const DEFAULT_MAX_TOPICS_PER_STREAM", "\n\n"),
            0x25e1_4f4d_0e88_51fd,
        ),
        (
            part(POLICY, "const MAX_TOPIC_LENGTH", "\n\n"),
            0x547b_c5f6_e44e_598f,
        ),
        (
            part(POLICY, "export function normalizeRealtimeTopics(", END),
            0xc435_bdb7_8709_7b95,
        ),
        (
            part(
                POLICY,
                "export function inspectRealtimeTopicNormalization(",
                END,
            ),
            0x8cd6_d91b_24ac_cf9e,
        ),
        (
            part(POLICY, "export function authorizeRealtimeTopics(", END),
            0x48db_bdf1_3770_3ac2,
        ),
        (
            part(POLICY, "export function assertValidRealtimeTopics(", END),
            0x0489_359c_0d4a_7629,
        ),
        (
            part(POLICY, "function resolveRealtimeTopicPolicy(", END),
            0xa617_c997_01f4_e14f,
        ),
        // What was stored. The clean-up is the worker's job.
        (
            part(OUTBOX, "export async function readRealtimePatches(", END),
            0x774c_0aa8_1ce5_3466,
        ),
        (
            part(
                OUTBOX,
                "export function compactRealtimeReplayMessages<",
                END,
            ),
            0x7fd3_8c2e_3eb8_405f,
        ),
        (
            part(
                OUTBOX,
                "export async function readRealtimeContextHeads(",
                END,
            ),
            0xa44a_f200_6a42_6071,
        ),
        (
            part(
                OUTBOX,
                "export function selectRealtimeStoresForTopics(",
                END,
            ),
            0xa388_523d_6b13_922a,
        ),
        (
            part(
                OUTBOX,
                "export async function readRealtimeContextHead(",
                END,
            ),
            0x598a_cdcf_5b82_1c4f,
        ),
        (
            part(OUTBOX, "async function isCursorExpired(", END),
            0x4537_dc0d_317f_e459,
        ),
        (
            part(OUTBOX, "async function readContextHead(", END),
            0x8bbe_eadb_9d70_7f75,
        ),
        (
            part(OUTBOX, "async function readTopicHeads(", END),
            0x8964_39f8_5724_efe8,
        ),
        (
            part(OUTBOX, "function parseRealtimeProjectionPatchJson(", END),
            0x2670_1a5e_3051_7318,
        ),
        // Whom a stream without a session is counted for.
        (
            part(HTTP, "function firstForwardedValue(", END),
            0x413f_0458_7dc3_d2a0,
        ),
        (
            part(HTTP, "function forwardedValues(", END),
            0xe5d0_3d3f_7017_aec0,
        ),
        (
            part(HTTP, "function trustedForwardedClientAddress(", END),
            0x5c45_9c42_1ff1_1516,
        ),
        (
            part(HTTP, "function isPrivateNetworkAddress(", END),
            0xbfbb_07b3_afbd_48d5,
        ),
        (
            part(HTTP, "export function trustForwardedHeaders(", END),
            0x741f_ba9b_a638_2da4,
        ),
        (
            part(HTTP, "export function resolveClientAddress(", END),
            0x85e2_15dc_1b39_df04,
        ),
        // What is told of them all.
        (
            part(
                ROUTES,
                "export async function createRealtimeStatusSnapshot(",
                END,
            ),
            0x012a_053c_10b4_409b,
        ),
        (
            part(APP, "    app.get(\"/internal/realtime/status\"", "\n    );"),
            0xdd9d_3f6f_c6f5_6c14,
        ),
        // The topics of each context.
        (
            part(CATALOG, "export const catalogAdminRealtimeSurfaces", "\n\n"),
            0x0250_ea16_0637_206a,
        ),
        (
            part(CATALOG, "export const catalogRealtimeManifest", LIST_END),
            0xe6f3_3399_dd6b_a019,
        ),
        (
            part(
                CATALOG,
                "export const catalogRealtimeTopicPolicyManifest",
                LIST_END,
            ),
            0x3d38_f246_2285_0b99,
        ),
        (
            part(DISCOVERY, "export const discoveryRealtimeTopics ", LIST_END),
            0xc44e_f3eb_4703_90b8,
        ),
        (
            part(
                DISCOVERY,
                "export const discoveryRealtimeManifest",
                LIST_END,
            ),
            0x98e4_c625_92ca_7512,
        ),
        (
            part(DISCOVERY, "const TOPIC_ID_PATTERN = ", "\n} satisfies"),
            0xa012_f5ce_a40a_1735,
        ),
        (
            part(
                MARKETPLACE,
                "export const marketplaceRealtimeManifest",
                LIST_END,
            ),
            0x774d_e19d_bc77_b520,
        ),
        (
            part(MARKETPLACE, "const TOPIC_ID_PATTERN = ", "\n} satisfies"),
            0x3474_5e99_0b00_fec2,
        ),
        (
            part(PRICING, "export const pricingRealtimeManifest", LIST_END),
            0x0237_93de_dabc_817b,
        ),
        (
            part(
                ATTENTION,
                "export const OPERATIONS_ATTENTION_REALTIME_TOPIC ",
                "\n",
            ),
            0x1a92_a0d6_500c_b54b,
        ),
        (
            part(
                ATTENTION,
                "export const OPERATIONS_ATTENTION_REALTIME_PERMISSION ",
                "\n",
            ),
            0xec50_c7b6_c297_f24a,
        ),
        (
            part(
                ATTENTION,
                "export const platformOperationsRealtimeManifest",
                LIST_END,
            ),
            0xbcdf_5fa1_f228_6b63,
        ),
        (
            part(
                ATTENTION,
                "export const platformOperationsRealtimeTopicPolicyManifest",
                LIST_END,
            ),
            0xd440_524b_3a66_2d61,
        ),
    ]);
}

/// The pins above hold the rest of these lists.
#[test]
fn the_topics_of_each_context_are_its_own() {
    for (keeper, source) in
        super::topics::KEEPERS
            .iter()
            .zip([CATALOG, DISCOVERY, MARKETPLACE, ATTENTION, PRICING])
    {
        for topic in keeper.exact.iter().chain(keeper.prefixes) {
            assert!(source.contains(&format!("\"{topic}\"")), "{topic}");
        }
    }
}

#[test]
fn no_other_context_keeps_patches() {
    let contexts = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../bounded-contexts");
    let mut owners: Vec<String> = std::fs::read_dir(contexts)
        .unwrap()
        .map(|entry| entry.unwrap())
        .filter(|entry| {
            std::fs::read_to_string(entry.path().join("index.ts"))
                .is_ok_and(|module| module.contains("\n  realtime: {"))
        })
        .map(|entry| entry.file_name().into_string().unwrap())
        .collect();
    owners.sort();
    assert_eq!(
        owners,
        super::topics::KEEPERS.each_ref().map(|keeper| keeper.name)
    );
}
