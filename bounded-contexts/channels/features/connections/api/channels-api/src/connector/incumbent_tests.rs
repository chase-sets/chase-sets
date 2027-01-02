//! The TypeScript this module follows. When one of these parts changes, carry the change over, or see that nothing
//! here depends on it, and then take the hash the failure names.

use super::{
    AUDIT, AUTH, CONTEXT, basis, claims, evidence, grants, history, ingest, pairings, policy, runs,
    skus,
};
use crate::{
    history::upload,
    incumbent_tests::{hash, part},
    sale_changes,
};
use chase_sets_api_mounts::Access;

const API_ROUTES: &str = include_str!("../../../../../connector-feed/api/routes.ts");
const FEED: &str = include_str!("../../../../../connector-feed/api/runtime.ts");
const CONTRACTS: &str = include_str!("../../../../../connector-feed/domain/contracts.ts");
const AUDITS: &str = include_str!("../../../../../connector-feed/read-model/audit.ts");
const LIVENESS: &str = include_str!("../../../../../connector-feed/read-model/liveness.ts");
const HOLDS: &str = include_str!("../../../../../outbound-sync/api/staged-holds.ts");
const IDENTITY: &str = include_str!("../../../../../connector-client/domain/identity.ts");
const PACE_ROUTES: &str =
    include_str!("../../../../../connector-feed/api/staged-import-dispatch-policy-routes.ts");
const PACER: &str =
    include_str!("../../../../../connector-feed/api/staged-import-dispatch-policy.ts");
const PACES: &str =
    include_str!("../../../../../connector-feed/domain/staged-import-dispatch-policy.ts");
const BASES: &str = include_str!("../../../../../connector-feed/api/staged-live-basis.ts");
const BASIS: &str = include_str!("../../../../../connector-feed/domain/staged-live-basis.ts");
const UPLOADS: &str = include_str!("../../../../../tcgplayer-csv/read-model/queries.ts");
const SELLERS: &str = include_str!("../../../../../tcgplayer-orders/read-model/seller-binding.ts");
const CLAIM_ROUTES: &str = include_str!("../../../../../connector-feed/api/transport-routes.ts");
const CLAIMS: &str = include_str!("../../../../../connector-feed/api/transport.ts");
const CLAIMED: &str = include_str!("../../../../../connector-feed/domain/transport.ts");
const INBOUND: &str = include_str!("../../../../../connector-feed/read-model/inbound.ts");
const INBOX: &str =
    include_str!("../../../../../../../../infrastructure/provider-webhook-inbox/index.ts");
const DERIVED: &str = include_str!("../../../../../tcgplayer-csv/domain/derived-snapshot.ts");
const WINDOWS: &str = include_str!("../../../../../connector-feed/read-model/dispatch-window.ts");
const SERVED: &str = include_str!("../../../../../connector-feed/domain/served-policy-identity.ts");
const SERVING: &str = include_str!("../../../../../connector-feed/domain/policy.ts");
const SKUS: &str = include_str!("../../../../../connector-feed/domain/sku-reads.ts");
const ASKED: &str = include_str!("../../../../../connector-feed/read-model/sku-read-claims.ts");
const HISTORY: &str = include_str!("../../../../../tcgplayer-orders/domain/history.ts");
const HISTORIES: &str = include_str!("../../../../../tcgplayer-orders/read-model/history.ts");
const ABSORPTIONS: &str = include_str!("../../../../../tcgplayer-orders/read-model/absorption.ts");
const ABSORPTION: &str = include_str!("../../../../../tcgplayer-orders/domain/absorption.ts");
const HANDOVER: &str = include_str!("../../../../../tcgplayer-orders/read-model/handover.ts");
const PACKED: &str =
    include_str!("../../../../../order-fulfillment-observations/domain/contracts.ts");
const ORDERS: &str = include_str!("../../../../../tcgplayer-orders/domain/contracts.ts");
const EVIDENCE: &str =
    include_str!("../../../../../connector-feed/domain/seller-market-evidence.ts");
const RECONCILES: &str =
    include_str!("../../../../../connector-feed/domain/seller-market-evidence-work.ts");
const PRICE_PACES: &str =
    include_str!("../../../../../connector-feed/domain/seller-market-evidence-pace.ts");
const PRICES: &str =
    include_str!("../../../../../connector-feed/read-model/seller-market-evidence.ts");
const OBSERVATIONS: &str =
    include_str!("../../../../../../../../contracts/tcgplayer-market-observations/index.ts");
const CANARIES: &str = include_str!("../../../../../outbound-sync/domain/ready-to-ship-canary.ts");
const CANONICAL: &str = include_str!("../../../../../outbound-sync/domain/validation.ts");
const SUBJECTS: &str =
    include_str!("../../../../../outbound-sync/domain/subject-outcome-validation.ts");
const EXPORTED: &str = include_str!("../../../../../outbound-sync/domain/live-export-codec.ts");
const SHIPPED: &str =
    include_str!("../../../../../outbound-sync/domain/tracking-writeback-codec.ts");
