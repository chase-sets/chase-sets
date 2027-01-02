//! The TypeScript a claim that takes work follows. When one of these parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names.

use super::{
    evidence, history, skus,
    taken::{self, AGAIN_MINUTES, CHANGES, FOR_ALL, ROUND, ROUNDS, TRACKED, UNTRACKED},
    work,
};
use crate::{
    coverage::COVERAGE,
    incumbent_tests::{hash, part},
};
use chase_sets_channels_outbound_operations_runner::{
    bound::{RAISE_HELD, RECHECK},
    live_export,
};

const CLAIMS: &str = include_str!("../../../../../connector-feed/api/transport.ts");
const POLICY: &str = include_str!("../../../../../connector-feed/domain/policy.ts");
const SIGN_INS: &str =
    include_str!("../../../../../connector-feed/domain/seller-sign-in-observation.ts");
const SKUS: &str = include_str!("../../../../../connector-feed/domain/sku-reads.ts");
const WINDOWS: &str = include_str!("../../../../../connector-feed/read-model/dispatch-window.ts");
const ASKED: &str = include_str!("../../../../../connector-feed/read-model/sku-read-claims.ts");
const HISTORIES: &str = include_str!("../../../../../tcgplayer-orders/read-model/history.ts");
const SALES_FIRST: &str =
    include_str!("../../../../../tcgplayer-orders/read-model/sales-before-changes.ts");
const SELLERS: &str = include_str!("../../../../../tcgplayer-orders/read-model/seller-binding.ts");
const EVIDENCE: &str =
    include_str!("../../../../../connector-feed/domain/seller-market-evidence.ts");
const PACE: &str =
    include_str!("../../../../../connector-feed/domain/seller-market-evidence-pace.ts");
const PRICES: &str =
    include_str!("../../../../../connector-feed/read-model/seller-market-evidence.ts");
const TURNS: &str = include_str!("../../../../../connector-feed/read-model/market-turn.ts");
const MARKET_SKUS: &str = include_str!("../../../../../connector-feed/read-model/market-skus.ts");
const MATCHED: &str = include_str!("../../../../../connector-feed/read-model/matched-skus.ts");
const VOCABULARY: &str = include_str!(
    "../../../../../../../../contracts/tcgplayer-market-observations/option-vocabulary.ts"
);
const STORE: &str = include_str!("../../../../../outbound-sync/api/store.ts");
const EXPORTS: &str = include_str!("../../../../../outbound-sync/api/live-export.ts");
const SHIPPING: &str = include_str!("../../../../../outbound-sync/api/tracking-writeback.ts");
const RAISES: &str = include_str!("../../../../../outbound-sync/api/held-raises.ts");
const HOLDS: &str = include_str!("../../../../../outbound-sync/api/staged-holds.ts");
const HELD: &str = include_str!("../../../../../outbound-sync/domain/held-raise.ts");
const OUTBOUND: &str = include_str!("../../../../../outbound-sync/domain/contracts.ts");

