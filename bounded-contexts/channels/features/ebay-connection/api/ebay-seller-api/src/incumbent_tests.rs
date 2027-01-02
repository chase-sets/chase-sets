//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names.

use crate::{
    connecting, connection, labels, listings, missing, photos, sales, setup, signing_in, stock,
};

const ROUTE: &str = include_str!("../../route.ts");
const MATCHES: &str = include_str!("../../listing-matches.ts");
const MATCH_RULES: &str = include_str!("../../../domain/listing-matches.ts");
const LEGACY: &str = include_str!("../../../domain/legacy-listings.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const OAUTH: &str = include_str!("../../../domain/oauth.ts");
const ACCOUNTS: &str = include_str!("../../../read-model/closed-account.ts");
const SETTINGS: &str = include_str!("../../../domain/configuration.ts");
const RENEWALS: &str = include_str!("../../../read-model/refresh-schedule.ts");
const ORDERS: &str = include_str!("../../../../ebay-orders/api/runtime.ts");
const ORDER_RULES: &str = include_str!("../../../../ebay-orders/domain/orders.ts");
const REASON: &str = include_str!("../../../../ebay-orders/read-model/check-reason.ts");
const SALES: &str = include_str!("../../../../ebay-orders/read-model/store.ts");
const ADDED: &str = include_str!("../../../../ebay-orders/read-model/added-cards.ts");
const LABELS: &str = include_str!("../../../../ebay-listing-labels/api/runtime.ts");
const LABEL_RULES: &str = include_str!("../../../../ebay-listing-labels/domain/listing-labels.ts");
const LABEL_RUNS: &str = include_str!("../../../../ebay-listing-labels/read-model/store.ts");
const STOCK: &str = include_str!("../../../../ebay-listing-stock/api/runtime.ts");
const STOCK_RULES: &str = include_str!("../../../../ebay-listing-stock/domain/listing-stock.ts");
const STOCK_ROWS: &str = include_str!("../../../../ebay-listing-stock/read-model/store.ts");
const PHOTOS: &str = include_str!("../../../../ebay-listing-photos/api/runtime.ts");
const PHOTO_RULES: &str = include_str!("../../../../ebay-listing-photos/domain/listing-photos.ts");
const SLABS: &str = include_str!("../../../../ebay-listing-photos/read-model/slab-drafts.ts");
const PHOTO_ROWS: &str = include_str!("../../../../ebay-listing-photos/read-model/store.ts");
const ORIGINS: &str = include_str!("../../../../ebay-card-origins/api/runtime.ts");
const ORIGIN_ROWS: &str = include_str!("../../../../ebay-card-origins/read-model/store.ts");
const ORIGIN_SCHEMA: &str = include_str!("../../../../ebay-card-origins/read-model/schema.ts");
const NEW: &str = include_str!("../../../../ebay-publication/api/new-listings.ts");
const NEW_ROWS: &str = include_str!("../../../../ebay-publication/read-model/new-listings.ts");
const SETUP: &str = include_str!("../../setup-runtime.ts");
const SETUP_LISTS: &str = include_str!("../../setup-listing.ts");
const SETUP_LOCATIONS: &str = include_str!("../../setup-location.ts");
const SETUP_CHECK: &str = include_str!("../../new-setup-check.ts");
const SETUP_RULES: &str = include_str!("../../../domain/setup-selection.ts");
const SETUP_ITEMS: &str = include_str!("../../../domain/setup-material.ts");
const CONFIG: &str = include_str!("../../../../../../../deployables/platform-api/src/config.ts");

/// From `from` to before the first `to` after it, or to the end without one.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = match to {
        "" => rest.len(),
        to => rest.find(to).unwrap_or_else(|| panic!("no end of {from}")),
    };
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
        (
            ROUTE,
            "export function createEbayConnectionRoutes(",
            "  app.get(\"/connections/:id/listing-matches\"",
            0x1b11_86bc_4f9f_9b88,
        ),
        (
            ROUTE,
            "  app.get(\"/connections/:id/listing-labels\"",
            "  app.get(\"/connections/:id/listing-stock\"",
            0x2207_07a7_b658_7609,
        ),
        (ROUTE, "function safeError(", "", 0xcc51_1637_8476_8f37),
        (
            RUNTIME,
            "  const configured = ",
            "    return {\n      state: ",
            0x17ed_d5ec_a900_adc4,
        ),
        (
            RUNTIME,
            "  /** Refuses consent that a disconnect",
            "\n  return {\n",
            0xe767_a1db_8896_e6ca,
        ),
        (
            RUNTIME,
            "    consent: (publication: boolean)",
            "    async beforeConnectionLock(",
            0x4e24_be82_dfa1_5e6d,
        ),
        (RUNTIME, "    async detail(", "", 0xe6ce_740d_108f_1c62),
        (
            OAUTH,
            "export function hashOAuthState(",
            "\n}\n",
            0x8397_a312_8bac_4488,
        ),
        (
            OAUTH,
            "export function scopesForCapabilities(",
            "\n];\n",
            0xe614_14dd_ff41_52c7,
        ),
        (
            SETTINGS,
            "export function parseEbayOAuthConfiguration(",
            "\n}\n",
            0xe3af_d572_98c0_baf8,
        ),
        (
            RENEWALS,
            "export async function credentialRenewalStopped(",
            "\n}\n",
            0x3ec9_78b3_618a_69cf,
        ),
        (
            ORDERS,
            "    async answerOrder(",
            "\n  };\n",
            0x9329_696e_f895_bfbb,
        ),
        (ORDERS, "function parseAnswer(", "", 0x1afe_7db5_cfb5_f201),
        (ORDER_RULES, "const day = ", "\n", 0x5ffd_eed3_467b_0f2c),
        (
            ORDER_RULES,
            "  recheckBackMs: ",
            "\n",
            0x19ea_43b4_050f_2a0e,
        ),
        (
            REASON,
            "export const ebayOrderCheckReasonSql",
            "",
            0x75da_2c5b_d184_c651,
        ),
        (SALES, "const readLinkSql = ", "\n", 0xcb94_80ce_cc99_55aa),
        (
            SALES,
            "export async function readEbaySalesStatus(",
            "",
            0xcb6e_7778_570d_6b65,
        ),
        (
            LABELS,
            "  async function listingLabels(",
            "  /** Does the one thing",
            0xb1f3_2dcc_6bf5_01e5,
        ),
        (
            LABEL_RULES,
            "export const maximumLabels = ",
            "\n",
            0x1c89_5df5_12a0_2f39,
        ),
        (
            LABEL_RULES,
            "const token = (value: unknown)",
            "/** What is known",
            0x7752_6162_c59a_9d9f,
        ),
        (
            LABEL_RUNS,
            "export async function readLabelRun(",
            "export type LabelRunClaim",
            0x2145_e901_564f_79c0,
        ),
        (
            ROUTE,
            "  app.get(\"/connections/:id/new-listings\"",
            "  app.get(\"/connections/:id/listing-labels\"",
            0x43a9_2ef8_019b_e925,
        ),
        (
            ROUTE,
            "  app.get(\"/connections/:id/listing-matches\"",
            "  app.get(\"/connections/:id/new-listings\"",
            0x20c4_50a4_eb21_2b6f,
        ),
        (
            MATCHES,
            "export async function readEbayMatchState(",
            "\n}\n",
            0x961f_e6ee_300c_cdaa,
        ),
        (
            MATCHES,
            "  async function listingMatches(",
            "  async function processListingCheck(",
            0xb9e4_b65e_516e_dddb,
        ),
        (
            MATCH_RULES,
            "function token(",
            "\n}\n",
            0xdb55_8eb3_f730_559d,
        ),
        (
            MATCH_RULES,
            "export function parseMatchCommand(",
            "\n}\n",
            0xba08_3818_515c_3421,
        ),
        (
            LEGACY,
            "export const maximumAdoptions = ",
            "\n",
            0x68c8_8633_23a7_fbda,
        ),
        (
            ORIGINS,
            "function parseConfirmation(",
            "\n}\n",
            0x1024_9542_8a54_cdf2,
        ),
        (
            ORIGINS,
            "  const missingCards = (accountId: string)",
            "  async function processCardOrigins(",
            0x446e_1b4f_bc63_2732,
        ),
        (
            ORIGIN_ROWS,
            "export async function readMissingCards(",
            "\n}\n",
            0x1355_063d_9761_9aed,
        ),
        (
            ORIGIN_ROWS,
            "export async function confirmCardStillHere(",
            "\n}\n",
            0xc511_d0f2_1d7d_eb0c,
        ),
        (NEW, "const shownItems = ", "\n", 0x6159_f8a2_2f30_414c),
        (NEW, "function parseWanted(", "\n}\n", 0xefce_0106_4fcb_dbe2),
        (
            NEW,
            "  async function readState(",
            "  /** What these listings should say",
            0xcdd0_2c43_ed46_069c,
        ),
        (NEW, "function needsSetup(", "\n}\n", 0x2788_dd66_e596_9c05),
        (NEW, "function present(", "", 0x4d39_a041_6bcc_9820),
        (
            ROUTE,
            "  app.get(\"/connections/:id/listing-stock\"",
            "  app.get(\"/connections/:id/listing-photos\"",
            0x45a0_8fc7_7e02_fae0,
        ),
        (STOCK, "const addMs = ", "\n", 0x9c3e_b5ba_dbdd_91ba),
        (
            STOCK,
            "  async function listingStock(",
            "  /** Reads the list that waits longest.",
            0x0608_9974_e085_45ec,
        ),
        (
            STOCK_RULES,
            "export const maximumStockListings = ",
            "\n",
            0xf412_d0a4_1f5c_c810,
        ),
        (
            STOCK_RULES,
            "export const shownStockListings = ",
            "\n",
            0x9c7b_bc7e_21b1_3efe,
        ),
        (
            STOCK_RULES,
            "export const stockListSeconds = ",
            "\n",
            0xcd47_45b0_f1c1_5c92,
        ),
        (
            STOCK_RULES,
            "const shownTitles = ",
            "/** ",
            0x4ccb_5ae8_6926_649e,
        ),
        (
            STOCK_RULES,
            "export const slabIdentity = ",
            "export type StockPick",
            0xe3de_7841_d59f_3f02,
        ),
        (
            STOCK_RULES,
            "const token = (value: unknown)",
            "export const stockStatuses",
            0x7656_9efa_e894_e966,
        ),
        (
            STOCK_ROWS,
            "export async function settleStockRow(",
            "\n}\n",
            0xad60_b9c7_1fe1_d630,
        ),
        (
            PHOTO_ROWS,
            "export async function requestPhotosWithCards(",
            "\n}\n",
            0x6d6f_8076_0ce6_bab2,
        ),
        (
            ROUTE,
            "  app.get(\"/connections/:id/listing-photos\"",
            "  app.get(\"/connections/:id/setup\"",
            0xaa79_9e1e_3d38_2cce,
        ),
        (
            PHOTOS,
            "  async function listingPhotos(",
            "  /** Brings in photos for the seller",
            0xb06f_be42_abc0_7cdf,
        ),
        (
            PHOTO_RULES,
            "export const maximumPhotoCards = ",
            "\n",
            0x4b54_b209_261e_4394,
        ),
        (
            PHOTO_RULES,
            "const name = (value: unknown)",
            "",
            0xa9e3_dae3_85a1_ebef,
        ),
        (
            SLABS,
            "export async function readSlabDrafts(",
            "",
            0x5b4f_4733_f4c0_c1ca,
        ),
        (
            ROUTE,
            "  app.get(\"/connections/:id/setup\"",
            "\n}\n",
            0x48b6_9409_292f_5c7c,
        ),
        (
            SETUP,
            "const listsWithinTransactionMs = ",
            "",
            0xda89_a66d_7a60_10e3,
        ),
        (SETUP_LISTS, "function record(", "", 0x2bd2_178f_6ed2_eb47),
        (
            SETUP_LOCATIONS,
            "export const writeEbayLocation",
            "",
            0x116f_b911_7e14_2fe8,
        ),
        (
            SETUP_CHECK,
            "export async function checkNewSetup(",
            "",
            0xf534_257a_a021_185f,
        ),
        (
            SETUP_RULES,
            "function closed(",
            "export function parseSetupSelection(",
            0x6c31_db4a_dce4_a201,
        ),
        (
            SETUP_ITEMS,
            "export function canonicalSetupJson(",
            "",
            0xbb2e_e382_4ace_34c7,
        ),
        (
            CONFIG,
            "    ebayOAuthConfiguration: parseEbayOAuthConfiguration(",
            "    receiptLookupActor: ",
            0xb501_1346_4017_571e,
        ),
    ];
    for (source, from, to, expected) in pins {
        let found = hash(&part(source, from, to));
        assert_eq!(found, expected, "{from} is now {found:#018x}");
    }
}

