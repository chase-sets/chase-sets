//! The TypeScript whose answers these routes give. When one of these tests fails, compare the changed
//! TypeScript with this crate before the new value goes in. What the adapters say of their units is held
//! by the test that writes `readiness/units.ndjson`.

macro_rules! observations {
    ($path:literal) => {
        include_str!(concat!("../../../../features/source-observations/", $path))
    };
}
const ROUTES: &str = observations!("api/route-modules/provider-options-routes.ts");
const PAGE: &str = observations!("api/route.ts");
const CONNECTIONS: &str = observations!("api/admin/provider-connections-read-source.ts");
const LIMITS: &str = observations!("api/admin/admin-control-plane-read-model-slos.ts");
const MANIFEST: &str = include_str!("../../../../context.json");
const LOAD: &str = observations!("api/route-modules/control-plane-overview-load.ts");
const OVERVIEW: &str = observations!("api/admin/admin-control-plane-overview.ts");
const WINDOW: &str = observations!("api/providers/provider-send-runtime.ts");
const JOBS: &str = observations!("api/source-observation-integration-job-runtime.ts");
const WORDS: &str = observations!("ui/localization/locales/en/api-detail-mapping.ts");
const JOB_STORE: &str =
    include_str!("../../../../../../infrastructure/platform-runtime/durable-job-store.ts");
const SPEND: &str =
    include_str!("../../../../features/scope-sync-batches/domain/count-acquisition.ts");
const API: &str = include_str!("../../api.ts");
const RUNTIME: &str = observations!("api/runtime.ts");
const READS: &str = observations!("api/governance/catalog-integration-readiness-evidence.ts");
const TELLS: &str = observations!("api/governance/catalog-integration-control-plane-readiness.ts");
const SCRYDEX: &str = observations!("api/providers/scrydex/adapter.ts");
const OPTIONS: &str = observations!("api/providers/provider-option-queries.ts");
const TCGPLAYER: &str = observations!("api/providers/tcgplayer/adapter.ts");
const TCGDEX: &str = observations!("api/providers/tcgdex/adapter.ts");
const SURFACES: &str = observations!("api/route-modules/primary-workbench-surface-routes.ts");
const SURFACE_READ: &str = observations!("api/admin/primary-workbench-surface-read.ts");
const PLACE: &str = observations!("api/admin/scope-detail-workbench-location.ts");
const IMPORT_PREVIEW: &str = observations!("api/admin/daily-import-preview.ts");
const IMPORTS: &str = observations!("api/source-observation-provider-import-runtime.ts");
const JOB_WORDS: &str = observations!("api/source-observation-job-serialization.ts");
const RUNS: &str = observations!("api/source-observation-catalog-sync-run-runtime.ts");
const SESSION: &str = include_str!(
    "../../../../features/operator-session/ui/admin-panel/operator-session-admin-types.ts"
);
const SCOPES: &str = observations!("read-model/queries.ts");
const DISCOVERY: &str = include_str!("../../../../features/provider-scope-discovery/api/route.ts");
const REVIEWS: &str = observations!("api/providers/provider-profile-review.ts");
const VERSIONS: &str = observations!("api/providers/provider-integration-profile-store.ts");
const TCGDEX_CLIENT: &str = observations!("api/providers/tcgdex-client.ts");
const SET_FACTS: &str =
    include_str!("../../../../features/provider-scope-discovery/api/proposal-set-facts.ts");
const DISCOVERY_TOOLS: &str =
    include_str!("../../../../features/provider-scope-discovery/api/mcp.ts");
/// What plans a batch of syncs and stores it.
macro_rules! batches {
    ($path:literal) => {
        include_str!(concat!("../../../../features/scope-sync-batches/", $path))
    };
}
const BATCH_ROUTES: &str = batches!("api/route.ts");
const BATCH_RUNTIME: &str = batches!("api/runtime.ts");
const BATCH_COUNTS: &str = batches!("api/count-runtime.ts");
const BATCH_PLANNER: &str = batches!("api/planner.ts");
const BATCH: &str = batches!("domain/batch.ts");
const BATCH_AGENTS: &str = batches!("api/mcp.ts");
const QUOTES: &str = batches!("api/count-acquisition.ts");
const PERIODS: &str = batches!("domain/scrydex-billing-period.ts");
const COUNTS: &str =
    include_str!("../../../../features/scope-sync-batches/read-model/count-store.ts");