#[test]
fn the_typescript_is_the_one_this_follows() {
    let whole = "\n}\n";
    let inner = "\n  }\n";
    let pins = [
        (
            CLAIMS,
            "  async function claimSkuReads(",
            inner,
            0xfb1d_c9e4_2059_c254,
        ),
        (
            SIGN_INS,
            "export function parseSellerSignIn(",
            whole,
            0x56df_7f52_e5a6_c393,
        ),
        (
            WINDOWS,
            "export async function earlierPairingHoldsWindow(",
            whole,
            0x0336_d629_8298_bc5c,
        ),
        (
            WINDOWS,
            "export async function historyReadLast(",
            whole,
            0x22c9_0335_7e08_2ada,
        ),
        (HISTORIES, "function idle(", whole, 0x9b8e_42f8_e09e_9489),
        (
            HISTORIES,
            "export async function claimHistory(",
            whole,
            0x7588_0470_cadb_22aa,
        ),
        (
            SALES_FIRST,
            "export async function salesReadBeforeChanges(",
            whole,
            0x0cd7_1189_8d3b_1af7,
        ),
        (
            SALES_FIRST,
            "export async function newOrderReadDue(",
            whole,
            0x9423_0e67_faa7_f630,
        ),
        (
            PRICES,
            "export async function issueSellerMarketEvidenceRequest(",
            whole,
            0xb08e_faf5_f1d6_5093,
        ),
        (
            CLAIMS,
            "  async function matchedSkus(",
            inner,
            0x7e4f_be41_680d_5027,
        ),
        (
            MATCHED,
            "export async function readMatchedSkus(",
            whole,
            0x8af7_db40_a61d_26ef,
        ),
        (
            MATCHED,
            "export function listingsOnlyFor(",
            whole,
            0x8ff4_6d01_d684_5078,
        ),
        (
            PRICES,
            "export async function readMarketPace(",
            whole,
            0x3178_1323_813c_82ac,
        ),
        (
            PRICES,
            "const listingsOnlyByProduct = ",
            ";\n",
            0x79f1_f98b_a2dd_1706,
        ),
        (
            PRICES,
            "export async function claimSellerMarketEvidence(",
            whole,
            0x9c39_91e6_c062_f3f1,
        ),
        (
            PRICES,
            "async function readDueProducts(",
            whole,
            0x8010_69b3_228a_6a38,
        ),
        (
            EVIDENCE,
            "export function buildSellerMarketEvidenceRequest(",
            whole,
            0xa92f_d404_7135_f384,
        ),
        (
            PACE,
            "export const sellerMarketEvidencePosture:",
            "\n});\n",
            0x08cb_1f8e_9362_8ad6,
        ),
        (
            PACE,
            "export const newestSalesMarketEvidencePosture:",
            "\n});\n",
            0xb782_90a4_1157_a6c6,
        ),
        (
            TURNS,
            "export async function marketTurnDue(",
            whole,
            0x7c6e_c3a8_e647_f791,
        ),
        (
            ASKED,
            "export async function skuReadWindowClosed(",
            whole,
            0x883d_db0f_61aa_fb43,
        ),
        (
            ASKED,
            "export async function issueSkuReadClaims(",
            whole,
            0x3998_b068_882b_18ad,
        ),
        (
            STORE,
            "  orders: OrdersToRead = { raisesWait: false",
            whole,
            0xe0ec_7270_f624_aaf1,
        ),
        (
            EXPORTS,
            "export async function reserveLiveExport(",
            whole,
            0x8e5d_3279_dfb1_7966,
        ),
        (
            SHIPPING,
            "export async function reserveTrackingWriteBack(",
            whole,
            0xd1d9_bd03_1939_220f,
        ),
        (
            RAISES,
            "export async function sortHeldRaises<",
            whole,
            0xb951_81ce_c0ce_63f2,
        ),
        (
            RAISES,
            "export async function markHeldRaises(",
            whole,
            0x7bed_586b_8c51_2129,
        ),
        (RAISES, "function skuOf(", whole, 0x29ef_95cc_3e41_886c),
        (
            RAISES,
            "async function readShownListings(",
            whole,
            0x2a8b_8dce_154b_c44e,
        ),
        (
            HOLDS,
            "export async function readStagedHolds(",
            whole,
            0x502d_44cf_93f3_0c36,
        ),
    ];
    for (source, from, to, pin) in pins {
        let found = hash(&part(source, from, to));
        assert_eq!(found, pin, "{from} is {found:#x}");
    }
}

fn bare(text: &str) -> String {
    text.replace('\r', "").replace("::timestamptz", "")
}

/// The first text between backticks after that.
fn template(source: &str, from: &str) -> String {
    let source = bare(source);
    let (_, rest) = source.split_once(from).expect(from);
    rest.split('`').nth(1).expect(from).to_owned()
}

