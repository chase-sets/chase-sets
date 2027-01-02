use crate::{
    checkpoint::Checkpoint,
    links::{self, LiveRow, Product, external, option_key, parse, plan},
    policy,
    snapshot::{self, HEADER, Limits, Snapshot},
};
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_inventory_channel_sku_read_port::Listed;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashMap;

const CONNECTOR: &str = include_str!("../../../../connector-feed/domain/policy.ts");
const LINKING: &str = include_str!("../../listing-links.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const STOPS: &str = include_str!("../../../../outbound-sync/read-model/unconfirmed-listings.ts");

const FACE: &str = "\u{1f600}";
const LIMITS: Limits = Limits {
    records: 10,
    bytes: 10_000,
};

fn after(text: &'static str, from: &str) -> &'static str {
    text.split_once(from).unwrap_or_else(|| panic!("{from}")).1
}

fn between(text: &'static str, from: &str, to: &str) -> &'static str {
    let rest = after(text, from);
    rest.split_once(to).unwrap_or_else(|| panic!("{to}")).0
}

/// A row's columns with those of `over` replaced, or left out for null.
fn columns(over: &Value) -> Value {
    let mut columns = json!({
        "TCGplayer Id": "123", "Product Line": "Magic", "Set Name": "Alpha",
        "Product Name": "Black Lotus", "Number": "232", "Condition": "Near Mint",
    });
    let named = columns.as_object_mut().unwrap();
    for (name, value) in over.as_object().unwrap() {
        named.insert(name.clone(), value.clone());
    }
    named.retain(|_, value| !value.is_null());
    columns
}

fn row(sku: &str, number: i64, condition: Option<&str>, over: &Value) -> Value {
    json!({
        "externalKey": format!("product:{sku}"), "conditionText": condition, "totalQuantity": 2,
        "pendingQuantityDelta": 0, "priceAmountText": "1.00", "priceAmountMinor": 100,
        "referenceColumns": columns(over), "rowNumber": number,
    })
}

fn export(rows: &[Value]) -> Value {
    json!({
        "parsed": {
            "kind": "parsed", "surface": "live", "header": HEADER, "conditionColumn": "present",
            "parsedRowCount": rows.len(), "completeness": "unverified", "rows": rows,
        },
        "fileSha256": "ab".repeat(32), "capturedAt": "2026-12-23T10:00:00.000Z",
    })
}

fn two_rows() -> Value {
    let near_mint = |sku, number| row(sku, number, Some("Near Mint"), &json!({}));
    export(&[near_mint("123", 2), near_mint("124", 5)])
}

/// The member at `path` replaced, or removed for none.
fn with(value: &Value, path: &str, to: Option<Value>) -> Value {
    let mut value = value.clone();
    let (parent, member) = path.rsplit_once('/').unwrap();
    let parent = value.pointer_mut(parent).unwrap();
    match (parent, to) {
        (Value::Array(items), Some(to)) => {
            let at: usize = member.parse().unwrap();
            items.splice(at..items.len().min(at + 1), [to]);
        }
        (Value::Object(members), Some(to)) => drop(members.insert(member.into(), to)),
        (Value::Object(members), None) => drop(members.remove(member)),
        _ => panic!("{path}"),
    }
    value
}

#[test]
fn a_checkpoint_is_read_and_written_as_the_incumbent_does() {
    let read = |cursor: &str| Checkpoint::read(Some(cursor));
    let new = Checkpoint::read(None).unwrap();
    assert_eq!((new.after.as_deref(), new.horizon), (None, 0));
    for cursor in [
        "{\"after\":null,\"completedHorizon\":\"0\"}",
        "{\"after\":null,\"completedHorizon\":\"9223372036854775807\"}",
        "{\"after\":\"a\\\"b\",\"completedHorizon\":\"12\"}",
    ] {
        assert_eq!(read(cursor).unwrap().write(), cursor);
    }
    for refused in [
        "",
        "null",
        "{}",
        "{\"after\":null}",
        "{\"after\":1,\"completedHorizon\":\"0\"}",
        "{\"after\":null,\"completedHorizon\":0}",
        "{\"after\":null,\"completedHorizon\":\"01\"}",
        "{\"after\":null,\"completedHorizon\":\"-1\"}",
        "{\"after\":null,\"completedHorizon\":\"\"}",
    ] {
        assert_eq!(read(refused), None, "{refused}");
    }
}

/// Which exports are kept, as the incumbent answered for each of these but the day
/// there is not.
#[test]
fn an_export_is_admitted_as_the_incumbent_admits_it() {
    let base = two_rows();
    let admitted = |value: &Value| Snapshot::read(&value.to_string(), LIMITS).is_some();
    assert!(admitted(&base));
    let check = |parent: &str, cases: &[(&str, Value, bool)]| {
        for (path, to, taken) in cases {
            let changed = with(&base, &format!("{parent}{path}"), Some(to.clone()));
            assert_eq!(admitted(&changed), *taken, "{parent}{path} {to}");
        }
    };
    check(
        "",
        &[
            ("/extra", json!(1), false),
            ("/fileSha256", json!("AB".repeat(32)), false),
            ("/fileSha256", json!("ab".repeat(31)), false),
            ("/fileSha256", json!(null), false),
            ("/capturedAt", json!("2026-12-23T10:00:00Z"), true),
            (
                "/capturedAt",
                json!("2026-12-23T04:00:00.123456-06:00"),
                true,
            ),
            ("/capturedAt", json!("2026-12-23"), false),
            ("/capturedAt", json!("2026-02-30T10:00:00Z"), false),
            ("/capturedAt", json!("2026-13-01T10:00:00Z"), false),
            ("/capturedAt", json!(1), false),
        ],
    );
    check(
        "/parsed",
        &[
            ("/extra", json!(1), false),
            ("/kind", json!("refused"), false),
            ("/surface", json!("staged"), false),
            ("/completeness", json!("complete"), false),
            ("/conditionColumn", json!("absent"), false),
            ("/header", json!([]), false),
            ("/header", json!("TCGplayer Id"), false),
            ("/header/0", json!("Id"), false),
            ("/header/16", json!("More"), false),
            ("/parsedRowCount", json!(1), false),
            ("/parsedRowCount", json!(2.0), true),
            ("/parsedRowCount", json!("2"), false),
            ("/rows", json!([]), false),
            ("/rows", json!({}), false),
            ("/rows/0", json!(null), false),
        ],
    );
    let first = "/parsed/rows/0";
    check(
        first,
        &[
            ("/extra", json!(1), false),
            ("/externalKey", json!("123"), false),
            ("/externalKey", json!("product:0123"), false),
            ("/externalKey", json!("product:"), false),
            ("/externalKey", json!("product:1a"), false),
            ("/externalKey", json!("product:12345678901234567890"), true),
            // The other row's.
            ("/externalKey", json!("product:124"), false),
            ("/conditionText", json!(null), true),
            ("/conditionText", json!(""), true),
            ("/conditionText", json!(1), false),
            ("/totalQuantity", json!(1_000_000), true),
            ("/totalQuantity", json!(1_000_001), false),
            ("/totalQuantity", json!(-1), false),
            ("/totalQuantity", json!(1.5), false),
            ("/totalQuantity", json!("2"), false),
            ("/pendingQuantityDelta", json!(-1_000_000), true),
            ("/pendingQuantityDelta", json!(-1_000_001), false),
            ("/priceAmountText", json!(""), true),
            ("/priceAmountText", json!(null), false),
            ("/priceAmountMinor", json!(null), true),
            ("/priceAmountMinor", json!(-1), false),
            ("/priceAmountMinor", json!(9_007_199_254_740_991_i64), true),
            ("/priceAmountMinor", json!(9_007_199_254_740_992_i64), false),
            ("/rowNumber", json!(1), false),
            ("/rowNumber", json!(4), true),
            ("/rowNumber", json!(5), false),
            ("/referenceColumns", json!({}), true),
            ("/referenceColumns", json!([]), false),
            ("/referenceColumns/Other", json!("x"), false),
            ("/referenceColumns/Title", json!(1), false),
            ("/referenceColumns/Title", json!("x"), true),
        ],
    );
    // Every member has to be there.
    for parent in ["", "/parsed", first] {
        let members = base.pointer(parent).unwrap().as_object().unwrap();
        for member in members.keys() {
            let path = format!("{parent}/{member}");
            assert!(!admitted(&with(&base, &path, None)), "{path}");
        }
    }
}

/// A listing with photos, as a connector reports it.
fn photographed(id: &str, number: i64) -> Value {
    json!({
        "externalId": id, "productLine": "Magic", "setName": "Alpha", "productName": "Black Lotus",
        "title": "Graded 9", "number": "232", "conditionText": "Near Mint", "quantity": 1,
        "priceAmountText": "1.00", "priceAmountMinor": 100,
        "photoUrl": "https://pictures.example/1.jpg", "rowNumber": number,
    })
}

#[test]
fn listings_with_photos_are_admitted_as_the_incumbent_admits_them() {
    let reported = |customs: Value| with(&two_rows(), "/parsed/customListings", Some(customs));
    let limits = Limits {
        records: 4,
        ..LIMITS
    };
    let admitted = |value: &Value| Snapshot::read(&value.to_string(), limits).is_some();
    let two = json!([photographed("C-1", 3), photographed("C-2", 6)]);
    let base = reported(two.clone());
    assert!(admitted(&base));
    for (customs, taken) in [
        (json!([]), true),
        (json!(null), false),
        (json!({}), false),
        (json!([null]), false),
        (
            json!([photographed("C-1", 3), photographed("C-1", 6)]),
            false,
        ),
        (
            json!([photographed("C-1", 6), photographed("C-2", 3)]),
            false,
        ),
        // Each is a record of the export, as its rows are.
        (
            json!([6, 7, 8].map(|at| photographed(&format!("C-{at}"), at))),
            false,
        ),
    ] {
        assert_eq!(admitted(&reported(customs.clone())), taken, "{customs}");
    }
    let first = "/parsed/customListings/0";
    for (path, to, taken) in [
        ("/extra", json!(1), false),
        ("/externalId", json!(format!("C-{}", "1".repeat(32))), true),
        ("/externalId", json!(format!("C-{}", "1".repeat(33))), false),
        ("/externalId", json!("C-01"), true),
        ("/externalId", json!("C-"), false),
        ("/externalId", json!("C-1a"), false),
        ("/externalId", json!("c-1"), false),
        ("/externalId", json!("1"), false),
        ("/title", json!(""), true),
        ("/title", json!("a\0"), false),
        ("/title", json!(null), false),
        ("/priceAmountText", json!(1), false),
        ("/conditionText", json!(null), true),
        ("/conditionText", json!(1), false),
        ("/quantity", json!(null), true),
        ("/quantity", json!(0), true),
        ("/quantity", json!(1_000_000), true),
        ("/quantity", json!(1_000_001), false),
        ("/quantity", json!(-1), false),
        ("/quantity", json!("1"), false),
        ("/priceAmountMinor", json!(null), true),
        ("/priceAmountMinor", json!(9_007_199_254_740_992_i64), false),
        ("/photoUrl", json!(null), true),
        ("/photoUrl", json!("https://p.example/"), true),
        ("/photoUrl", json!("https://p.example:8443/a@b"), true),
        ("/photoUrl", json!("https://p.example"), false),
        ("/photoUrl", json!("http://p.example/a"), false),
        ("/photoUrl", json!("https:///a"), false),
        ("/photoUrl", json!("https://me@p.example/a"), false),
        ("/photoUrl", json!("https://p.example/a?b"), false),
        ("/photoUrl", json!("https://p.example/a#b"), false),
        ("/photoUrl", json!("https://p.example/a b"), false),
        ("/photoUrl", json!("https://p.example/a\u{feff}"), false),
        ("/photoUrl", json!(1), false),
        ("/rowNumber", json!(1), false),
        // Those of the rows.
        ("/rowNumber", json!(2), false),
        ("/rowNumber", json!(5), false),
        ("/rowNumber", json!(4), true),
        ("/rowNumber", json!(6), false),
    ] {
        let changed = with(&base, &format!("{first}{path}"), Some(to.clone()));
        assert_eq!(admitted(&changed), taken, "{path} {to}");
    }
    for member in photographed("C-1", 3).as_object().unwrap().keys() {
        let path = format!("{first}/{member}");
        assert!(!admitted(&with(&base, &path, None)), "{path}");
    }
}

/// None at all is not the same as none of them.
#[test]
fn listings_with_photos_are_kept_apart_from_the_rows() {
    let two = json!([photographed("C-1", 3), photographed("C-2", 6)]);
    for (customs, bytes) in [(None, 1_137), (Some(json!([])), 1_157), (Some(two), 1_696)] {
        let sent = match &customs {
            Some(customs) => with(&two_rows(), "/parsed/customListings", Some(customs.clone())),
            None => two_rows(),
        };
        assert_eq!(js::stringify(&sent).len(), bytes);
        let sent = sent.to_string();
        let fits = |bytes| Snapshot::read(&sent, Limits { records: 4, bytes }).is_some();
        assert!(!fits(bytes as i64 - 1));
        let limits = Limits {
            records: 4,
            bytes: bytes as i64,
        };
        let snapshot = Snapshot::read(&sent, limits).unwrap();
        let kept = snapshot.customs().unwrap();
        let kept = kept.map(|kept| serde_json::from_str::<Value>(&kept).unwrap());
        assert_eq!(kept, customs);
        assert_eq!((snapshot.count(), snapshot.listed().len()), (2, 2));
    }
}

#[test]
fn an_export_is_measured_as_the_incumbent_writes_it() {
    let none = json!({});
    let three = export(&[
        row("123", 2, Some("Near Mint"), &none),
        row("123", 3, None, &none),
        row("123", 4, Some(""), &none),
    ]);
    assert_eq!(js::stringify(&three).len(), 1_436);
    let sent = serde_json::to_string_pretty(&three).unwrap();
    let fits = |records, bytes| Snapshot::read(&sent, Limits { records, bytes }).is_some();
    assert!(fits(3, 1_436));
    assert!(!fits(3, 1_435));
    assert!(!fits(2, 1_436));
    let name = json!({ "Product Name": format!("Pok\u{e9}mon {FACE} \"x\"") });
    let wide = export(&[row("123", 2, Some("Near Mint"), &name)]);
    assert_eq!(js::stringify(&wide).len(), 830);
    // However its text writes them.
    let sent = wide.to_string().replace('\u{e9}', "\\u00e9");
    let fits = |bytes| Snapshot::read(&sent, Limits { records: 1, bytes }).is_some();
    assert!(fits(830) && !fits(829));
}

/// The SKUs, what each is and whether it is in stock, as `listedSkus` answered for
/// the same rows.
#[test]
fn the_skus_an_export_lists_are_the_incumbents() {
    let long = FACE.repeat(128);
    let rows = [
        ("9", 0, json!({})),
        ("9", 3, json!({ "TCGplayer Id": "other", "Title": "x" })),
        ("10", 0, json!({ "Condition": " Near Mint " })),
        ("11", 1, json!({})),
        ("11", 1, json!({ "Condition": "Lightly Played" })),
        ("11", 1, json!({})),
        ("12", 1, json!({ "Set Name": long })),
        ("13", 1, json!({ "Set Name": format!("{long}x") })),
        ("12345678901234567", 1, json!({})),
        ("14", 1, json!({ "Number": null })),
        ("8", 2, json!({ "Product Name": "" })),
        ("8", 0, json!({ "Product Name": "" })),
        // A row that is left out has no say.
        ("15", 0, json!({ "Condition": "a" })),
        ("15", 5, json!({ "Condition": "b".repeat(257) })),
    ];
    // An export holds no key twice under one condition, so each row has its own.
    let own = |((sku, quantity, over), number): (&(&str, i64, Value), i64)| {
        let row = row(sku, number, Some(&number.to_string()), over);
        with(&row, "/totalQuantity", Some(json!(quantity)))
    };
    let value = export(&rows.iter().zip(2..).map(own).collect::<Vec<_>>());
    let limits = Limits {
        records: 20,
        bytes: 100_000,
    };
    let sent = value.to_string();
    let listed = Snapshot::read(&sent, limits).unwrap().listed();
    let lotus = ["Magic", "Alpha", "Black Lotus", "232", "Near Mint"];
    let expected = [
        ("9", lotus, true),
        ("10", lotus, false),
        (
            "12",
            ["Magic", long.as_str(), "Black Lotus", "232", "Near Mint"],
            true,
        ),
        ("8", ["Magic", "Alpha", "", "232", "Near Mint"], true),
        ("15", ["Magic", "Alpha", "Black Lotus", "232", "a"], false),
    ];
    assert_eq!(
        listed,
        expected.map(|(sku, said, in_stock)| Listed::new(sku, said, in_stock).unwrap())
    );
}

#[test]
fn an_export_is_stored_and_checked_as_the_incumbent_does() {
    let mut value = two_rows();
    let second = &mut value["parsed"]["rows"][1];
    second["conditionText"] = Value::Null;
    second["priceAmountMinor"] = Value::Null;
    second["priceAmountText"] = json!("a \"b\"");
    second["pendingQuantityDelta"] = json!(-3);
    let sent = value.to_string();
    let snapshot = Snapshot::read(&sent, LIMITS).unwrap();
    let pages: Vec<String> = snapshot.stored().map(Option::unwrap).collect();
    assert_eq!(pages.len(), 1);
    let stored: Value = serde_json::from_str(&pages[0]).unwrap();
    let columns = columns(&json!({}));
    assert_eq!(
        stored,
        json!([
            {
                "external_key": "product:123", "condition_text": "Near Mint", "total_quantity": 2,
                "pending_quantity_delta": 0, "price_amount_text": "1.00", "price_amount_minor": 100,
                "reference_columns": columns, "row_number": 2,
            },
            {
                "external_key": "product:124", "condition_text": null, "total_quantity": 2,
                "pending_quantity_delta": -3, "price_amount_text": "a \"b\"",
                "price_amount_minor": null, "reference_columns": columns, "row_number": 5,
            },
        ])
    );
    let listings: Vec<_> = (0..3).filter_map(|at| snapshot.listing(at)).collect();
    let checked = listings
        .iter()
        .map(|listing| (listing.number, listing.delta, listing.price.as_str()));
    let checked: Vec<_> = checked.collect();
    assert_eq!(checked, [(2, 0, "1.00"), (5, -3, "a \"b\"")]);
    assert_eq!(json!(listings[1].columns), columns);
    let id = "cisn_7d4e5a76eae6d8c165410ac19fe6756521ba86ed";
    assert_eq!(snapshot::id("evt_1"), id);
}

/// A page is one statement, and every row is in one of them, in order.
#[test]
fn a_large_export_is_stored_a_page_at_a_time() {
    let rows = (0..2_001).map(|at| row(&(100 + at).to_string(), at + 2, None, &json!({})));
    let sent = export(&rows.collect::<Vec<_>>()).to_string();
    let limits = Limits {
        records: 2_001,
        bytes: 2_000_000,
    };
    let snapshot = Snapshot::read(&sent, limits).unwrap();
    let mut numbers = Vec::new();
    let mut sizes = Vec::new();
    for page in snapshot.stored() {
        let page: Vec<Value> = serde_json::from_str(&page.unwrap()).unwrap();
        sizes.push(page.len());
        numbers.extend(page.iter().map(|row| row["row_number"].as_i64().unwrap()));
    }
    assert_eq!(sizes, [1_000, 1_000, 1]);
    assert!(numbers.into_iter().eq(2..2_003));
}

/// What an identity names, and the SKU in it, as the incumbent reads them.
#[test]
fn an_identity_is_read_as_the_incumbent_reads_it() {
    let named = |key, condition| Some((key, condition));
    let (near_mint, other) = (Some("Near Mint"), format!("1{FACE}2"));
    for (identity, names, sku) in [
        (
            "tcgplayer:11:product:123:9:Near Mint",
            named("product:123", near_mint),
            Some("123"),
        ),
        (
            "tcgplayer:11:product:123:0:",
            named("product:123", None),
            Some("123"),
        ),
        ("tcgplayer:3:123:0:", named("123", None), Some("123")),
        ("tcgplayer:11:product:123:8:Near Mint", None, None),
        ("tcgplayer:011:product:123:0:", None, None),
        ("tcgplayer:+3:123:0:", None, None),
        (
            &format!("tcgplayer:4:{other}:0:"),
            named(&other, None),
            None,
        ),
        (&format!("tcgplayer:2:{FACE}:0:"), named(FACE, None), None),
        (&format!("tcgplayer:1:{FACE}:0:"), None, None),
        ("tcgplayer:99:123:0:", None, None),
        ("other:3:123:0:", None, None),
        ("tcgplayer:3:123", None, None),
        ("tcgplayer:3:123:0", None, None),
        ("tcgplayer:0::0:", named("", None), None),
        ("tcgplayer:3:a:b:3:c:d", named("a:b", Some("c:d")), None),
        ("", None, None),
        ("tcgplayer:3:123:00:", None, None),
        (
            &format!("tcgplayer:3:123:2:{FACE}"),
            named("123", Some(FACE)),
            Some("123"),
        ),
        (
            "tcgplayer:12:product:0123:0:",
            named("product:0123", None),
            None,
        ),
        (
            "tcgplayer:24:product:1234567890123456:0:",
            named("product:1234567890123456", None),
            Some("1234567890123456"),
        ),
        (
            "tcgplayer:25:product:12345678901234567:0:",
            named("product:12345678901234567", None),
            None,
        ),
        (
            "tcgplayer:17:product:product:1:0:",
            named("product:product:1", None),
            None,
        ),
        ("tcgplayer:5:sku:1:0:", named("sku:1", None), None),
        ("tcgplayer:3:0x1:0:", named("0x1", None), None),
        ("tcgplayer::123:0:", None, None),
        ("tcgplayer:3 :123:0:", None, None),
    ] {
        assert_eq!(parse(identity), names, "{identity}");
        assert_eq!(links::sku(identity), sku, "{identity}");
        if let Some((key, condition)) = names {
            assert_eq!(external(key, condition), identity);
        }
    }
}

#[test]
fn options_have_the_incumbents_key() {
    for (options, expected) in [
        (&[][..], ""),
        (&[["form", "raw"]], "form:raw"),
        (&[["b", "2"], ["a", "1"]], "a:1|b:2"),
        (&[["a", "2"], ["a", "1"]], "a:1|a:2"),
        (&[[" a ", "\u{a0}1\u{feff}"]], "a:1"),
        (&[["", "1"], ["a", " "], ["b", "x"]], "b:x"),
        (
            &[["\u{ffee}", "1"], ["\u{10000}", "1"]],
            "\u{ffee}:1|\u{10000}:1",
        ),
    ] {
        let chosen = options
            .iter()
            .map(|[dimension, option]| json!({ "dimensionId": dimension, "optionId": option }));
        let chosen = Value::Array(chosen.collect());
        assert_eq!(option_key(&chosen).as_deref(), Some(expected));
    }
    for other in [json!({}), json!([1]), json!([{ "dimensionId": "form" }])] {
        assert_eq!(option_key(&other), None);
    }
}

fn product(name: &str) -> Product {
    Product {
        item: name.into(),
        options: "form:raw".into(),
    }
}

fn live(sku: &str, condition: &str) -> LiveRow {
    LiveRow::new(&format!("product:{sku}"), Some(condition)).unwrap()
}

fn listing(id: &str, name: &str, external: Option<&str>) -> links::Listing {
    links::Listing {
        id: id.into(),
        inventory_item: format!("item-{id}"),
        product: product(name),
        status: "active".into(),
        external: external.map(str::to_owned),
        publish_state: None,
    }
}

type Linked = (String, Option<String>);

/// What each listing is to manage from now on, given what each SKU is.
fn changes(
    rows: &[LiveRow],
    listings: &[links::Listing],
    said: &[(&str, Option<&str>)],
) -> Vec<Linked> {
    let said = said
        .iter()
        .map(|(sku, name)| ((*sku).to_owned(), name.map(product)));
    let products: HashMap<_, _> = said.collect();
    let changes = plan(rows, listings, &products);
    let linked = changes
        .iter()
        .map(|change| to(&change.listing.id, change.external));
    linked.collect()
}

fn to(listing: &str, external: Option<&str>) -> Linked {
    (listing.into(), external.map(str::to_owned))
}

/// The incumbent's own cases.
#[test]
fn a_listing_manages_the_one_row_that_is_its_product() {
    let unchanged: [Linked; 0] = [];
    let near_mint = |sku| live(sku, "Near Mint");
    let one = near_mint("1").external;
    let (first, second) = ([near_mint("1")], [near_mint("1"), near_mint("2")]);
    let new = |id| listing(id, "umbreon", None);
    let held = || listing("a", "umbreon", Some(&one));
    let as_ = |status: &str, listing: links::Listing| links::Listing {
        status: status.into(),
        ..listing
    };
    let umbreon = [("1", Some("umbreon"))];
    let both = [("1", Some("umbreon")), ("2", Some("umbreon"))];
    let linked = [to("a", Some(&one))];

    assert_eq!(changes(&first, &[new("a")], &umbreon), linked);
    assert_eq!(changes(&first, &[held()], &umbreon), unchanged);
    // Two listings, two SKUs or two conditions name no one row.
    let two = [new("a"), new("b")];
    assert_eq!(changes(&first, &two, &umbreon), unchanged);
    assert_eq!(changes(&second, &[new("a")], &both), unchanged);
    let conditions = [near_mint("1"), live("1", "Lightly Played")];
    assert_eq!(changes(&conditions, &[new("a")], &umbreon), unchanged);
    // Nothing is known of the SKU yet, or its seller ignored it.
    assert_eq!(changes(&first, &[new("a")], &[]), unchanged);
    assert_eq!(changes(&first, &[new("a")], &[("1", None)]), unchanged);
    for status in ["draft", "withdrawn", "auto-unlisted"] {
        let listings = [as_(status, new("a"))];
        assert_eq!(changes(&first, &listings, &umbreon), unchanged);
    }
    let paused = [as_("paused", new("a"))];
    assert_eq!(changes(&first, &paused, &umbreon), linked);

    // A link stays while its SKU is undecided or not in the export.
    assert_eq!(changes(&first, &[held()], &[]), unchanged);
    assert_eq!(changes(&[], &[held()], &umbreon), unchanged);
    assert_eq!(changes(&second, &[held(), new("b")], &both), unchanged);
    // It goes once the seller ignored the SKU, or it is another product.
    let given_up = [to("a", None), to("b", Some(&one))];
    let ignored = changes(&first, &[held()], &[("1", None)]);
    assert_eq!(ignored, given_up[..1]);
    let taken = [listing("b", "eevee", None), held()];
    let taken = changes(&first, &taken, &[("1", Some("eevee"))]);
    assert_eq!(taken, given_up);
    let own = [("1", Some("eevee")), ("2", Some("umbreon"))];
    let own = changes(&second, &[held()], &own);
    assert_eq!(own, [to("a", Some(&near_mint("2").external))]);
    // TCGplayer words the condition anew.
    let foil = live("1", "Near Mint Foil");
    let worded = changes(std::slice::from_ref(&foil), &[held()], &umbreon);
    assert_eq!(worded, [to("a", Some(&foil.external))]);
    // One this cannot read is left alone.
    let other = [listing("a", "umbreon", Some("something-else"))];
    assert_eq!(changes(&first, &other, &[("1", None)]), unchanged);

    // A listing no longer for sale gives its row up once its removal is done.
    let products = HashMap::from([("1".to_owned(), Some(product("umbreon")))]);
    for status in ["withdrawn", "auto-unlisted"] {
        for (state, given) in [
            ("pending", false),
            ("published", false),
            ("delisted", true),
            ("blocked", true),
            ("failed", true),
        ] {
            let old = links::Listing {
                publish_state: Some(state.into()),
                ..as_(status, held())
            };
            let listings = [old, new("b")];
            let expected = if given { &given_up[..] } else { &[] };
            let changed = changes(&first, &listings, &umbreon);
            assert_eq!(changed, expected, "{status} {state}");
            let planned = plan(&first, &listings, &products);
            let skus: Vec<_> = planned.iter().map(|change| change.handed_over).collect();
            let expected = if given { &[Some("1"), None][..] } else { &[] };
            assert_eq!(skus, expected, "{status} {state}");
        }
    }
}

/// The incumbent's generator, so both draw the same stores.
struct Draws(u64);

impl Draws {
    fn next(&mut self, below: usize) -> usize {
        self.0 = (self.0 * 1_103_515_245 + 12_345) % 2_147_483_648;
        (self.0 >> 8) as usize % below
    }

    fn identity(&mut self, skus: usize) -> String {
        let kind = self.next(12);
        if kind == 0 {
            return "elsewhere".into();
        }
        let form = if kind < 3 { "" } else { "product:" };
        let key = format!("{form}{}", 1 + self.next(skus));
        external(&key, [None, Some("NM"), Some("LP")][self.next(3)])
    }

    fn product(&mut self, products: usize) -> Product {
        product(["a", "b", "c"][self.next(products)])
    }
}

/// Six thousand stores, planned as the incumbent planned them.
#[test]
fn any_store_is_linked_as_the_incumbent_plans_it() {
    let statuses = ["active", "paused", "draft", "withdrawn", "auto-unlisted"];
    let states = [
        None,
        Some("pending"),
        Some("published"),
        Some("blocked"),
        Some("withdrawn"),
    ];
    let mut draws = Draws(7);
    let (mut planned, mut changed, mut given) = (String::new(), 0, 0);
    for store in 0..6_000 {
        let (skus, names) = [(4, 3), (2, 2), (1, 1)][store % 3];
        let rows: Vec<String> = (0..draws.next(5)).map(|_| draws.identity(skus)).collect();
        let rows: Vec<LiveRow> = rows
            .iter()
            .filter_map(|identity| parse(identity))
            .filter_map(|(key, condition)| LiveRow::new(key, condition))
            .collect();
        let mut listings = Vec::new();
        for at in 0..draws.next(6) {
            let product = draws.product(names);
            let status = statuses[draws.next(5)].into();
            let external = (draws.next(2) != 0).then(|| draws.identity(skus));
            listings.push(links::Listing {
                id: format!("l{at}"),
                inventory_item: format!("i{at}"),
                product,
                status,
                external,
                publish_state: states[draws.next(5)].map(str::to_owned),
            });
        }
        let mut products = HashMap::new();
        for sku in 1..=skus {
            let said = draws.next(6);
            if said > 0 {
                let product = (said > 1).then(|| draws.product(names));
                products.insert(sku.to_string(), product);
            }
        }
        for change in plan(&rows, &listings, &products) {
            changed += 1;
            given += usize::from(change.handed_over.is_some());
            let external = change.external.unwrap_or("-");
            let sku = change.handed_over.unwrap_or("-");
            planned += &format!("{store} {} {external} {sku}\n", change.listing.id);
        }
    }
    assert_eq!((changed, given), (3_751, 23));
    let digest = "5ecd227ca00832bfefec28dbd6aaa833c0a5f1b5b1cbcf9c8fce36d3d85c332c";
    assert_eq!(sha256(&planned), digest);
}

#[test]
fn the_policy_is_read_as_the_incumbent_decodes_it() {
    let lease = include_str!("../../../../outbound-sync/domain/validation.ts");
    let ingest = include_str!("../../../../manual-sync/domain/contracts.ts");
    let names = policy::MEMBERS.map(|(name, ..)| format!("\"{name}\","));
    let keys = between(
        CONNECTOR,
        "export const connectorPolicyKeys = [",
        "] as const;",
    );
    assert_eq!(keys.split_whitespace().collect::<Vec<_>>(), names);
    assert!(CONNECTOR.contains(&format!("policyKey: \"{}\"", policy::KEY)));
    for (source, fixed) in [
        (lease, "OUTBOUND_CLAIM_LEASE_MIN_MS = 60_000;"),
        (lease, "OUTBOUND_CLAIM_LEASE_MAX_MS = 7_200_000;"),
        (CONNECTOR, "integer(pollWindowSeconds, 1, 3600);"),
        (CONNECTOR, "connectorMaxOperations = 1_000_000;"),
        (CONNECTOR, "integer(liveExportIntervalSeconds, 60, 86_400);"),
        (CONNECTOR, "  leaseMs: 1_800_000,\n"),
        (CONNECTOR, "  liveExportIntervalSeconds: 21_600,\n"),
        (ingest, "bytes: Object.freeze([1_048_576, 134_217_728])"),
        (ingest, "rows: Object.freeze([1, 1_000_000])"),
        (ingest, "maxBytes: 33_554_432,"),
        (ingest, "maxRecords: 100_000,"),
    ] {
        assert!(source.contains(fixed), "{fixed}");
    }
    assert_eq!(policy::limits(None), Some(policy::DEFAULT));
    let schedule = |document: Option<&Value>| {
        policy::exports(document).map(|exports| (exports.lease_ms, exports.interval_seconds))
    };
    assert_eq!(schedule(None), Some((1_800_000, 21_600)));

    let mut document = json!({});
    for (name, least, _) in policy::MEMBERS {
        document[name] = json!(least);
    }
    let read = |document: &Value| policy::limits(Some(document));
    let limits = |records, bytes| Some(Limits { records, bytes });
    assert_eq!(read(&document), limits(1, 1_048_576));
    let set = |name: &str, to| with(&document, &format!("/{name}"), to);
    assert_eq!(schedule(Some(&document)), Some((60_000, 60)));
    let older = set("liveExportIntervalSeconds", None);
    assert_eq!(schedule(Some(&older)), Some((60_000, 21_600)));
    for (name, least, most) in policy::MEMBERS {
        // Older documents say nothing of the interval, and leave nothing else out.
        let without = read(&set(name, None)).is_some();
        assert_eq!(without, name == "liveExportIntervalSeconds", "{name}");
        let widest = match name {
            "maxIngestRecords" => limits(most, 1_048_576),
            "maxIngestBytes" => limits(1, most),
            _ => limits(1, 1_048_576),
        };
        assert_eq!(read(&set(name, Some(json!(most)))), widest, "{name}");
        for other in [
            json!(most + 1),
            json!(least - 1),
            json!(least.to_string()),
            json!(null),
        ] {
            assert_eq!(read(&set(name, Some(other))), None, "{name}");
        }
    }
    assert_eq!(read(&set("other", Some(json!(1)))), None);
    assert_eq!(read(&json!([])), None);
    assert_eq!(read(&json!(null)), None);
}

/// What the newest export shows of a change, as `showsChange` answered.
#[test]
fn a_change_is_shown_as_the_incumbent_sees_it() {
    use crate::shown::{Live, shows};
    let publish = |quantity, minor, currency: &str| {
        json!({
            "kind": "publish",
            "draft": { "price": { "amountMinor": minor, "currency": currency }, "quantity": quantity },
        })
    };
    let wanted = publish(2, 100, "USD");
    let delist = json!({ "kind": "delist" });
    let live = |quantity, delta, minor, currency: &str| Live {
        quantity,
        delta,
        minor,
        currency: currency.into(),
    };
    for (change, live, shown) in [
        (&wanted, live(2, 0, Some(100), "USD"), true),
        (&wanted, live(2, 1, Some(100), "USD"), false),
        (&wanted, live(1, 0, Some(100), "USD"), false),
        (&wanted, live(2, 0, None, "USD"), false),
        (&publish(2, 101, "USD"), live(2, 0, Some(100), "USD"), false),
        (&publish(2, 100, "CAD"), live(2, 0, Some(100), "USD"), false),
        (&publish(0, 100, "USD"), live(0, 0, Some(100), "USD"), true),
        (&wanted, live(2, 0, Some(100), "CAD"), false),
        (&delist, live(2, 0, Some(100), "USD"), false),
        (&delist, live(0, 0, Some(100), "USD"), true),
        (&delist, live(0, -1, Some(100), "USD"), false),
        (&delist, live(0, 0, None, "USD"), true),
    ] {
        assert_eq!(shows(change, &live), Some(shown), "{change}");
    }
    let unread = json!({ "kind": "publish" });
    assert_eq!(shows(&unread, &live(2, 0, Some(100), "USD")), None);
}

/// Every statement is the incumbent's, but for the casts a typed binding needs.
#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use crate::postgres::*;
    let plain = |sql: &str| {
        let words: Vec<&str> = sql.split_whitespace().collect();
        let sql = words.join(" ").replace("::text::jsonb", "::jsonb");
        sql.replace("::text::timestamptz", "")
    };
    let runs = include_str!("../../../../tcgplayer-csv/domain/contracts.ts");
    for (source, statements) in [
        (
            RUNTIME,
            &[
                UNNOTED, TRIED, PAYLOAD, NOTED, UNREAD, SCANNED, ACCOUNT, CURSOR, CLAIM, FENCE,
                RELEASE, MOVE,
            ][..],
        ),
        (
            include_str!("../../../../tcgplayer-csv/api/runtime.ts"),
            &[
                DISCONNECTED,
                LOCK,
                STORED,
                GENERATION,
                SNAPSHOT,
                ROWS,
                STREAM,
            ],
        ),
        (
            LINKING,
            &[UNLINKED, LIVE_ROWS, LISTINGS, HANDED_OVER, LINKED],
        ),
        (
            include_str!("../../../../outbound-sync/api/resume-listings.ts"),
            &[LANE, SHOWN, APPLIED],
        ),
        (
            include_str!("../../../../outbound-sync/integrations/listing-composition.ts"),
            &[SOURCE],
        ),
        (
            include_str!("../../../../outbound-sync/api/store.ts"),
            &[CLEARED],
        ),
        (
            include_str!("../../../../manual-sync/api/runtime.ts"),
            &[HOLDING, STATUS, LATER],
        ),
    ] {
        let source = plain(source);
        for sql in statements {
            assert!(source.contains(&plain(sql)), "{sql}");
        }
    }
    let stopped = between(STOPS, "const stoppedListings = `", "`;");
    let goes_on = between(STOPS, "const canContinue =\n  \"", "\";");
    let stops = STOPS.replace("${stoppedListings}", stopped);
    let stops = plain(&stops.replace("${canContinue}", goes_on));
    assert!(stops.contains(&plain(STOPPED)));

    let thousands = |number: usize| format!("{}_{:03}", number / 1_000, number % 1_000);
    let retry = thousands(RETRY_SECONDS as usize);
    for (source, fixed) in [
        (LINKING, format!("const skusPerRead = {};", thousands(READ))),
        (LINKING, format!("const changesPerPass = {CHANGES};")),
        (STOPS, format!("  tries: {TRIES},")),
        (STOPS, format!("retryAfterSeconds: {retry},")),
        (
            STOPS,
            format!("liveReadAfterSeconds: {READ_AFTER_SECONDS},"),
        ),
    ] {
        assert!(source.contains(&fixed), "{fixed}");
    }
    let states = between(runs, "export const channelSyncRunStates = [", "] as const;");
    let states: Vec<_> = states.split_whitespace().collect();
    assert_eq!(states[4..], ENDED.map(|state| format!("\"{state}\",")));
    assert!(runs.contains("channelSyncRunTerminalStates = channelSyncRunStates.slice(4)"));
}

/// The job's schedule is the one Channels declares.
#[cfg(feature = "native-postgres")]
#[test]
fn the_job_is_the_incumbents() {
    let schedule = crate::postgres::LiveExportSnapshots::SCHEDULE;
    assert!(schedule.valid());
    let manifest: Value =
        serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let jobs = manifest["scheduledJobs"].as_array().unwrap();
    let job = jobs.iter().find(|job| job["id"] == json!(schedule.name));
    let job = job.unwrap();
    assert_eq!(manifest["contextName"], json!(schedule.target));
    assert_eq!(
        job["schedule"],
        json!({ "kind": "interval", "intervalMs": 60_000 })
    );
    assert_eq!(job["lockScope"], json!(format!("job:{}", schedule.name)));
}

/// The pass's timeout stops the whole host, so a pass must have ended before it
/// even when a statement at its end takes all the time it may.
#[cfg(feature = "native-postgres")]
#[test]
fn a_pass_ends_before_its_timeout() {
    use crate::postgres::{LiveExportSnapshots, STARTING, TELLING, TURN, WORKING};
    let schedule = LiveExportSnapshots::SCHEDULE;
    let statement = std::time::Duration::from_secs(schedule.statement_seconds.get().into());
    assert!(TURN < TELLING && TELLING < STARTING && STARTING < WORKING);
    assert!(WORKING + statement < schedule.pass_timeout);
}

/// The decisions this crate translates. A changed one is read again before its
/// pin is moved.
#[test]
fn the_decisions_are_the_incumbents() {
    let jobs = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
    let sync = include_str!("../../../../manual-sync/api/runtime.ts");
    let header = between(
        include_str!("../../../../../../../contracts/tcgplayer-market-observations/live-export.ts"),
        "export const tcgplayerLiveExportHeader = [\n",
        "] as const;",
    );
    let header: Vec<_> = header.lines().map(str::trim).collect();
    assert_eq!(header, HEADER.map(|name| format!("\"{name}\",")));
    let ends = "\n}\n";
    for (name, text, pin) in [
        (
            "runtime.ts",
            RUNTIME,
            "1de5680ec3a0f88495cd8948d33a504c7b64158dd9efa695c33241f37c7e8ea8",
        ),
        (
            "listing-links.ts",
            LINKING,
            "97209c85a54765fb37c150a80818bef3ccac6a9275e056dafe764c46187bdcc2",
        ),
        (
            "planListingLinks",
            include_str!("../../../domain/listing-links.ts"),
            "848518d31c33f6935b3adf98119c190ce3795f69af30e55f4b4b5e2e915ae113",
        ),
        (
            "listedSkus",
            after(
                include_str!("../../../domain/listed-skus.ts"),
                "export function listedSkus(",
            ),
            "b8701c5e3d9520db252c590c64d329abb48f9a03e6ce789e7726ba2fff4aabdc",
        ),
        (
            "liveExportShadowRows",
            after(
                include_str!("../../../domain/shadow-import.ts"),
                "export function liveExportShadowRows(",
            ),
            "91f0b3ab85716d65c993a4f84796c1625c3176fa0e4f1319bbb4bb40b252d23f",
        ),
        (
            "assertDerivedTcgplayerSnapshot",
            after(
                include_str!("../../../../tcgplayer-csv/domain/derived-snapshot.ts"),
                "export function assertDerivedTcgplayerSnapshot(",
            ),
            "a998fb073fb406448f784dd2d4faada24c30218cc8a2e201cd89ce0bd8677776",
        ),
        (
            "persistTcgplayerExportSnapshot",
            between(
                include_str!("../../../../tcgplayer-csv/api/runtime.ts"),
                "export async function persistTcgplayerExportSnapshot(",
                ends,
            ),
            "1b4f0968cd4e1a048fbfdfab2c1d429eb0f63d3e5c3e83de5725febf04590261",
        ),
        (
            "the listing identity",
            between(
                include_str!("../../../../tcgplayer-csv/domain/composition.ts"),
                "export function tcgplayerExternalListingId(",
                "/** The SKU keys these listing identities name",
            ),
            "512b0f02bce437dced75282beffb28ffaede71f4d37f463b2569aa57b57f8f58",
        ),
        (
            "deriveChannelSelectedOptionKey",
            between(
                include_str!("../../../../listing-composition/domain/canonical.ts"),
                "export function deriveChannelSelectedOptionKey(",
                ends,
            ),
            "c7205233a46e6e7677341168fca2a3d1227ef86b549b33fa15d1078f284747e8",
        ),
        (
            "decodeConnectorPolicy",
            between(CONNECTOR, "export function decodeConnectorPolicy(", ends),
            "33bd5e265d5a5996377c218bef944d84240060ebaf28391d498496e8fcb720fd",
        ),
        (
            "resume-listings.ts",
            after(
                include_str!("../../../../outbound-sync/api/resume-listings.ts"),
                "export async function resumeUnconfirmedListings(",
            ),
            "f38fcdfb6a05eb9d698b3fe05acb96cc69e0cdf48fc2015a815ee899116e1fd7",
        ),
        (
            "readStoppedListings",
            between(
                STOPS,
                "export async function readStoppedListings(",
                "/** What a seller is waiting on",
            ),
            "cb9d021f9a1c19321ff0e5af264fc5929c8076c7b1f8a2cb9040e36d06624483",
        ),
        (
            "clearOutboundLane",
            between(
                include_str!("../../../../outbound-sync/api/store.ts"),
                "export async function clearOutboundLane(",
                ends,
            ),
            "a726ee6cfe76b991dcffc1e6e3fa0bb671f95fa9823215678e1cae0cdb223555",
        ),
        (
            "readSourceEventContext",
            between(
                include_str!("../../../../outbound-sync/integrations/listing-composition.ts"),
                "async function readSourceEventContext(",
                ends,
            ),
            "a19b4f3d9a620f053da42d2ace73a915b55535be57cd534ef34bada490784afa",
        ),
        (
            "resumeEndedRuns",
            between(
                sync,
                "    resumeEndedRuns: async (context) => {",
                "const endedRunsHoldingListingsSql",
            ),
            "02d57cfe17cb3aca5e9a1297ee7dddafc5d3b3ad3204a85398257a297ff1a31c",
        ),
        (
            "putListingsBack",
            between(
                sync,
                "async function putListingsBack(",
                "/** The run has already ended",
            ),
            "255763c0d8db0f4a753440f13da6b7e1a94c9c3e2b3837974186b30654cdf8c9",
        ),
        (
            "the job",
            between(
                jobs,
                "channels-live-export-snapshots",
                "channels-order-fulfillment-observations",
            ),
            "247f7528e52e66fe56bb6ec4d87b4f4d3d52ff7f0ca60914e4bab46d27d3777b",
        ),
        (
            "accountScopedWorkerContext",
            between(jobs, "export function accountScopedWorkerContext(", ends),
            "8599e906068c73d9928486a2d26f56a88a9cadea50f2c207d058fa57012b3674",
        ),
    ] {
        assert_eq!(sha256(text), pin, "{name}");
    }
}