const SCOPE_TABLE: &str = include_str!("../../../../features/scope-registry/read-model/schema.ts");

/// From the one place where a source says `from` to where it next says `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    // The rest of the file, where nothing is named.
    let end = match to {
        "" => rest.len(),
        to => rest.find(to).unwrap_or_else(|| panic!("no end of {from}")),
    };
    format!("{from}{}", &rest[..end])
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
        // What agents start.
        (
            BATCH_AGENTS,
            "export function createScopeSyncBatchMcpHandlers(",
            "\n  const get: ",
            0xa58b_e50c_e0ee_6beb,
        ),
        (
            DISCOVERY_TOOLS,
            "  const runProviderRefresh: McpToolHandler = ",
            "\n  const setPaused =",
            0x018f_ff95_6610_3315,
        ),
        (
            CONNECTIONS,
            "export function createCatalogProviderConnectionsReadSource(",
            "",
            0x1d1e_c8b0_16a2_4f12,
        ),
        (
            OVERVIEW,
            "export function buildCatalogProviderDetailDestination(",
            "\n}\n",
            0x3e99_6426_e3ce_3458,
        ),
        (
            LIMITS,
            "    key: \"provider-transport-readiness-summary\",",
            "\n  }),\n",
            0x8ee0_00c8_5aeb_691e,
        ),
        (
            MANIFEST,
            "          \"routeId\": \"provider-detail\",",
            "}",
            0x93bb_3e7a_c8ce_2932,
        ),
        (
            PAGE,
            "  app.get(\"/integration-control-plane/overview\",",
            "\n  });\n",
            0x20a9_2f67_f115_189b,
        ),
        (
            LOAD,
            "export async function loadCatalogIntegrationControlPlaneOverview(",
            "\n}\n",
            0x1735_2245_97e2_6018,
        ),
        // All that puts the page together, to the end of the file.
        (
            OVERVIEW,
            "export function buildCatalogIntegrationControlPlaneOverview(",
            "\n    status: \"unknown\",\n    diagnosticCodes: [],\n",
            0x84be_d2a8_37ba_211c,
        ),
        (
            WINDOW,
            "export async function readProviderSendWindow(",
            "\n}\n",
            0xab9c_91bc_15a4_c562,
        ),
        (
            JOBS,
            "    listRecentIntegrationJobs: async ({ context, limit }) => {",
            "\n    },\n",
            0xd887_caf5_1c83_752d,
        ),
        (
            JOB_STORE,
            "    listRecent: async (input = {}) => {",
            "\n    },\n",
            0x36e0_c10e_f1d4_814f,
        ),
        (
            COUNTS,
            "  async function history(limit = 50, before?: string)",
            "\n  }\n",
            0x3f59_f358_06f6_5e80,
        ),
        (
            SPEND,
            "export function projectCountSpend(",
            "\n}\n",
            0x1e9e_eb86_51e1_14c1,
        ),
        (
            SPEND,
            "export const countSpendSchema = z",
            ";\n",
            0x4fed_fb49_6d2e_4b46,
        ),
        // Which credits are told, and of whose account.
        (
            API,
            "    sourceObservationRoutes(",
            "\n      //",
            0x7bae_6b9d_5960_2b80,
        ),
        (
            ROUTES,
            "  app.get(\"/integration-control-plane/readiness\",",
            "\n  });\n",
            0xfcdb_778e_976e_dead,
        ),
        // Which providers there are, and in which order.
        (
            RUNTIME,
            "  const providerAdapterRegistry = new ProviderAdapterRegistry([",
            "\n  ]);\n",
            0xf6f1_8b73_0884_de08,
        ),
        (
            READS,
            "export async function readCatalogIntegrationReadiness<Unit>(",
            "\n}\n",
            0x144d_124e_09fd_fe36,
        ),
        (
            TELLS,
            "function projectUnit({",
            "\n}\n",
            0x031a_9dbc_3013_dbb9,
        ),
        (
            TELLS,
            "export function isActiveSourceObservationImportProfileVersion(",
            "\n}\n",
            0xa566_ff4e_c027_3878,
        ),
        (
            SCRYDEX,
            "    async getCredentialReadiness() {",
            "\n    },\n",
            0x51be_82c1_91c8_ec03,
        ),
        (
            SCRYDEX,
            "    async getTransportDiagnostics() {",
            "\n    },\n",
            0xa0e5_4444_ab14_9739,
        ),
        (
            OPTIONS,
            "export function scrydexOnePieceCredentialsFromEnv(",
            "\n}\n",
            0xbc56_395a_9c79_6ce3,
        ),
        (
            SCRYDEX,
            "async function getScrydexUsageReadiness(",
            "\n}\n",
            0x6695_4f3e_7c7c_0419,
        ),
        (
            SCRYDEX,
            "function createScrydexUsageObservationCache(",
            "\n}\n",
            0x90d7_56f5_ed6c_e563,
        ),
        (
            SCRYDEX,
            "function scrydexUsageSnapshot(",
            "\n}\n",
            0xeb8c_f718_3188_0021,
        ),
        (
            SCRYDEX,
            "function scrydexUsageTransportDiagnostics(",
            "\n}\n",
            0x1475_36d8_3868_dccb,
        ),
        (
            SCRYDEX,
            "async function fetchScrydexJson(",
            "\n}\n",
            0x2824_b9f4_b149_a7da,
        ),
        (
            SCRYDEX,
            "async function scrydexTransportError(",
            "\n}\n",
            0x0ce6_a32f_86a3_cbed,
        ),
        (
            SCRYDEX,
            "function retryAfterSecondsFromHeader(",
            "\n}\n",
            0xf5d5_e543_6c42_50ba,
        ),
        (
            TCGPLAYER,
            "    async listIntegrationUnits(): ",
            "\n    },\n",
            0x984b_dfb4_95c6_9317,
        ),
        (
            TCGDEX,
            "    async listIntegrationUnits() {",
            "\n    },\n",
            0x1aad_9772_974b_b57f,
        ),
        (
            VERSIONS,
            "async function listProfileVersions(",
            "\n}\n",
            0x63d6_deab_162d_9438,
        ),
        (
            VERSIONS,
            "async function getActiveProfileVersion(",
            "\n}\n",
            0x0afa_198a_16ea_20e2,
        ),
        (
            COUNTS,
            "    retainUsage: async (snapshot",
            "\n    },\n",
            0xc0ef_1f45_c4b8_2f8a,
        ),
        // The settings page of the workbench and a provider's: their route, what they read, and what is
        // ready to be put in force.
        (
            SURFACES,
            "  app.get(\"/workbench-surfaces/:surface\",",
            "\n  });\n",
            0xa252_3b84_5f15_52be,
        ),
        (
            SURFACES,
            "function workbenchSurfaceKey(",
            "\n}\n",
            0xccd6_3ac7_4fbb_3bd8,
        ),
        (
            SURFACES,
            "function workbenchLocation(",
            "\n}\n",
            0x6080_cbf4_58b6_b3dd,
        ),
        (
            SURFACES,
            "    canManageCatalog: ",
            "\n    listSourceObservations: ",
            0x4ad7_896f_1362_91c7,
        ),
        (
            SURFACES,
            "    getProviderProfileAuthoringModel: ",
            "\n    queryIntegrationOptions: ",
            0x5b41_2c9f_4b9f_f2a2,
        ),
        (
            SURFACE_READ,
            "  governance: [",
            "\n  ],\n",
            0xe6f3_887a_e0c8_ea9b,
        ),
        (
            SURFACE_READ,
            "  health: [",
            "\n  ],\n",
            0x687b_83e6_51fd_b7f6,
        ),
        (
            SURFACE_READ,
            "async function readProviderRefreshSchedules(",
            "\n}\n",
            0xf175_c26b_04ce_a5ca,
        ),
        (
            SURFACE_READ,
            "export async function readCatalogPrimaryWorkbenchSurface(",
            "\n}\n",
            0xeb1d_2793_43fc_b1d2,
        ),
        (
            SURFACE_READ,
            "async function loadIntegrationsBaseline(",
            "\nfunction surfaceParts(",
            0x8941_4ef4_ccef_c71b,
        ),
        (
            SURFACE_READ,
            "function namedProfileSelector(",
            "\nasync function selectedProviderSourceOptionPages(",
            0xf359_2101_7846_2b28,
        ),
        // The daily page: what is read for what it selects, and the page of a Scope Record.
        (
            SURFACES,
            "async function dailyLocation(",
            "\nfunction invalidLocationResponse(",
            0xab2b_dd11_c38c_bea1,
        ),
        (
            SURFACES,
            "    listSourceObservations: ",
            "\n    getProviderProfileAuthoringModel: ",
            0x9687_19da_bf56_03db,
        ),
        (
            SURFACES,
            "    previewCatalogSyncScope: ",
            "\n  };\n",
            0x3770_98a9_cdaf_66e7,
        ),
        (
            SURFACE_READ,
            "  daily: [",
            "\n  ],\n",
            0xdd93_8bfa_0370_6dcf,
        ),
        (
            SURFACE_READ,
            "async function readDailySurface(",
            "\n}\n",
            0xb4e4_c9b1_20b5_258a,
        ),
        (
            SURFACE_READ,
            "function normalizedDailyRouteContext(",
            "\nfunction namedProfileSelector(",
            0x7a19_c52a_05e4_8bf7,
        ),
        // The lists of the daily page: which are read, all of each, and what is said of one that is not told.
        (
            SURFACES,
            "  app.get(\"/workbench-surfaces/daily/source-options\",",
            "\n  });\n",
            0xab18_9345_28c4_8682,
        ),
        (
            SURFACES,
            "    queryIntegrationOptions: ",
            "\n    previewCatalogSyncScope: ",
            0xede6_296b_5074_82f5,
        ),
        (
            SURFACE_READ,
            "export async function readCatalogPrimaryWorkbenchDeferredSourceOptions(",
            "\n}\n",
            0xde34_5bf3_ed4b_d389,
        ),
        (
            SURFACE_READ,
            "async function selectedProviderSourceOptionPages(",
            "\nclass CatalogSourceOptionPageTimeoutError ",
            0x7544_7150_3607_24ef,
        ),
        (
            SURFACE_READ,
            "const SOURCE_OPTIONS_UNAVAILABLE =",
            "\nfunction withSourceOptionPageTimeout<",
            0xb48d_63e6_d480_b869,
        ),
        (
            SURFACE_READ,
            "function sourceOptionPageError(",
            "\nfunction sourceOptionRefusalBody(",
            0x44c3_5d42_3656_3333,
        ),
        // What an import of the chosen set would ask for.
        (
            SURFACES,
            "  app.get(\"/workbench-surfaces/daily/import-preview\",",
            "\n  });\n",
            0xe031_25ae_7c24_02da,
        ),
        (
            SURFACES,
            "    previewIntegrationImport:",
            "\n        : undefined,\n",
            0xe17f_35cb_ce37_ac62,
        ),
        (
            SURFACE_READ,
            "export async function readCatalogPrimaryWorkbenchDeferredImportPreview(",
            "\n}\n",
            0x26c9_a4c2_e90d_0264,
        ),
        (
            IMPORT_PREVIEW,
            "// Both the planned scope and the selected route",
            "\nexport class CatalogImportPreviewTimeoutError ",
            0x7878_034c_8c4c_9d13,
        ),
        (
            IMPORT_PREVIEW,
            "export function boundCatalogImportPreview<",
            "\n}\n",
            0x763e_e3a3_c253_c5ff,
        ),
        (
            JOBS,
            "  async function previewIntegrationImport(",
            "\n  }\n",
            0x8471_5109_8d5a_8319,
        ),
        (
            IMPORTS,
            "  async function resolveProviderAdapterImportTargets(",
            "\n  }\n",
            0x211f_177b_7e53_7fef,
        ),
        (
            IMPORTS,
            "  async function previewProviderAdapterIntegrationImportTargets(",
            "\n  }\n",
            0xa342_9699_fe01_a90d,
        ),
        (
            JOB_WORDS,
            "export function integrationImportPreviewTargetFromPlan(",
            "\n}\n",
            0x8bdd_6d51_2c3f_6278,
        ),
        (
            PLACE,
            "export const CATALOG_SCOPE_RECORD_QUERY_KEYS = [",
            "\nexport function catalogScopeDetailCommandSubmission(",
            0x42d2_50d7_8c97_c323,
        ),
        (
            PLACE,
            "function importScopeInsideScopeRecord(",
            "\nfunction setNullable(",
            0xf851_b265_f26b_cfba,
        ),
        (
            RUNS,
            "  async function previewCatalogSyncScope(",
            "\n  }\n",
            0x9282_0f8e_250b_9a37,
        ),
        (
            RUNS,
            "  async function listCatalogSyncUnitsNeedingCreditLimit(",
            "\n  }\n",
            0x7012_2ff2_f8fc_1f16,
        ),
        (
            SCOPES,
            "export async function listSourceObservationIntegrationScopes(",
            "\n}\n",
            0x4f18_3c9b_892b_f63a,
        ),
        (
            SCOPES,
            "function buildSourceObservationIntegrationScopeSummaryFilter(",
            "\n}\n",
            0x7205_f237_d4b6_b8af,
        ),
        (
            REVIEWS,
            "export async function getCatalogProviderProfileAuthoringModel(",
            "\n}\n",
            0x3614_2622_7576_39f9,
        ),
        (
            REVIEWS,
            "async function findCompetingActiveProfileVersion(",
            "\n}\n",
            0x09d8_01d6_3ed7_4044,
        ),
        (
            REVIEWS,
            "function authoringFixtureCasesForVersion(",
            "\n}\n",
            0x68c7_7e6a_0bf9_f040,
        ),
        (
            REVIEWS,
            "function toActivationReadiness(",
            "\n}\n",
            0x3d88_c215_584c_7b70,
        ),
        (
            REVIEWS,
            "function sourceMappingFingerprint(",
            "\n}\n",
            0xfa60_ed76_8c8c_3891,
        ),
        (
            REVIEWS,
            "function migrationEvidenceRequired(",
            "\n}\n",
            0xaa89_15f8_2396_9e46,
        ),
        (
            REVIEWS,
            "function hasMigrationEvidence(",
            "\n}\n",
            0x292c_8554_eb6d_f548,
        ),
        // A quote of counts.
        (
            BATCH_ROUTES,
            "async function adminCountAccess(",
            "  app.post(\"/counts/acquire\"",
            0x54e6_77d7_e0bc_dc70,
        ),
        (
            BATCH_ROUTES,
            "  app.get(\"/counts/quote/:quoteId\"",
            "\n  });\n",
            0x4e50_c473_10fc_f428,
        ),
        (
            BATCH_COUNTS,
            "  async function resolve(selection: unknown) {",
            "  const engine = createCountAcquisition({",
            0xdf62_c768_55de_dc7a,
        ),
        (
            BATCH_COUNTS,
            "  const owner = (context: EventStoreContext) =>",
            "    acquireCounts: async ({",
            0xc9ca_fb5b_4d23_5aaf,
        ),
        (
            BATCH_COUNTS,
            "    getCountQuote: async (input: {",
            "    countSpend: (",
            0x0905_b262_72b3_f8bb,
        ),
        (
            BATCH_PLANNER,
            "export async function resolveScopeSyncCountMembership(",
            "\n}\n",
            0x0cf4_082f_af83_1e37,
        ),
        (
            QUOTES,
            "  async function quote(",
            "  async function acquire(",
            0xa753_0fc4_d398_1029,
        ),
        (
            COUNTS,
            "  async function blocked(",
            "\n  }\n",
            0xabe1_b529_2941_369b,
        ),
        (
            COUNTS,
            "  async function saveQuote(",
            "  async function approve(",
            0x645b_e03c_33fe_328f,
        ),
        (
            COUNTS,
            "  async function quoteDebits(",
            "\n  }\n",
            0x583a_d93f_fa23_f8ab,
        ),
        (
            COUNTS,
            "  async function preparationView(",
            "\n  }\n",
            0xfd84_fd01_f415_c5b0,
        ),
        (
            SCRYDEX,
            "export function scrydexCountQuery(",
            "\n}\n",
            0xc2e4_a644_996f_67b5,
        ),
        // A quote that is paid for.
        (
            BATCH_ROUTES,
            "  app.post(\"/counts/acquire\"",
            "\n  });\n",
            0x0071_2102_ceac_fbb8,
        ),
        (
            BATCH_COUNTS,
            "  const engine = createCountAcquisition({",
            "  const owner = (context: EventStoreContext) =>",
            0x84fb_8867_413c_fde8,
        ),
        (
            BATCH_COUNTS,
            "    acquireCounts: async ({",
            "    getCountQuote: async (input: {",
            0x21c8_0e5a_7606_adb9,
        ),
        (
            QUOTES,
            "  async function acquire(",
            "",
            0xb370_9245_d532_a2eb,
        ),
        (
            COUNTS,
            "  async function approve(",
            "  async function allocationConflict(",
            0x4722_0d91_5ebc_39c6,
        ),
        (
            BATCH_COUNTS,
            "function stagingPeriod(",
            "\n}\n",
            0x3aa2_871a_9af0_358e,
        ),
        (
            COUNTS,
            "  async function periodAdmission(",
            "\n  }\n",
            0xd60d_9403_ee81_85f7,
        ),
        (
            COUNTS,
            "  async function claim(",
            "  async function quoteState(",
            0xf0de_da41_a70a_90b4,
        ),
        (
            SPEND,
            "export class CountPeriodCapRefused extends Error {",
            "\n}\n",
            0x0e8a_a192_aba7_c775,
        ),
        (
            PERIODS,
            "export const scrydexPeriodReserveSchema = z",
            "\n  .strict();\n",
            0x275a_564e_9036_14fb,
        ),
        (
            SCRYDEX,
            "export async function acquireScrydexPageOneCount(",
            "\n}\n",
            0xbf2b_2aa3_cfb4_b7e0,
        ),
        (
            SCRYDEX,
            "function scrydexUrl(",
            "\n}\n",
            0xeb13_8492_3979_830f,
        ),
        (
            SCRYDEX,
            "function scrydexBaseUrl(",
            "\n}\n",
            0xe50a_c103_a23c_20b6,
        ),
        // A provider that is refreshed now.
        (
            DISCOVERY,
            "  app.post(\"/refresh-schedule/:providerKey/run\"",
            "\n  app.get(\"/scope-observations\"",
            0x1a9b_b8c0_20e4_4b0c,
        ),
        // A batch.
        (
            BATCH_ROUTES,
            "  app.post(\"/preview\", async (c) => {",
            "  app.get(\"/:batchId\"",
            0x4f4e_41a3_4ded_63ee,
        ),
        (
            BATCH_ROUTES,
            "export function parsePreviewRequest(",
            "",
            0xe815_583f_9872_0804,
        ),
        (
            BATCH_RUNTIME,
            "  async function resolveConfirmation(",
            "  async function cancel(input: {",
            0x7825_2bd5_9190_97f4,
        ),
        (
            BATCH_COUNTS,
            "    reserveBatch: (",
            "",
            0xd99d_e4a2_a2cc_1f52,
        ),
        (
            BATCH_PLANNER,
            "export function createScopeSyncBatchPlanner(",
            "export async function resolveScopeSyncCountMembership(",
            0x45b9_30f6_bab8_a301,
        ),
        (
            BATCH_PLANNER,
            "async function resolveScopeRecords(",
            "",
            0xb377_c33a_cd9c_51f7,
        ),
        (
            BATCH,
            "export function normalizeScopeSyncBatchSelection(",
            "export function scopeSyncBatchStatusFromUnits(",
            0x940b_3559_b980_a9be,
        ),
        (
            BATCH,
            "export const defaultScopeSyncBatchBudget",
            "export type ScopeSyncBatchBlocker",
            0xac27_02eb_6641_5e8c,
        ),
        (
            BATCH,
            "function aggregateNullableEstimates(",
            "",
            0x2f3c_ba0c_3caf_f396,
        ),
        (
            SET_FACTS,
            "export type ProposalSetFacts =",
            "",
            0x8726_43b3_d6e1_1ec0,
        ),
        (
            TCGDEX_CLIENT,
            "const SET_FACTS_TIMEOUT_MS =",
            "\nexport async function fetchTcgdexSetObservationPayloads(",
            0x30ed_e1d0_eec2_0d4c,
        ),
        (
            TCGDEX_CLIENT,
            "function expansionAbbreviation(",
            "\n}\n",
            0xf02b_d78c_ce37_7e38,
        ),
        (
            TCGDEX_CLIENT,
            "function requireTcgdexConnector(",
            "\n}\n",
            0x65a3_e4ae_5c83_7aa2,
        ),
        (
            TCGDEX_CLIENT,
            "function tcgdexUrl(",
            "\n}\n",
            0xb3bc_eed6_f9df_fb7b,
        ),
        (
            RUNTIME,
            "      readTcgdexSetFacts: async (",
            "\n      queryIntegrationOptions:",
            0x5f90_2153_479f_7f88,
        ),
        (
            RUNTIME,
            "function assertTcgdexOptionListAllowed(",
            "\n}\n",
            0x5e3b_c42d_ea79_84e1,
        ),
        (
            TELLS,
            "  async function requireCatalogImportProfileVersion(",
            "\n  }\n",
            0x8cd5_529e_6416_40b9,
        ),
        (
            DISCOVERY_TOOLS,
            "  const createScopes: McpToolHandler =",
            "\n  };\n",
            0x82b9_9b70_b619_788c,
        ),
    ];
    let moved = pins.into_iter().filter_map(|(source, from, to, pinned)| {
        let now = hash(&part(source, from, to));
        (now != pinned).then(|| format!("{from} is now {now:#x}"))
    });
    assert_eq!(moved.collect::<Vec<_>>(), Vec::<String>::new());
}

