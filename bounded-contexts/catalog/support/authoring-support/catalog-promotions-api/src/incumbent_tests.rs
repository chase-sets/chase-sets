//! The TypeScript whose answers these routes give. When one of these tests fails, compare the changed
//! TypeScript with this crate before the new value goes in. The rules themselves are pinned by the
//! runner that has them, in `src/promotion/text.rs`.

use crate::{
    admission::STALE,
    agents::tests::codes,
    detach::tests::refusals,
    reapply::NONE,
    starts::{AGAIN, BUSY, NEEDS_LIMIT, SINCE},
};

const ROUTES: &str = include_str!("../../../../features/catalog-items/api/route.ts");
const ITEM_AGENTS: &str = include_str!("../../../../features/catalog-items/api/mcp.ts");
const RUNTIME: &str = include_str!("../../../../features/catalog-items/api/runtime.ts");
macro_rules! observations {
    ($path:literal) => {
        include_str!(concat!("../../../../features/source-observations/", $path))
    };
}
const OBSERVED: &str = observations!("api/route.ts");
const EXCLUSION: &str = observations!("api/promotion/promotion-target-exclusion.ts");
const IDENTITY: &str = observations!("api/promotion/promotion-target-identity.ts");
const PREVIEWS: &str = observations!("api/route-modules/promotion-review-routes.ts");
const JOBS: &str = observations!("api/route-modules/bulk-review-job-routes.ts");
const SENT: &str = observations!("api/route-modules/route-helpers.ts");
const TOKEN: &str = observations!("api/promotion/promotion-preview-token.ts");
const DECIDES: &str = observations!("api/source-observation-promotion-reapply-runtime.ts");
const QUEUES: &str = observations!("api/source-observation-bulk-review-job-runtime.ts");
const IMPORTS: &str = observations!("api/source-observation-integration-job-runtime.ts");
const VERSIONS: &str =
    observations!("api/governance/catalog-integration-control-plane-readiness.ts");
const QUERIES: &str = observations!("read-model/queries.ts");
const WORDS: &str = observations!("ui/localization/locales/en/api-detail-mapping.ts");
const PROFILES: &str = observations!("api/route-modules/provider-profile-routes.ts");
const REVIEWS: &str = observations!("api/providers/provider-profile-review.ts");
const HARNESS: &str = observations!("api/providers/provider-profile-contract-harness.ts");
const STARTS: &str = observations!("api/route-modules/integration-job-routes.ts");
const OFFERED: &str = observations!("api/route-modules/provider-options-routes.ts");
const KEPT: &str = observations!("api/providers/provider-option-query-cache.ts");
const ASKED: &str = observations!("api/providers/provider-option-queries.ts");
const SCRYDEX: &str = observations!("api/providers/scrydex/adapter.ts");
const CHANGE: &str = include_str!("../../../runtime-support/concurrent-change.ts");

