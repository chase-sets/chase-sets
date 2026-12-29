//! What a commit was asked for, and what each of its rows does to stock. The values
//! are what the incumbent's own functions make of the same rows.
use super::unchanged;
use crate::{
    commit::{Adjustment, NewItem, Received, Refused, certificate, made},
    input::{Asked, Input, Terms},
    plan::Setting,
    selection::{Choice, Grade, Malformed, Schema, product},
    slab::Slab,
    snapshot::{Invalid, Mode},
};
use chase_sets_inventory_order_reservation_runner::receipt::fingerprint;
use serde_json::{Value, json};

const RUNTIME: &str = include_str!("../../../runtime.ts");
const SHADOW: &str = include_str!("../../../connector-shadow.ts");
const DELIVERY: &str = include_str!("../../../draft-listing-delivery.ts");
const ADAPTERS: &str = include_str!("../../../../domain/import-source-adapters.ts");
const PROFILES: &str = include_str!("../../../../domain/import-source-profiles.ts");
const QUERIES: &str = include_str!("../../../../read-model/queries.ts");
const PLANS: &str = include_str!("../../../../domain/stock-plan.ts");
const REFUSALS: &str = include_str!("../../../../domain/stock-refusals.ts");
const LINKS: &str = include_str!("../../../../../channel-sku-links/read-model/store.ts");
const ITEMS: &str = include_str!("../../../../../inventory-items/api/runtime.ts");
const CLAIM: &str = include_str!("../../../../../inventory-items/api/certificate-claim.ts");
const RESERVED: &str = include_str!("../../../../../inventory-items/api/stock-reservations.ts");
const CERTIFIED: &str =
    include_str!("../../../../../inventory-items/read-model/certified-slabs.ts");
const ITEM: &str = include_str!("../../../../../inventory-items/domain/domain.ts");
const DATES: &str = include_str!("../../../../../inventory-items/domain/acquisition-date.ts");
const COST: &str = include_str!("../../../../../inventory-items/domain/receipt-cost.ts");
const GRADED: &str =
    include_str!("../../../../../inventory-items/integrations/catalog/graded-selection.ts");
const INTENTS: &str = include_str!("../../../../../../support/runtime-support/mutation-intent.ts");
const RECOVERY: &str =
    include_str!("../../../../../../support/runtime-support/recovery-services.ts");
const COMMON: &str = include_str!("../../../../../../support/runtime-support/common.ts");
const LIVE: &str =
    include_str!("../../../../../../../../contracts/tcgplayer-market-observations/live-export.ts");
const MONEY: &str = include_str!("../../../../../../../../contracts/primitives/money.ts");