const OUTBOUND: &str = include_str!("../../../../../outbound-sync/domain/contracts.ts");
const PORT: &str = include_str!("../../../../../publication-port/domain/contracts.ts");
const RESULTS: &str = include_str!("../../../../../publication-port/domain/validation.ts");
const ENDINGS: &str = include_str!("../../../../../connector-feed/domain/run-settlement.ts");
const BINDING_CONTEXT: &str =
    include_str!("../../../../../connector-feed/read-model/pairing-context.ts");
const RAISES: &str = include_str!("../../../../../outbound-sync/api/held-raises.ts");
const UPLOADED: &str =
    include_str!("../../../../../tcgplayer-csv/domain/connector-readback-run.ts");
const RUN_CODEC: &str = include_str!("../../../../../tcgplayer-csv/domain/codec.ts");
const FILES: &str = include_str!("../../../../../tcgplayer-csv/domain/csv.ts");
const RUN_ENDS: &str = include_str!("../../../../../tcgplayer-csv/domain/lifecycle.ts");
const RUNS: &str = include_str!("../../../../../tcgplayer-csv/api/runtime.ts");
const INDEX: &str = include_str!("../../../../../../index.ts");
const GRANTS: &str =
    include_str!("../../../../../../../auth/support/ucp-support/connector-oauth.ts");
const AUTH_CONTEXT: &str = include_str!("../../../../../../../../contracts/auth-context/index.ts");
const APP: &str = include_str!("../../../../../../../../deployables/platform-api/src/app.ts");