/// The statements about cards that were added from eBay, with the parts they are made of in place.
fn origin_rows() -> String {
    let text = |source: &str, from: &str| {
        let whole = part(source, from, "`;");
        whole.split_once('`').unwrap().1.to_owned()
    };
    assert!(ADDED.contains("export const addedCardVariation = \"added\";"));
    assert!(ORIGIN_ROWS.contains("export const shownMissingCards = 100;"));
    let reason = part(REASON, "`CASE", "`;").replace("${line}", "line");
    let mut rows = ORIGIN_ROWS.replace('\r', "");
    for (name, whole) in [
        ("settledSql", text(ORIGIN_ROWS, "const settledSql = ")),
        ("goneSql", text(ORIGIN_ROWS, "const goneSql = ")),
        ("orderAskedSql", text(ORIGIN_ROWS, "const orderAskedSql = ")),
        ("reachableSql", text(ORIGIN_ROWS, "const reachableSql = ")),
        ("seenSql", text(ORIGIN_ROWS, "const seenSql = ")),
        ("managedSql", text(ORIGIN_SCHEMA, "const managedSql = ")),
        (
            "ebayOrderCheckReasonSql(\"line\")",
            reason.trim_start_matches('`').to_owned(),
        ),
        ("addedCardVariation", "added".to_owned()),
        ("shownMissingCards", "100".to_owned()),
    ] {
        rows = rows.replace(&format!("${{{name}}}"), &whole);
    }
    rows
}