/// As the pins of the rules that make a batch.
#[test]
fn the_rules_are_the_incumbent_text() {
    unchanged(&[
        (
            RUNTIME,
            "function itemIdForRow",
            "function rowIdForBatchRow",
            0xff82_1ba5_7292_0fe7,
        ),
        (
            RUNTIME,
            "async function refuseAcceptedRows(",
            "export function createInventoryImportRowValidator(",
            0xb2da_edbe_a881_d1bf,
        ),
        (PLANS, "", "", 0x30d6_d945_3239_6007),
        (REFUSALS, "", "", 0x7d52_078a_543f_2032),
        (DATES, "", "", 0x149b_3747_36ee_e97b),
        (
            QUERIES,
            "const MARKETPLACE_FILE_SOURCE_KEYS_SQL",
            "const IMPORT_COMMIT_CENSUS_PAGE_SIZE",
            0x210e_4923_98c2_690c,
        ),
        (
            QUERIES,
            "export async function findGradedEbayRows(",
            "/** Every inventory item",
            0x1d09_c71a_2801_cf67,
        ),
        (
            QUERIES,
            "export async function censusImportCommitParent(",
            "\n}\n",
            0xbb77_b309_515a_8ecd,
        ),
        (
            ITEMS,
            "    readCurrentStock: async (",
            "\n    },\n",
            0x504a_6e2b_d555_c0f9,
        ),
        (
            RUNTIME,
            "  function commitRowReferences",
            "  async function commitBatchRows",
            0x7f61_d244_2a0f_c218,
        ),
        (
            RUNTIME,
            "  function commitInputRow",
            "  function normalizedCreateBatchRows",
            0xc04d_4a68_ddf9_e6c8,
        ),
        (
            RUNTIME,
            "  async function processNextCommitBatchWorkUnit",
            "  async function processNextCreateBatchWorkUnit",
            0x590a_8db9_f466_eaf8,
        ),
        (
            SHADOW,
            "export const connectorShadowCommitRefusal",
            "/** The same snapshot always names",
            0xb62f_df39_2f4f_10ab,
        ),
        (
            DELIVERY,
            "export async function enqueueInventoryDraftListingMessage(",
            "\n}\n",
            0x026a_a365_3363_a4a2,
        ),
        (
            ADAPTERS,
            "export const importAdjustmentReasons",
            "\n}",
            0x4c21_140b_b93b_10b8,
        ),
        (
            ADAPTERS,
            "function clean(",
            "function selectedOptionCandidates(",
            0x8473_c8fc_f379_cc96,
        ),
        (
            ADAPTERS,
            "export function hasTcgplayerLiveColumns",
            "const adapters",
            0xf41c_b788_dfad_f83b,
        ),
        (
            PROFILES,
            "    sourceKey: \"tcgplayer-csv\"",
            "    sourceKey: \"ebay-csv\"",
            0x4295_fe84_554e_de5f,
        ),
        (
            QUERIES,
            "const UNNAMED_ITEM",
            "const IMPORT_BATCH_STATUS_SQL",
            0x9cb9_2f12_7c46_969d,
        ),
        (
            QUERIES,
            "function normalizeRow",
            "function chosenOptionsInWords",
            0x96ac_a7a1_95d4_b9cd,
        ),
        (
            LINKS,
            "async function lockChannelSkuFences(",
            "export async function openChannelSkuLinks(",
            0xab96_a1d0_ec21_7d7c,
        ),
        (
            LINKS,
            "export async function lockChannelSkuLinks(",
            "\n}\n",
            0x20b8_fed3_9f80_12df,
        ),
        (
            ITEMS,
            "function createItemGradedCard(",
            "\n}\n",
            0xc001_e3be_15f1_781f,
        ),
        (
            ITEMS,
            "    createItem: async (params, context) => {",
            "    listItems: (params) =>",
            0xd178_fc5a_2e7d_6a11,
        ),
        (
            ITEMS,
            "async function loadItemStock(",
            "\n}\n",
            0x7f25_0b69_c473_ca47,
        ),
        (
            ITEMS,
            "async function appendAuthoritativeNegativeAdjustment(",
            "",
            0x0cd6_dfcd_40b0_a8a4,
        ),
        (
            ITEM,
            "    case \"CreateInventoryItem\":",
            "    case \"RecordExternalChannelSaleAdjustment\":",
            0xcaed_78e0_6c9b_0ebe,
        ),
        (
            ITEM,
            "function normalizeOptionalText(",
            "",
            0xad5d_128b_a2ce_f9c2,
        ),
        (
            COST,
            "export function parseReceiptCost(",
            "",
            0x36f3_904c_e2de_c678,
        ),
        (GRADED, "", "", 0xe612_fa8c_ed49_f14b),
        (
            COMMON,
            "export const MAX_STOCK_QUANTITY",
            "/** A change that asks",
            0x2bf0_05bf_6754_3eac,
        ),
        (
            COMMON,
            "export function ensureRecordableStock(",
            "\n}\n",
            0x4ca3_05e2_6c47_c729,
        ),
        (
            INTENTS,
            "function object(",
            "function graded(",
            0xeb3a_a8e7_8b26_3394,
        ),
        (
            INTENTS,
            "    case \"import-commit-row\": {",
            "    case \"restock-record\": {",
            0x1ae0_0e16_f2ad_ba6b,
        ),
        (
            INTENTS,
            "    case \"item-create\": {",
            "    case \"hold-create\": {",
            0x4ef3_57b0_f370_e78d,
        ),
        (
            RECOVERY,
            "export function recoverInventoryItems(",
            "export function recoverInventoryHolds(",
            0xec66_8748_b814_b48d,
        ),
        (
            LIVE,
            "export function isTcgplayerCustomListingId",
            "export function parseTcgplayerMoneyToMinorUnits",
            0xf0cf_cf81_2372_e0e5,
        ),
        (
            MONEY,
            "export const MONEY_AMOUNT_MAX_CENTS",
            "export function addMoneyAmounts(",
            0xe47c_b177_189f_9e2b,
        ),
        (MONEY, "function formatCents(", "", 0x0da2_6b76_084f_ff95),
        (CLAIM, "", "", 0xd0fc_3c16_eac3_ddec),
        (
            CERTIFIED,
            "export const certificationKeySql",
            "/** Which of these",
            0x8759_be9e_1f22_f731,
        ),
        (
            CERTIFIED,
            "export async function holdCertificateInTransaction",
            "\n}\n",
            0xa336_f16b_a3ac_7c0e,
        ),
        (
            RESERVED,
            "export const STOCK_OWNER_LOCK_SQL",
            "export class InventoryStockChangePending",
            0x1336_8267_cb45_2553,
        ),
        (
            RESERVED,
            "  async function enroll(",
            "\n  }\n",
            0x0ef5_369f_a600_47cb,
        ),
        (
            RESERVED,
            "  async function appendSingleInTransaction",
            "\n  }\n",
            0x34a4_6d10_3424_55f3,
        ),
    ]);
}

/// `value` with these members.
fn with(mut value: Value, given: Value) -> Value {
    let given = given.as_object().unwrap().clone();
    value.as_object_mut().unwrap().extend(given);
    value
}

