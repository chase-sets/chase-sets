//! The TypeScript this crate follows. Where one of these texts changes, so may what belongs here.
const PLANNER: &str = include_str!("../../../catalog-sync-scope-planner.ts");
const COORDINATES: &str = include_str!("../../../tcgplayer/sealed-request-coordinates.ts");
const SET_NAMES: &str =
    include_str!("../../../../../../operator-session/domain/extension/set-names/contract.ts");
const CARDS: &str =
    include_str!("../../../../../../operator-session/domain/extension/card-products/contract.ts");
const PROTOCOL: &str =
    include_str!("../../../../../../operator-session/domain/extension/protocol.ts");
const TCGPLAYER: &str = include_str!("../../../tcgplayer/adapter.ts");
const DOMAINS: &str = include_str!("../../../../../../scope-registry/domain/contract.ts");
const RUNTIME: &str = include_str!("../../../../runtime.ts");
const REFERENCE_CARDS: &str = include_str!("../../../../provider-adapters/reference-cards.ts");
const SCRYDEX: &str = include_str!("../../../scrydex/adapter.ts");
const TCGDEX: &str = include_str!("../../../tcgdex/adapter.ts");
const MTGJSON: &str = include_str!("../../../mtgjson/adapter.ts");
const LORCANAJSON: &str = include_str!("../../../lorcanajson/adapter.ts");
const LORCAST: &str = include_str!("../../../lorcast/adapter.ts");
const SCRYFALL: &str = include_str!("../../../scryfall/adapter.ts");
const CHAMPIONSHIPS: &str = include_str!("../../../scryfall/championship-decks.ts");
const YGOPRODECK: &str = include_str!("../../../ygoprodeck/adapter.ts");
const YGOJSON: &str = include_str!("../../../ygojson/adapter.ts");