#[test]
fn scrydex_is_asked_where_the_typescript_asks_it() {
    let address = "const scrydexAccountBaseUrl = \"https://api.scrydex.com/account/v1\";";
    assert_eq!(SCRYDEX.matches(address).count(), 1);
}

/// Each text of the page that has something put in.
#[test]
fn the_words_are_those_of_the_typescript() {
    let words = crate::overview::words();
    let audit = words.profile_audit;
    for (name, says) in [
        ("job.summary", words.job_summary),
        ("profile.created", audit.created),
        ("profile.lifecycle", audit.lifecycle),
        ("profile.sections.edited", audit.edited),
    ] {
        let line = format!(
            "  \"catalog.features.sourceObservations.api.adminControlPlaneOverview.{name}\":\n    \"{says}\",\n"
        );
        assert!(WORDS.replace('\r', "").contains(&line), "{line}");
    }
}

#[test]
fn an_operators_session_is_offered_where_the_typescript_offers_it() {
    let provider = crate::workbench::OF_A_SESSION;
    let line = format!("export const operatorSessionProviderKey = \"{provider}\";\n");
    assert!(SESSION.replace('\r', "").contains(&line), "{line}");
}

#[test]
fn the_refusals_of_the_workbench_are_those_of_the_typescript() {
    use crate::workbench::{NO_LOCATION, NO_SURFACE};
    for (name, says) in [("surface", NO_SURFACE), ("location", NO_LOCATION)] {
        let line = format!(
            "  \"catalog.features.sourceObservations.api.route.workbench.{name}.invalid\":\n    \"{says}\",\n"
        );
        assert!(WORDS.replace('\r', "").contains(&line), "{line}");
    }
}

/// A quote is held to every column of a scope, as the table has them.
#[test]
fn a_quote_reads_every_column_of_a_scope() {
    let table = part(
        SCOPE_TABLE,
        "CREATE TABLE IF NOT EXISTS catalog_scope_records (",
        "  CHECK (",
    );
    let columns = table
        .lines()
        .skip(1)
        .filter_map(|line| line.split_whitespace().next());
    let read = crate::counts::RECORDS.split(',').map(str::trim);
    let read = read.filter_map(|one| one.rsplit(' ').next());
    let read = read.filter(|name| !name.contains(['\'', '(']));
    assert_eq!(read.collect::<Vec<_>>(), columns.collect::<Vec<_>>());
}
