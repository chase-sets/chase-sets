//! The TypeScript this crate follows. Where one of these texts changes, so may what belongs here.
const JOBS: &str = include_str!("../../../source-observation-integration-job-runtime.ts");
const IMPORTS: &str = include_str!("../../../source-observation-provider-import-runtime.ts");
const SERIALIZED: &str = include_str!("../../../source-observation-job-serialization.ts");
const RUNS: &str = include_str!("../../../source-observation-catalog-sync-run-runtime.ts");
const SCOPES: &str = include_str!("../../../../../scope-sync-state/read-model/queries.ts");
const SCOPE_STATES: &str = include_str!("../../../../../scope-sync-state/domain/state.ts");
const VERSIONS: &str =
    include_str!("../../../governance/catalog-integration-control-plane-readiness.ts");
const REGISTRY: &str = include_str!("../../../providers/registry.ts");
const EXECUTION: &str = include_str!("../../../source-observation-promotion-execution.ts");
const MAPPING: &str = include_str!("../../../providers/provider-mapping-interpreter.ts");
const NORMALIZED: &str =
    include_str!("../../../promotion/provider-source-observation-normalizer.ts");
const LANDS: &str = include_str!("../../../promotion/magic-basic-land-rarity.ts");
const CHUNKS: &str = include_str!("../../../../domain/source-observation-payload-chunks.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const SCRYFALL: &str = include_str!("../../../providers/scryfall/adapter.ts");
const TCGDEX: &str = include_str!("../../../providers/tcgdex/adapter.ts");
const LORCAST: &str = include_str!("../../../providers/lorcast/adapter.ts");
const LORCANAJSON: &str = include_str!("../../../providers/lorcanajson/adapter.ts");
const SCRYDEX: &str = include_str!("../../../providers/scrydex/adapter.ts");
const SCRYDEX_PRINTINGS: &str = include_str!("../../../providers/scrydex/one-piece-printings.ts");
const SEALED_FORM: &str = include_str!("../../../providers/sealed-product-form.ts");
const MTGJSON: &str = include_str!("../../../providers/mtgjson/adapter.ts");
const YGOJSON: &str = include_str!("../../../providers/ygojson/adapter.ts");
const YGOPRODECK: &str = include_str!("../../../providers/ygoprodeck/adapter.ts");
const MTGJSON_SET: &str = include_str!("../../../../domain/mtgjson-set-summary.ts");
const FINISHES: &str = include_str!("../../../providers/magic-finishes.ts");
const OPTIONS: &str = include_str!("../../../providers/provider-option-query-resolver.ts");
const QUERIES: &str = include_str!("../../../providers/provider-option-queries.ts");
const TCGDEX_CLIENT: &str = include_str!("../../../providers/tcgdex-client.ts");
const SHARED: &str = include_str!(
    "../../../../../../../../contracts/tcgplayer-market-observations/option-vocabulary.ts"
);
const PATIENT: &str = include_str!("../../../providers/patient-provider-read.ts");
const TCGDEX_CORRECTED: &str = include_str!("../../../providers/tcgdex/card-corrections.ts");
const TCGDEX_PRINTS: &str = include_str!("../../../providers/tcgdex/print-pictures.ts");
const TCGDEX_VARIANTS: &str = include_str!("../../../providers/tcgdex/card-variants.ts");
const NAMES_TAKEN: &str = include_str!("../../../providers/tcgdex-alias-intake.ts");
const NAMES: &str = include_str!("../../../providers/tcgdex-alias-extraction.ts");
const GOVERNED: &str = include_str!("../../../governance/catalog-integration-data-governance.ts");
const REFERENCES: &str =
    include_str!("../../../promotion/provider-external-reference-extractor.ts");
const GATHERED: &str = include_str!("../../../source-observation-merge-candidate-runtime.ts");
const MATCHER: &str = include_str!("../../../promotion/catalog-merge-candidate-matcher.ts");
const CANDIDATE: &str = include_str!("../../../../domain/catalog-merge-candidate.ts");
const PLACING: &str = include_str!("../../../providers/tcgplayer/placing-scope-mappings.ts");
const SEALED: &str = include_str!("../../../providers/tcgplayer/sealed-request-coordinates.ts");
const RELEASED: &str = include_str!("../../../providers/release-date-source.ts");
const OBSERVED: &str = include_str!("../../../../read-model/queries.ts");
const PRODUCT_LINES: &str = include_str!("../../../../read-model/integration-scope-summary.ts");
const PAID_IMPORTS: &str =
    include_str!("../../../../../scope-sync-batches/read-model/import-credits.ts");
const MAPPINGS: &str = include_str!("../../../../../provider-scope-mapping/read-model/queries.ts");
const SETTLED: &str = include_str!("../../../source-observation-settled-sync-units.ts");
const PLANNED: &str = include_str!("../../../providers/catalog-sync-scope-planner.ts");

#[test]
fn the_rules_are_the_incumbent_text() {
    // Each is from its first mark up to its second, or a whole file if the first is empty and the
    // second its name.
    let pins = [
        (
            JOBS,
            "function latestIntegrationJobOutcomes(",
            "\n}\n",
            0xd3b6_d0c9_5545_5e94,
        ),
        (
            JOBS,
            "function retiredProviderResult(",
            "\n}\n",
            0xad60_5bb3_dbd5_725a,
        ),
        (
            JOBS,
            "  async function saveIntegrationJobTurnProgress(",
            "\n  }\n",
            0x5481_00a0_22b0_026a,
        ),
        (
            JOBS,
            "  async function processNextIntegrationJob(",
            "\n  }\n",
            0x4fa1_89ce_d8b2_a5f3,
        ),
        (
            JOBS,
            "  async function processIntegrationImportJobTurn(",
            "\n  }\n",
            0xb97b_d522_ab61_cbf0,
        ),
        (
            JOBS,
            "  async function processProviderAdapterIntegrationImportJobTurn(",
            "\n  }\n",
            0xbf2d_9121_fc74_5dbe,
        ),
        (
            IMPORTS,
            "function isSameSourceRevision(",
            "\nexport async function linkReviewed",
            0xb85a_dafe_7747_0aba,
        ),
        (
            IMPORTS,
            "  async function observationsAlreadyRecordedBy(",
            "\n  }\n",
            0xe76a_0e51_6fe4_bd7d,
        ),
        (
            IMPORTS,
            "  async function resolveProviderAdapterImportTargets(",
            "\n  }\n",
            0x211f_177b_7e53_7fef,
        ),
        (
            IMPORTS,
            "  async function importProviderAdapterIntegrationTarget(",
            "\n  }\n",
            0xef96_ccc6_7f49_d166,
        ),
        (
            IMPORTS,
            "export async function linkReviewedCatalogItemReferences(",
            "\n}\n",
            0x953e_4094_bdfe_ca94,
        ),
        (
            IMPORTS,
            "  function withoutMergeCandidateReason(",
            "\n  }\n",
            0x1697_90a9_4229_d7b6,
        ),
        (
            IMPORTS,
            "  function reviewedEvidenceChangedReason(",
            "\n  }\n",
            0xd3f8_2245_3eeb_14dd,
        ),
        (
            GATHERED,
            "  async function persistCatalogMergeCandidatesFromObservations(",
            "\n  async function dispatchCatalogMergeCandidateCommand(",
            0xae9c_8737_8a77_8dd4,
        ),
        (
            GATHERED,
            "  async function commitAtReadVersions(",
            "\n  }\n",
            0x9ae5_6ad4_7026_adc4,
        ),
        (
            GATHERED,
            "export function recordedSourceObservationRow(",
            "\n}\n",
            0xe64e_323e_c87a_0528,
        ),
        (
            GATHERED,
            "const MATCHER_IDENTITY_FINGERPRINT",
            "\nfunction uniqueTrimmedIds(",
            0xe948_7b10_b67d_04fb,
        ),
        (MATCHER, "", "the matcher", 0x4139_b0a1_126d_f455),
        (
            CANDIDATE,
            "    case \"CreateCatalogMergeCandidate\": {",
            "\n    case \"AddObservationToCatalogMergeCandidate\"",
            0x11b0_2b99_50bc_0a54,
        ),
        (
            CANDIDATE,
            "export const evolveCatalogMergeCandidate:",
            "\nfunction requireApprovedForApplication(",
            0x9b96_5365_b297_dd4d,
        ),
        (
            CANDIDATE,
            "function requireRefreshable(",
            "\n}\n",
            0x8cb3_d262_55be_c858,
        ),
        (
            CANDIDATE,
            "function normalizeReviewSnapshot(",
            "\nfunction normalizeReviewActor(",
            0xdcc3_9127_53c6_258a,
        ),
        (
            CANDIDATE,
            "function membershipChanges(",
            "\n}\n",
            0xdc2c_4df1_5a60_732b,
        ),
        (
            CANDIDATE,
            "function statusForSnapshot(",
            "\n}\n",
            0xd4a6_d643_c0f2_549c,
        ),
        (PLACING, "", "whose sets are placed", 0x9b28_f7e6_050b_9430),
        (
            SEALED,
            "",
            "the sets of sealed products",
            0x1cda_3b1f_c8fc_83ec,
        ),
        (
            RELEASED,
            "",
            "whose release date it is",
            0x91df_f948_f531_02f5,
        ),
        (
            OBSERVED,
            "export async function listCatalogMergeCandidateIdsForScopeRecords(",
            "\n}\n",
            0xeeae_eaa8_55d9_e588,
        ),
        (
            OBSERVED,
            "export async function listSourceObservationsByIds(",
            "\n}\n",
            0x692c_7209_76f7_858c,
        ),
        (
            MAPPINGS,
            "export async function listAcceptedProviderScopeMappingsForProviders(",
            "\n}\n",
            0xd3b0_b1ca_19f3_c488,
        ),
        (
            SERIALIZED,
            "function integrationJobOperatorStatus(",
            "\n}\n",
            0xf67a_59b0_6ae4_9ccf,
        ),
        (
            SERIALIZED,
            "export function toSourceObservationIntegrationJobEventSnapshot(",
            "\n}\n",
            0xc09d_0a78_a812_3873,
        ),
        (
            SERIALIZED,
            "export function toClaimedSourceObservationIntegrationJob(",
            "\n}\n",
            0xc08c_a609_26a2_ed08,
        ),
        (
            SERIALIZED,
            "export function normalizeIntegrationJobScope(",
            "\n}\n",
            0x5313_8a31_5c3b_df2f,
        ),
        (
            SERIALIZED,
            "export function summarizeIntegrationJobOutcomes(",
            "\n}\n",
            0xe77b_567a_ea15_d30a,
        ),
        (
            SERIALIZED,
            "export function bulkProgress(",
            "\n}\n",
            0x6cc4_bee2_f6d1_af48,
        ),
        (
            SERIALIZED,
            "export function catalogScopeSyncStateDescriptor(",
            "\n}\n",
            0xd1cf_3584_35b1_433e,
        ),
        (
            SERIALIZED,
            "export function catalogScopeSyncStateChildScope(",
            "\n}\n",
            0x4c80_537a_e845_eafe,
        ),
        (
            SERIALIZED,
            "export function childExecutionScopesMatch(",
            "\n}\n",
            0x672e_4f3b_3b51_1939,
        ),
        (
            RUNS,
            "export function recordCatalogScopeSyncFailureForLinkedJob(",
            "\n}\n",
            0xae13_726c_ed93_46ae,
        ),
        (
            RUNS,
            "  async function recordCatalogScopeSyncStateForChildJob(",
            "\n  }\n",
            0xce62_7b12_f07e_4821,
        ),
        (
            SCOPES,
            "export async function upsertCatalogScopeSyncUnitState(",
            "\n}\n",
            0xe152_d95f_78b7_2541,
        ),
        (
            SCOPES,
            "export async function failCatalogScopeSyncUnitsLinkedToJob(",
            "\n}\n",
            0xebbc_828b_e8b0_c648,
        ),
        (
            SCOPE_STATES,
            "export function deriveCatalogScopeSyncUnitState(",
            "\n}\n",
            0x7b33_9be3_279c_1068,
        ),
        (
            SCOPE_STATES,
            "export function computeCatalogSyncScopeKey(",
            "\nfunction assertNeverStatus(",
            0xf46d_3cba_f0dc_f7d1,
        ),
        (
            VERSIONS,
            "export function isActiveSourceObservationImportProfileVersion(",
            "\n}\n",
            0xa566_ff4e_c027_3878,
        ),
        (
            VERSIONS,
            "  async function requireCatalogImportProfileVersion(",
            "\n  async function requireCatalogReapplyActiveProfileVersion(",
            0xc6ed_a15d_e539_4d0c,
        ),
        (
            REGISTRY,
            "export function catalogProviderProfileVersionIngestionUnitKey(",
            "\n}\n",
            0xed3a_ca6f_3963_7b84,
        ),
        (
            REGISTRY,
            "export function selectActiveCatalogProviderProfileVersion(",
            "\n}\n",
            0x6fe0_ae2e_4ef5_25e1,
        ),
        (
            EXECUTION,
            "export function requireSourceObservationMappingContract(",
            "\n}\n",
            0xf4a3_9fe4_02f5_93f6,
        ),
        (MAPPING, "", "the mapping", 0x360f_cf95_7ae2_a662),
        (NORMALIZED, "", "the normalizer", 0xdde2_3266_3d37_cf6e),
        (
            LANDS,
            "",
            "the rarity of a basic land",
            0x6aa3_1072_f32e_0ba5,
        ),
        (CHUNKS, "", "the parts of a payload", 0x6615_e099_7ba9_03d4),
        (
            DOMAIN,
            "export const catalogNaturalKeyNormalizationContract",
            "\n}",
            0x00e8_009b_0e7e_ddb4,
        ),
        (
            DOMAIN,
            "    case \"RecordSourceObservation\":",
            "\n    case \"",
            0x38ba_f537_ba82_98d3,
        ),
        (
            DOMAIN,
            "export const evolveSourceObservation:",
            "\nfunction requireObserved(",
            0xbbaa_344b_0c85_f6ca,
        ),
        (
            DOMAIN,
            "function recordEventData(",
            "\nfunction normalizeExternalReferences(",
            0x6a97_f7d3_3bd1_73f1,
        ),
        (
            SCRYFALL,
            "    async planImport(scope) {",
            "\n    async getCredentialReadiness(",
            0x1561_0305_aadb_abf8,
        ),
        (
            SCRYFALL,
            "async function fetchScryfallCard(",
            "\nasync function fetchScryfallBulkData(",
            0xb2f4_86e0_901b_ea6f,
        ),
        (
            SCRYFALL,
            "function diagnosticTransportCode(",
            "\nfunction cardOptionItem(",
            0x86ec_8e83_13dc_0712,
        ),
        (
            SCRYFALL,
            "function scryfallEnvelope(",
            "\nfunction optionalMetadata(",
            0x7e15_9f15_b21a_d893,
        ),
        (
            MTGJSON,
            "    async planImport(scope) {",
            "\n    async getCredentialReadiness(",
            0x7785_4f49_2483_698e,
        ),
        (
            MTGJSON,
            "async function fetchMtgjsonSet(",
            "\nfunction findMtgjsonCard(",
            0x85a3_dc13_7806_83a6,
        ),
        (
            MTGJSON_SET,
            "export const MTGJSON_SET_SUMMARY_FIELDS",
            "\nfunction isRecord(",
            0x80c7_5079_2ee3_eb7d,
        ),
        (FINISHES, "", "magic-finishes.ts", 0x5177_f1f4_51a9_cdee),
        (
            SCRYDEX,
            "const scrydexOnePieceBaseUrl =",
            "\nconst scrydexUsageLagDiagnostic",
            0x6266_55c9_92de_80fe,
        ),
        (
            SCRYDEX,
            "    async *fetchPayloads(plan, fetchOptions) {",
            "\n    async getCredentialReadiness(",
            0xcafd_cf9c_3123_c2bc,
        ),
        (
            SCRYDEX,
            "function planScrydexSetImport(",
            "\nfunction scrydexBulkFirstUsageEstimate(",
            0x29f4_056a_6022_9dd5,
        ),
        (
            SCRYDEX,
            "async function fetchScrydexExpansions(",
            "\nfunction validateScrydexPaginationPage(",
            0xfda9_13bf_2e9a_bc84,
        ),
        (
            SCRYDEX,
            "function validateScrydexPaginationPage(",
            "\nexport function scrydexCountQuery(",
            0x4f4f_a84e_3ab3_0d3c,
        ),
        (
            SCRYDEX,
            "async function scrydexTransportError(",
            "\nfunction expansionOptionItem(",
            0xf7e6_1061_3026_34e1,
        ),
        (
            SCRYDEX,
            "function mapScrydexImportCard(",
            "\nfunction scrydexAccountUrl(",
            0x9f6f_e3bf_14a4_5391,
        ),
        (
            SCRYDEX,
            "function scrydexBaseUrl(",
            "\nfunction requireScrydexCredentials(",
            0xaeb3_9af1_2544_2c28,
        ),
        (
            SCRYDEX,
            "function scrydexProductDomainForUnit(",
            "\nfunction scrydexOnePieceOnlyUnitKeys(",
            0x655c_c796_d350_d22e,
        ),
        (
            JOBS,
            "      beforeProviderRequest: async () => {",
            "\n      runImportSideEffect: createSourceObservationSideEffectRunner(jobContext),",
            0x9adf_8131_f4e0_b8d9,
        ),
        (
            SCRYDEX,
            "async function scrydexOptionCacheIdentity(",
            "\nasync function readScrydexCardEstimate(",
            0x1ef1_c83d_3f3f_801c,
        ),
        (
            SCRYDEX,
            "async function cacheScrydexCardObservation(",
            "\nfunction planScrydexSetImport(",
            0x7bef_d8e4_d977_2f33,
        ),
        (
            SCRYDEX,
            "function scrydexBulkFirstUsageEstimate(",
            "\nfunction selectedFieldList(",
            0x4a9a_09fb_9eaf_7f82,
        ),
        (
            SCRYDEX,
            "async function getScrydexUsageReadiness(",
            "\nfunction secondsSince(",
            0x4529_a4e2_7e50_8095,
        ),
        (
            SCRYDEX,
            "async function fetchScrydexJson(",
            "\nasync function scrydexTransportError(",
            0xa912_343d_dc2d_40c6,
        ),
        (
            SCRYDEX,
            "function cardOptionItem(",
            "\nfunction mapScrydexImportCard(",
            0xffc9_9187_5c65_5712,
        ),
        (
            SCRYDEX,
            "function requireString(",
            "\nfunction sanitizeScrydexUsage(",
            0x8867_e3e9_724b_476f,
        ),
        (
            PAID_IMPORTS,
            "export const activePaidImportsSql = ",
            "
/**
 * A worker that stalled",
            0xb7f4_382a_8d56_9ebf,
        ),
        (
            SCRYDEX_PRINTINGS,
            "",
            "one-piece-printings.ts",
            0x9936_dd15_9564_a347,
        ),
        (
            SEALED_FORM,
            "",
            "sealed-product-form.ts",
            0xa1d2_78f9_2228_cabe,
        ),
        (
            LORCAST,
            "// Listed codes are a number",
            "\nexport function createLorcastProviderAdapter(",
            0x9f10_6f21_4595_7764,
        ),
        (
            LORCAST,
            "    async planImport(scope) {",
            "\n    async getCredentialReadiness(",
            0x5723_7341_3f8e_1a2b,
        ),
        (
            LORCAST,
            "async function fetchLorcastSet(",
            "\nfunction setOptionFromLorcastSet(",
            0x90e0_0598_0368_cb36,
        ),
        (
            LORCAST,
            "function compactSetSourcePayload(",
            "\nfunction findLorcastCard(",
            0x71fd_d167_e173_3263,
        ),
        (
            LORCAST,
            "function lorcastSetUrl(",
            "\nfunction assertLorcastUnit(",
            0x4d76_2b44_3977_8bd5,
        ),
        (
            LORCAST,
            "// Lorcast lists sets by code,",
            "\nfunction requireString(",
            0x058e_7c79_8252_d902,
        ),
        (
            LORCAST,
            "function lorcastUsageEstimate(",
            "\n}\n",
            0xe961_e7d7_e3aa_1520,
        ),
        (
            SERIALIZED,
            "export function providerUsageEvidenceFromImportPlan(",
            "\n}\n",
            0x4bbe_d9da_4238_8561,
        ),
        (
            LORCANAJSON,
            "const DEFAULT_LORCANAJSON_FETCH_TIMEOUT_MS",
            "\nconst LORCANAJSON_PROMO_GROUPING_ESTIMATE_REASON",
            0xbbf9_446d_cd55_d91a,
        ),
        (
            LORCANAJSON,
            "const LORCANAJSON_PROMO_GROUPING_ESTIMATE_REASON =",
            "\n\nexport function createLorcanajsonProviderAdapter(",
            0x1f48_c834_4040_7c45,
        ),
        (
            LORCANAJSON,
            "    async planImport(scope) {",
            "\n    async getCredentialReadiness(",
            0x0e46_a529_afbc_39ea,
        ),
        (
            LORCANAJSON,
            "async function fetchLorcanajsonAllCards(",
            "\nfunction setOptionFromAllCardsEntry(",
            0x33c7_f866_b824_9ae7,
        ),
        (
            LORCANAJSON,
            "function assertLorcanajsonPromoGroupingCode(",
            "\nfunction findLorcanajsonCard(",
            0x5038_24d6_18ae_463f,
        ),
        (
            LORCANAJSON,
            "function lorcanajsonSetUrl(",
            "\nfunction assertLorcanajsonUnit(",
            0x219a_0b06_58ca_ad9f,
        ),
        (
            YGOJSON,
            "const YGOJSON_ID =",
            "\ntype YgojsonLocalizedText",
            0xbca7_f9fd_83b2_01ba,
        ),
        (
            YGOJSON,
            "    async planImport(scope) {",
            "\n    async getCredentialReadiness(",
            0x6f89_9a16_9d38_7ef5,
        ),
        (
            YGOJSON,
            "async function fetchJson<T>(",
            "\nfunction ygojsonName(",
            0x0434_ada5_50ba_cfa4,
        ),
        (
            YGOJSON,
            "// YGOJSON lists sets by id,",
            "\nfunction requireString(",
            0x5a4b_f3db_1c74_eda6,
        ),
        (
            YGOPRODECK,
            "    async planImport(scope) {",
            "\n    async getCredentialReadiness(",
            0x9a03_99c4_e988_13a7,
        ),
        (
            YGOPRODECK,
            "async function fetchYgoprodeckCardSets(",
            "\nfunction cardOptionItem(",
            0x4507_e4aa_dcf3_ba5b,
        ),
        (
            YGOPRODECK,
            "function sanitizeYgoprodeckCard(",
            "\nfunction assertYgoprodeckUnit(",
            0xacf3_ef44_62cb_c51b,
        ),
        (
            YGOPRODECK,
            "function requireSetIdentity(",
            "\nfunction optionalMetadata(",
            0x30eb_ae61_9eee_3c6a,
        ),
        (
            TCGDEX,
            "    async planImport(scope) {",
            "\n    async getTransportDiagnostics(",
            0x21e1_6f55_ad85_9e3a,
        ),
        (
            TCGDEX_CLIENT,
            "export async function fetchTcgdexSetObservationPayloads(",
            "\n/** An id+name pair",
            0x6613_7b8f_95bc_3dde,
        ),
        (
            TCGDEX_CLIENT,
            "async function toObservations(",
            "\nexport async function normalizeTcgdexImageAsset(",
            0x0c2c_bd15_a6a3_464e,
        ),
        (
            TCGDEX_CLIENT,
            "function sanitizeTcgdexCardPayload(",
            "\nfunction toJsonValue(",
            0xc453_e85a_62db_6863,
        ),
        (
            TCGDEX_CLIENT,
            "async function fetchJson<",
            "\nfunction requireTcgdexConnector(",
            0xbef7_6152_2928_6641,
        ),
        (PATIENT, "", "patient-provider-read", 0x5898_a54f_2cbe_b9b2),
        (
            TCGDEX_CLIENT,
            "/** An id+name pair",
            "\nfunction toExpansionOption(",
            0x9cdf_a602_8e0d_86be,
        ),
        (
            TCGDEX_CLIENT,
            "export async function fetchTcgdexExpansionOptions(",
            "\nasync function toObservations(",
            0x385c_9fff_e58e_fc41,
        ),
        (
            TCGDEX,
            "  if (optionKind === \"expansions\"",
            "\n  }\n",
            0xa795_a06a_47ad_ea4f,
        ),
        (
            TCGDEX,
            "function toOptionItem(",
            "\n}\n",
            0x3d43_8797_8b37_6a0b,
        ),
        (
            OPTIONS,
            "export async function listCatalogProviderIntegrationOptionsFromProfiles(",
            "\n}\n",
            0x0d84_5604_a1ec_4440,
        ),
        (
            OPTIONS,
            "function mapOptionRecords(",
            "\n}\n",
            0x5a1a_1ad1_9aca_bb30,
        ),
        (
            OPTIONS,
            "function stringForMapping(",
            "\nfunction unsupportedQueryError(",
            0xde0f_5a6b_88d9_bbdb,
        ),
        (
            OPTIONS,
            "function valueAtPath(",
            "\n}\n",
            0x4833_eb17_cdb3_2a1e,
        ),
        (
            QUERIES,
            "export function tcgdexExpansionOptionRecord(",
            "\n}\n",
            0xc1b3_7703_fa6e_4a45,
        ),
        (
            IMPORTS,
            "  async function listProviderImportTargetOptions(",
            "\n  }\n",
            0x5d41_a2b1_09f7_d39c,
        ),
        (
            TCGDEX_CLIENT,
            "function tcgdexUrl(",
            "\n}\n",
            0xb3bc_eed6_f9df_fb7b,
        ),
        (
            SHARED,
            "export function tcgplayerSharedProductKey(",
            "\n}\n",
            0x56b6_77a1_f915_d47e,
        ),
        (
            TCGDEX_CORRECTED,
            "",
            "the corrections",
            0xd5c4_ce3f_a1e0_ab11,
        ),
        (
            TCGDEX_PRINTS,
            "",
            "the pictures of single prints",
            0xe59f_f244_5038_89b6,
        ),
        (
            TCGDEX_CLIENT,
            "function buildImageDisclaimer(",
            "\n}\n",
            0x0000_0000_0000_0002,
        ),
        (TCGDEX_VARIANTS, "", "the variants", 0x8fe4_409f_3a20_6f82),
        (REFERENCES, "", "the references", 0xc47c_6c98_68fe_23ad),
        (
            NAMES_TAKEN,
            "",
            "the names that are kept",
            0xce53_d839_1021_6006,
        ),
        (
            NAMES,
            "",
            "the names of an observation",
            0x51c5_560a_005c_46fe,
        ),
        (
            GOVERNED,
            "export function decideCatalogAliasAcceptance(",
            "\n}\n",
            0x94d6_beb8_0cd2_5fb0,
        ),
        (
            IMPORTS,
            "  async function ingestAliasCandidatesForImportedTarget(",
            "\n  }\n",
            0xbdb4_a6bd_787e_1d05,
        ),
        (
            JOBS,
            "function unitObservationKind(",
            "\n}\n",
            0x34d8_305e_5700_0087,
        ),
        (
            JOBS,
            "function integrationScopeToObservationScope(",
            "\n}\n",
            0x08ff_7df6_a5f5_7979,
        ),
        (
            JOBS,
            "  async function listIntegrationWorkUnitsForJob(",
            "\n  }\n",
            0x8575_a5ba_3978_726e,
        ),
        (
            JOBS,
            "  async function processIntegrationReapplyWorkUnit(",
            "\n  }\n",
            0x7461_4a50_e01b_91a0,
        ),
        (
            JOBS,
            "  async function integrationParentUpdateFromWorkUnits(",
            "\n  }\n",
            0x5adc_073d_ed9b_8406,
        ),
        (
            JOBS,
            "  async function processIntegrationReapplyJobTurn(",
            "\n  }\n",
            0x2c77_e622_39e6_3c3e,
        ),
        (
            SERIALIZED,
            "export function integrationReapplyOutcomeFromBulkOutcome(",
            "\n}\n",
            0x859d_2ced_12ff_6e4c,
        ),
        (
            EXECUTION,
            "export function requireIntegrationJobReapplyProfileMode(",
            "\n}\n",
            0x51e6_d41c_3d00_a89a,
        ),
        (
            EXECUTION,
            "export async function defaultSourceObservationImportProviderKey(",
            "\n}\n",
            0xee4d_4a36_7ff0_7a9c,
        ),
        (
            QUERIES,
            "export function defaultSourceObservationImportProviderKeyFromVersions(",
            "\n}\n",
            0xa5f7_07b7_b252_c507,
        ),
        (
            VERSIONS,
            "export async function findCatalogProfileVersionFromSnapshot(",
            "\n}\n",
            0x4b48_6922_9b45_d8e9,
        ),
        (
            OBSERVED,
            "export async function listSourceObservationIdsForReapply(",
            "\n}\n",
            0x53db_c305_ca2e_f98c,
        ),
        (
            OBSERVED,
            "function normalizeSourceObservationFilterScope(",
            "\n}\n",
            0xfa7c_676f_4691_a50c,
        ),
        (
            OBSERVED,
            "function buildSourceObservationFilter(",
            "\n}\n",
            0x6515_658c_4af0_6750,
        ),
        (
            OBSERVED,
            "function reapplyStatusesForScope(",
            "\n}\n",
            0xbbe5_893d_8fb8_efd0,
        ),
        (
            PRODUCT_LINES,
            "export function sourceObservationProductLineIdExpression(",
            "\n}\n",
            0x4ab9_f220_c2e2_694e,
        ),
        (
            SERIALIZED,
            "export function selectedCatalogSyncRunUnits(",
            "\n}\n",
            0xfe31_eb3e_6f63_64b3,
        ),
        (
            SERIALIZED,
            "export function catalogSyncRunIdempotencyKey(",
            "\n}\n",
            0xe580_113b_beaf_b6f9,
        ),
        (
            SERIALIZED,
            "export function catalogSyncRunFanoutProgress(",
            "\n}\n",
            0xb197_c85b_fc9d_d833,
        ),
        (
            SERIALIZED,
            "export function recordFromUnknownStringRecord(",
            "\n}\n",
            0x193a_929d_620a_6c88,
        ),
        (
            SERIALIZED,
            "export function stableJsonStringify(",
            "\n}\n",
            0xbd4a_55f0_1cc4_9ec7,
        ),
        (
            SETTLED,
            "export function catalogSyncUnitMayBeSkipped(",
            "\n}\n",
            0x7a5b_535b_5882_95c4,
        ),
        (
            SETTLED,
            "export function catalogSyncUnitIsSettled(",
            "\n}\n",
            0xd235_85fa_b28b_7245,
        ),
        (
            SETTLED,
            "export function catalogSyncUnitScopeKeys(",
            "\n}\n",
            0x6c3f_8751_c32b_ca30,
        ),
        (
            SCOPE_STATES,
            "export function catalogScopeSyncUnitIsFastForwardable(",
            "\n}\n",
            0x761c_abc8_dd9b_21a0,
        ),
        (
            PLANNED,
            "export function catalogSyncProviderConsumesCredits(",
            "\n}\n",
            0xdde1_4557_8336_5235,
        ),
        (
            PLANNED,
            "export function catalogSyncUnitIsFreeToRepeat(",
            "\n}\n",
            0xc666_1d2e_573d_8623,
        ),
        (
            VERSIONS,
            "export function profileConnectorSourceVersion(",
            "\n}\n",
            0x5254_4c02_91d2_aec0,
        ),
        (
            VERSIONS,
            "  function snapshotCatalogProfileVersion(",
            "\n  }\n",
            0x7dea_03cb_e1f5_5543,
        ),
        (
            VERSIONS,
            "  function integrationProfileSnapshotKey(",
            "\n  }\n",
            0xb386_9f3c_bf9a_4c03,
        ),
    ];
    let moved = pins.iter().filter_map(|&(text, from, to, pin)| {
        let text = text.replace('\r', "");
        let start = text.find(from).unwrap();
        let end = match from {
            "" => text.len(),
            _ => start + text[start..].find(to).unwrap(),
        };
        let hash = text[start..end]
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
        (hash != pin).then(|| format!("{from}{to}|{hash:#018x}"))
    });
    assert_eq!(moved.collect::<Vec<_>>(), Vec::<String>::new());
}