#[test]
fn the_statements_are_the_typescripts() {
    let reason = part(REASON, "`CASE", "`;").replace("${line}", "line");
    let reason = reason.trim_start_matches('`');
    assert!(ORDER_RULES.contains("const minute = 60_000;"));
    assert!(ORDER_RULES.contains("const day = 24 * 60 * minute;"));
    assert!(ORDER_RULES.contains("addedAskBackMs: day,"));
    let ask_back = part(ADDED, "const askBackSql = ", "\n");
    assert_eq!(
        ask_back,
        "const askBackSql = `interval '${ebayOrderReading.addedAskBackMs / 1000} seconds'`;"
    );
    let added = part(ADDED, "`(SELECT min(stock.updated_at)", "`;")
        .trim_start_matches('`')
        .replace("${askBackSql}", "interval '86400 seconds'")
        .replace("${connection}", "$1");
    let sales = SALES
        .replace('\r', "")
        .replace("${ebayOrderCheckReasonSql(\"line\")}", reason)
        .replace("${addedCardsCountFromSql(\"$1\")}", &added)
        .replace("${readLinkSql}", "(ended_at IS NULL OR ended_at>now()-interval '2592000 seconds')")
        .replace(
            "${line}",
            "connection_id=$1 AND account_id=$2 AND order_id=$3 AND line_item_id=$4 AND checked_at IS NULL",
        );
    let drafts = part(STOCK_ROWS, "`CASE WHEN", "`;");
    let stock_rows = STOCK_ROWS
        .replace('\r', "")
        .replace("${stockDraftSql}", drafts.trim_start_matches('`'));
    let cards = part(
        PHOTO_ROWS,
        "`SELECT listing_id FROM channels_ebay_listing_stock",
        "`;",
    );
    let waiting = part(PHOTO_ROWS, "`account_id=EXCLUDED.account_id", "`;");
    let photo_rows = PHOTO_ROWS
        .replace('\r', "")
        .replace("${cards}", cards.trim_start_matches('`'))
        .replace("${waiting}", waiting.trim_start_matches('`'));
    // The TypeScript leaves the type of its lowest price to the server.
    let without = listings::WITHOUT.replace("$5::bigint", "$5");
    let runtime = RUNTIME.replace(
        "${ebayDeletionConsumerLeaseTable}",
        "channels_ebay_account_deletion_leases",
    );
    let keep = setup::KEEP.replace("$5::text::timestamptz", "$5");
    for (source, statements) in [
        (
            sales.as_str(),
            &[
                sales::STATUS,
                sales::LOCK,
                sales::HANDLED,
                sales::RECORDED,
                sales::DUE,
            ][..],
        ),
        (
            LABEL_RUNS,
            &[
                labels::RUN,
                labels::ROWS,
                labels::COUNTS,
                labels::ASK,
                labels::CONFIRM,
            ],
        ),
        (
            stock_rows.as_str(),
            &[
                stock::RUN,
                stock::ASK,
                stock::DROP,
                stock::ROWS,
                stock::PICK,
                stock::SETTLE,
            ],
        ),
        (
            photo_rows.as_str(),
            &[stock::NO_PHOTOS, stock::PHOTOS, photos::ROWS, photos::ASK],
        ),
        (&origin_rows(), &[missing::MISSING, missing::CONFIRM]),
        (NEW_ROWS, &[listings::ASKED, listings::ASK, &without]),
        (
            runtime.as_str(),
            &[
                connection::ALLOWED,
                signing_in::CONSUME,
                signing_in::LOCK_ATTEMPTS,
                signing_in::BEGIN,
                connecting::STILL,
                connecting::BIND,
                connecting::BOUND,
                connecting::REVOKING,
                connecting::ENDED_SINCE,
                connecting::NAME_CONNECTION,
                connecting::NAME_CREDENTIAL,
            ],
        ),
        (ACCOUNTS, &[signing_in::LOCK_ACCOUNT, signing_in::CLOSED]),
        (RENEWALS, &[connection::STOPPED]),
        (SETUP, &[&keep]),
    ] {
        let source = source.replace('\r', "");
        for sql in statements {
            let is_there = ["`", "\""]
                .iter()
                .any(|quote| source.contains(&format!("{quote}{sql}{quote}")));
            assert!(is_there, "{sql}");
        }
    }
}