#[test]
fn the_typescript_is_the_one_this_follows() {
    let whole = "\n}\n";
    let inner = "\n  }\n";
    let pins = [
        (
            API_ROUTES,
            "export function connectorAuditMiddleware(",
            whole,
            0x6b87_d1bd_d675_b250,
        ),
        (
            API_ROUTES,
            "function safeError(",
            whole,
            0x24de_b243_548b_f6a6,
        ),
        (
            API_ROUTES,
            "async function body(",
            whole,
            0xdba7_9aba_4306_0fd0,
        ),
        (
            API_ROUTES,
            "async function seller(",
            whole,
            0x7ff5_b805_8ae1_9b9c,
        ),
        (
            API_ROUTES,
            "export function createConnectorCredentialRoutes(",
            whole,
            0x46bc_5a85_ac48_caee,
        ),
        (
            API_ROUTES,
            "export function createSellerConnectorRoutes(",
            whole,
            0xde9f_c6af_3572_81b4,
        ),
        (
            AUDITS,
            "export async function recordConnectorAudit(",
            whole,
            0xf017_8504_4071_14c8,
        ),
        (
            CONTRACTS,
            "export function connectorGrantorActive(",
            whole,
            0x882e_aec3_f2ef_71e2,
        ),
        (
            CONTRACTS,
            "export const connectorAuditRoutes = [",
            "\n] as const;\n",
            0xda6c_d24d_b0ee_f59c,
        ),
        (
            CONTRACTS,
            "export const connectorAuditReasons = [",
            "\n] as const;\n",
            0xcbca_3f80_e882_6d2b,
        ),
        (
            FEED,
            "function takesConnector(",
            whole,
            0x5a93_7ee1_5a04_120c,
        ),
        (FEED, "function query(", inner, 0x1857_4f8c_ec72_975e),
        (
            FEED,
            "async function transact<T>(",
            inner,
            0x0593_c710_3cec_9632,
        ),
        (FEED, "async function latest(", inner, 0xadcb_8e00_9ebe_ebfb),
        (FEED, "async function close(", inner, 0x49ae_1bab_34ef_c4a6),
        (
            FEED,
            "async function publishPairing(",
            inner,
            0x24b6_3e7e_e0c8_b64f,
        ),
        (
            FEED,
            "async function sellerAllowed(",
            inner,
            0xe022_32e1_050d_15e6,
        ),
        (
            FEED,
            "async function readAuthorityLocked(",
            inner,
            0x61a8_33aa_f795_6205,
        ),
        (FEED, "async function detail(", inner, 0x984c_97c4_a136_9467),
        (
            FEED,
            "async function createPairingCode(",
            inner,
            0x9450_9257_e8f1_bfbd,
        ),
        (
            FEED,
            "async function authorizePairing(",
            inner,
            0x117d_ad45_e52a_c798,
        ),
        (FEED, "async function unpair(", inner, 0xa554_88c6_9554_a077),
        (
            FEED,
            "async function exchange(",
            inner,
            0xde61_b286_00ee_6365,
        ),
        (FEED, "async function admit(", inner, 0x7af1_6f3e_e0e1_bcc9),
        (FEED, "async function revoke(", inner, 0x4565_273f_c655_0299),
        (
            LIVENESS,
            "export async function changeConnectorLivenessPairing(",
            whole,
            0xef5d_d5f3_4a1b_022b,
        ),
        (
            HOLDS,
            "export async function retryAfterConnectorRecovery(",
            whole,
            0x7457_fd92_bae9_9c84,
        ),
        (
            GRANTS,
            "export function connectorRecord(",
            whole,
            0x43a4_2da8_5a8b_3ed7,
        ),
        (
            GRANTS,
            "export function connectorString(",
            whole,
            0x5d02_0647_d015_7cec,
        ),
        (GRANTS, "function pkce(", whole, 0x9d46_ef1d_520d_7939),
        (GRANTS, "function redirect(", whole, 0x54b1_aab0_3068_1974),
        (
            GRANTS,
            "async function revokeConnectorPairing(",
            whole,
            0x860f_6d19_bfc0_338b,
        ),
        (
            GRANTS,
            "function connectorExchange(",
            whole,
            0xd263_2745_590d_db2d,
        ),
        (
            GRANTS,
            "function createConnectorOAuthServiceForPort(",
            whole,
            0x0a28_229f_bdc9_99a3,
        ),
        (
            FEED,
            "async function verifyCredential(",
            inner,
            0xfd58_ec17_a9bc_bb97,
        ),
        (
            FEED,
            "async function withAuthority<T>(",
            inner,
            0xb0ce_2b65_47c2_3e00,
        ),
        (
            FEED,
            "async withGrantAuthority<T>(",
            "\n    },\n",
            0x96be_bae3_4a6b_0e3c,
        ),
        (
            PACE_ROUTES,
            "export function createStagedImportDispatchPolicyRoutes(",
            whole,
            0x6e3b_6b04_76c0_ec2a,
        ),
        (
            PACER,
            "export const stagedImportDispatchBases = [",
            "\n",
            0x6577_059f_16b4_79db,
        ),
        (
            PACER,
            "export function createStagedImportDispatchPolicyReader(",
            whole,
            0x0caf_92f3_2bbf_7356,
        ),
        (
            PACER,
            "export async function resolveStagedImportDispatchPolicy(",
            whole,
            0x70be_c2e2_3e39_5ff6,
        ),
        (
            PACES,
            "export function decodeStagedImportDispatchPolicy(",
            whole,
            0x27cf_67fb_6082_c48a,
        ),
        (
            PACES,
            "export function decodeStagedImportDispatchPolicyResponse(",
            whole,
            0xffb1_c223_4e8c_9f8f,
        ),
        (
            BASES,
            "export async function readStagedLiveBasis(",
            whole,
            0x5259_d063_3fe2_36b7,
        ),
        (
            BASIS,
            "export function stagedLeftoversOf(",
            whole,
            0xbb23_71f0_812c_64b7,
        ),
        (
            BASIS,
            "export function stagedLiveSnapshotFresh(",
            whole,
            0x769c_d555_eedf_0825,
        ),
        (
            BASIS,
            "export function resolveStagedLiveBasis(",
            whole,
            0xe694_52c7_d7e3_d137,
        ),
        (
            BASIS,
            "export function decodeStagedLiveBasis(",
            whole,
            0x83a7_bdbe_4cc4_aa0a,
        ),
        (
            UPLOADS,
            "export async function readStagedUploads(",
            whole,
            0x7b83_296e_2d9c_af07,
        ),
        (
            SELLERS,
            "export async function readTcgplayerSellerBinding(",
            whole,
            0x2b6f_aecb_b808_6a3e,
        ),
        (
            CLAIM_ROUTES,
            "export function createConnectorTransportRoutes(",
            whole,
            0x3867_15b4_426e_5a7e,
        ),
        (
            CLAIM_ROUTES,
            "async function readBody(",
            whole,
            0x5854_3a67_594b_39bf,
        ),
        (
            CLAIM_ROUTES,
            "function safeTransportFailure(",
            whole,
            0x98a5_3327_566d_5be6,
        ),
        (
            CLAIM_ROUTES,
            "function claimResponse(",
            "  // Serialize each",
            0xf871_2f2e_2e3f_b407,
        ),
        (
            CLAIMS,
            "  async function snapshot(",
            inner,
            0x713d_5afa_b9c0_9d2b,
        ),
        (
            CLAIMS,
            "    async claim(",
            "\n    },\n",
            0x2934_5afb_251e_fc53,
        ),
        (
            CLAIMED,
            "export function assertConnectorClaim(",
            whole,
            0x992c_3244_f8b6_a989,
        ),
        (
            WINDOWS,
            "export async function changeDispatchWindow(",
            whole,
            0xd7f0_620e_6b25_663f,
        ),
        (
            LIVENESS,
            "export async function recordConnectorHeartbeat(",
            whole,
            0x4ee8_c27a_06c5_1716,
        ),
        (
            SERVED,
            "export function decodeServedConnectorPolicy(",
            "",
            0x6774_1ba6_e5bd_45b9,
        ),
        (
            SERVING,
            "export const connectorPolicyDefaults",
            "\n});\n",
            0xd3f9_e328_b2e5_b9f5,
        ),
        (
            SERVING,
            "export function decodeConnectorPolicy(",
            whole,
            0x4882_ffaf_8c6b_c91c,
        ),
        (
            CANONICAL,
            "export function canonicalJson(",
            whole,
            0x03fc_5ca1_94dd_08d5,
        ),
        (
            CLAIMS,
            "    async ingest(",
            "\n    },\n",
            0x5416_9635_b10d_3912,
        ),
        (
            CLAIMED,
            "export const connectorInboundKinds",
            ";\n",
            0x6dfd_0fb7_0aeb_1cfd,
        ),
        (
            CLAIMED,
            "export function assertConnectorInbound(",
            whole,
            0x5070_2716_cce2_e8df,
        ),
        (
            CLAIMED,
            "function assertOpaqueJson(",
            whole,
            0x8771_6b7c_fe28_01d5,
        ),
        (INBOUND, "function lockKey(", whole, 0xa212_40d6_1313_4490),
        (
            INBOUND,
            "export async function admitConnectorInbound(",
            whole,
            0xc564_8ba1_0cc5_0a0b,
        ),
        (CANARIES, "const salePrefix", ";\n", 0xa941_4fe7_9385_6b21),
        (
            CANARIES,
            "export function isCanarySalePullId(",
            whole,
            0x6800_ee3a_b004_9c70,
        ),
        (
            DERIVED,
            "export function assertDerivedTcgplayerSnapshot(",
            whole,
            0xd407_8df9_0efa_34d5,
        ),
        (
            CLAIMS,
            "  function skuReadAuthority(",
            inner,
            0xef18_43c8_40bb_dc38,
        ),
        (
            CLAIMS,
            "  async function pairingGrantsSkuReads(",
            inner,
            0x0ce5_a9c3_7a9f_c344,
        ),
        (
            CLAIMS,
            "  async function activeTcgplayerConnection(",
            inner,
            0xd5b4_451b_0506_0c31,
        ),
        (
            WINDOWS,
            "export async function completeReadWindow(",
            whole,
            0xd77b_9299_0c0c_7677,
        ),
        (
            ASKED,
            "export async function consumeSkuReadClaims(",
            whole,
            0x4b72_41bc_5de8_d122,
        ),
        (
            SKUS,
            "export function skuReadsAnswered(",
            whole,
            0x0144_f1c4_fc11_fbff,
        ),
        (SKUS, "const ID = ", "", 0x5e1e_9600_8068_39f3),
        (HISTORY, "const states = [", "\n", 0x6422_57cb_c1d1_182c),
        (
            HISTORY,
            "export type HistoricalOrder = ",
            "\n}>;\n",
            0xb4a3_f753_3ffc_deb0,
        ),
        (
            HISTORY,
            "export function historyReadAnswered(",
            whole,
            0x0919_d719_395e_4699,
        ),
        (
            HISTORY,
            "export function historyReference(",
            whole,
            0xf431_84e8_14b0_ea92,
        ),
        (
            HISTORY,
            "export function assertHistoricalOrder(",
            whole,
            0x9fa0_1957_955d_a4a2,
        ),
        (
            HISTORY,
            "export function assertHistoryResult(",
            whole,
            0xdfc3_88d4_a217_0952,
        ),
        (HISTORY, "function words(", whole, 0x9688_947e_0792_baf7),
        (
            HISTORIES,
            "const followedAgainMs = ",
            "/** The roster row",
            0xe363_05aa_153d_78ef,
        ),
        (HISTORIES, "function idle(", whole, 0x9b8e_42f8_e09e_9489),
        (
            HISTORIES,
            "function nextOffset(",
            whole,
            0xe202_7a3d_0176_e789,
        ),
        (
            HISTORIES,
            "export async function recordHistory(",
            whole,
            0xf390_9c04_6170_43c0,
        ),
        (
            HISTORIES,
            "export async function settleHistory(",
            whole,
            0x6643_fcd1_e5c2_3618,
        ),
        (
            SELLERS,
            "export async function lockTcgplayerSellerAccount(",
            whole,
            0xca04_fa97_dcd1_84f4,
        ),
        (
            SELLERS,
            "export async function bindTcgplayerSeller(",
            whole,
            0x3fed_874b_0fca_a51d,
        ),
        (
            ABSORPTIONS,
            "export async function lockSaleAbsorption(",
            whole,
            0x889d_dacf_f8cb_ccd8,
        ),
        (
            ABSORPTIONS,
            "export async function readSaleAbsorption(",
            whole,
            0x7d9a_a28f_97d0_7fb5,
        ),
        (
            ABSORPTIONS,
            "export async function absorbHistoricalOrder(",
            whole,
            0x02eb_ebb3_0db6_26bf,
        ),
        (
            ABSORPTION,
            "export function classifySaleAbsorption(",
            whole,
            0x9c6d_6918_efed_67b8,
        ),
        (
            ABSORPTION,
            "export function mergeRepeatedSaleLines(",
            whole,
            0x8092_1c59_2f9c_3bad,
        ),
        (
            ABSORPTION,
            "export function composeAbsorbedOrder(",
            whole,
            0x46ef_de77_ac2c_e9f4,
        ),
        (
            ABSORPTION,
            "export function absorbedSaleFacts(",
            whole,
            0x4f95_53a8_aca1_3e51,
        ),
        (
            ABSORPTION,
            "export function absorbedLineFacts(",
            whole,
            0x10c6_e7b9_b594_56ea,
        ),
        (HANDOVER, "const statusValues", "", 0x6ae2_d348_2270_a0ee),
        (
            PACKED,
            "export function assertShipTo(",
            whole,
            0x7a26_6023_ee2a_cad1,
        ),
        (
            PACKED,
            "export async function composeChannelOrderFulfillmentInbound(",
            whole,
            0x7dba_0dd5_a7e0_812c,
        ),
        (
            ORDERS,
            "export function tcgplayerOrderLineIdentity(",
            whole,
            0xd79b_4d75_1cc6_ff55,
        ),
        (
            ORDERS,
            "export const historyAbsorptionPullId",
            "\n",
            0x3f0d_ce7f_4069_9ca8,
        ),
        (
            EVIDENCE,
            "export const sellerMarketEvidenceEventContext",
            "\n};\n",
            0xca7c_ea7c_45bc_e535,
        ),
        (
            EVIDENCE,
            "export const sellerMarketEvidenceLimits",
            "\n});\n",
            0x259f_736e_f120_be20,
        ),
        (
            EVIDENCE,
            "const UUID = ",
            "\nexport function isSeller",
            0xea6d_51c8_b843_6fea,
        ),
        (
            EVIDENCE,
            "export function assertSellerMarketEvidenceSubmission(",
            whole,
            0xd426_781f_531c_84bc,
        ),
        (
            EVIDENCE,
            "export function parseSellerMarketEvidenceBatch(",
            whole,
            0x49dc_2b61_5436_a5ee,
        ),
        (
            EVIDENCE,
            "export function marketProductRead(",
            whole,
            0xdcd8_fc07_da13_ae28,
        ),
        (
            EVIDENCE,
            "export function salesMayBeSignedOutView(",
            whole,
            0x09e9_9e10_8ea1_1adf,
        ),
        (
            EVIDENCE,
            "export function marketProductsWithFiveSales(",
            whole,
            0xa55f_f4c6_0b03_6603,
        ),
        (
            EVIDENCE,
            "function publishedCoverage(",
            whole,
            0x31d3_ec6a_be76_133c,
        ),
        (
            RECONCILES,
            "const MARKET_LABEL = ",
            "\n\n",
            0xfce2_8cea_c3a7_1d96,
        ),
        (
            EVIDENCE,
            "export function settleMarketRead(",
            whole,
            0x37b3_d3df_8aa5_a225,
        ),
        (
            EVIDENCE,
            "export function marketProductChecks(",
            whole,
            0x17f3_1564_877b_ccce,
        ),
        (
            EVIDENCE,
            "export function sellerMarketEvidencePayload(",
            whole,
            0x9ae4_1ce4_c5ab_c939,
        ),
        (
            EVIDENCE,
            "export function splitSellerMarketEvidencePayload(",
            whole,
            0x0f7d_49a8_36ac_b16d,
        ),
        (
            EVIDENCE,
            "export function assertSellerMarketEvidenceBounds(",
            "\nfunction invalid(",
            0x5066_df38_e027_3709,
        ),
        (
            RECONCILES,
            "export function sellerMarketEvidenceCoverageReconciles(",
            whole,
            0x7861_715f_1dde_aac3,
        ),
        (
            PRICE_PACES,
            "export function nextMarketRequestAt(",
            whole,
            0x7b76_3188_10bf_e253,
        ),
        (
            PRICES,
            "export async function admitSellerMarketEvidence(",
            whole,
            0x86e5_f555_d741_aeff,
        ),
        (
            PRICES,
            "async function settleMarketReads(",
            whole,
            0x0235_5309_e2ae_7c14,
        ),
        (
            PRICES,
            "async function sellerMarketEvidenceSubject(",
            whole,
            0xc226_46ea_d1a7_2947,
        ),
        (
            OBSERVATIONS,
            "const UUID = ",
            "\nexport type TcgplayerMarketObservationPhase",
            0x4309_e5db_bce1_ccf6,
        ),
        (
            OBSERVATIONS,
            "const REQUEST_KEYS = ",
            "\nconst PART_KEYS",
            0xf321_063f_6d22_b112,
        ),
        (
            OBSERVATIONS,
            "function rec(",
            "\nfunction pick(",
            0x1bad_9c9a_976a_b638,
        ),
        (
            OBSERVATIONS,
            "function integer(",
            "\nfunction writeEndpoint(",
            0xfc7f_7183_fd5b_c880,
        ),
        (
            CLAIMS,
            "    async report(",
            "\n    },\n",
            0xa860_65a1_aeb7_7400,
        ),
        (
            CLAIMED,
            "export function assertConnectorReport(",
            whole,
            0xe012_7221_2599_1f54,
        ),
        (
            CLAIMED,
            "function text(",
            "\nfunction invalid(",
            0x8691_6e92_d86c_e08b,
        ),
        (
            SERVING,
            "export function connectorReportMaxBytes(",
            whole,
            0xe4b1_4933_6301_b83d,
        ),
        (
            SUBJECTS,
            "export function assertClaimedSubjectOutcome(",
            whole,
            0x1672_2f2d_439c_3771,
        ),
        (
            CANONICAL,
            "export function assertClaimedOperationOutcome(",
            whole,
            0xdb43_67a8_3a9a_e93a,
        ),
        (
            CANONICAL,
            "function closed(",
            "\nfunction digest(",
            0xb86d_1e70_312a_e8eb,
        ),
        (
            RESULTS,
            "export function assertChannelPublicationResult(",
            whole,
            0x0fb4_b885_d4b6_3a45,
        ),
        (
            RESULTS,
            "function assertScalarString(",
            "\nexport function assertCanonicalInstant(",
            0x4c44_e1cb_47dc_b81a,
        ),
        (
            EXPORTED,
            "export function isClaimedLiveExportOutcome(",
            "\nfunction invalid(",
            0xc879_694f_dac6_94e3,
        ),
        (
            SHIPPED,
            "export function assertClaimedWriteBackOutcome(",
            "\nfunction publicTrackingUrl(",
            0xf2e2_3cce_0cef_d1a2,
        ),
        (
            EXPORTED,
            "export const liveExportUnknownReasons = [",
            "\n\nexport type LiveExportPayload",
            0x7d06_f9b3_b9c3_d8d2,
        ),
        (
            PORT,
            "export const channelPublicationRejectionCodes = [",
            "\n] as const;\n",
            0x1bc6_c8a9_f33d_7861,
        ),
        (
            OUTBOUND,
            "export const stagedHoldReasons = [",
            "\n] as const;\n",
            0x9370_2966_8657_6498,
        ),
        (
            BINDING_CONTEXT,
            "export async function readConnectorPairingContext(",
            whole,
            0xf8ce_48d9_da3d_b900,
        ),
        (
            RAISES,
            "export async function refuseHeldRaises(",
            whole,
            0x6263_52c7_6c97_ffd9,
        ),
        (
            RAISES,
            "export async function runRaisesHeldQuantity(",
            whole,
            0xc8be_5284_39f3_3ea1,
        ),
        (RAISES, "function skuOf(", whole, 0x29ef_95cc_3e41_886c),
        (
            UPLOADED,
            "export const connectorReadbackRunMaxMembers = 500;",
            "\nasync function sha256(",
            0x554e_8c35_700b_638d,
        ),
        (
            UPLOADED,
            "function closed(",
            "\nfunction invalid(",
            0x7cd7_ce56_0e8d_2187,
        ),
        (
            RUN_CODEC,
            "export function assertConnectorReadbackRun(",
            whole,
            0x9253_54b0_8653_a021,
        ),
        (
            RUN_CODEC,
            "export function assertConnectorReadbackHeader(",
            whole,
            0x1be7_2b2c_c941_109a,
        ),
        (
            RUN_ENDS,
            "export function assertChannelSyncRunMoveAdmission(",
            whole,
            0x7713_76ee_fdf7_5dd8,
        ),
        (
            RUNS,
            "  const bindConnectorReadbackRun: TcgplayerCsvServices",
            "\n  };\n",
            0x2ba4_d187_ae1c_bb45,
        ),
        (
            RUNS,
            "  const admitConnectorReadbackMove: TcgplayerCsvServices",
            "\n  };\n",
            0x338f_d2a4_7e1f_12de,
        ),
        (
            UPLOADS,
            "export async function readChannelSyncRunByReservation(",
            whole,
            0x3238_6c69_e12d_d339,
        ),
        (
            UPLOADS,
            "export async function lockConnectorReadbackRunOperations(",
            whole,
            0x8292_3447_a667_71c3,
        ),
        (
            CLAIMED,
            "export function isConnectorStagedRunBinding(",
            whole,
            0xff8d_1dbc_8161_b201,
        ),
        (
            CLAIMED,
            "export function isConnectorLiveMoveAdmission(",
            whole,
            0x5296_e22f_48eb_b4a9,
        ),
        (
            ENDINGS,
            "export function assertConnectorRunSettlement(",
            "\nfunction invalid(",
            0x1b5c_a557_b240_3f72,
        ),
        (
            BASIS,
            "export function isStagedLeftover(",
            whole,
            0xc573_6a2d_6d9d_12b3,
        ),
        (
            BASIS,
            "export function stagedPendingOf(",
            whole,
            0xd1a1_d2de_738c_fb21,
        ),
        (
            FILES,
            "export function formatTcgplayerMinorUnits(",
            whole,
            0x1526_91a9_ce90_05ba,
        ),
        (
            RUN_CODEC,
            "export function connectorReadbackUploadFileName(",
            whole,
            0xcd45_9df2_f8b8_135e,
        ),
    ];
    for (source, from, to, pin) in pins {
        let found = hash(&part(source, from, to));
        assert_eq!(found, pin, "{from} is {found:#x}");
    }
}