/// A row as `commitInputRow` keeps it.
fn row(id: &str, number: i32, given: Value) -> Value {
    let row = json!({
        "row_id": id,
        "batch_id": "imb_1",
        "row_number": number,
        "status": "accepted",
        "raw_row": { "sellerSku": "A-1", "totalQuantity": "2" },
        "external_reference": null,
        "row_fingerprint": "f1",
        "quantity_mode": "add",
        "quantity_delta": 2,
        "set_quantity": null,
        "source_price_amount": null,
        "resolution_status": "resolved",
        "catalog_item_id": "cat_1",
        "product_id": "cat_1::",
        "selected_options": [],
        "storage_location_id": "loc_1",
        "total_quantity": 2,
        "acquisition_occurred_at": null,
        "acquisition_cost_amount": "7.50",
        "acquisition_cost_currency_code": "USD",
        "seller_sku": "A-1",
        "listing_price_amount": null,
        "listing_price_currency_code": null,
        "listing_quantity_cap": null,
        "row_note": "N\u{f8}te \"1\"\n",
        "validation_errors": [],
        "committed_inventory_item_id": null,
        "committed_listing_id": null,
        "committed_at": null,
    });
    with(row, given)
}

fn asked(source: &str, hash: &str, rows: usize) -> Asked {
    Asked {
        account: "acc_1".into(),
        batch: "imb_1".into(),
        source: source.into(),
        hash: hash.into(),
        rows,
    }
}

/// These rows under their own hash.
fn read(source: &str, rows: &[Value]) -> Option<Input> {
    let input = json!({ "version": 1, "accountId": "acc_1", "batchId": "imb_1", "rows": rows });
    let asked = asked(source, &fingerprint(&input), rows.len());
    Input::read(asked, rows.iter().cloned().map(Ok::<_, Invalid>)).ok()
}

fn terms(given: Value) -> Terms {
    let mut input = read("native-csv", &[row("imr_1_1", 1, given)]).unwrap();
    input.rows.remove("imr_1_1").unwrap().terms.unwrap()
}

#[test]
fn a_commit_is_of_the_rows_its_hash_was_taken_of() {
    const HASH: &str = "15aca229c458797694ae2a1dfd8ac4694deb90b83e8f90ce6a52e58654b3243d";
    let committed = json!({
        "status": "committed",
        "committed_at": "2026-12-01T10:00:00.000Z",
        "quantity_mode": "replace",
        "set_quantity": 4,
    });
    let rows = || {
        [
            row("imr_1_1", 1, json!({})),
            row("imr_1_2", 2, committed.clone()),
        ]
    };
    let said = |asked: Asked, rows: Vec<Value>| {
        Input::read(asked, rows.into_iter().map(Ok::<_, Invalid>)).ok()
    };
    let known = || asked("native-csv", HASH, 2);
    let input = said(known(), rows().into()).unwrap();
    let mut numbers: Vec<_> = input.rows.values().map(|row| row.number).collect();
    numbers.sort_unstable();
    assert_eq!(numbers, [1, 2]);
    let second = input.rows["imr_1_2"].terms.as_ref().unwrap();
    assert_eq!((second.mode, second.set), (Mode::Replace, Some(4)));

    let [first, last] = rows();
    let other = |change: fn(&mut Asked)| {
        let mut asked = known();
        change(&mut asked);
        asked
    };
    for (asked, rows) in [
        (known(), vec![last.clone(), first.clone()]),
        (known(), vec![first.clone()]),
        (
            known(),
            vec![with(first.clone(), json!({ "total_quantity": 3 })), last],
        ),
        (other(|of| of.rows = 3), rows().into()),
        (other(|of| of.account = "acc_2".into()), rows().into()),
        (other(|of| of.batch = "imb_2".into()), rows().into()),
    ] {
        assert_eq!(said(asked, rows), None);
    }
}

#[test]
fn a_commit_that_could_never_be_proven_is_refused_first() {
    let first = || row("imr_1_1", 1, json!({}));
    let read = |second: Value| read("native-csv", &[first(), second]).is_some();
    let second = |given| row("imr_1_2", 2, given);
    assert!(read(second(json!({}))));
    assert!(read(second(json!({ "status": "committed" }))));
    for given in [
        json!({ "row_id": "imr_1_1" }),
        json!({ "row_id": "" }),
        json!({ "row_id": null }),
        json!({ "batch_id": "imb_2" }),
        json!({ "status": "rejected" }),
        json!({ "row_number": -1 }),
        json!({ "row_number": 1.5 }),
        json!({ "row_number": null }),
    ] {
        assert!(!read(second(given.clone())), "{given}");
    }
    assert!(!read(json!("imr_1_2")));
}

#[test]
fn a_row_that_could_not_be_fetched_refuses_nothing() {
    #[derive(Debug, PartialEq)]
    enum Said {
        Refused,
        Unread,
    }
    impl From<Invalid> for Said {
        fn from(_: Invalid) -> Self {
            Self::Refused
        }
    }
    let rows = [Ok(row("imr_1_1", 1, json!({}))), Err(Said::Unread)];
    let said = Input::read(asked("native-csv", "", 2), rows.into_iter());
    assert_eq!(said, Err(Said::Unread));
    let rows = [Ok(json!("imr_1_1")), Err(Said::Unread)];
    let said = Input::read(asked("native-csv", "", 2), rows.into_iter());
    assert_eq!(said, Err(Said::Refused));
}