/// From the one place where a source says `from` to where it next says `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let end = rest.find(to).unwrap_or_else(|| panic!("no end of {from}"));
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
        (
            ROUTES,
            "  app.post(\"/:id/detach-promotion-target-references\",",
            "\n  });\n",
            0x59a5_9c37_63e6_d4e0,
        ),
        (
            ITEM_AGENTS,
            "      \"catalog.detach-promotion-target-reference\": ",
            "\n      // Publication hints",
            0x6884_aaa3_9c1e_aa9b,
        ),
        (
            ITEM_AGENTS,
            "const promotionTargetReference = ",
            "\nconst publish = ",
            0xa530_3728_b2bc_bcb0,
        ),
        (
            RUNTIME,
            "  const detachPromotionTargetReferences = async (",
            "\n  };\n",
            0xe25e_dc3d_8598_0142,
        ),
        (
            PREVIEWS,
            "  app.post(\"/bulk-promote/preview\",",
            "\n  });\n",
            0x6256_a188_2b56_1e17,
        ),
        (
            JOBS,
            "async function admitPromotion(",
            "\n}\n",
            0x262f_1dea_06c8_e1c2,
        ),
        (
            SENT,
            "export function parsePromotionScope(",
            "\n}\n",
            0xa269_6d44_55a8_cb4b,
        ),
        (
            SENT,
            "export function parsePromotionConfirmation(",
            "\n}\n",
            0x67f8_32f7_e6a8_6b09,
        ),
        (
            SENT,
            "export function parseObservationIds(",
            "\n}\n",
            0xc2f0_b719_866b_4396,
        ),
        (
            SENT,
            "export function parsePromoteAsDraft(",
            "\n}\n",
            0x2742_2e4f_e6eb_5797,
        ),
        (
            SENT,
            "export function parseValidationAfter(",
            "\n}\n",
            0xcf9b_8eb2_4940_bc37,
        ),
        (
            TOKEN,
            "export function sourceObservationPromotionPreviewToken(",
            "\n}\n",
            0x80bc_0182_478c_3727,
        ),
        (
            TOKEN,
            "function sortedRecord(",
            "\n}\n",
            0xaf21_c111_f681_5357,
        ),
        (
            DECIDES,
            "  async function validatePromotionSelection(",
            "\n  }\n",
            0x3390_3e37_d5ce_a6f0,
        ),
        (
            DECIDES,
            "  async function previewObservationDiagnostics(",
            "\n  }\n",
            0x5feb_8077_b7e6_1257,
        ),
        (
            DECIDES,
            "  async function previewPromotionSelection(",
            "\n  }\n",
            0x1993_8f6a_ad90_6d3b,
        ),
        (
            QUEUES,
            "  async function admitBulkPromotionJob(",
            "\n  }\n",
            0x82ca_62ec_92da_9b77,
        ),
        (
            QUEUES,
            "  async function enqueueBulkReviewJobIn(",
            "\n  }\n",
            0xe78e_5c68_cda6_8df4,
        ),
        (
            QUERIES,
            "export async function previewSourceObservationPromotionScope(",
            "\n}\n",
            0x81c9_a92f_75bd_5e6c,
        ),
        (
            QUERIES,
            "export async function previewSourceObservationPromotionIds(",
            "\n}\n",
            0x61de_d669_e42b_cb0c,
        ),
        (
            QUERIES,
            "async function countAndFingerprintSourceObservations(",
            "\n}\n",
            0x7774_065d_f92a_a2e1,
        ),
        (
            QUERIES,
            "export async function lockSourceObservationsForPromotion(",
            "\n}\n",
            0x5067_3ae3_e18e_d8c6,
        ),
        (
            QUERIES,
            "export async function listSourceObservationIdsForPromotionValidation(",
            "\n}\n",
            0xfab9_0a86_d80b_b33d,
        ),
        (
            JOBS,
            "  app.post(\"/reapply\",",
            "\n  });\n",
            0x66ef_ec6b_e5a9_0b84,
        ),
        (
            STARTS,
            "  app.post(\"/integration-jobs\",",
            "\n  });\n",
            0x85dc_188b_6f9b_e958,
        ),
        (
            STARTS,
            "  app.post(\"/catalog-sync-scope/runs\",",
            "\n  });\n",
            0x2c00_20f9_c72b_3974,
        ),
        (
            STARTS,
            "function isCatalogSyncScopeValidationError(",
            "\n}\n",
            0xa40f_96ad_99f9_311e,
        ),
        (
            SENT,
            "export function parseIntegrationJobScope(",
            "\n}\n",
            0x4967_b4cf_ead6_5fde,
        ),
        (
            SENT,
            "export function isIntegrationJobValidationError(",
            "\n}\n",
            0xeec2_01eb_cee4_be24,
        ),
        (
            SENT,
            "export function parseReapplyIntegrationScope(",
            "\n}\n",
            0x9943_924c_5c65_54a8,
        ),
        (
            SENT,
            "export function namesReapplyObservations(",
            "\n}\n",
            0xbad1_c07b_11cc_5380,
        ),
        (
            SENT,
            "export function promotionScopeToIntegrationScope(",
            "\n}\n",
            0xaae5_34fd_64d3_b7af,
        ),
        (
            SENT,
            "export function parseReapplyProfileMode(",
            "\n}\n",
            0x911e_dfb1_b10e_cf10,
        ),
        (
            QUEUES,
            "  async function snapshotSelectedReapplyProfiles(",
            "\n  }\n",
            0xabe5_169e_64d7_c9f1,
        ),
        (
            IMPORTS,
            "  async function enqueueIntegrationJob(",
            "\n  }\n",
            0x4b9c_19d5_94b6_1ba9,
        ),
        (
            VERSIONS,
            "  function integrationProfileSnapshotKey(",
            "\n  }\n",
            0xb386_9f3c_bf9a_4c03,
        ),
        (
            VERSIONS,
            "  function commonProfileSnapshot(",
            "\n  }\n",
            0x5889_9762_bf37_aef8,
        ),
        (
            QUERIES,
            "export async function listSourceObservationIdsForReapply(",
            "\n}\n",
            0x53db_c305_ca2e_f98c,
        ),
        (
            PROFILES,
            "  app.post(\"/provider-profiles/:providerKey/:profileVersion/activate\",",
            "\n  });\n",
            0x2303_fb18_0f77_5126,
        ),
        (
            PROFILES,
            "async function assertActivationRolloutAllowed(",
            "\n}\n",
            0x7db3_5a94_7c84_203b,
        ),
        (
            REVIEWS,
            "export async function activateCatalogProviderProfileVersionForReview(",
            "\n}\n",
            0x1b9c_13b7_ba18_558c,
        ),
        (
            REVIEWS,
            "async function assertImportEligibilityForActivation(",
            "\n}\n",
            0x6cb0_93e3_7220_785b,
        ),
        (
            REVIEWS,
            "async function assertFixtureHarnessForActivation(",
            "\n}\n",
            0x13a3_c701_8368_73bc,
        ),
        (
            REVIEWS,
            "async function assertMigrationEvidenceForActivation(",
            "\n}\n",
            0x97d9_1a14_0574_218d,
        ),
        (
            REVIEWS,
            "function isSourceObservationProfileVersion(",
            "\n}\n",
            0x0e47_e738_a633_53c1,
        ),
        (
            REVIEWS,
            "function hasMigrationEvidence(",
            "\n}\n",
            0x292c_8554_eb6d_f548,
        ),
        (
            HARNESS,
            "export async function validateCatalogProviderProfileFixtures(",
            "\nfunction profileStore(",
            0xcbf7_3fcf_68c1_af6c,
        ),
        (
            HARNESS,
            "function fixtureCaseSetsForVersion(",
            "\nfunction selectorMatchesVersion(",
            0xeace_867d_56d7_552a,
        ),
        (
            HARNESS,
            "function readPath(",
            "\n}\n",
            0x4c65_2601_2638_61e3,
        ),
        (
            OBSERVED,
            "  app.get(\"/integration-control-plane/rollout-evidence\",",
            "\n  });\n",
            0x8814_4070_0c7d_f865,
        ),
        (
            OFFERED,
            "export function integrationOptionQueryFromParams(",
            "\n}\n",
            0xd8e6_6837_59cd_1afb,
        ),
        (
            OFFERED,
            "export function integrationOptionQueryRefusal(",
            "\n}\n",
            0xa922_4a43_95fe_1934,
        ),
        (
            OFFERED,
            "  app.get(\"/integration-options\",",
            "\n  });\n",
            0xc37a_2e7a_6142_d604,
        ),
        (
            OFFERED,
            "function positiveIntegerQueryValue(",
            "\n}\n",
            0x107c_a35f_b92c_d944,
        ),
        (
            KEPT,
            "export async function queryCatalogProviderIntegrationOptionsWithCache(",
            "\n  try {\n",
            0xddfd_0b28_7b47_2dd5,
        ),
        (
            KEPT,
            "export function cacheKeyForProviderOptionQuery(",
            "\nfunction addSeconds(",
            0x34d7_1385_f3cb_04c0,
        ),
        (
            KEPT,
            "    async read(request) {",
            "\n    async write(",
            0xcf3d_e76a_29ad_b57b,
        ),
        (
            ASKED,
            "function admitProviderOptionQuery(",
            "\nexport async function listProviderIntegrationOptions(",
            0x35b8_50da_dd07_9f08,
        ),
        (
            ASKED,
            "  const providerAdmission = admitProviderOptionQuery(",
            "\n      cacheStore: ",
            0x5663_e0ad_f191_f908,
        ),
        (
            ASKED,
            "    telemetry?.recordProviderOptionQuery?.({\n      providerKey,\n      queryKind,\n      cacheStatus: \"error\",",
            "\n    throw error;",
            0x4e6b_7d4d_6988_6b20,
        ),
        (
            ASKED,
            "export function profileVersionForProviderOptionQuery(",
            "\n}\n",
            0x9768_1c4b_f035_83ef,
        ),
        (
            VERSIONS,
            "export function isActiveProviderOptionQueryProfileVersion(",
            "\n}\n",
            0xab45_1d8a_dede_254d,
        ),
        (
            SCRYDEX,
            "export function scrydexLorcanaCardOptionFingerprint(",
            "\n}\n",
            0x1f7c_2240_088d_f4e1,
        ),
        (
            CHANGE,
            "export function isConcurrentChange(",
            "\n}\n",
            0xf8c8_4dd1_549e_d124,
        ),
    ];
    let moved = pins.into_iter().filter_map(|(source, from, to, pinned)| {
        let now = hash(&part(source, from, to));
        (now != pinned).then(|| format!("{from} is now {now:#x}"))
    });
    assert_eq!(moved.collect::<Vec<_>>(), Vec::<String>::new());
}