/// A statement is the TypeScript's own, but for what a time is sent as.
#[test]
fn a_statement_is_the_typescript_ones() {
    for (statement, source) in [
        (work::SIGNED_IN, CLAIMS),
        (work::EARLIER, WINDOWS),
        (work::READ_ORDERS, WINDOWS),
        (work::MESSAGES, CLAIMS),
        (history::due::ASK, HISTORIES),
        (history::due::NEXT, HISTORIES),
        (history::due::TURN, HISTORIES),
        (history::due::TAKE, HISTORIES),
        (history::due::BOUND, SELLERS),
        (history::due::SALES_FIRST, SALES_FIRST),
        (history::due::NEW_DUE, SALES_FIRST),
        (evidence::due::ENDED, SELLERS),
        (evidence::due::LAST, PRICES),
        (evidence::due::ISSUE, PRICES),
        (evidence::due::HAD_TURN, TURNS),
        (skus::due::GRANTS, CLAIMS),
        (skus::due::EXPORTED, CLAIMS),
        (skus::due::CLOSED, ASKED),
        (skus::due::TURN, ASKED),
        (skus::due::FORGET, ASKED),
        (skus::due::GIVE, ASKED),
        (taken::LOCK, SHIPPING),
        (taken::MARK, RAISES),
        (taken::LINKED, RAISES),
        (taken::SEEN, RAISES),
    ] {
        let (told, source) = (bare(statement), bare(source));
        let is_there = ['`', '"'].map(|quote| source.contains(&format!("{quote}{told}{quote}")));
        assert!(is_there.contains(&true), "{told}");
    }
    // No client here reads a UUID, or a column that is not asked for.
    let (columns, rest) = history::due::SCAN.split_once(" FROM ").unwrap();
    assert!(columns.starts_with("SELECT scan_id::text,"));
    let all = format!("\"SELECT * FROM {rest}\"");
    assert!(HISTORIES.contains(&all), "{rest}");
    for (statement, source) in [(taken::EXPORT, EXPORTS), (taken::SHIPPED, SHIPPING)] {
        let columns = template(source, "const columns = ");
        let told = bare(statement).replace(&columns, "${columns}");
        assert!(bare(source).contains(&format!("`{told}`")), "{told}");
    }
    // Of what was taken only what is told of it is read back.
    let only = "RETURNING claim_generation";
    for (statement, source) in [
        (taken::TAKE_EXPORT, EXPORTS),
        (taken::TAKE_SHIPPED, SHIPPING),
    ] {
        let told = bare(statement).replace(only, "RETURNING ${columns}");
        assert!(bare(source).contains(&told), "{told}");
    }
    let held = taken::CONNECTION.replace(" FOR SHARE", "${lock ? \" FOR SHARE\" : \"\"}");
    assert!(bare(STORE).contains(&format!("`{held}`")), "{held}");
    // And of what waits only what it is sorted by.
    let from = "FROM channel_outbound_operations AS operation\n";
    let (_, waiting) = taken::WAITING.split_once(from).unwrap();
    assert!(
        bare(STORE).contains(&format!("{from}{waiting}`")),
        "{waiting}"
    );
}

/// The cards that are due are found with one statement that the TypeScript puts together.
#[test]
fn a_card_is_due_when_the_typescript_says_so() {
    let skus = template(MARKET_SKUS, "export const marketSkusSql = ")
        .replace("${sql.catalogItemId}", "products.catalog_item_id")
        .replace("${sql.connectionId}", "$1")
        .replace("${sql.accountId}", "$2");
    let turn = template(PRICES, "const dueTurnSql = ");
    let printings: Vec<&str> = VOCABULARY
        .split("sharedPrinting: \"")
        .skip(1)
        .filter_map(|rest| rest.split('"').next())
        .collect();
    let keys = format!("^product:[1-9][0-9]{{0,9}}(:({}))?$", printings.join("|"));
    let mut due = template(PRICES, "async function readDueProducts(");
    for (is_first, order, limit, read) in [
        (
            true,
            "unanswered, listed DESC, value_minor DESC, changed_at DESC, product_id, catalog_item_id",
            "$6",
            "read_at IS NULL",
        ),
        (
            false,
            "unanswered, changed DESC, read_at, product_id, catalog_item_id",
            "$7",
            "read_at <= $4",
        ),
    ] {
        let told = turn
            .replace("${first}", if is_first { "true" } else { "false" })
            .replace("${first ? \"read_at IS NULL\" : \"read_at <= $4\"}", read)
            .replace("${order}", order)
            .replace("${limit}", limit);
        let asked = format!("${{dueTurnSql({is_first}, \"{order}\", \"{limit}\")}}");
        assert!(due.contains(&asked), "{asked}");
        due = due.replace(&asked, &told);
    }
    // As three arguments, the first of which is numbered so.
    let matched = |first: u8| {
        template(MATCHED, "export const matchedSkusSql = ")
            .replace("${first}", &first.to_string())
            .replace("${first + 1}", &(first + 1).to_string())
            .replace("${first + 2}", &(first + 2).to_string())
    };
    let due = due
        .replace("${dueProductSkus}", &skus)
        .replace("${matchedSkusSql(9)}", &matched(9))
        .replace("${tcgplayerProductKeyPattern}", &keys);
    assert_eq!(evidence::due::DUE, due);
    assert!(COVERAGE.contains(&format!("sku_matches AS ({}\n", matched(5))));
}