#[test]
fn a_row_that_cannot_be_read_refuses_only_itself() {
    for given in [
        json!({ "quantity_mode": "swap" }),
        json!({ "quantity_delta": "2" }),
        json!({ "set_quantity": 9_007_199_254_740_994_i64 }),
        json!({ "raw_row": null }),
        json!({ "raw_row": { "sellerSku": 1 } }),
        json!({ "external_reference": { "providerKey": "tcgplayer" } }),
        json!({ "acquisition_occurred_at": 1 }),
    ] {
        let rows = [
            row("imr_1_1", 1, json!({})),
            row("imr_1_2", 2, given.clone()),
        ];
        let input = read("native-csv", &rows).unwrap();
        assert!(input.rows["imr_1_1"].terms.is_some());
        assert_eq!(input.rows["imr_1_2"].terms, None, "{given}");
    }
}

#[test]
fn the_skus_of_a_row_are_read_again_from_its_source() {
    let skus = |source, stored: Value, raw: Value| {
        let given = json!({ "external_reference": stored, "raw_row": raw });
        let mut input = read(source, &[row("imr_1_1", 1, given)]).unwrap();
        let Some(terms) = input.rows.remove("imr_1_1").unwrap().terms else {
            return "refused".to_owned();
        };
        let skus = terms.references.iter().map(|of| of.key.as_str());
        skus.collect::<Vec<_>>().join(" ")
    };
    let kept = |sku: &str, total: &str, more: Value| {
        let kept =
            json!({ "tcgplayerSku": sku, "pendingQuantityDelta": "0", "totalQuantity": total });
        with(kept, more)
    };
    let live = |id: &str, more: Value| {
        let live = json!({ "TCGplayer Id": id, "Total Quantity": "3", "Add to Quantity": "-2" });
        with(live, more)
    };
    let custom = "TCGplayer Custom Listing ID";
    for (raw, said) in [
        (kept("5001", "3", json!({})), "sku:5001"),
        (
            kept("5001", "-0", json!({ "pendingQuantityDelta": "-0" })),
            "sku:5001",
        ),
        (kept("5001", "some", json!({})), "refused"),
        (kept("05001", "3", json!({})), "refused"),
        (kept("", "3", json!({})), "refused"),
        (
            kept("", "", json!({ "tcgplayerCustomListingId": "C-7" })),
            "",
        ),
        (json!({ "tcgplayerSku": " 5001 " }), "sku:5001"),
        (json!({ "tcgplayerSku": "", "SKU": "5002" }), "sku:5002"),
        (json!({ "tcgplayerSku": " ", "SKU": "5002" }), ""),
        (
            json!({ "TCGplayer SKU": "5003", "sku": "5002" }),
            "sku:5002",
        ),
        (json!({ "Product SKU": "5004" }), "sku:5004"),
        (json!({ "Product SKU": "5004", "s-k-u": " " }), "sku:5004"),
        (json!({ "Product SKU": "", "s-k-u": " " }), ""),
        (json!({ "Product Name": "5004" }), ""),
        (live("5001", json!({})), "sku:5001"),
        (
            json!({ "TCGplayer Id": " 5001 ", "Total Quantity": " 3 " }),
            "sku:5001",
        ),
        (live("5001", json!({ "tcgplayer id": "5002" })), "sku:5002"),
        (live("5001", json!({ custom: "C-12" })), ""),
        (
            json!({ "TCGplayer Id": "C-12", "Total Quantity": "some" }),
            "",
        ),
        (live("C-12x", json!({})), "refused"),
        (live("", json!({})), "refused"),
        (live("5001", json!({ "Product ID": "0" })), "refused"),
        (live("5001", json!({ "Product ID": "" })), "sku:5001"),
        (
            live(
                "5001",
                json!({ "Product ID": "0", "TCGplayer Product ID": "9" }),
            ),
            "sku:5001",
        ),
        (
            live(
                "5001",
                json!({ "Total Quantity": "1000000", "Add to Quantity": "-1000000" }),
            ),
            "sku:5001",
        ),
        (
            live("5001", json!({ "Total Quantity": "1000001" })),
            "refused",
        ),
        (
            live("5001", json!({ "Add to Quantity": "-1000001" })),
            "refused",
        ),
        (live("5001", json!({ "Add to Quantity": "" })), "refused"),
        (live("5001", json!({ "Total Quantity": "-1" })), "refused"),
    ] {
        assert_eq!(
            skus("tcgplayer-csv", Value::Null, raw.clone()),
            said,
            "{raw}"
        );
    }
    let named = |provider: &str, key: &str| json!({ "providerKey": provider, "externalKey": key });
    let own = named(" TCGplayer ", " SKU:5009 ");
    let sku = json!({ "tcgplayerSku": "5001" });
    assert_eq!(skus("tcgplayer-csv", own.clone(), sku), "sku:5009 sku:5001");
    let product = named("tcgplayer", "product:5009");
    assert_eq!(skus("tcgplayer-csv", product, json!({})), "");
    // Whatever another source calls a column.
    let raw = live(
        "5005",
        json!({ "tcgplayerSku": "5001", "SKU": "5002", "Product SKU": "5004" }),
    );
    for source in crate::snapshot::SOURCES {
        if source != "tcgplayer-csv" {
            assert_eq!(
                skus(source, own.clone(), raw.clone()),
                "sku:5009",
                "{source}"
            );
        }
    }
    assert_eq!(skus("another-csv", Value::Null, json!({})), "refused");
}

