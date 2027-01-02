use crate::{
    cutover::{Holding, Shown, drift},
    gate::{Gate, HELD, Hold, Link, skus},
    selection::Choice,
    snapshot::{Intent, Reference},
};
use serde_json::{Value, json};
use std::collections::HashSet;

mod adapters;
mod commits;
mod intake;
mod plans;
mod rows;
mod slabs;

const RUNTIME: &str = include_str!("../../runtime.ts");
const SNAPSHOT: &str = include_str!("../../safe-snapshot.ts");
const CSV: &str = include_str!("../../../domain/csv.ts");
const CONFLICTS: &str = include_str!("../../../domain/ebay-import-conflicts.ts");
const KINDS: &str = include_str!("../../../domain/job-kinds.ts");
const PROFILES: &str = include_str!("../../../domain/import-source-profiles.ts");
const PRODUCT: &str = include_str!("../../../domain/product-validation.ts");
const REVIEW: &str = include_str!("../../../domain/import-batch-review.ts");
const REASON: &str = include_str!("../../../domain/row-held-reason.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const CUTOVER: &str = include_str!("../../../read-model/cutover.ts");
const LEDGER: &str = include_str!("../../../read-model/ledger.ts");
const MAPPINGS: &str = include_str!("../../../read-model/account-sku-mappings.ts");
const SHADOWS: &str = include_str!("../../../read-model/connector-shadows.ts");
const GATE: &str = include_str!("../../../../channel-sku-links/api/import-gate.ts");
const COPY: &str = include_str!("../../../../channel-sku-links/domain/seller-copy.ts");
const CARD: &str = include_str!("../../../../channel-sku-links/read-model/card-key.ts");
const LINKS: &str = include_str!("../../../../channel-sku-links/read-model/store.ts");
const CATALOG: &str = include_str!("../../../../inventory-items/integrations/catalog/queries.ts");
const LOCATIONS: &str = include_str!("../../../../storage-locations/read-model/queries.ts");
const SELECTION: &str = include_str!("../../../../../../../contracts/product-selection/index.ts");
const GTIN: &str = include_str!("../../../../../../../contracts/primitives/gtin.ts");
const LANES: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's text. A
/// change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (RUNTIME, "const MONEY_PATTERN", "\n", 0xfeae_c236_d56d_01ad),
        (
            RUNTIME,
            "function clean(value",
            "\n}\n",
            0x5990_5626_b074_3fdd,
        ),
        (
            RUNTIME,
            "function positiveWholeNumber",
            "function itemIdForRow",
            0x7b74_dba6_dcdb_11f5,
        ),
        (
            RUNTIME,
            "function rowIdForBatchRow",
            "export function indexInventoryImportCommitRows",
            0xdb09_16db_713a_1d45,
        ),
        (
            RUNTIME,
            "async function loadCreateBatchJobInput",
            "async function persistAccountSkuMapping",
            0x0aba_f0de_5b50_7d5b,
        ),
        (
            RUNTIME,
            "async function ensureCreateBatchHeader",
            "function assertMatchingCreateJob",
            0x06ad_f0ee_53bc_05b4,
        ),
        (
            RUNTIME,
            "function enqueueCreateWorkUnits",
            "async function enqueueCreateBatchJob",
            0xf4bd_f583_26f9_ba3f,
        ),
        (
            RUNTIME,
            "processNextImportBatchJob: async (input) => {",
            "getImportBatchWorkUnitSummary",
            0xd275_2160_b632_4a75,
        ),
        (
            RUNTIME,
            "async function processNextCreateBatchWorkUnit",
            "class InventoryImportBatchClaimLostError",
            0xfa0f_6ab6_5471_cf42,
        ),
        (
            RUNTIME,
            "function importBatchJobProgress",
            "function commandReceiptFromEventMetadata",
            0x2724_8b9b_60fa_c713,
        ),
        (
            RUNTIME,
            "export function shouldDeferImportBatchParentClaimForCreateUnitMiss",
            "async function requireImportBatchJobClaim",
            0xcf39_93fd_2b91_08c4,
        ),
        (
            SNAPSHOT,
            "const valueKeys",
            "export type InventoryImportSnapshotInput",
            0xd0ce_3f6d_0b4a_e935,
        ),
        (
            SNAPSHOT,
            "function rowLeaf",
            "export const INVENTORY_IMPORT_LEGACY_VALUE_MARKER",
            0xd66f_77ba_7b7f_24e0,
        ),
        (
            SNAPSHOT,
            "function isValueKey",
            "\n}\n",
            0xd359_ec74_28c0_5715,
        ),
        (
            SNAPSHOT,
            "function safeValues",
            "\n}\n",
            0x47de_371b_b67e_631d,
        ),
        (
            SNAPSHOT,
            "export function readInventoryImportSnapshotRow",
            "\n}\n",
            0x56ef_fa22_6b65_61f6,
        ),
        (
            SNAPSHOT,
            "export async function loadInventoryImportSnapshotHeader",
            "",
            0xe99d_2a48_c231_c17a,
        ),
        (SNAPSHOT, "function safeRow", "\n}\n", 0x8682_ad35_6849_32c2),
        (
            SNAPSHOT,
            "export function prepareInventoryImportSnapshot",
            "export async function loadInventoryImportSnapshotHeader",
            0x0b7b_be0f_d0e4_4008,
        ),
        (
            CSV,
            "export class ImportCsvError",
            "function nativeInventoryExportOptionColumns",
            0xc6e8_a341_affc_b0ba,
        ),
        (CSV, "function parseRecords", "", 0x524f_9492_abcc_57d7),
        (CONFLICTS, "", "", 0x36fa_5026_abab_fe72),
        (KINDS, "", "", 0x6b2a_cc1d_2ef0_4dad),
        (PRODUCT, "", "", 0x862e_fc81_2967_b769),
        (REVIEW, "", "", 0x4be1_3a0d_6fb4_2e06),
        (REASON, "", "", 0x7821_4806_5a1c_0f46),
        (
            QUERIES,
            "const IMPORT_BATCH_STATUS_SQL",
            "function normalizeRow",
            0xaa06_da2c_16ad_a1ff,
        ),
        (
            QUERIES,
            "export async function getImportBatch",
            "export async function listImportBatches",
            0x840e_5764_227b_d89f,
        ),
        (CUTOVER, "function instant", "\n}\n", 0x067d_1407_d7fe_f487),
        (
            CUTOVER,
            "export async function verifyCutoverShadow",
            "export async function readCutoverOutboundHold",
            0x22e6_58f3_6e4d_2ab1,
        ),
        (
            LEDGER,
            "export async function holdings",
            "export async function ledgerSummary",
            0x5fe1_6b09_3f16_5d29,
        ),
        (
            MAPPINGS,
            "",
            "function accountSkuItemTargetKey",
            0x4d6b_73db_ea18_0313,
        ),
        (
            SHADOWS,
            "export const CONNECTOR_SHADOW_STORED_STATUS",
            "export async function lockConnectorShadows",
            0x6d66_daa5_ca27_b267,
        ),
        (GATE, "", "", 0xb990_20a2_9e18_ca39),
        (COPY, "", "", 0x4930_528e_9a35_7d28),
        (CARD, "", "", 0x89fe_755d_5c63_2644),
        (
            LINKS,
            "const maxRefusedProducts",
            "async function lockChannelSkuFences",
            0xde64_334d_f155_32e0,
        ),
        (
            LINKS,
            "export async function readChannelSkuLinks",
            "\n}\n",
            0x38d9_4fa4_c416_6614,
        ),
        (
            CATALOG,
            "function toInventoryCatalogItemSnapshot",
            "",
            0x1415_30c6_2bbf_3286,
        ),
        (
            LOCATIONS,
            "export async function listStorageLocations",
            "",
            0x37cc_98b8_e33b_8b15,
        ),
        (SELECTION, "", "", 0xcd15_0737_7667_b6ad),
        (GTIN, "", "", 0x2756_d13d_e7b1_526e),
    ];
    unchanged(&pins);
}

