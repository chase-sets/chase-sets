//! The TypeScript this crate follows. Where one of these texts changes, so may what belongs here.
const JOBS: &str = include_str!("../../../worker-jobs.ts");
const SWEEP: &str = include_str!("../../../../../features/product-measures/api/runtime.ts");
const POSITIONS: &str =
    include_str!("../../../../../features/product-measures/read-model/sweeps.ts");
const MEASURES: &str =
    include_str!("../../../../../features/product-measures/read-model/queries.ts");
const RECOMPUTE: &str =
    include_str!("../../../../../features/catalog-items/read-model/display-identity-recompute.ts");
const IDENTITY: &str =
    include_str!("../../../../../features/catalog-items/read-model/display-identity.ts");
const ITEM: &str = include_str!("../../../../../features/catalog-items/domain/domain.ts");
const RECORD: &str = include_str!("../../../../../features/reference-data/domain/domain.ts");
const QUEUES: &str =
    include_str!("../../../../../features/alias-equivalence/read-model/alias-recompute.ts");
const ALIASES: &str =
    include_str!("../../../../../features/alias-equivalence/read-model/resolved-aliases.ts");
const LOCALES: &str = include_str!("../../../../../../../contracts/localization/core.ts");

#[test]
fn the_rules_are_the_incumbent_text() {
    // Each is from its first mark up to its second.
    let pins = [
        (
            JOBS,
            "async function readSourceHoldReason(",
            "\n}\n",
            0x6d0b_f177_7d49_4a8d,
        ),
        (
            JOBS,
            "export function createCatalogProductMeasureSweepRunners(",
            "\n}\n",
            0x2d78_4c08_0c3f_b1a3,
        ),
        (SWEEP, "const sweepPageSize = ", "\n", 0x4eeb_14d8_3b87_7fab),
        (
            SWEEP,
            "async function sweepProductMeasures(",
            "\n}\n",
            0x8855_f433_295e_3974,
        ),
        (
            SWEEP,
            "async function resolveCatalogItemMeasuresPastRaces(",
            "\n}\n",
            0x45b6_ba2c_0197_a680,
        ),
        (
            SWEEP,
            "async function loadNewestPublications(",
            "\n}\n",
            0x0600_ffae_31bb_19b8,
        ),
        (
            SWEEP,
            "async function resolveCatalogItemMeasures(",
            "\n}\n",
            0x6bf7_9129_4e21_ebe4,
        ),
        (
            SWEEP,
            "const catalogProductRowSql = ",
            "`;\n",
            0xd718_ccbe_9b27_3808,
        ),
        (
            POSITIONS,
            "const sweepVersion = ",
            "\n",
            0x0444_6d14_00eb_bafd,
        ),
        (
            POSITIONS,
            "export async function nextProductMeasureSweep(",
            "\n}\n",
            0x2c94_2609_9697_bde2,
        ),
        (
            POSITIONS,
            "export async function saveProductMeasureSweep(",
            "\n}\n",
            0x23e8_a106_b914_5afc,
        ),
        (
            MEASURES,
            "export async function listProductMeasureProfiles(",
            "\n}\n",
            0x89ca_bf55_68b6_798e,
        ),
        (
            MEASURES,
            "export function fieldValuesFromUnknown(",
            "\n}\n",
            0xdded_fb97_efc8_1939,
        ),
        (
            JOBS,
            "const DISPLAY_IDENTITY_RECOMPUTE_PASS = ",
            "\n",
            0x1d5f_9ba8_ac2c_9c02,
        ),
        (
            JOBS,
            "const ALIAS_RECOMPUTE_PASS = ",
            "\n",
            0xc6b5_cd82_2c21_28e8,
        ),
        (
            JOBS,
            "export function createCatalogDisplayIdentityRecomputeRunners(",
            "\n}\n",
            0x8874_c643_8c05_e6b4,
        ),
        (
            IDENTITY,
            "export const DISPLAY_IDENTITY_SOURCE_PROJECTIONS = ",
            "] as const",
            0x6c5c_952a_e6f5_0ac0,
        ),
        (
            RECOMPUTE,
            "export const DISPLAY_IDENTITY_ITEM_INPUT_EVENT_TYPES = ",
            "\n// Items wait",
            0xf38d_1d27_c759_97f7,
        ),
        (
            RECOMPUTE,
            "export async function processCatalogItemDisplayIdentityRecomputeBatch(",
            "\n}\n",
            0x0614_5836_5038_337b,
        ),
        (
            RECOMPUTE,
            "async function loadDisplayIdentityItem(",
            "\n}\n",
            0x642c_f173_8397_f753,
        ),
        (
            RECOMPUTE,
            "function isBehindItsStream(",
            "\n}\n",
            0xeeb8_5895_f6bf_0dc1,
        ),
        (
            RECOMPUTE,
            "async function publishDisplayIdentity(",
            "\n}\n",
            0x9bc1_1425_400c_0269,
        ),
        (
            RECOMPUTE,
            "async function lastPublishedCopyMatches(",
            "\n}\n",
            0x549c_1865_8e6e_1df6,
        ),
        (
            RECOMPUTE,
            "async function recordPublishedDisplayIdentityHash(",
            "\n}\n",
            0x66fb_8c09_dcff_9df4,
        ),
        (
            RECOMPUTE,
            "async function claimDisplayIdentityWork(",
            "\n}\n",
            0x780b_901e_875b_efb9,
        ),
        (
            RECOMPUTE,
            "async function markDisplayIdentityWorkCompleted(",
            "\n}\n",
            0x88a6_db2d_19f9_d326,
        ),
        (
            RECOMPUTE,
            "async function holdsDisplayIdentityClaim(",
            "\n}\n",
            0x315e_2104_afaa_72d4,
        ),
        (
            RECOMPUTE,
            "async function postponeDisplayIdentityWork(",
            "\n}\n",
            0xb51e_6085_822e_f583,
        ),
        (
            RECOMPUTE,
            "async function markDisplayIdentityWorkFailed(",
            "\n}\n",
            0x0ad0_0bf3_f23d_1a79,
        ),
        (
            ITEM,
            "case \"RecordCatalogItemDisplayIdentity\": {",
            "case \"SetCatalogItemTags\"",
            0x00f8_4309_b6f3_a911,
        ),
        (
            ITEM,
            "function normalizeDisplayIdentityResolvedData(",
            "\n}\n",
            0x3637_48e4_2dc6_b455,
        ),
        (
            ITEM,
            "function normalizeMissingTokens(",
            "\n}\n",
            0x3528_95c7_aedf_3a50,
        ),
        (
            ITEM,
            "function normalizeItemAliasesResolvedData(",
            "\n}\n",
            0xb59c_b5e5_554f_e938,
        ),
        (
            ITEM,
            "function normalizeResolvedAliasEntries(",
            "\n}\n",
            0xbc7c_3dbb_a5cb_0041,
        ),
        (
            RECORD,
            "case \"RecordReferenceRecordAliases\": {",
            "case \"PublishReferenceRecord\"",
            0x8a17_81f8_cf6a_adba,
        ),
        (
            RECORD,
            "function normalizeReferenceRecordAliasesResolvedData(",
            "\n}\n",
            0xc6a6_100c_8a9b_09a6,
        ),
        (
            QUEUES,
            "const RUNNING_CLAIM_EXPIRY_MS = ",
            "\n};\n",
            0x2730_ceeb_2025_cc4f,
        ),
        (
            QUEUES,
            "async function processAliasRecomputeBatch(",
            "\n}\n",
            0xdf70_770e_265f_3380,
        ),
        (
            QUEUES,
            "async function claimNextAliasWork(",
            "\n}\n",
            0xc837_bd36_9be6_0cea,
        ),
        (
            QUEUES,
            "async function holdsAliasWorkClaim(",
            "\n}\n",
            0xead1_bb9f_ac4d_b7a3,
        ),
        (
            QUEUES,
            "async function completeAliasWork(",
            "\n}\n",
            0x70d3_7eb1_1d2d_025d,
        ),
        (
            QUEUES,
            "async function postponeAliasWork(",
            "\n}\n",
            0xa778_1ec3_7c7f_2b90,
        ),
        (
            QUEUES,
            "async function failAliasWork(",
            "\n}\n",
            0x99ae_dff9_8696_3671,
        ),
        (
            ALIASES,
            "export const ALIAS_RESOLVER_VERSION = ",
            "\nexport type",
            0xa8f6_aa10_80a2_ed20,
        ),
        (
            ALIASES,
            "const TARGETS = ",
            "\nexport function",
            0xcd46_9218_247a_a5a7,
        ),
        (
            ALIASES,
            "export async function loadPublishedAliases(",
            "\n}\n",
            0x8464_f183_218d_b633,
        ),
        (
            ALIASES,
            "export async function resolveAliases(",
            "\n}\n",
            0x1f6f_48f3_be4d_1f25,
        ),
        (
            ALIASES,
            "export async function storeResolvedAliases(",
            "\n}\n",
            0x1c80_30c6_e621_1ba4,
        ),
        (
            ALIASES,
            "async function broadFlagsByAliasText(",
            "\n}\n",
            0xd3a8_9918_555c_7752,
        ),
        (
            ALIASES,
            "function toResolvedAliasEntry(",
            "\n}\n",
            0xb52d_6849_c596_a06e,
        ),
        (
            ALIASES,
            "function groupByLanguage<",
            "\n}\n",
            0xb5e9_3f13_479b_f356,
        ),
        (
            ALIASES,
            "function sortResolvedEntries<",
            "\n}\n",
            0xdb61_3d96_a749_843d,
        ),
        (
            ALIASES,
            "function resolvedAliasHash(",
            "\n}\n",
            0xd082_5216_a7ff_0e8e,
        ),
        (
            ALIASES,
            "function normalizeLanguageCode(",
            "\n}\n",
            0x212d_d2ea_5d94_4b79,
        ),
        (
            LOCALES,
            "export function normalizeLocaleCode(",
            "\n}\n",
            0x578c_4184_fee3_6928,
        ),
    ];
    let moved = pins.iter().filter_map(|&(text, from, to, pin)| {
        let text = text.replace('\r', "");
        let start = text.find(from).expect(from);
        let end = start + text[start..].find(to).expect(from);
        let hash = text[start..end]
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
        (hash != pin).then(|| format!("{from}|{hash:#018x}"))
    });
    assert_eq!(moved.collect::<Vec<_>>(), Vec::<String>::new());
}