#[test]
fn the_rows_that_set_one_stock_are_read_together() {
    let set = |id, number, given| {
        let sets = json!({ "quantity_mode": "replace", "set_quantity": 2 });
        row(id, number, with(sets, given))
    };
    let card = json!({
        "sellerSku": "A-1",
        "namesOneCard": "true",
        "ebayGrader": "PSA",
        "ebayCertificate": "101",
    });
    let uncertified = json!({ "namesOneCard": "true", "ebayGrader": "PSA" });
    // Its columns alone don't say that a row names one card.
    let unnamed = json!({ "ebayGrader": "PSA", "ebayCertificate": "102" });
    let rows = [
        set(
            "imr_1_1",
            1,
            json!({ "status": "committed", "raw_row": card }),
        ),
        // It is only refused once it is its turn, and still counts beside the others.
        set("imr_1_2", 2, json!({ "raw_row": { "sellerSku": 1 } })),
        set("imr_1_3", 3, json!({ "set_quantity": null })),
        set("imr_1_4", 4, json!({ "storage_location_id": "loc_2" })),
        set("imr_1_5", 5, json!({ "product_id": null })),
        set("imr_1_6", 6, json!({ "storage_location_id": "" })),
        row("imr_1_7", 7, json!({})),
        set("imr_1_8", 8, json!({ "raw_row": uncertified })),
        set("imr_1_9", 9, json!({ "raw_row": unnamed })),
    ];
    let input = read("native-csv", &rows).unwrap();
    let setting = |id: &str, number, quantity| Setting {
        id: id.into(),
        number,
        imported: false,
        quantity,
        card: false,
        certified: false,
    };
    let stock = |location: &str| ["cat_1", "cat_1::", location].map(str::to_owned);
    let first = Setting {
        imported: true,
        card: true,
        certified: true,
        ..setting("imr_1_1", 1, 2)
    };
    let uncertified = Setting {
        card: true,
        ..setting("imr_1_8", 8, 2)
    };
    let shared = [
        first,
        setting("imr_1_2", 2, 2),
        setting("imr_1_3", 3, 0),
        uncertified,
        setting("imr_1_9", 9, 2),
    ];
    assert_eq!(input.settings.len(), 2);
    assert_eq!(input.settings[&stock("loc_1")], shared);
    let other = [setting("imr_1_4", 4, 2)];
    assert_eq!(input.settings[&stock("loc_2")], other);
    assert!(input.rows["imr_1_1"].terms.as_ref().unwrap().card);
    assert_eq!(input.rows["imr_1_2"].terms, None);
    assert!(!input.rows["imr_1_3"].terms.as_ref().unwrap().card);
    let slab = |row: &str| input.rows[row].terms.as_ref().unwrap().slab.clone();
    let named = Slab {
        company: "PSA".into(),
        number: "101".into(),
    };
    assert_eq!(slab("imr_1_1"), Some(named));
    assert_eq!([slab("imr_1_8"), slab("imr_1_9")], [None, None]);
}

#[test]
fn a_draft_listing_needs_a_price_and_a_cap() {
    let priced = json!({
        "listing_price_amount": "5.00",
        "listing_price_currency_code": "USD",
        "listing_quantity_cap": 1,
    });
    let row = |given| terms(with(priced.clone(), given));
    assert!(row(json!({})).offers());
    for left_out in priced.as_object().unwrap().keys() {
        assert!(!row(json!({ left_out: null })).offers(), "{left_out}");
    }
    assert!(!row(json!({ "listing_price_currency_code": "" })).offers());
    assert!(!row(json!({ "listing_quantity_cap": 0 })).offers());
}

/// 2026-12-24T10:00:00Z
const NOW: i64 = 1_798_106_400_000;

fn costing(amount: Value, currency: Value, at: Value) -> Terms {
    terms(json!({
        "acquisition_cost_amount": amount,
        "acquisition_cost_currency_code": currency,
        "acquisition_occurred_at": at,
    }))
}

fn choice(dimension: &str, option: &str) -> Choice {
    Choice {
        dimension: dimension.into(),
        option: option.into(),
    }
}