/// Each statement is the TypeScript's own, but for what a time is sent as.
#[test]
fn a_statement_is_the_typescript_ones() {
    let statements = [
        (AUDIT, AUDITS),
        (grants::REGISTER, GRANTS),
        (grants::REGISTERED, GRANTS),
        (grants::BY_ID, GRANTS),
        (grants::GRANT, GRANTS),
        (grants::ROTATE, GRANTS),
        (grants::END, GRANTS),
        (pairings::LATEST, FEED),
        (pairings::SEEN, FEED),
        (pairings::OPEN, FEED),
        (pairings::WAITING, FEED),
        (pairings::PAIR, FEED),
        (pairings::RETRY, HOLDS),
        (pairings::REMEMBER, HOLDS),
        (policy::LOCK, PACER),
        (policy::LAST, PACER),
        (policy::HOLDS, PACER),
        (policy::MEMBERS, PACER),
        (policy::SELLER, SELLERS),
        (basis::EXPORT, BASES),
        (basis::LIVE, BASES),
        (basis::MOVED, BASES),
        (basis::UPLOADED, UPLOADS),
        (claims::COMPLETE, WINDOWS),
        (claims::BEGIN, WINDOWS),
        (claims::SEEN, LIVENESS),
        (claims::ALIVE, LIVENESS),
        (ingest::PAYLOAD, INBOUND),
        (skus::GRANTED, CLAIMS),
        (skus::ACTIVE, CLAIMS),
        (skus::TAKE, ASKED),
        (skus::REST, WINDOWS),
        (sale_changes::LOCK, ABSORPTIONS),
        (upload::SELLER, SELLERS),
        (upload::CLOSED, SELLERS),
        (history::SELLER, SELLERS),
        (history::LIST_NEW, HISTORIES),
        (history::LIST, HISTORIES),
        (history::RECORD, HISTORIES),
        (history::ASKED_BEFORE, HISTORIES),
        (history::ANSWERED, HISTORIES),
        (history::FAILED, HISTORIES),
        (history::COUNTS, HISTORIES),
        (history::SETTLE, HISTORIES),
        (history::ABSORBS, ABSORPTIONS),
        (history::LAST, ABSORPTIONS),
        (history::COUNT, ABSORPTIONS),
        (history::KEEP, ABSORPTIONS),
        (history::SOLD, HANDOVER),
        (evidence::ASKED, PRICES),
        (evidence::BEGAN, PRICES),
        (evidence::ANSWERED, PRICES),
        (evidence::SUBJECT, PRICES),
        (evidence::KNOWN, PRICES),
        (evidence::REMEMBER, PRICES),
        (runs::MAKER, BINDING_CONTEXT),
        (runs::BEGUN, RAISES),
        (runs::WAITED, RAISES),
        (runs::SHOWN, RAISES),
        (runs::RAISED, RAISES),
        (runs::OUTSTANDING, RUNS),
        (runs::LINKS, UPLOADS),
        (runs::TAKEN, UPLOADS),
    ];
    for (statement, source) in statements {
        let bare = |text: &str| text.replace('\r', "").replace("::timestamptz", "");
        let (told, source) = (bare(statement), bare(source));
        let is_there = ['`', '"'].map(|quote| source.contains(&format!("{quote}{told}{quote}")));
        assert!(is_there.contains(&true), "{told}");
    }
    let histories = HISTORIES.replace('\r', "");
    let followed = part(HISTORIES, "const followed = `", "`;");
    let (_, followed) = followed.split_once('`').unwrap();
    for statement in [history::FOLLOW, history::FORGET] {
        let told = statement.replace(followed, "${followed}");
        assert!(histories.contains(&format!("`{told}`")), "{told}");
    }
    // No client here reads a UUID, or a column that is not asked for.
    let (columns, rest) = history::SCAN.split_once(" FROM ").unwrap();
    assert!(columns.starts_with("SELECT scan_id::text,"));
    assert!(
        histories.contains(&format!("`SELECT * FROM {rest}`")),
        "{rest}"
    );
    let inbox = INBOX.replace('\r', "");
    for statement in [ingest::KEPT, ingest::KEEP] {
        let told = statement
            .replace("channel_connector_inbound_events", "${entry.tableName}")
            .replace("::timestamptz", "");
        assert!(inbox.contains(&format!("`{told}`")), "{told}");
    }
    for (statement, column, lock) in [
        (grants::BY_ACCESS, "access_hash", ""),
        (grants::BY_CODE, "code_hash", " FOR UPDATE"),
        (grants::BY_REFRESH, "refresh_hash", " FOR UPDATE"),
    ] {
        let told = format!("SELECT * FROM auth_connector_grants WHERE ${{column}} = $1{lock}`");
        assert!(GRANTS.contains(&told), "{told}");
        assert_eq!(format!("{statement}`"), told.replace("${column}", column));
    }
}