/// Each text between two others, by its hash.
fn unchanged(pins: &[(&str, &str, &str, u64)]) {
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
            let hash = fnv(&text[start..end]);
            (hash != *pin).then(|| format!("{from}|{to} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_query_is_the_incumbent_one() {
    use crate::{
        postgres::{batch, create, cutover, source},
        statements,
    };
    let store = batch::STORE
        .replace("::text::numeric", "")
        .replace("::text::timestamptz", "");
    // Of a mapping, the incumbent reads columns that nothing uses.
    let mapped = &statements::BY_SKU[statements::BY_SKU.find("FROM").unwrap()..];
    for (text, sql) in [
        (RUNTIME, batch::KEPT),
        (RUNTIME, store.as_str()),
        (RUNTIME, create::UNITS),
        (RUNTIME, create::LEFT),
        (RUNTIME, batch::COUNTED),
        (SNAPSHOT, source::HEADER),
        (MAPPINGS, mapped),
        (LEDGER, cutover::HOLDINGS),
        (CUTOVER, cutover::EXPORT),
        (CUTOVER, cutover::AMBIGUOUS),
        (CUTOVER, cutover::DRIFTED),
        (CUTOVER, cutover::VERIFIED),
    ] {
        assert!(flat(text).contains(&flat(sql)), "{sql}");
    }
    // `isUnreadChannelSku`, whose number `COPY` holds.
    let unread = "(state = 'matching' AND facts IS NULL AND attempts >= 8) AS unread";
    assert!(statements::LINKS.contains(unread));
    // The incumbent puts these together from parts, so its whole text was hashed. Of
    // its links, all but the columns it reads.
    let links = &statements::LINKS[statements::LINKS.find("(state <> 'matching'").unwrap()..];
    for (sql, hash) in [
        (batch::BEGIN, 0x26c9_867d_6fc5_53a6),
        (statements::COUNTS, 0x9bcc_8d7d_fd5a_7d8f),
        (batch::BATCH, 0x84b6_108c_8f6a_7614),
        (links, 0xa4b7_8f63_4840_1adc),
    ] {
        assert_eq!(fnv(&flat(sql)), hash, "{sql}");
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_lane_is_the_registered_one() {
    use crate::postgres::{COMMIT, CREATE, SCHEDULE};
    let lane = SCHEDULE.name.strip_prefix("job:").unwrap();
    let lane = lane.strip_suffix(".lane-1").unwrap();
    assert!(LANES.contains(&format!("\"{lane}\"")));
    for kind in CREATE.iter().chain(&COMMIT) {
        assert!(KINDS.contains(&format!("\"{kind}\"")), "{kind}");
    }
}

/// As `parseJobReply` in platform-runtime's projection-socket.ts asks.
#[cfg(feature = "native-postgres")]
#[test]
fn the_worker_takes_a_pass_that_only_failed_to_deliver() {
    use crate::postgres::{JobPass, undelivered};
    let done = undelivered("record-unavailable".into());
    let JobPass::Ran { due, ran, acted } = done.pass else {
        panic!("a pass that ran");
    };
    assert!(ran + done.failed.len() as u64 <= due && acted <= ran);
    assert_eq!(done.failed.len(), 1);
}

#[test]
fn every_source_is_read_in_its_adapters_version() {
    let named = |key: &str| -> Vec<&str> {
        let said = PROFILES.lines().map(str::trim);
        let said = said.filter_map(|line| line.strip_prefix(key)?.strip_suffix(','));
        said.filter(|said| !said.contains('|')).collect()
    };
    assert_eq!(named("adapterVersion: "), ["2"; 7]);
    let sources: Vec<_> = named("sourceKey: ")
        .iter()
        .map(|key| key.trim_matches('"'))
        .collect();
    assert_eq!(sources, crate::snapshot::SOURCES);
}

fn reference(provider: &str, key: &str) -> Reference {
    Reference {
        provider: provider.into(),
        key: key.into(),
        name: None,
        intent: Some(Intent::Product),
    }
}

fn matched(sku: &str, item: &str, product: &str) -> Link {
    Link {
        sku: sku.into(),
        state: "matched".into(),
        item: Some(item.into()),
        product: Some(product.into()),
        choices: vec![Choice {
            dimension: "condition".into(),
            option: "near_mint".into(),
        }],
        ..Link::default()
    }
}

#[test]
fn a_reason_reads_as_the_seller_sees_it_elsewhere() {
    let copy = flat(COPY);
    for (reason, message) in HELD {
        assert!(copy.contains(message), "{reason}");
        assert!(copy.contains(reason), "{reason}");
    }
}

#[test]
fn links_are_read_by_the_rows_exact_skus() {
    let references = [
        reference("tcgplayer", "sku:90"),
        reference("tcgplayer", "sku:7"),
        reference("tcgplayer", "sku:90"),
        reference("tcgplayer", "sku:07"),
        reference("tcgplayer", "sku:12345678901234567"),
        reference("tcgplayer", "product:5"),
        reference("account", "sku:8"),
        reference("tcgplayer", "sku:"),
    ];
    assert_eq!(skus(&references), ["7", "90"]);
}

#[test]
fn a_row_is_held_until_its_link_is_a_match() {
    let references = [
        reference("tcgplayer", "sku:7"),
        reference("tcgplayer", "sku:9"),
    ];
    let says = |links: &[Link]| match Gate::of(&references, links) {
        Gate::Held { reference, hold } => format!("{} {}", reference.key, hold.message()),
        Gate::Linked {
            reference, product, ..
        } => format!("{} {product}", reference.key),
        Gate::Unlinked => "unlinked".into(),
    };
    let message = |reason: &str| HELD.iter().find(|(known, _)| *known == reason).unwrap().1;
    let (seven, nine) = (
        matched("7", "cat_1", "cat_1::"),
        matched("9", "cat_1", "cat_1::"),
    );
    assert_eq!(says(&[]), "unlinked");
    assert_eq!(says(&[matched("8", "cat_1", "cat_1::")]), "unlinked");
    assert_eq!(says(std::slice::from_ref(&seven)), "sku:7 cat_1::");
    assert_eq!(says(std::slice::from_ref(&nine)), "sku:9 cat_1::");
    assert_eq!(says(&[nine.clone(), seven.clone()]), "sku:7 cat_1::");
    let other = matched("9", "cat_1", "cat_1::condition:damaged");
    let conflict = format!("sku:9 {}", message("catalog-reference-conflict"));
    assert_eq!(says(&[seven.clone(), other]), conflict);
    let link = |state: &str, reason: Option<&str>, readable| Link {
        sku: "9".into(),
        state: state.into(),
        reason: reason.map(str::to_owned),
        readable,
        ..Link::default()
    };
    let unread = |link| Link {
        unread: true,
        ..link
    };
    for (link, reason) in [
        (
            Link {
                ignored: true,
                ..nine.clone()
            },
            "ignored",
        ),
        (
            Link {
                product: None,
                ..nine
            },
            "not-in-catalog",
        ),
        (link("matching", None, true), "matching"),
        (link("matching", None, false), "not-in-catalog"),
        (unread(link("matching", None, true)), "not-read"),
        (unread(link("matching", None, false)), "not-in-catalog"),
        (
            Link {
                ignored: true,
                ..unread(link("matching", None, true))
            },
            "ignored",
        ),
        (link("needs-you", Some("choose-form"), true), "choose-form"),
        (
            link("needs-you", Some("something-new"), true),
            "choose-details",
        ),
        (link("needs-you", None, true), "choose-details"),
        (
            link("excluded", Some("not-found-on-channel"), true),
            "not-found-on-channel",
        ),
        (
            link("excluded", Some("something-new"), true),
            "not-in-catalog",
        ),
    ] {
        // Whatever the first SKU of the row is matched to.
        let held = says(&[seven.clone(), link]);
        assert_eq!(held, format!("sku:9 {}", message(reason)));
    }
}

#[test]
fn a_match_admits_only_its_own_product() {
    let references = [reference("tcgplayer", "sku:7")];
    let refused = |gate: &Gate, item, product| gate.refuses(item, product).map(Hold::waits);
    let gate = Gate::of(&references, &[matched("7", "cat_1", "cat_1::")]);
    assert_eq!(refused(&gate, Some("cat_1"), Some("cat_1::")), None);
    // What the seller corrects on the row does not wait for their listing review.
    assert_eq!(refused(&gate, Some("cat_1"), None), Some(false));
    assert_eq!(refused(&gate, Some("cat_2"), Some("cat_1::")), Some(false));
    let waiting = Link {
        sku: "7".into(),
        state: "matching".into(),
        readable: true,
        ..Link::default()
    };
    let unread = Link {
        unread: true,
        ..waiting.clone()
    };
    for link in [waiting, unread] {
        let gate = Gate::of(&references, &[link]);
        assert_eq!(refused(&gate, Some("cat_1"), Some("cat_1::")), Some(true));
    }
    assert_eq!(refused(&Gate::of(&references, &[]), None, None), None);
}

#[test]
fn an_export_is_compared_with_the_stock_it_should_show() {
    let shown = |sku: Option<&str>, quantity| Shown {
        sku: sku.map(str::to_owned),
        quantity,
        ..Shown::default()
    };
    let holding = |skus: &[&str], available| Holding {
        skus: skus.iter().map(|sku| (*sku).to_owned()).collect(),
        available,
        ..Holding::default()
    };
    let stock = [
        holding(&["A-1", "a-2"], 3),
        holding(&["A-1"], 2),
        holding(&["B"], 4),
        holding(&["C", "D"], 0),
        holding(&[], 1),
        holding(&["E"], -1),
    ];
    let ambiguous = HashSet::from(["x".to_owned()]);
    // The two holdings that share a SKU are compared as one, whatever its case.
    assert_eq!(
        drift(&[shown(Some(" a-1 "), 5)], &stock[..2], &ambiguous),
        Vec::<Value>::new()
    );
    let export = [
        shown(Some("a-1"), 6),
        shown(Some("A-2"), 3),
        shown(Some("A-1"), 5),
        shown(None, 1),
        shown(Some("X"), 1),
        shown(Some("y"), 2),
        shown(Some("z"), 0),
        shown(Some("D"), 0),
    ];
    assert_eq!(
        drift(&export, &stock, &ambiguous),
        [
            json!({ "reason": "quantity", "sku": "a-1", "expected": 5, "available": 6 }),
            json!({ "reason": "ambiguous", "sku": "a-2" }),
            json!({ "reason": "duplicate", "sku": "A-1" }),
            json!({ "reason": "unresolved", "sku": null }),
            json!({ "reason": "ambiguous", "sku": "x" }),
            json!({ "reason": "unresolved", "sku": "y" }),
            json!({ "reason": "missing", "sku": "B" }),
            json!({ "reason": "missing", "sku": null }),
            json!({ "reason": "missing", "sku": "E" }),
        ]
    );
}

#[test]
fn a_row_without_a_seller_sku_is_compared_by_its_product() {
    let shown = |listing: &str, product: Option<&str>, quantity| Shown {
        sku: None,
        listing: Some(listing.into()),
        product: product.map(str::to_owned),
        quantity,
    };
    let holding = |sku: &str, product: &str, available| Holding {
        skus: vec![sku.into()],
        product: Some(product.into()),
        available,
    };
    let stock = [
        holding("A", "cat_1::", 2),
        holding("B", "cat_1::", 1),
        holding("C", "cat_2::", 4),
    ];
    let named = Shown {
        sku: Some("a".into()),
        ..shown("50", Some("cat_9::"), 2)
    };
    let none = HashSet::new();
    let export = [
        shown("51", Some("cat_1::"), 3),
        shown("52", Some("cat_2::"), 4),
    ];
    assert_eq!(drift(&export, &stock, &none), Vec::<Value>::new());
    let export = [
        named,
        shown("51", Some("cat_1::"), 3),
        shown("52", Some("cat_2::"), 5),
        shown("53", Some("cat_2::"), 4),
        shown("54", None, 0),
        shown("55", Some(""), 0),
        shown("56", Some("cat_3::"), 1),
        shown("57", Some("cat_4::"), 0),
    ];
    assert_eq!(
        drift(&export, &stock, &none),
        [
            json!({ "reason": "ambiguous", "sku": "51" }),
            json!({ "reason": "quantity", "sku": "52", "expected": 4, "available": 5 }),
            json!({ "reason": "duplicate", "sku": "53" }),
            json!({ "reason": "unresolved", "sku": "54" }),
            json!({ "reason": "unresolved", "sku": "55" }),
            json!({ "reason": "unresolved", "sku": "56" }),
            json!({ "reason": "missing", "sku": "B" }),
        ]
    );
}