#[test]
fn what_a_row_stocks_is_told_as_the_incumbent_tells_it() {
    let occurred =
        |at: &str| json!({ "kind": "occurred", "occurredAt": at, "source": "import-supplied" });
    let said = "2026-12-01T10:00:00.1230+02:00";
    let options = json!([
        { "dimensionId": " dim_b ", "optionId": "opt_1 " },
        { "dimensionId": "dim_a", "optionId": "opt_2" },
    ]);
    let paid = costing(json!("007.5"), json!("USD"), json!(said));
    let received = Received::of(&paid, 3, NOW).unwrap();
    let item = NewItem {
        id: "inv_1_1",
        account: "acc_1",
        catalog_item: " cat_1 ",
        location: " loc_1",
        received: &received,
        number: None,
    };
    let intent = json!({
        "accountId": "acc_1",
        "catalogItemId": "cat_1",
        "selectedOptions": [
            { "dimensionId": "dim_a", "optionId": "opt_2" },
            { "dimensionId": "dim_b", "optionId": "opt_1" },
        ],
        "gradedCard": null,
        "storageLocationId": "loc_1",
        "totalQuantity": 3,
        "acquisitionCostAmount": "7.50",
        "acquisitionCostCurrencyCode": "USD",
        "acquisitionOccurrence": occurred("2026-12-01T08:00:00.123Z"),
        "itemIdOverride": "inv_1_1",
    });
    assert_eq!(item.intent(&options), Ok(intent.clone()));
    let named = NewItem {
        number: Some("1001"),
        ..item
    };
    let numbered = with(intent.clone(), json!({ "certificationNumber": "1001" }));
    assert_eq!(named.intent(&options), Ok(numbered));
    let twice = json!([
        { "dimensionId": "dim_a", "optionId": "opt_1" },
        { "dimensionId": " dim_a", "optionId": "opt_2" },
    ]);
    for options in [twice, json!({}), json!([{ "dimensionId": "dim_a" }])] {
        assert_eq!(item.intent(&options), Err(Refused));
    }
    let chosen = crate::selection::Product {
        id: "cat_1::dim_a:opt_2|dim_b:opt_1".into(),
        choices: vec![choice("dim_a", "opt_2"), choice(" dim_b ", "opt_1 ")],
    };
    let grade = Grade {
        company: "PSA".into(),
        grade: "10".into(),
    };
    let mut created = with(
        intent,
        json!({
            "itemId": "inv_1_1",
            "productId": "cat_1::dim_a:opt_2|dim_b:opt_1",
            "gradedCard": {
                "gradingCompany": "PSA",
                "grade": "10",
                "certificationNumber": null,
                "population": null,
                "conditionDescriptors": [],
            },
            "acquisitionOccurrence": occurred(said),
            "receipt": {
                "quantity": 3,
                "status": "actual",
                "currencyCode": "USD",
                "totalCents": "2250",
                "allocation": [{ "quantity": 3, "unitCents": "750" }],
            },
        }),
    );
    created.as_object_mut().unwrap().remove("itemIdOverride");
    assert_eq!(item.created(&chosen, Some(&grade)), created);
    let stated = &named.created(&chosen, Some(&grade))["gradedCard"];
    let graded = created["gradedCard"].clone();
    let numbered = with(graded, json!({ "certificationNumber": "1001" }));
    assert_eq!(*stated, numbered);
    let raw = with(created, json!({ "gradedCard": null }));
    assert_eq!(item.created(&chosen, None), raw);
    assert_eq!(named.created(&chosen, None), raw);

    let bare = Received::of(&costing(json!(null), json!(null), json!(null)), 3, NOW).unwrap();
    let bare = NewItem {
        received: &bare,
        ..item
    };
    let intent = bare.intent(&json!([])).unwrap();
    let unknown = json!({ "kind": "unknown" });
    assert_eq!(intent["acquisitionOccurrence"], unknown);
    assert_eq!(intent["acquisitionCostAmount"], Value::Null);
    assert_eq!(intent["acquisitionCostCurrencyCode"], Value::Null);
    let receipt = &bare.created(&chosen, None)["receipt"];
    let nothing = json!({
        "quantity": 3,
        "status": "unknown",
        "currencyCode": null,
        "totalCents": null,
        "allocation": [],
    });
    assert_eq!(*receipt, nothing);

    let received = Received::of(&costing(json!("0.1"), json!("USD"), json!(said)), 2, NOW);
    let received = received.unwrap();
    let more = Adjustment {
        item: "inv_9",
        account: "acc_1",
        mode: Mode::Add,
        delta: 2,
        received: Some(&received),
    };
    let intent = json!({
        "operation": "adjustment",
        "accountId": "acc_1",
        "itemId": "inv_9",
        "quantityDelta": 2,
        "receiptCost": { "kind": "actual", "currencyCode": "USD", "unitAmount": "0.10" },
        "reason": "Import quantity adjustment",
        "reasonCode": "intake",
        "sourceRef": null,
        "acquisitionOccurrence": occurred("2026-12-01T08:00:00.123Z"),
    });
    assert_eq!(more.intent(), intent);
    let adjusted = json!({
        "itemId": "inv_9",
        "quantityDelta": 2,
        "reason": "Import quantity adjustment",
        "reasonCode": "intake",
        "sourceRef": null,
        "acquisitionOccurrence": occurred(said),
        "receipt": {
            "quantity": 2,
            "status": "actual",
            "currencyCode": "USD",
            "totalCents": "20",
            "allocation": [{ "quantity": 2, "unitCents": "10" }],
        },
    });
    assert_eq!(more.adjusted(), adjusted);
    let fewer = Adjustment {
        mode: Mode::Replace,
        delta: -2,
        received: None,
        ..more
    };
    let told = json!({
        "itemId": "inv_9",
        "quantityDelta": -2,
        "reason": "Import exact quantity",
        "reasonCode": "correction",
        "sourceRef": null,
    });
    assert_eq!(fewer.adjusted(), told);
    let own = json!({ "operation": "adjustment", "accountId": "acc_1" });
    assert_eq!(fewer.intent(), with(told, own));
    // Stock that a row sets is corrected, whichever way.
    let set = Adjustment {
        mode: Mode::Replace,
        ..more
    };
    assert_eq!(set.adjusted()["reasonCode"], "correction");
}