#[test]
fn an_extension_is_sent_back_where_the_typescript_sends_it() {
    let [seller, operator] = grants::REDIRECTS;
    let of = |name: &str, address: &str| format!("{name} =\n  \"{address}\";");
    let told = of("export const TCGPLAYER_CONNECTOR_REDIRECT_URI", seller);
    assert!(IDENTITY.replace('\r', "").contains(&told));
    let told = of("const TCGPLAYER_OPERATOR_CONNECTOR_REDIRECT_URI", operator);
    assert!(APP.replace('\r', "").contains(&told));
    let both = "connectorRedirectUris: [TCGPLAYER_CONNECTOR_REDIRECT_URI, TCGPLAYER_OPERATOR_CONNECTOR_REDIRECT_URI],";
    assert!(APP.contains(both));
    let (_, operations) = AUTH_CONTEXT
        .split_once("export const CHANNEL_CONNECTOR_OPERATIONS = [")
        .unwrap();
    let (operations, _) = operations.split_once(']').unwrap();
    let scopes = operations
        .split('"')
        .skip(1)
        .step_by(2)
        .map(|operation| format!("channel-connector:{operation}"));
    assert_eq!(scopes.collect::<Vec<_>>().join(" "), grants::SCOPES);
}

/// What an extension waits, and what it has room for.
#[test]
fn a_bound_is_the_typescript_ones() {
    let seconds = |ms: i64| (ms / 1000).to_string();
    for (source, name, is) in [
        (
            PACES,
            "stagedImportDispatchPolicyKey",
            format!("\"{}\"", policy::PACE.key),
        ),
        (
            PACES,
            "stagedImportDispatchApplicability",
            format!("\"{}\"", policy::APPLIES),
        ),
        (PACES, "stagedImportMaxBatchRows", policy::MOST.to_string()),
        (
            CANARIES,
            "canaryReservationPrefix",
            format!("\"{}\"", claims::CANARY),
        ),
        (
            BASIS,
            "stagedLiveBasisMaxAgeSeconds",
            seconds(basis::OLDEST_MS),
        ),
        (
            BASIS,
            "stagedLiveBasisFutureSkewSeconds",
            seconds(basis::AHEAD_MS),
        ),
        (BASIS, "maxReferenceColumns", basis::COLUMNS.to_string()),
        (
            BASIS,
            "stagedLiveBasisMaxEncodedBytes",
            basis::LARGEST.to_string(),
        ),
        (
            BASIS,
            "stagedLeftoverMaxUploads",
            basis::UPLOADS.to_string(),
        ),
        (HISTORY, "historyPageSize", history::PAGE.to_string()),
        (HISTORIES, "rescanMs", history::PASS_MS.to_string()),
        (SKUS, "skuReadsPerClaim", skus::MOST.to_string()),
        (
            EVIDENCE,
            "sellerMarketEvidenceInboundKind",
            format!("\"{}\"", evidence::KIND),
        ),
        (
            RECONCILES,
            "sellerMarketEvidenceClockToleranceMs",
            evidence::SKEW_MS.to_string(),
        ),
        (
            PRICE_PACES,
            "marketSalesPageSpacingMs",
            evidence::SPACING_MS.to_string(),
        ),
        (PRICE_PACES, "marketPaceShare", evidence::SHARE.to_string()),
        (
            PRICE_PACES,
            "marketRequestIntervalMs",
            format!("{} * 60000", evidence::INTERVAL_MS / 60_000),
        ),
        (
            PRICE_PACES,
            "marketFirstDayWaitMs",
            evidence::FIRST_DAY_WAIT_MS.to_string(),
        ),
        (
            PRICE_PACES,
            "marketFirstDayMs",
            evidence::FIRST_DAY_MS.to_string(),
        ),
        (
            PRICE_PACES,
            "marketFullReadAfterMs",
            format!("{} * 86400000", evidence::FULL_MS / 86_400_000),
        ),
        (
            PRICE_PACES,
            "marketSalesOverlapMs",
            evidence::OVERLAP_MS.to_string(),
        ),
        (
            OBSERVATIONS,
            "HISTORY_ROW_CAP",
            evidence::HISTORIES.to_string(),
        ),
        (
            OBSERVATIONS,
            "HISTORY_BUCKET_CAP",
            evidence::BUCKETS.to_string(),
        ),
        (SKUS, "skuReadCooldownMs", skus::COOLDOWN_MS.to_string()),
        (
            SKUS,
            "skuReadMaxRetryAfterSeconds",
            skus::LONGEST_RETRY_SECONDS.to_string(),
        ),
    ] {
        let said = part(source, &format!("const {name} = "), ";\n");
        let (_, said) = said.split_once(" = ").unwrap();
        // A number may have its thousands apart.
        let said = if said.starts_with('"') {
            said.to_owned()
        } else {
            said.replace('_', "")
        };
        assert_eq!(said, is, "{name}");
    }
    for (source, said) in [
        (
            PRICE_PACES,
            format!("salesPages: {} }}", evidence::NEWEST_PAGES),
        ),
        (PRICE_PACES, format!("salesPageSize: {},", evidence::PAGE)),
        (
            EVIDENCE,
            format!("providerProductId: {},", evidence::LARGEST_PRODUCT),
        ),
        (EVIDENCE, format!("saleQuantity: {},", evidence::MOST_SOLD)),
        (
            EVIDENCE,
            format!("salesShownSignedOut = {};", evidence::SHOWN_SIGNED_OUT),
        ),
        (OBSERVATIONS, format!("ps.length > {})", evidence::PRODUCTS)),
        (OBSERVATIONS, format!("ids.length > {})", evidence::SKUS)),
    ] {
        assert!(source.replace('_', "").contains(&said), "{said}");
    }
}

/// Every request is noted, so none is refused before its handler.
#[test]
fn a_route_lets_everybody_as_far_as_its_note() {
    let mount = part(
        INDEX,
        "mountPath: \"/channel-connector/oauth\"",
        "\n    },\n",
    );
    assert!(mount.contains("createConnectorCredentialRoutes(services.connectorFeed, services.db)"));
    for rule in CONTEXT.mount.rules {
        assert!(matches!(rule.access, Access::Open | Access::Optional));
        let is_extension = rule.path.starts_with("/channel-connector/oauth/");
        let asks_who = !is_extension || rule.path.ends_with("/authorize");
        assert_eq!(rule.access == Access::Optional, asks_who, "{}", rule.path);
    }
    assert!(CONTEXT.reads.contains(&AUTH));
}
