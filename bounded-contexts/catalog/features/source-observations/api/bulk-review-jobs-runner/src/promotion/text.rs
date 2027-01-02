//! What a promotion does is what these texts say. A change of one belongs here too.
use crate::tests::moved;

const EXECUTION: &str = include_str!("../../../source-observation-promotion-execution.ts");
const MATCHER: &str = include_str!("../../../promotion/catalog-merge-candidate-matcher.ts");
const ROLLOUT: &str = include_str!("../../../governance/catalog-integration-rollout-controls.ts");
const PROFILES: &str = include_str!("../../../providers/provider-integration-profile-store.ts");
const REGISTRY: &str = include_str!("../../../providers/registry.ts");
const TCGDEX: &str = include_str!("../../../providers/tcgdex-client.ts");
const PRINTS: &str = include_str!("../../../providers/tcgdex/print-pictures.ts");
const CANDIDATES: &str = include_str!("../../../../domain/catalog-merge-candidate.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const ALIASES: &str = include_str!("../../../../../alias-equivalence/read-model/projection.ts");
const GOVERNANCE: &str = include_str!("../../../governance/catalog-integration-data-governance.ts");
const NORMALIZER: &str =
    include_str!("../../../promotion/provider-source-observation-normalizer.ts");
const REVIEWS: &str = include_str!("../../../source-observation-promotion-reapply-runtime.ts");
const READINESS: &str =
    include_str!("../../../governance/catalog-integration-control-plane-readiness.ts");
const QUERIES: &str = include_str!("../../../../read-model/queries.ts");
const ITEMS: &str = include_str!("../../../../../catalog-items/domain/domain.ts");
const WORDS: &str = include_str!("../../../../ui/localization/locales/en/api-detail-mapping.ts");
const SHOWN: &str = include_str!("../../../../../catalog-items/read-model/display-identity.ts");

/// A whole file, by its name.
macro_rules! whole {
    ($folder:literal, $file:literal, $pin:literal) => {
        (
            include_str!(concat!("../../../", $folder, $file)),
            "",
            $file,
            $pin,
        )
    };
}

#[test]
fn the_files_are_the_incumbent_text() {
    let pins = [
        whole!(
            "promotion/",
            "catalog-merge-candidate-application.ts",
            0x0591_bc2a_c81b_f537
        ),
        whole!("promotion/", "operator-picture.ts", 0xb408_1734_a3fb_dd5f),
        whole!(
            "promotion/",
            "pokemon-english-name-publication.ts",
            0xe1c4_6bec_fa4c_f642
        ),
        whole!(
            "promotion/",
            "english-print-rarity-source.ts",
            0x8666_3791_11ee_63fa
        ),
        whole!(
            "providers/tcgdex/",
            "english-print-rarity.ts",
            0x0edb_7050_e3e2_3a5a
        ),
        whole!(
            "providers/tcgdex/",
            "pokemon-card-english-name.ts",
            0x13b8_5314_0c70_4678
        ),
        whole!(
            "promotion/",
            "catalog-merge-candidate-promotion-diagnostics.ts",
            0x629c_002e_e243_ecae
        ),
        whole!(
            "promotion/",
            "catalog-merge-candidate-promotion-planner.ts",
            0x6762_8496_d506_30b7
        ),
        whole!(
            "promotion/",
            "promotion-display-identity.ts",
            0x916e_8bd8_c557_469b
        ),
        whole!(
            "promotion/",
            "promotion-image-fallback.ts",
            0x6184_99cb_4044_ed40
        ),
        whole!(
            "promotion/",
            "promotion-material-guards.ts",
            0x3c36_38e6_6f2b_d456
        ),
        whole!(
            "promotion/",
            "promotion-reference-canonicalization.ts",
            0x5937_7231_e817_1e72
        ),
        whole!(
            "promotion/",
            "promotion-reference-casing-data.ts",
            0x14f5_3de3_ce13_9d33
        ),
        whole!(
            "promotion/",
            "promotion-reference-locator.ts",
            0xca29_1e95_f062_dad8
        ),
        whole!(
            "promotion/",
            "promotion-target-discovery.ts",
            0x5644_c54f_1f46_26c1
        ),
        whole!(
            "promotion/",
            "promotion-target-exclusion.ts",
            0x3369_2a40_7b0d_6cd3
        ),
        whole!(
            "promotion/",
            "promotion-target-identity.ts",
            0x166d_0d86_e269_2031
        ),
        whole!(
            "promotion/",
            "promotion-target-indexes.ts",
            0x5c20_72e2_4bb5_d533
        ),
        whole!(
            "promotion/",
            "provider-duplicate-prevention-resolver.ts",
            0x1274_9fdd_699e_fccc
        ),
        whole!(
            "promotion/",
            "provider-reference-hierarchy-provisioner.ts",
            0x2420_8327_837c_3de7
        ),
        whole!(
            "promotion/",
            "source-observation-target-exclusion.ts",
            0x93e9_516a_5beb_8b33
        ),
        whole!(
            "",
            "source-observation-promotion-reference-hierarchy.ts",
            0x9634_6197_2c9a_a78d
        ),
        whole!("governance/", "integration-unit.ts", 0xb596_1983_8967_64ae),
        whole!(
            "providers/",
            "bounded-http-object.ts",
            0x05f5_24e4_f0ec_c9af
        ),
        whole!("providers/", "magic-finishes.ts", 0x5177_f1f4_51a9_cdee),
        whole!("providers/", "picture-hosts.ts", 0xf492_9781_674b_bee5),
        whole!(
            "seeding/",
            "product-asset-normalization.ts",
            0x8400_dc68_b3b1_d232
        ),
        whole!(
            "../../../support/runtime-support/",
            "product-assets.ts",
            0x9163_5538_81e3_978a
        ),
        whole!(
            "promotion/",
            "promotion-profile-authority.ts",
            0xe4c8_3f7f_cdfd_e530
        ),
        whole!(
            "promotion/",
            "provider-promotion-alias-planner.ts",
            0xaa2d_c032_db74_64eb
        ),
        whole!(
            "promotion/",
            "provider-promotion-alias-reader.ts",
            0xd716_60e9_1b7c_06f4
        ),
        whole!(
            "promotion/",
            "provider-promotion-alias-writer.ts",
            0x1478_1adf_7c59_1191
        ),
        whole!(
            "promotion/",
            "provider-promotion-command-planner.ts",
            0x9572_b4a4_86aa_6b7f
        ),
        whole!(
            "../../alias-equivalence/domain/",
            "alias.ts",
            0x1183_bd88_9ed5_dd29
        ),
        whole!(
            "../../alias-equivalence/domain/",
            "domain.ts",
            0x3e21_3bdb_8a2e_e527
        ),
    ];
    assert_eq!(moved(&pins), Vec::<String>::new());
}

#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            REVIEWS,
            "async function promoteAliasesForObservation(",
            "  // What a review will say of an observation",
            0x00ec_5831_0266_df5a,
        ),
        (
            READINESS,
            "async function findCatalogProfileVersionFromSnapshot(",
            "\n}\n",
            0x7828_ec32_4a65_f765,
        ),
        (
            READINESS,
            "async function requireCatalogPromotionProfileVersionForReapply(",
            "  function snapshotCatalogProfileVersion(",
            0x2ba8_5209_93e9_ad97,
        ),
        (
            EXECUTION,
            "function createCatalogDraftFromObservation(",
            "export function requireSourceObservationMappingContract(",
            0x5c2e_3d52_ad26_c5c1,
        ),
        (
            DOMAIN,
            "    case \"PromoteSourceObservation\":",
            "    case \"RejectSourceObservation\":",
            0xd223_dfe7_c585_7aa1,
        ),
        (
            DOMAIN,
            "function requirePromotable(",
            "function requireReviewable(",
            0x437a_a993_fe18_c167,
        ),
        (
            REVIEWS,
            "function revisionOf(",
            "function failedObservationReview(",
            0x154e_6ba9_fa2f_07cd,
        ),
        (
            ALIASES,
            "function upsertSourceObservationAliasCandidates(",
            "\n}\n",
            0x32d2_a54b_6f99_64f4,
        ),
        (
            GOVERNANCE,
            "export const CATALOG_ALIAS_SOURCE_GOVERNANCE_POLICY_VERSION",
            "\n",
            0x82b9_2ce9_1f8b_eb90,
        ),
        (
            GOVERNANCE,
            "export const catalogAliasSourceGovernancePolicies = [",
            "\n] as const",
            0x4b52_42ad_4f52_39b1,
        ),
        (
            GOVERNANCE,
            "function catalogAliasOfficialEnglishPrecedenceOrder(",
            "\n}\n",
            0x14e3_66fe_e070_b933,
        ),
        (
            NORMALIZER,
            "function hashJson(",
            "\n}\n",
            0x6fee_81da_1b54_738a,
        ),
        (
            NORMALIZER,
            "function catalogProviderSourceMappingFingerprint(",
            "\n}\n",
            0x0d3c_8ab3_45e5_c969,
        ),
        (
            QUERIES,
            "function getSourceObservationDetail(",
            "\n}\n",
            0x471b_4284_3a51_5031,
        ),
        (
            MATCHER,
            "const CANDIDATE_FIELD_SPECS:",
            "\n];\n",
            0x7ad7_278e_95ae_9d05,
        ),
        (
            MATCHER,
            "function extractMergeCandidateFieldValue(",
            "\n}\n",
            0xb655_32d6_fd81_4013,
        ),
        (
            MATCHER,
            "function mergeCandidateFieldValuesEqual(",
            "\n}\n",
            0x357f_aaa4_82d2_0d42,
        ),
        (
            MATCHER,
            "function candidateIdentityFor(",
            "\n}\n",
            0xb648_d822_4d71_26e0,
        ),
        (
            MATCHER,
            "export function catalogMergeCandidateFingerprint(",
            "\n}\n",
            0xd10d_b6b1_8ea3_8fa1,
        ),
        (
            MATCHER,
            "export function restatesFinish(",
            "\n}\n",
            0x279e_2e27_348c_1838,
        ),
        (
            MATCHER,
            "export function catalogMergeCandidateIdForFingerprint(",
            "\n}\n",
            0x4295_f556_b951_43a2,
        ),
        (
            MATCHER,
            "function distinguishingSealedProductName(",
            "\n}\n",
            0x7e81_64a2_a699_e9de,
        ),
        (
            MATCHER,
            "function identifiesSameProduct(",
            "\n}\n",
            0x3cd1_bb56_d90f_3e7a,
        ),
        (
            MATCHER,
            "function describesDifferentCards(",
            "\n}\n",
            0x36ba_1aca_0392_8039,
        ),
        (
            MATCHER,
            "function stringFact(",
            "\n}\n",
            0x8ee7_3854_2c3e_5e6c,
        ),
        (
            MATCHER,
            "function canonicalText(",
            "\n}\n",
            0x1406_2acd_8c97_0459,
        ),
        (
            ROLLOUT,
            "const CONTROL_PLANE_READ_ONLY_MESSAGE",
            "\nfunction productionSignoffScope(",
            0x5787_eab2_5b4c_3a64,
        ),
        (
            ROLLOUT,
            "function productionSignoffScope(",
            "\n}\n",
            0x01ad_2143_5e5f_4697,
        ),
        (
            ROLLOUT,
            "function assertCatalogIntegrationProfileUnitAllowed(",
            "\n}\n",
            0xa919_34f8_4344_801f,
        ),
        (
            ROLLOUT,
            "function createCatalogIntegrationRolloutControlPolicyFromEnv(",
            "\n}\n",
            0x3730_2154_1248_bc2e,
        ),
        (
            ROLLOUT,
            "function buildCatalogIntegrationRolloutControlSnapshot(",
            "\n}\n",
            0xae77_ab0d_b2ff_c5a4,
        ),
        (
            ROLLOUT,
            "function decideCatalogIntegrationRollout(",
            "\n}\n",
            0x2bf8_b413_7c9a_2139,
        ),
        (
            ROLLOUT,
            "function controlMatchesInput(",
            "\n}\n",
            0xa306_e6f0_9cd0_2a08,
        ),
        (
            ROLLOUT,
            "function providerScopeControl(",
            "function optionQueryControl(",
            0x39a4_8e66_025d_5754,
        ),
        (
            ROLLOUT,
            "function magicProductionSignoffControl(",
            "function workerControl(",
            0x3baf_2044_6351_9599,
        ),
        (
            ROLLOUT,
            "const rolloutEvidenceCapabilities = [",
            "\n}\n",
            0xd397_b600_d1a1_6766,
        ),
        (
            ROLLOUT,
            "function modeControl(",
            "function providerScopeControl(",
            0x82e4_267c_4602_e765,
        ),
        (
            ROLLOUT,
            "function optionQueryControl(",
            "function magicProductionSignoffControl(",
            0x108f_c48b_7ead_06f0,
        ),
        (
            ROLLOUT,
            "function workerControl(",
            "function scopeMatches(",
            0xd032_e05c_78ca_f161,
        ),
        (
            ROLLOUT,
            "function scopeMatches(",
            "function parseOptionQueryMode(",
            0x14c1_428a_e91d_8e30,
        ),
        (
            PROFILES,
            "async function listProfileVersions(",
            "\n}\n",
            0x63d6_deab_162d_9438,
        ),
        (
            PROFILES,
            "function rowToProfileVersion(",
            "\nfunction rowFromVersion(",
            0xd395_300c_2374_88d9,
        ),
        (
            PROFILES,
            "function parseJsonField<T>(",
            "\n}\n",
            0x65c2_5d75_e759_7399,
        ),
        (
            TCGDEX,
            "function normalizeTcgdexImageAsset(",
            "\n}\n",
            0x4c68_fecd_70e0_b223,
        ),
        (
            TCGDEX,
            "async function fetchPokemonTcgDataPicture(",
            "\n}\n",
            0x0508_95fc_15d0_6fbd,
        ),
        (
            TCGDEX,
            "async function fetchPrintPicture(",
            "\nfunction sanitizeTcgdexCardPayload(",
            0xa37a_212d_c7f8_5040,
        ),
        (
            PRINTS,
            "export const scrydexCardBack = ",
            "\n",
            0x60a2_c69c_1e05_2aa8,
        ),
        (
            TCGDEX,
            "const PICTURE_TIMEOUT_MS = ",
            "\n}\n",
            0xc3de_5e6a_d80e_33af,
        ),
        (
            REGISTRY,
            "function getCatalogProviderIntegrationProfileVersion(",
            "\n}\n",
            0xbc09_7cfe_56ca_99cb,
        ),
        (
            REGISTRY,
            "function catalogProviderProfileVersionIngestionUnitKey(",
            "\n}\n",
            0x83c3_36df_5ac8_5b90,
        ),
        (
            REGISTRY,
            "function catalogProviderProfileVersionsCompete(",
            "\n}\n",
            0xaa94_480f_c7bc_46a7,
        ),
        (
            REGISTRY,
            "function sameCatalogProviderProfileVersionIdentity(",
            "\n}\n",
            0xff98_c1dc_b3da_0a44,
        ),
        (
            CANDIDATES,
            "    case \"PlanCatalogMergeCandidatePromotion\": {",
            "export const evolveCatalogMergeCandidate:",
            0x7432_dcb4_4d66_f7f3,
        ),
        (
            CANDIDATES,
            "    case \"PromoteCatalogMergeCandidate\": {",
            "    case \"SplitCatalogMergeCandidate\": {",
            0x0943_9564_105f_00d8,
        ),
        (
            CANDIDATES,
            "function requireApprovedForApplication(",
            "\n}\n",
            0x5756_e823_9ef9_dc4c,
        ),
        (
            CANDIDATES,
            "function normalizePromotionPlan(",
            "\n}\n",
            0xcab1_89a8_45ca_8b04,
        ),
        (
            CANDIDATES,
            "function normalizeConflictResolutionValues(",
            "\n}\n",
            0x954d_f1ca_9900_c1e2,
        ),
        (
            CANDIDATES,
            "function snapshotWithConflictResolutions(",
            "\n}\n",
            0xa567_2d4b_34e3_615d,
        ),
        (
            CANDIDATES,
            "function normalizeFieldProvenance(",
            "\n}\n",
            0x27d4_9b5f_e989_3f1c,
        ),
        (
            CANDIDATES,
            "function normalizeConflictResolutions(",
            "\n}\n",
            0xe3b6_a352_a9d8_f3d0,
        ),
        (
            CANDIDATES,
            "function promotedStatusReason(",
            "\n}\n",
            0xf40e_c625_8fc1_72e4,
        ),
        (
            CANDIDATES,
            "function requireConflictResolutionsForBlockingConflicts(",
            "\n}\n",
            0xbbff_149a_524a_39d5,
        ),
        (
            DOMAIN,
            "function normalizeKey(",
            "\nfunction normalizeExternalReferences(",
            0x0aa9_54a4_f302_a8b6,
        ),
        (
            DOMAIN,
            "export const catalogNaturalKeyNormalizationContract = {",
            "\n} as const",
            0x00e8_009b_0e7e_ddb4,
        ),
        (
            ROLLOUT,
            "function parseRolloutMode<TAllowed extends string>(",
            "\n}\n",
            0xe5b2_a89a_2b83_f92a,
        ),
        (
            ROLLOUT,
            "function catalogIntegrationProviderKeySet(",
            "\n}\n",
            0x4a27_e705_3afe_f5ff,
        ),
        (
            ROLLOUT,
            "function isProductionLikeCatalogIntegrationEnvironment(",
            "\n}\n",
            0xc337_08ed_8567_1df7,
        ),
        (
            ROLLOUT,
            "function normalizeProductionSignoffReference(",
            "\n}\n",
            0xa3b1_1565_8846_65d5,
        ),
        (
            NORMALIZER,
            "function unreadableScryfallName(",
            "\n}\n",
            0x81f3_1a6f_528a_7246,
        ),
        (
            ITEMS,
            "function normalizeDisplayIdentityResolvedData(",
            "\n}\n",
            0x3637_48e4_2dc6_b455,
        ),
        (
            WORDS,
            "  \"catalog.features.sourceObservations.api.promotion.itemChanged\":",
            "\",\n",
            0x9253_c835_bdfe_ce2b,
        ),
        (
            SHOWN,
            "export function catalogItemOwnDisplayIdentity(",
            "\n}\n",
            0x314e_c250_2cec_3875,
        ),
    ];
    assert_eq!(moved(&pins), Vec::<String>::new());
}