/// What is taken at once, and for how long.
#[test]
fn a_bound_is_the_typescript_ones() {
    let minutes = |ms: i64| format!("{} * 60_000", ms / 60_000);
    let card = |(cards, pages): (usize, i64)| {
        format!("Object.freeze({{ products: {cards}, salesPages: {pages} }})")
    };
    for (source, name, is) in [
        (
            OUTBOUND,
            "connectorJournalMemberLimit",
            work::MOST.to_string(),
        ),
        (
            POLICY,
            "connectorMaxOperations",
            work::MOST_ASKED.to_string(),
        ),
        (
            SIGN_INS,
            "signInClockAllowanceMs",
            work::SKEW_MS.to_string(),
        ),
        (HISTORIES, "leaseMs", history::due::LEASE_MS.to_string()),
        (HISTORIES, "newOrdersMs", history::due::AGAIN_MS.to_string()),
        (
            SALES_FIRST,
            "recordingMs",
            history::due::RECORDING_MS.to_string(),
        ),
        (
            SKUS,
            "skuReadLeaseSeconds",
            skus::due::LEASE_SECONDS.to_string(),
        ),
        (
            PACE,
            "marketRefreshAfterMs",
            format!("{} * 3600000", evidence::due::AGAIN_MS / 3_600_000),
        ),
        (
            PACE,
            "marketUnansweredBackoffMs",
            evidence::due::UNANSWERED_MS.to_string(),
        ),
        (PACE, "marketTurnMs", minutes(evidence::due::TURN_MS)),
        (PACE, "fullMarketRead", card(evidence::due::FULL)),
        (PACE, "newestMarketRead", card(evidence::due::NEWEST)),
        (
            EVIDENCE,
            "sellerMarketEvidenceRequestLifetimeMs",
            minutes(evidence::due::LASTS_MS),
        ),
        (
            EVIDENCE,
            "sellerMarketEvidenceSkusPerProduct",
            evidence::due::SKUS.to_string(),
        ),
        (
            EVIDENCE,
            "sellerMarketEvidenceCurrency",
            format!("\"{}\"", evidence::due::CURRENCY),
        ),
        (STORE, "heldRaisesPerRound", ROUND.to_string()),
        (STORE, "heldRaiseRounds", ROUNDS.to_string()),
        (RAISES, "lookAgainMinutes", AGAIN_MINUTES.to_string()),
        (HELD, "heldRaiseReason", format!("\"{RAISE_HELD}\"")),
        (HELD, "raiseRecheckReason", format!("\"{RECHECK}\"")),
    ] {
        let said = part(source, &format!("const {name} = "), ";\n");
        let (_, said) = said.split_once(" = ").unwrap();
        let bare = |text: &str| text.replace('_', "");
        assert_eq!(bare(said), bare(&is), "{name}");
    }
    let quoted = |from: &str, to: &str| -> Vec<String> {
        let list = part(OUTBOUND, from, to);
        let (_, list) = list.rsplit_once('[').unwrap();
        let words = list.split('"').skip(1).step_by(2);
        words.map(str::to_owned).collect()
    };
    let for_all = quoted("export const connectionWideStagedHolds", "];");
    let for_all: Vec<_> = for_all.iter().map(|it| format!("staged-{it}")).collect();
    assert_eq!(for_all, FOR_ALL);
    let kinds = quoted("export const connectorClaimCapabilities", "]");
    for kind in [live_export::KIND, TRACKED, UNTRACKED] {
        assert!(kinds.iter().any(|known| known == kind), "{kind}");
    }
    assert_eq!(quoted("export const outboundOperationKinds", "]"), CHANGES);
}