#[test]
fn a_caller_reads_the_same_words() {
    let refused = part(ROUTES, "const DETACH_REFUSALS:", "\n]);\n");
    let mapped = refused.matches("promotion-target-detach-").count();
    assert_eq!(
        mapped, 3,
        "a refusal has words of its own that this crate does not know"
    );
    let stale = part(WORDS, "api.route.bulk.promotion.stale.preview\":", "\n  \"");
    assert!(stale.contains(&format!("\"{STALE}\"")));
    for (key, told) in [
        ("reapply.requires.selection.or.scope", NONE),
        ("import.again.invalid", AGAIN),
        ("previewed.at.required", SINCE),
        ("sync.run.busy", BUSY),
        ("import.again.credit.limit.required", NEEDS_LIMIT),
    ] {
        let words = part(WORDS, &format!("api.route.{key}\":"), "\n  \"");
        assert!(words.contains(&format!("\"{told}\"")), "{key}");
    }
    for words in refusals() {
        assert!(ROUTES.contains(&format!("\"{words}\"")), "{words}");
    }
    for code in codes() {
        let thrown = format!("new Error(\"{code}\")");
        assert!(EXCLUSION.contains(&thrown), "{code}");
    }
    assert!(IDENTITY.contains("const keyText = z.string().min(1).max(2048);"));
}
