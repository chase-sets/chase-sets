//! The TypeScript this crate follows. Where one of these texts changes, so may what belongs here.
const WORKER: &str = include_str!("../../../worker.ts");
const STORE: &str = include_str!("../../../../read-model/store.ts");
const CREDITS: &str = include_str!("../../../../domain/import-credits.ts");
const IMPORTS: &str = include_str!("../../../../read-model/import-credits.ts");
const BATCH: &str = include_str!("../../../../domain/batch.ts");
const RUNS: &str = include_str!(
    "../../../../../source-observations/api/source-observation-catalog-sync-run-runtime.ts"
);
const FAILURES: &str =
    include_str!("../../../../../source-observations/domain/extension-request-failures.ts");
#[cfg(feature = "native-postgres")]
const CONTRACTS: &str =
    include_str!("../../../../../source-observations/api/source-observation-runtime-contracts.ts");
const SERIALIZED: &str =
    include_str!("../../../../../source-observations/api/source-observation-job-serialization.ts");
const JOBS: &str = include_str!(
    "../../../../../source-observations/api/source-observation-integration-job-runtime.ts"
);
const REQUESTS: &str =
    include_str!("../../../../../source-observations/api/source-observation-set-name-requests.ts");
const ANSWERS: &str = include_str!(
    "../../../../../source-observations/api/source-observation-sealed-request-answer.ts"
);
const ENTRY: &str = include_str!("../../../../../source-observations/api/runtime.ts");
const PLANNED: &str =
    include_str!("../../../../../source-observations/api/providers/catalog-sync-scope-planner.ts");
const SCOPES: &str = include_str!("../../../../../scope-sync-state/read-model/queries.ts");
const OBSERVED: &str = include_str!("../../../../../source-observations/read-model/queries.ts");
const MAPPINGS: &str = include_str!("../../../../../provider-scope-mapping/read-model/queries.ts");
const COORDINATES: &str = include_str!(
    "../../../../../source-observations/api/providers/tcgplayer/sealed-request-coordinates.ts"
);
const PROFILES: &str = include_str!(
    "../../../../../source-observations/api/providers/provider-integration-profile-store.ts"
);
const DURABLE: &str =
    include_str!("../../../../../../../../infrastructure/platform-runtime/durable-job-store.ts");