#[test]
fn a_cost_that_cannot_be_refuses_the_row() {
    let read = |amount: Value, currency: Value, at: Value| {
        Received::of(&costing(amount, currency, at), 3, NOW).is_ok()
    };
    for (amount, known) in [
        (json!("9999999999.99"), true),
        (json!(" 1 "), true),
        (json!("10000000000"), false),
        (json!("1.234"), false),
        (json!(".5"), false),
        (json!("1."), false),
        (json!(""), false),
        (json!(null), false),
    ] {
        assert_eq!(
            read(amount.clone(), json!("USD"), json!(null)),
            known,
            "{amount}"
        );
    }
    assert!(!read(json!("1"), json!("usd"), json!(null)));
    assert!(!read(json!("1"), json!(null), json!(null)));
}

#[test]
fn stock_is_received_without_a_date_that_cannot_be() {
    let known = |at: &str| {
        let row = costing(json!(null), json!(null), json!(at));
        let received = Received::of(&row, 3, NOW).unwrap();
        let change = Adjustment {
            item: "inv_9",
            account: "acc_1",
            mode: Mode::Add,
            delta: 3,
            received: Some(&received),
        };
        let at = change.intent()["acquisitionOccurrence"]["occurredAt"].clone();
        let told = change.adjusted()["acquisitionOccurrence"]["kind"] == "occurred";
        assert_eq!(told, !at.is_null());
        at
    };
    for (at, kept) in [
        ("2026-12-24T10:00:00.000Z", Some("2026-12-24T10:00:00Z")),
        ("2026-12-24T12:00:00+02:00", Some("2026-12-24T10:00:00Z")),
        (
            "2024-02-29T01:00:00.50+02:00",
            Some("2024-02-28T23:00:00.5Z"),
        ),
        ("1900-01-01T00:00:00.000Z", Some("1900-01-01T00:00:00Z")),
        ("2026-12-24T10:00:00.001Z", None),
        ("1899-12-31T23:59:59.999Z", None),
        ("2025-02-29T10:00:00.000Z", None),
        ("2026-12-24", None),
        ("", None),
    ] {
        assert_eq!(known(at), json!(kept), "{at}");
    }
}

#[test]
fn a_slab_names_who_graded_it_and_what_they_gave_it() {
    let option =
        |id: &str, label: &str, code: &str| json!({ "optionId": id, "code": code, "label": label });
    let dimension = |id: &str, name: &str, options: Value, when: Value| {
        json!({
            "dimensionId": id,
            "dimensionName": name,
            "required": false,
            "allowedOptions": options,
            "appliesWhen": when,
        })
    };
    let slab = json!([{ "dimensionId": "form", "optionIds": ["graded"] }]);
    let forms = json!([
        option("raw", "Raw", ""),
        option("graded", "", "Graded"),
        option("other", "Graded copy", ""),
    ]);
    let by = json!([option("psa", " PSA ", ""), option("blank", " ", "")]);
    let dimensions = json!([
        dimension("form", "Form", forms, json!([])),
        dimension("by", "Grading Company", by, slab.clone()),
        dimension("grade", "Grade", json!([option("ten", "10", "")]), slab),
        dimension(
            "form2",
            "Set Form",
            json!([option("graded", "Graded", "")]),
            json!([]),
        ),
    ]);
    let schema = json!({ "canonicalDimensionOrder": dimensions, "dimensions": dimensions });
    let schema = Schema::read(&schema).unwrap();
    let graded = |chosen: &[(&str, &str)]| {
        let choices: Vec<_> = chosen.iter().map(|(of, is)| choice(of, is)).collect();
        let product = product("cat_1", Some(&schema), &choices).unwrap();
        schema.graded(&product.choices)
    };
    assert_eq!(graded(&[]), Ok(None));
    assert_eq!(graded(&[("form", "raw")]), Ok(None));
    let ten = [("form", "graded"), ("by", "psa"), ("grade", "ten")];
    let slab = Grade {
        company: "PSA".into(),
        grade: "10".into(),
    };
    assert_eq!(graded(&ten), Ok(Some(slab)));
    for chosen in [
        &ten[..2],
        &[("form", "graded"), ("by", "blank"), ("grade", "ten")],
        // Neither is a slab, though each reads as one.
        &[("form", "other")],
        &[("form", "raw"), ("form2", "graded")],
    ] {
        assert_eq!(graded(chosen), Err(Malformed), "{chosen:?}");
    }
}