#[test]
fn the_rules_are_the_incumbent_text() {
    const PLAN: &str = "    async planImport(scope";
    const PLAN_END: &str = "\n    },\n";
    // Each is from its first mark up to its second.
    let pins = [
        (
            PLANNER,
            "export function catalogSetNamesProductLineId(",
            "export type CatalogSyncScopeReferenceKind",
            0xc494_b4bc_8016_fb03,
        ),
        (
            PLANNER,
            "export async function previewCatalogSyncProviderParticipation(",
            "export function normalizeCatalogSyncScope(",
            0xcf80_5d04_74bf_fd62,
        ),
        (
            PLANNER,
            "export function normalizeCatalogSyncScope(",
            "async function appendProviderReadinessBlockers(",
            0xbb57_daf3_c3c3_fe8a,
        ),
        (
            PLANNER,
            "function isActiveProviderProfileVersion(",
            "function readLanguageCode(",
            0xf9f1_953f_f06b_6e19,
        ),
        (
            COORDINATES,
            "export function sealedRequestProductLine(",
            "export type SealedRequestCoordinates",
            0x54d9_13e3_4c75_ccab,
        ),
        (
            COORDINATES,
            "function namesSetOf(",
            "export async function resolveSealedRequestCoordinates(",
            0xcddd_5f26_f441_bb45,
        ),
        (PROTOCOL, "const providerId = ", "\n", 0x5290_7e7f_a65b_c209),
        (
            PROTOCOL,
            "export function isCatalogObservationRequest(",
            "\n}\n",
            0xb8ca_92d1_b9fc_c5c1,
        ),
        (
            SET_NAMES,
            "export const tcgplayerSetNameUnits",
            "\n]);\n",
            0x7675_89fd_e8d7_ba28,
        ),
        (
            CARDS,
            "const cardProductGames",
            "\n);\n",
            0x0b54_7011_3a97_b193,
        ),
        (
            TCGPLAYER,
            "export const tcgplayerExtensionSealedProductUnitKeys",
            "\n]);\n",
            0xc83a_80a4_9478_e731,
        ),
        (
            DOMAINS,
            "export const catalogScopeProductDomains",
            "export const catalogScopeRecordKinds",
            0xc885_161d_9307_e0fa,
        ),
        (
            DOMAINS,
            "export function normalizeCatalogScopeProductDomain(",
            "\n}\n",
            0x064f_8926_18ee_ebb9,
        ),
        (
            RUNTIME,
            "  const providerAdapterRegistry = new ProviderAdapterRegistry([",
            "\n  ]);\n",
            0xf6f1_8b73_0884_de08,
        ),
        (REFERENCE_CARDS, PLAN, PLAN_END, 0xb3e2_7574_eb98_5646),
        (SCRYDEX, PLAN, PLAN_END, 0x7b7c_8c8c_1522_595f),
        (
            SCRYDEX,
            "const scrydexCardPageSize",
            "const scrydexExpansionSelect",
            0xf996_14a1_0657_e8f7,
        ),
        (
            SCRYDEX,
            "async function scrydexOptionCacheIdentity(",
            "export async function readScrydexCountSource(",
            0x1d41_2c72_34c4_bdc4,
        ),
        (
            SCRYDEX,
            "function planScrydexSetImport(",
            "async function fetchScrydexExpansions(",
            0x729c_eaa2_49a0_f199,
        ),
        (
            SCRYDEX,
            "function assertScrydexOnePieceUnit(",
            "function scrydexOnePieceOnlyUnitKeys(",
            0x4a49_f1f1_ba6d_6a52,
        ),
        // What an import is called and asks for, as its preview tells it.
        (
            SCRYDEX,
            "const scrydexCardSelect =",
            "\nconst scrydexSealedSelect",
            0x6289_243a_cf13_b650,
        ),
        (
            SCRYDEX,
            "const scrydexSealedSelect =",
            "\n",
            0x2e16_6470_71f6_4b01,
        ),
        (
            SCRYDEX,
            "function normalizePlanSegment(",
            "\n}\n",
            0xf957_32f6_3611_b46d,
        ),
        (
            YGOPRODECK,
            "function normalizePlanSegment(",
            "\n}\n",
            0xf957_32f6_3611_b46d,
        ),
        (TCGDEX, PLAN, PLAN_END, 0x9016_749d_95d8_fd5b),
        (MTGJSON, PLAN, PLAN_END, 0x29b9_8517_9e6c_8819),
        (LORCANAJSON, PLAN, PLAN_END, 0xfb76_e32b_43d4_dc1a),
        (
            LORCANAJSON,
            "function isLorcanajsonSetFileCode(",
            "\n}\n",
            0x3b36_6f83_4692_ff69,
        ),
        (LORCAST, PLAN, PLAN_END, 0x172c_3ea4_09a3_d199),
        (
            LORCAST,
            "const LORCAST_SET_CODE",
            "\n",
            0x75fe_089e_daab_eebd,
        ),
        (
            LORCAST,
            "function lorcastUsageEstimate(",
            "\n}\n",
            0xe961_e7d7_e3aa_1520,
        ),
        (
            LORCAST,
            "function plannedSetCode(",
            "\n}\n",
            0x3d93_ff30_6fca_e27f,
        ),
        (SCRYFALL, PLAN, PLAN_END, 0x5c1b_f872_bcdd_8987),
        (
            CHAMPIONSHIPS,
            "const decksOfYears = new Map(",
            "\n/**\n * Why no set",
            0x603b_a520_4518_80d3,
        ),
        (
            CHAMPIONSHIPS,
            "export function setCodeRefusal(",
            "\n}\n",
            0xb6bb_82cc_58b0_2d31,
        ),
        (
            CHAMPIONSHIPS,
            "export function wholeChampionshipRefusal(",
            "\n}\n",
            0x5650_19c3_0db8_fb53,
        ),
        (
            CHAMPIONSHIPS,
            "export function mtgjsonCardsRefusal(",
            "\n}\n",
            0x9a2e_0609_0fb4_88e9,
        ),
        (YGOPRODECK, PLAN, PLAN_END, 0xc537_50bb_25bb_415f),
        (
            YGOPRODECK,
            "function requireSetIdentity(",
            "\n}\n",
            0xcd30_27f5_3e7c_8bc1,
        ),
        (YGOJSON, PLAN, PLAN_END, 0xbf9d_5043_4837_a58e),
        (YGOJSON, "const YGOJSON_ID", "\n", 0x00dd_9ce6_b044_1654),
        (
            YGOJSON,
            "function plannedSetId(",
            "\n}\n",
            0xdbff_11d2_275a_1cc0,
        ),
    ];
    let moved = pins
        .iter()
        .enumerate()
        .filter_map(|(place, &(text, from, to, pin))| {
            let text = text.replace('\r', "");
            let start = text
                .find(from)
                .unwrap_or_else(|| panic!("no {from} in {place}"));
            let end = start + text[start..].find(to).unwrap();
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != pin).then(|| format!("{place}|{hash:#018x}"))
        });
    assert_eq!(moved.collect::<Vec<_>>(), Vec::<String>::new());
}