#[test]
fn the_rules_are_the_incumbent_text() {
    // Each is from its first mark up to its second.
    let pins = [
        (
            WORKER,
            "  async function processNext(",
            "\n  }\n",
            0x1582_3236_8797_fdd8,
        ),
        (
            WORKER,
            "  async function processClaim(",
            "\n  }\n",
            0x0965_d0dd_c3f4_6022,
        ),
        (
            WORKER,
            "function scopeSyncRunFailureDiagnostic(",
            "\n}\n",
            0xbfd1_3b0e_32de_d192,
        ),
        (
            WORKER,
            "function knownHttpStatusDiagnostic(",
            "\n}\n",
            0x1248_3474_6d5a_8fef,
        ),
        (
            FAILURES,
            "export const extensionRequestFailures = [",
            "\n] as const",
            0x74b3_93f8_a5be_c68b,
        ),
        (
            STORE,
            "  async function recordTerminal(",
            "\n  }\n",
            0x9b91_4b2b_9ef3_d03d,
        ),
        (
            STORE,
            "  async function refreshBatchStatus(",
            "\n  }\n",
            0xd887_e280_43c7_9a9c,
        ),
        (
            STORE,
            "async function claimCandidate(",
            "\n}\n",
            0xea97_9632_cec8_aede,
        ),
        (
            BATCH,
            "export function scopeSyncBatchStatusFromUnits(",
            "\n}\n",
            0xb90f_f253_8b69_d2ad,
        ),
        (
            BATCH,
            "export function providerConcurrencyAvailable(",
            "\n}\n",
            0xa8b4_cc08_919c_aeeb,
        ),
        (
            RUNS,
            "  async function getCatalogSyncRun(",
            "\n  }\n",
            0x5bd5_3831_2bcc_f110,
        ),
        (
            WORKER,
            "function supportSafeError(",
            "\n}\n",
            0xaf40_e66a_1549_9092,
        ),
        (
            STORE,
            "  async function claimNext(",
            "\n  }\n",
            0x3fa6_ff22_46d3_670d,
        ),
        (
            STORE,
            "  async function recordRunning(",
            "\n  }\n",
            0xd094_1e61_f2b2_7d6c,
        ),
        (
            STORE,
            "  async function markBatchRunning(",
            "\n  }\n",
            0x0b16_fae1_c40d_e69a,
        ),
        (
            STORE,
            "function claimedUnit(",
            "\n}\n",
            0xee64_0748_4da6_e132,
        ),
        (
            RUNS,
            "  async function previewCatalogSyncScope(",
            "\n  }\n",
            0x7c03_fd8d_efbd_ef03,
        ),
        (
            RUNS,
            "  async function resolveAcceptedScopeMappingsForScope(",
            "\n  }\n",
            0x500f_3d9f_bcc6_77d4,
        ),
        (
            RUNS,
            "  async function resolveCatalogScopeSyncFastForwardJobId(",
            "\n  }\n",
            0x0c2e_3bcc_ae14_0878,
        ),
        (
            RUNS,
            "  async function scopeHoldsConflicts(",
            "\n  }\n",
            0x068f_f7a0_6109_9a6d,
        ),
        (
            RUNS,
            "  async function recordCatalogScopeSyncStateForRun(",
            "\n  }\n",
            0x79b4_ec63_bd7b_2207,
        ),
        (
            RUNS,
            "  async function findReusableCatalogSyncRun(",
            "\n  }\n",
            0x68b9_f5bd_c810_7051,
        ),
        (
            RUNS,
            "  async function completeCatalogSyncRunFanout(",
            "\n  }\n",
            0xad66_4d89_0b5a_44a7,
        ),
        (
            RUNS,
            "  async function enqueueCatalogSyncRun(",
            "\n  }\n",
            0xaac1_1a43_1670_65fd,
        ),
        (
            RUNS,
            "  async function fanout(",
            "\n  }\n",
            0xdd82_648d_5854_123c,
        ),
        (
            JOBS,
            "  async function enqueueIntegrationJob(",
            "\n  }\n",
            0x4b9c_19d5_94b6_1ba9,
        ),
        (
            REQUESTS,
            "  const lockExecution = ",
            "\n\n",
            0xa559_d782_20d9_6688,
        ),
        (
            REQUESTS,
            "  async function addRequest(",
            "\n  }\n",
            0x1243_ee88_f6fb_a1c8,
        ),
        (
            REQUESTS,
            "  async function transition(",
            "\n  }\n",
            0x4d0a_b4ac_23e4_f1e3,
        ),
        (
            REQUESTS,
            "  async function updateLinkedScopes(",
            "\n  }\n",
            0x0cfa_00ff_023b_1ce9,
        ),
        (
            REQUESTS,
            "  async function close(",
            "\n  }\n",
            0xa5cb_a545_4036_079a,
        ),
        (
            REQUESTS,
            "  async function advanceOnce(",
            "\n  }\n",
            0x639c_ac1f_7f87_c9b2,
        ),
        (
            REQUESTS,
            "    enqueue: (input: {",
            "\n      }),\n",
            0x8a73_537c_2b15_0732,
        ),
        (
            REQUESTS,
            "  async function assertLiveGrant(",
            "\n  }\n",
            0xf04e_7c91_cbca_69af,
        ),
        (
            REQUESTS,
            "  const current: CatalogObservationRequestSource = ",
            "\n    });\n",
            0xf99e_9754_2908_be88,
        ),
        (
            REQUESTS,
            "function logFailure(",
            "\n}\n",
            0xe72b_274a_1ef6_8503,
        ),
        (
            ANSWERS,
            "export async function hasSealedRequestParts(",
            "\n}\n",
            0x52b5_73f8_509d_1f55,
        ),
        (
            RUNS,
            "export function createCatalogSetNameRequestRecheck(",
            "\n}\n",
            0x1ffc_ebf4_b910_3e24,
        ),
        (
            ENTRY,
            "      recheck: createCatalogSetNameRequestRecheck(",
            "\n      }),\n",
            0xdf8b_883b_df11_dffc,
        ),
        (
            MAPPINGS,
            "export async function lockCurrentAcceptedProviderScopeMapping(",
            "\n}\n",
            0x8b46_4108_7ac6_3ba8,
        ),
        (
            COORDINATES,
            "export function setProductsRequestLine(",
            "\n}\n",
            0xfa53_68ec_32d3_a733,
        ),
        (
            COORDINATES,
            "export async function resolveSealedRequestCoordinates(",
            "\n}\n",
            0xe13a_16ee_fbe6_e407,
        ),
        (
            PROFILES,
            "export async function lockActiveCatalogProviderProfileVersion(",
            "\n}\n",
            0x127a_9380_0e47_65e4,
        ),
        (
            ANSWERS,
            "export async function discardSealedRequestPayloads(",
            "\n}\n",
            0x36d5_8da5_924f_8e50,
        ),
        (
            RUNS,
            "async function isActiveExtensionScope(",
            "\n}\n",
            0x664f_ff20_43a5_1bd0,
        ),
        (
            JOBS,
            "  async function enqueueSetNames(",
            "\n  }\n",
            0x6b55_5063_4a6c_e752,
        ),
        (
            JOBS,
            "    processNextIntegrationJob: async (input) => {",
            "\n    },\n",
            0xbbb5_4ba4_ad75_2f59,
        ),
        (
            ENTRY,
            "  const catalogSyncRunStoreIn = ",
            "\n    );\n",
            0x45ae_9d14_db19_9aef,
        ),
        (
            SERIALIZED,
            "export function integrationJobOperatorStatus(",
            "\n}\n",
            0xc24e_f3ed_8841_d663,
        ),
        (
            SERIALIZED,
            "export const reusableActiveIntegrationJobOperatorStatuses = ",
            "\n]);\n",
            0xfbad_4318_d7ae_9f12,
        ),
        (
            SERIALIZED,
            "export function integrationJobHasActiveProgress(",
            "\n}\n",
            0xa551_6601_5a39_ce8b,
        ),
        (
            SERIALIZED,
            "export function isDurableJobClaimExpired(",
            "\n}\n",
            0x480b_bd64_5daa_9967,
        ),
        (
            SERIALIZED,
            "export function toCatalogSyncRunFanoutEventSnapshot(",
            "\n}\n",
            0xb502_33a1_d8ca_6ebf,
        ),
        (
            SERIALIZED,
            "export function catalogSyncRunChildStatus(",
            "\n}\n",
            0x1bbf_7103_a60e_f0f2,
        ),
        (
            SERIALIZED,
            "export function catalogScopeSyncObservedStatusFromChildLink(",
            "\n}\n",
            0xb96a_176c_3322_4f24,
        ),
        (
            SERIALIZED,
            "export function jobMatchesContext(",
            "\n}\n",
            0x93c8_af01_9819_afbb,
        ),
        (
            PLANNED,
            "export function catalogSyncAcceptedScopeMappingFromRow(",
            "\n}\n",
            0x0db6_3142_6c2a_89a8,
        ),
        (
            PLANNED,
            "function readLanguageCode(",
            "\n}\n",
            0xb8c8_59bc_b038_5f1c,
        ),
        (
            SCOPES,
            "export async function readCatalogScopeSyncUnitState(",
            "\n}\n",
            0x9d98_3ff5_8cb9_ecad,
        ),
        (
            OBSERVED,
            "export async function catalogScopesHoldConflictedMergeCandidates(",
            "\n}\n",
            0x690f_e0df_aea6_dd01,
        ),
        (
            MAPPINGS,
            "export async function listAcceptedProviderScopeMappingsByScopeRecord(",
            "\n}\n",
            0x7354_2aa0_6348_c5f4,
        ),
        (
            DURABLE,
            "  async function appendEvent(",
            "\n  }\n",
            0x6e45_a2d5_91b1_c244,
        ),
        (
            DURABLE,
            "    enqueue: async (input) => {",
            "\n    },\n",
            0x22fe_8d76_d8e2_9716,
        ),
        (
            DURABLE,
            "    listActive: async (input = {}) => {",
            "\n    },\n",
            0x4777_44f0_89b5_bc06,
        ),
        (
            DURABLE,
            "    listRecent: async (input = {}) => {",
            "\n    },\n",
            0x36e0_c10e_f1d4_814f,
        ),
        (
            CREDITS,
            "const costUnknown =",
            "\n/** Whether a stored reason",
            0xb1b1_300f_4231_1215,
        ),
        (CREDITS, "const overLimit =", "\n}\n", 0xbc0d_e5c6_e13f_389f),
        (
            STORE,
            "function circuitOpenProviders(",
            "\n}\n",
            0xa5f5_cd52_337e_b0c0,
        ),
        (
            IMPORTS,
            "const importsSql = ",
            "`;\n",
            0xc4b0_0896_39cb_503d,
        ),
        (
            IMPORTS,
            "export function storeBatchImport<T>(",
            "\n}\n",
            0xe90a_27b7_25b2_5dc8,
        ),
        (
            IMPORTS,
            "async function readBatch(",
            "\n}\n",
            0x2ffa_ab5d_997c_d708,
        ),
        (
            RUNS,
            "  async function start(",
            "\n  }\n",
            0x93ef_1699_7257_33b6,
        ),
    ];
    let moved = pins.iter().filter_map(|&(text, from, to, pin)| {
        let text = text.replace('\r', "");
        let start = text.find(from).unwrap();
        let end = start + text[start..].find(to).unwrap();
        let hash = text[start..end]
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
        (hash != pin).then(|| format!("{from}|{hash:#018x}"))
    });
    assert_eq!(moved.collect::<Vec<_>>(), Vec::<String>::new());
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_words_are_the_incumbents() {
    use crate::postgres::{ASKED_ALREADY, CANCELLED, NOT_FOUND};
    use catalog_source_observation_run_status::import_credits::NOT_CONFIRMED;
    assert!(IMPORTS.contains(&format!("throw new Error({ASKED_ALREADY:?})")));
    assert!(CREDITS.contains(&format!("notConfirmed =\n  {NOT_CONFIRMED:?};")));
    assert!(CONTRACTS.contains(&format!(
        "OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE = {CANCELLED:?};"
    )));
    assert!(WORKER.contains(&format!("throw new Error({NOT_FOUND:?})")));
}