#[test]
fn a_certificate_is_a_number_that_names_one_card() {
    let of = |company: Value, number: Value| json!({ "gradingCompany": company, "certificationNumber": number });
    let known = of(json!("PSA"), json!(" #00 1a"));
    assert_eq!(certificate(&known), Ok(Some(("PSA", " #00 1a"))));
    for none in [
        Value::Null,
        json!({ "gradingCompany": "PSA" }),
        of(json!("PSA"), Value::Null),
        of(json!("PSA"), json!("")),
        of(json!("PSA"), json!("N/A")),
        of(json!("PSA"), json!("000")),
        // The incumbent looks for these ten digits only.
        of(json!("PSA"), json!("\u{ff11}")),
        of(Value::Null, json!("000")),
    ] {
        assert_eq!(certificate(&none), Ok(None), "{none}");
    }
    for unknown in [
        of(json!("PSA"), json!(1001)),
        of(Value::Null, json!("1001")),
    ] {
        assert_eq!(certificate(&unknown), Err(Refused), "{unknown}");
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_certificate_is_taken_as_the_incumbent_takes_it() {
    use super::flat;
    use crate::postgres::certificate::{HOLD, LISTED, OWNER_LOCK, TAKE, UNREADABLE, in_use};
    let (_, key) = CERTIFIED.split_once("`regexp_replace(").unwrap();
    let key = format!("regexp_replace({}", key.split_once('`').unwrap().0);
    // A template holds one backslash of the two that its source has.
    let key = key.replace("\\\\s", "\\s");
    let mut text = CERTIFIED.to_owned();
    for value in ["$3::text", "item.graded_card->>'certificationNumber'"] {
        text = text.replace(
            &format!("${{certificationKeySql(\"{value}\")}}"),
            &key.replace("${value}", value),
        );
    }
    for sql in [TAKE, HOLD, LISTED] {
        assert!(flat(&text).contains(&flat(sql)), "{sql}");
    }
    assert!(RESERVED.contains(&format!("\"{OWNER_LOCK}\"")));
    assert!(CLAIM.contains(&format!("\"{UNREADABLE}\"")));
    let words = in_use("${slab.gradingCompany}", "${slab.certificationNumber}");
    assert!(CLAIM.contains(&format!("`{words}`")));
}

#[test]
fn a_row_names_the_item_and_listing_it_makes() {
    assert_eq!(made("imr_1_2", "inv"), "inv_1_2");
    assert_eq!(made("imr_1_2", "lst"), "lst_1_2");
    assert_eq!(made("row_1", "inv"), "row_1");
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_query_is_the_incumbent_one() {
    use super::flat;
    use crate::postgres::{batch, commit, records, stock};
    let committed = commit::COMMITTED.replace("$4::text::timestamptz", "$4::timestamptz");
    let rows = batch::ROWS;
    let from = rows.find("to_char(acquisition").unwrap();
    let to = from + rows[from..].find("WHERE").unwrap();
    let rows = format!(
        "{}acquisition_occurred_at::text {}",
        &rows[..from],
        &rows[to..]
    )
    .replace("1900-01-01T00:00:00Z", "${EARLIEST_ACQUISITION_AT}")
    .replace(" LIMIT 100", "");
    let listed = QUERIES
        .lines()
        .filter(|line| !line.trim_start().starts_with("-- "));
    let listed = listed.collect::<Vec<_>>().join("\n");
    for (text, sql) in [
        (RUNTIME, commit::CLAIM),
        (RUNTIME, stock::IMPORTED),
        (RUNTIME, stock::REFUSE),
        (QUERIES, stock::ENTRIES),
        (QUERIES, stock::AHEAD),
        (QUERIES, stock::SHARED),
        (QUERIES, stock::GRADED),
        (RUNTIME, committed.as_str()),
        (RUNTIME, commit::COUNTED),
        (RUNTIME, commit::PENDING),
        (DELIVERY, commit::OFFER),
        (listed.as_str(), rows.as_str()),
        (LINKS, records::FENCE),
        (LINKS, records::HOLD_FENCES),
    ] {
        assert!(flat(text).contains(&flat(sql)), "{sql}");
    }
    // The incumbent puts this one together from parts. Its sources are all but the
    // seller's own kinds of file.
    let sources = batch::UNPRICED.split_once("source_key IN (").unwrap().1;
    let sources = sources.split_once(')').unwrap().0.replace('\'', "");
    let own = ["native-csv", "saved-list"];
    let known = crate::snapshot::SOURCES
        .iter()
        .filter(|key| !own.contains(key));
    let known: Vec<_> = known.copied().collect();
    assert_eq!(sources.split(", ").collect::<Vec<_>>(), known);
    let counted = batch::UNPRICED.split_once("ELSE").unwrap().1;
    let counted = counted.split_once("END AS").unwrap().0;
    let quoted = known.iter().map(|key| format!("'{key}'"));
    let quoted = quoted.collect::<Vec<_>>().join(", ");
    let counted = counted.replace(&quoted, "${MARKETPLACE_FILE_SOURCE_KEYS_SQL}");
    assert!(flat(QUERIES).contains(&flat(&counted)), "{counted}");
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_commit_says_why_it_stopped_in_the_incumbents_words() {
    use crate::postgres::commit::words;
    for (text, code) in [
        (RUNTIME, "import_commit_missing_event_context"),
        (SHADOW, "import_commit_refused_connector_shadow"),
        (RUNTIME, "import_job_failed_reconciliation_required"),
    ] {
        assert!(RUNTIME.contains(&format!("\"{code}\"")), "{code}");
        assert!(
            text.contains(&format!("\"{}\"", words(Some(code)))),
            "{code}"
        );
    }
    let other = words(Some("import_job_failed_reconciliation_required"));
    assert_eq!(words(None), other);
}
