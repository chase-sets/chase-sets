//! A source as its intake stores it, and what each of its rows comes to.
use super::{matched, reference};
use crate::{
    gate::Link,
    matching::{Item, Mapping, Records, validate},
    selection::{Choice, Schema},
    snapshot::{Header, Intent, Invalid, Mode, Reference, SourceRow},
    validation::{
        Import, Quantity, Resolution, Terms, Validated, gtin, located, quantity, references,
    },
};
use chase_sets_inventory_order_reservation_runner::receipt::fingerprint;
use serde_json::{Map, Value, json};
use std::convert::Infallible;

/// 2026-12-20T12:00:00Z.
const NOW: i64 = 1_797_768_000_000;

const fn import(mode: Mode, native: bool) -> Import {
    let now = NOW;
    Import { mode, native, now }
}

type Stored = Map<String, Value>;

fn map(value: Value) -> Stored {
    value.as_object().cloned().unwrap()
}

/// The header of three rows, as the incumbent's intake stored them.
fn header() -> Stored {
    map(json!({
        "account_id": "acc_1",
        "snapshot_version": 1,
        "snapshot_hash": "bf5197c236b8cd8ce6eca8e0cd310c3d457af84439b8b1887455a45ffdc416d2",
        "row_count": 3,
        "source_key": "native-csv",
        "adapter_version": 2,
        "quantity_mode": "add",
        "default_storage_location_id": "loc_1",
    }))
}

/// A row as it is stored: its content, and beside it how the header's hash is
/// reached from it.
fn kept(content: Value, index: i64, proof: [(&str, &str); 2]) -> Stored {
    let proof = proof.map(|(side, hash)| json!({ "side": side, "hash": hash }));
    map(json!({
        "row_number": content["rowNumber"],
        "snapshot_version": 1,
        "row_hash": content["rowFingerprint"],
        "snapshot_row": content,
        "row_index": index,
        "row_proof": proof,
    }))
}

fn content(number: i32, values: Value, references: Value, options: Value, hash: &str) -> Value {
    json!({
        "rowNumber": number,
        "values": values,
        "rawRow": values,
        "externalReference": references[0],
        "externalReferences": references,
        "selectedOptionCandidates": options,
        "rowFingerprint": hash,
    })
}

fn rows() -> [Stored; 3] {
    let account = json!([{
        "providerKey": "account",
        "externalKey": "sku:a-1",
        "displayName": null,
        "targetIntent": "account-sku",
    }]);
    [
        kept(
            content(
                2,
                json!({
                    "catalogItemId": "cat_1",
                    "totalQuantity": "2",
                    "option:condition": "near_mint",
                    "rowNote": "Token: Yami",
                    "storageLocationId": "loc_1",
                    "acquisitionOccurredAt": "",
                    "sellerSku": "",
                }),
                json!([]),
                json!([{ "dimensionKey": "condition", "value": "near_mint" }]),
                "7f64a170db8ccceeefad8787104b7fef3ecc007a912828923c657bf51bb24ef7",
            ),
            0,
            [
                (
                    "right",
                    "e9c2c9de095ac2347e8700370208aeec897992c9e0bb4a4e705154a5919f1353",
                ),
                (
                    "right",
                    "44139d27e43b72f382872e9f96c697d32391aded6ea3961467fac496f6c9d3fb",
                ),
            ],
        ),
        kept(
            content(
                3,
                json!({
                    "sellerSku": "A-1",
                    "totalQuantity": "3",
                    "listingPriceAmount": "1.50",
                    "storageLocationId": "loc_1",
                    "acquisitionOccurredAt": "",
                }),
                account,
                json!([]),
                "68d9787a0747ad6580d041326c6234782879b33cb89c337677caf582ed8724b9",
            ),
            1,
            [
                (
                    "left",
                    "0a48b1d055834c432db869c3ce8068a917a3b612bda019e7ec623ad710ae3773",
                ),
                (
                    "right",
                    "44139d27e43b72f382872e9f96c697d32391aded6ea3961467fac496f6c9d3fb",
                ),
            ],
        ),
        kept(
            content(
                5,
                json!({
                    "catalogItemId": "cat_2",
                    "totalQuantity": "0",
                    "storageLocationId": "loc_2",
                    "acquisitionOccurredAt": "",
                    "sellerSku": "",
                }),
                json!([]),
                json!([]),
                "4c57d4ae245812b290cca0c4d5f2ec0ee06635a0f8650bfb025c4bf485bd9e64",
            ),
            2,
            [
                (
                    "right",
                    "e6879cf9a19539e4c06ff9d763b22515eab97a7edd4a44c6ffdd71e511c6c076",
                ),
                (
                    "left",
                    "9f6afdd2341b69c47ab9824400bd6f18272801932e4581c7c75a5a0c384cd3fd",
                ),
            ],
        ),
    ]
}

#[test]
fn a_source_is_read_as_its_intake_stored_it() {
    let header = Header::read(&header()).unwrap();
    assert_eq!((header.mode, header.rows), (Mode::Add, 3));
    assert_eq!(header.location.as_deref(), Some("loc_1"));
    let rows = rows().map(|row| header.row(&row).unwrap());
    assert_eq!(rows.each_ref().map(|row| row.number), [2, 3, 5]);
    let names = rows[0].values.iter().map(|(name, _)| name.as_str());
    // As jsonb gives an object's keys back.
    assert_eq!(
        names.collect::<Vec<_>>(),
        [
            "rowNote",
            "sellerSku",
            "catalogItemId",
            "totalQuantity",
            "option:condition",
            "storageLocationId",
            "acquisitionOccurredAt",
        ]
    );
    assert_eq!(rows[0].value("rowNote"), Some("Token: Yami"));
    assert_eq!(rows[0].options, [("condition".into(), "near_mint".into())]);
    let sku = Reference {
        intent: Some(Intent::AccountSku),
        ..reference("account", "sku:a-1")
    };
    assert_eq!(rows[1].references, [sku]);
}

#[test]
fn a_changed_source_is_refused() {
    for (key, value) in [
        ("snapshot_version", json!(2)),
        ("adapter_version", json!(1)),
        ("source_key", json!("another-csv")),
        ("quantity_mode", json!("subtract")),
        ("row_count", json!(0)),
        (
            "snapshot_hash",
            json!("BF5197C236B8CD8CE6ECA8E0CD310C3D457AF84439B8B1887455A45FFDC416D2"),
        ),
        ("default_storage_location_id", json!("https://example.test")),
        ("account_id", json!(null)),
    ] {
        let mut header = header();
        header.insert(key.into(), value);
        assert_eq!(Header::read(&header), Err(Invalid), "{key}");
    }
    let mut long = header();
    long.insert("source_key".into(), json!("saved-list"));
    long.insert("row_count".into(), json!(10_001));
    assert_eq!(Header::read(&long), Err(Invalid));
    // Read, but not what its hash was taken of.
    for (key, value) in [
        ("account_id", json!("acc_2")),
        ("source_key", json!("ebay-csv")),
        ("quantity_mode", json!("replace")),
        ("row_count", json!(4)),
        ("default_storage_location_id", json!(null)),
    ] {
        let mut header = header();
        header.insert(key.into(), value);
        let header = Header::read(&header).unwrap();
        assert_eq!(header.row(&rows()[0]), Err(Invalid), "{key}");
    }

    let header = Header::read(&header()).unwrap();
    let refused = |at: usize, change: &dyn Fn(&mut Stored)| {
        let mut row = rows()[at].clone();
        change(&mut row);
        assert_eq!(header.row(&row), Err(Invalid), "{row:?}");
    };
    let set = |path: &'static str, value: Value| {
        move |row: &mut Stored| {
            let mut whole = Value::Object(std::mem::take(row));
            *whole.pointer_mut(path).unwrap() = value.clone();
            *row = map(whole);
        }
    };
    refused(0, &set("/snapshot_version", json!(2)));
    refused(0, &set("/row_number", json!(3)));
    refused(0, &set("/row_hash", json!("0".repeat(64))));
    for index in [-1, 1, 2, 3] {
        refused(0, &set("/row_index", json!(index)));
    }
    refused(0, &set("/row_proof/0/side", json!("left")));
    refused(0, &set("/row_proof/1/hash", json!("0".repeat(64))));
    refused(0, &set("/row_proof/1/hash", json!("short")));
    // The last of an odd number is its own neighbour.
    refused(2, &set("/row_proof/0/hash", json!("0".repeat(64))));
    refused(0, &|row| {
        drop(row["row_proof"].as_array_mut().unwrap().pop())
    });
    refused(0, &|row| {
        let proof = row["row_proof"].as_array_mut().unwrap();
        proof.push(proof[0].clone());
    });
    refused(0, &set("/snapshot_row/values/totalQuantity", json!("20")));
    refused(0, &|row| {
        for of in ["values", "rawRow"] {
            row["snapshot_row"][of]["totalQuantity"] = json!("20");
        }
    });
    refused(0, &|row| row["snapshot_row"]["more"] = json!(1));
    let account = json!({ "providerKey": "account", "externalKey": "sku:b", "displayName": null });
    refused(1, &set("/snapshot_row/externalReference", account));
}

/// A row with these values, of which the hash was taken.
fn signed(values: Value) -> Value {
    let mut content = content(2, values, json!([]), json!([]), "");
    content.as_object_mut().unwrap().remove("rowFingerprint");
    content["rowFingerprint"] = json!(fingerprint(&content));
    content
}

/// Rows as the intake of a later release stores them: a card with its grader and
/// number, and one that its file gave no number. The hashes are that release's own.
#[test]
fn a_card_is_read_with_its_grader_and_number() {
    let header = Header::read(&map(json!({
        "account_id": "acc_1",
        "snapshot_version": 1,
        "snapshot_hash": "7870f9608efe5d9cd2a0c3e32d80a13a9eb45789fd3f8697e6eb7f32927317d1",
        "row_count": 2,
        "source_key": "ebay-csv",
        "adapter_version": 2,
        "quantity_mode": "replace",
        "default_storage_location_id": "loc_1",
    })))
    .unwrap();
    let card = json!({ "namesOneCard": "true", "ebayGrader": "CGC", "ebayCertificate": "AB-1007" });
    let hashes = [
        "0df891e66209747f210e4ea42c8dfdb6246f65398c48546576aeef8d1ce6ad63",
        "36b429f2a4a83226576533cc496f7177c6bdabe2820351fba34ddfb6f57e89dc",
    ];
    let leaf =
        |at: usize| fingerprint(&json!({ "rowNumber": at + 2, "rowFingerprint": hashes[at] }));
    let stored = |at: usize, listing: &str, card: &Value| {
        let mut values = json!({
            "storageLocationId": "loc_1",
            "acquisitionOccurredAt": "",
            "sellerSku": "Ten-1",
            "totalQuantity": "1",
            "listingPriceAmount": "4.99",
            "listingPriceCurrencyCode": "USD",
            "listingQuantityCap": "1",
            "sourcePriceAmount": "4.99",
            "sourceQuantity": "1",
            "rowNote": "",
        });
        values.as_object_mut().unwrap().extend(map(card.clone()));
        let reference = |key: &str, intent: &str| {
            json!({
                "providerKey": "ebay",
                "externalKey": key,
                "displayName": null,
                "targetIntent": intent,
            })
        };
        let references = json!([
            reference(listing, "product-reference"),
            reference("sku:ten-1", "account-sku"),
        ]);
        let number = i32::try_from(at).unwrap() + 2;
        let content = content(number, values, references, json!([]), hashes[at]);
        let side = ["right", "left"][at];
        let mut row = kept(content, i64::try_from(at).unwrap(), [("", ""); 2]);
        row["row_proof"] = json!([{ "side": side, "hash": leaf(1 - at) }]);
        header.row(&row)
    };
    let named = stored(0, "listing:15001", &card).unwrap();
    assert_eq!(named.value("ebayGrader"), Some("CGC"));
    assert_eq!(named.value("ebayCertificate"), Some("AB-1007"));
    let unnamed = stored(1, "listing:15002", &json!({})).unwrap();
    assert_eq!(unnamed.value("namesOneCard"), None);
}

#[test]
fn a_link_a_path_or_a_secret_is_in_no_source() {
    let kept = |note: &str| SourceRow::read(&signed(json!({ "rowNote": note }))).is_ok();
    let long = "x".repeat(24);
    for text in [
        "http://example.test",
        "see HTTPS://example.test",
        "éhttp://example.test",
        "s3://bucket",
        "file://a",
        "C:\\cards",
        "in c:/cards",
        "\\\\share",
        "password: x",
        "PASSWORD\u{a0}=x",
        "my authorization:x",
        "credential =x",
        "secret = x",
        "token:x",
        "Token :x",
        "\u{1}",
        "\u{fffd}",
    ] {
        assert!(!kept(text), "{text}");
    }
    assert!(!kept(&format!("token: {long}")));
    assert!(!kept(&"x".repeat(1025)));
    for text in [
        "Token: Yami Yugi",
        "Secret: \u{3000}a short one",
        "xhttp://example.test",
        "abc:/x",
        "passwords: x",
        "a secret rare",
        "Token",
        "a\tb\nc",
    ] {
        assert!(kept(text), "{text}");
    }
    assert!(kept(&format!("token: x {long}")));
    assert!(kept(&"x".repeat(1024)));
    assert!(SourceRow::read(&signed(json!({ "option:a_B-1": "x" }))).is_ok());
    for name in ["option:", "option:a b", "password", "option:é"] {
        assert_eq!(
            SourceRow::read(&signed(json!({ name: "x" }))),
            Err(Invalid),
            "{name}"
        );
    }
    assert_eq!(
        SourceRow::read(&signed(json!({ "rowNote": 1 }))),
        Err(Invalid)
    );
}

#[test]
fn a_barcode_counts_only_with_its_check_digit() {
    for (text, read) in [
        ("4006381333931", "04006381333931"),
        ("4006-3813 33931", "04006381333931"),
        ("036000291452", "00036000291452"),
        ("96385074", "00000096385074"),
        ("04006381333931", "04006381333931"),
    ] {
        assert_eq!(gtin(text).as_deref(), Some(read));
    }
    for text in ["4006381333932", "400638133393", "", "sku:4006381333931x1"] {
        assert_eq!(gtin(text), None, "{text}");
    }
}

fn row(values: &[(&str, &str)]) -> SourceRow {
    let text = |(name, value): &(&str, &str)| ((*name).to_owned(), (*value).to_owned());
    SourceRow {
        number: 2,
        values: values.iter().map(text).collect(),
        references: Vec::new(),
        options: Vec::new(),
        fingerprint: "f".repeat(64),
    }
}

fn counted(text: &str, mode: Mode) -> Result<Quantity, String> {
    let mut errors = Vec::new();
    let read = quantity(&row(&[("totalQuantity", text)]), mode, &mut errors);
    assert!(errors.len() <= 1);
    errors.pop().map_or(Ok(read), Err)
}

#[test]
fn a_quantity_is_read_as_javascript_reads_a_number() {
    for (text, count) in [
        ("3", 3),
        (" +3 ", 3),
        ("-2", -2),
        ("3.0", 3),
        ("5.", 5),
        (".5e1", 5),
        ("1e2", 100),
        ("0x10", 16),
        ("0B11", 3),
        ("0o17", 15),
        ("-2147483647", -i32::MAX),
    ] {
        let added = Quantity {
            delta: Some(count),
            set: None,
        };
        assert_eq!(counted(text, Mode::Add), Ok(added), "{text}");
    }
    for text in [
        "3.5", "three", "Infinity", "inf", "nan", "1_000", "1,000", "0x", ".", "1e", "+0x10",
        "1e400", "\u{663}",
    ] {
        let refused = Err("totalQuantity must be a whole number.".to_owned());
        assert_eq!(counted(text, Mode::Add), refused, "{text}");
    }
    let set = |count| {
        Ok(Quantity {
            delta: None,
            set: Some(count),
        })
    };
    assert_eq!(counted("0", Mode::Replace), set(0));
    assert_eq!(counted("-0", Mode::Replace), set(0));
    for (text, mode, refusal) in [
        (
            "-1",
            Mode::Replace,
            "replace imports require totalQuantity to be zero or greater.",
        ),
        (
            "0",
            Mode::Add,
            "add imports require totalQuantity to be a non-zero whole number.",
        ),
        ("  ", Mode::Add, "totalQuantity is required."),
        ("99999999999", Mode::Add, "totalQuantity is too large."),
        ("-2147483648", Mode::Add, "totalQuantity is too large."),
        ("2147483648", Mode::Replace, "totalQuantity is too large."),
    ] {
        assert_eq!(counted(text, mode), Err(refusal.to_owned()));
    }
}

#[test]
fn what_a_row_asks_for_is_refused_in_the_incumbents_order() {
    let read = |values: &[(&str, &str)], quantity| {
        let mut errors = Vec::new();
        let import = import(Mode::Add, true);
        let terms = Terms::read(&row(values), import, quantity, &mut errors);
        (terms, errors)
    };
    let (terms, errors) = read(
        &[
            ("acquisitionCostAmount", "1.5"),
            ("acquisitionCostCurrencyCode", "USD"),
            ("acquisitionOccurredAt", "2026-12-01T10:00:00Z"),
            ("listingPriceAmount", "007.1"),
            ("listingPriceCurrencyCode", "usd"),
            ("listingQuantityCap", "4"),
            ("sourcePriceAmount", "0"),
        ],
        Some(4),
    );
    assert_eq!(errors, Vec::<String>::new());
    let text = |text: &str| Some(text.to_owned());
    let expected = Terms {
        acquired_at: text("2026-12-01T10:00:00Z"),
        cost: text("1.50"),
        cost_currency: text("USD"),
        price: text("7.10"),
        price_currency: text("USD"),
        cap: Some(4),
        source_price: text("0.00"),
    };
    assert_eq!(terms, expected);

    let (terms, errors) = read(
        &[
            ("acquisitionCostAmount", "1.234"),
            ("acquisitionOccurredAt", "yesterday"),
            ("listingPriceAmount", "0"),
            ("listingQuantityCap", "0"),
            ("sourcePriceAmount", "-1"),
        ],
        None,
    );
    assert_eq!(terms, Terms::default());
    assert_eq!(
        errors,
        [
            "acquisitionCostAmount must be a zero-or-greater amount with at most two decimals.",
            "acquisitionCostAmount and acquisitionCostCurrencyCode must be supplied together.",
            "acquisitionOccurredAt must be a valid timezone-bearing RFC3339 instant.",
            "listingPriceAmount must be a positive amount with at most two decimals.",
            "listingQuantityCap must be a positive whole number.",
            "sourcePriceAmount must be a zero-or-greater amount with at most two decimals.",
            "listingPriceCurrencyCode is required when listingPriceAmount is set.",
        ]
    );
    let (terms, errors) = read(
        &[
            ("acquisitionCostAmount", "1"),
            ("acquisitionCostCurrencyCode", "usd"),
            ("listingPriceCurrencyCode", "US$"),
        ],
        None,
    );
    assert_eq!((terms.cost, terms.cost_currency), (text("1.00"), None));
    assert_eq!(
        errors,
        [
            "acquisitionCostCurrencyCode must be an uppercase three-letter ISO-4217 code.",
            "listingPriceAmount is required when listingQuantityCap is set.",
            "listingQuantityCap is required when listingPriceAmount is set.",
            "listingPriceCurrencyCode must be a three-letter ISO-4217 code.",
        ]
    );
    let listing = [
        ("listingPriceAmount", "1"),
        ("listingPriceCurrencyCode", "USD"),
        ("listingQuantityCap", "5"),
    ];
    let (terms, errors) = read(&listing, Some(4));
    assert_eq!(terms.cap, Some(5));
    assert_eq!(errors, ["listingQuantityCap cannot exceed totalQuantity."]);
    let (terms, errors) = read(
        &[
            ("acquisitionCostAmount", "10000000000"),
            ("acquisitionCostCurrencyCode", "USD"),
            ("listingPriceAmount", "10000000000"),
            ("listingPriceCurrencyCode", "USD"),
            ("listingQuantityCap", "2147483648"),
            ("sourcePriceAmount", "10000000000"),
        ],
        None,
    );
    assert_eq!((terms.cost, terms.price, terms.cap), (None, None, None));
    assert_eq!(
        errors,
        [
            "acquisitionCostAmount is too large.",
            "listingPriceAmount is too large.",
            "listingQuantityCap is too large.",
            "sourcePriceAmount is too large.",
        ]
    );
    let (terms, errors) = read(&[("sourcePriceAmount", "9999999999.99")], None);
    assert_eq!(terms.source_price, text("9999999999.99"));
    assert_eq!(errors, Vec::<String>::new());
}

#[test]
fn a_marketplaces_row_drafts_a_listing_only_with_a_price_and_stock_to_sell() {
    let read = |price: &str, currency: &str, quantity: i32| {
        let mut errors = Vec::new();
        let count = quantity.to_string();
        let row = row(&[
            ("listingPriceAmount", price),
            ("listingPriceCurrencyCode", currency),
            ("listingQuantityCap", &count),
            ("sourcePriceAmount", price),
        ]);
        let import = import(Mode::Add, false);
        let terms = Terms::read(&row, import, Some(quantity), &mut errors);
        (terms.price, terms.cap, terms.source_price, errors.join(" "))
    };
    let amount = |text: &str| Some(text.to_owned());
    let listed = (amount("2.50"), Some(3), amount("2.50"), String::new());
    assert_eq!(read("2.5", "usd", 3), listed);
    // Without one it is stock alone.
    let stock = (None, None, None, String::new());
    assert_eq!(read(" ", "USD", 3), stock);
    let left = (None, None, amount("2.50"), String::new());
    assert_eq!(read("2.5", "USD", -3), left);
    assert_eq!(read("free", "USD", -3), stock);
    let unpriced = "We can't use this price. Write it as a number above 0 with at most two decimals, such as 10.50 or 1,050.00.";
    for price in [
        "0",
        "0.0000",
        "free",
        "1.234",
        "0.3501",
        "0.0049",
        "10.505",
        "2.5001",
        "5.",
        ".5000",
        "10000000000",
        "10000000000.0000",
    ] {
        assert_eq!(read(price, "USD", 3).3, unpriced, "{price}");
    }
    // Zeros behind the cents say nothing more.
    for (price, read_as) in [
        ("0.3500", "0.35"),
        ("2.5000000", "2.50"),
        ("12.500", "12.50"),
        ("0.0100", "0.01"),
        ("9999999999.990000", "9999999999.99"),
    ] {
        let listed = (amount(read_as), Some(3), amount(read_as), String::new());
        assert_eq!(read(price, "USD", 3), listed, "{price}");
    }
    let currency = |text| read("2.5", text, 3).3;
    assert_eq!(
        currency(" "),
        "This price needs a currency. Put a code such as USD in the file's Currency column."
    );
    assert_eq!(
        currency("US$"),
        "The currency for this price isn't valid. Put a three-letter code such as USD in the file's Currency column."
    );
}

#[test]
fn a_purchase_date_is_a_real_one_that_has_been() {
    let read = |text: &str, quantity| {
        let mut errors = Vec::new();
        let row = row(&[("acquisitionOccurredAt", text)]);
        let terms = Terms::read(&row, import(Mode::Add, true), quantity, &mut errors);
        assert_eq!(
            terms.acquired_at.is_some(),
            errors.is_empty() && quantity != Some(-1)
        );
        errors.pop().unwrap_or_default()
    };
    for text in [
        "2026-12-01T10:00:00Z",
        "2024-02-29T10:00:00Z",
        "2026-12-01T24:00:00Z",
        "2026-12-01T24:00:00.000Z",
        "2026-12-01T10:00:00+15:59",
        "2026-12-01T10:00:00.123456789-01:00",
        "2026-12-20T12:00:00.0009Z",
        "1900-01-01T00:00:00Z",
    ] {
        assert_eq!(read(text, None), "", "{text}");
        assert_eq!(read(text, Some(-1)), "", "{text}");
    }
    for (text, refusal) in [
        (
            "1899-12-31T23:59:59Z",
            "Purchase date is before 1900. Check the year.",
        ),
        (
            "0000-02-31T00:00:00Z",
            "Purchase date is before 1900. Check the year.",
        ),
        (
            "2026-02-31T10:00:00Z",
            "Purchase date isn't a real date. Check the day and month.",
        ),
        (
            "2025-02-29T10:00:00-23:59",
            "Purchase date isn't a real date. Check the day and month.",
        ),
        (
            "2026-12-01T10:00:00-23:59",
            "Purchase date has a time zone that doesn't exist. Check the end of the date.",
        ),
        (
            "2026-12-20T12:00:00.001Z",
            "Purchase date is in the future. Check the date.",
        ),
        (
            "2026-12-20T12:00:00-00:01",
            "Purchase date is in the future. Check the date.",
        ),
    ] {
        assert_eq!(read(text, Some(1)), refusal, "{text}");
        // Stock that leaves has no use for it.
        assert_eq!(read(text, Some(-1)), "", "{text}");
    }
    for text in [
        "2026-02-32T10:00:00Z",
        "2026-13-01T10:00:00Z",
        "2026-00-01T10:00:00Z",
        "2026-01-00T10:00:00Z",
        "2026-12-01T24:00:01Z",
        "2026-12-01T24:00:00.001Z",
        "2026-12-01T10:60:00Z",
        "2026-12-01T10:00:60Z",
        "2026-12-01T10:00:00+24:00",
        "2026-12-01T10:00:00+10:60",
        "2026-12-01T10:00:00+1000",
        "2026-12-01T10:00:00",
        "2026-12-01T10:00:00z",
        "2026-12-01T10:00:00.Z",
        "2026-12-01T10:00:00.1234567890Z",
        "2026-12-01 10:00:00Z",
        "2026-12-01",
        "+2026-12-01T10:00:00Z",
        "2026-12-01T10:00:0é",
    ] {
        let refusal = "acquisitionOccurredAt must be a valid timezone-bearing RFC3339 instant.";
        assert_eq!(read(text, None), refusal, "{text}");
    }
}

#[test]
fn a_storage_location_is_found_by_its_name() {
    let locations = |names: &[&str]| -> Vec<(String, String)> {
        let named = |(at, name): (usize, &&str)| (format!("loc_{at}"), (*name).to_owned());
        names.iter().enumerate().map(named).collect()
    };
    let shelves = locations(&["Shelf A", "Shelf B", "SHELF B ", "shelf-b", "Caf\u{e9} 2"]);
    assert_eq!(located(" shelf a", &shelves), Ok("loc_0".into()));
    assert_eq!(located("shelf-B", &shelves), Ok("loc_3".into()));
    assert_eq!(located("cafe\u{301} 2", &shelves), Ok("loc_4".into()));
    assert_eq!(
        located("Shelf B", &shelves),
        Err("Storage location 'Shelf B' is ambiguous. Use storageLocationId instead.".into())
    );
    assert_eq!(
        located("Attic", &shelves),
        Err("Storage location 'Attic' was not found. Valid active storage locations: Shelf A, Shelf B, SHELF B , shelf-b, Caf\u{e9} 2.".into())
    );
    // Another that reads the same is only suggested.
    for (name, close) in [
        ("shelf_a", "'Shelf A'"),
        ("Shelf/B", "'Shelf B' or 'SHELF B ' or 'shelf-b'"),
        ("Caf\u{e9}2", "'Caf\u{e9} 2'"),
        ("\u{ff33}helf A", "'Shelf A'"),
    ] {
        let refusal = format!(
            "Storage location '{name}' was not found. Did you mean {close}? Use the exact name."
        );
        assert_eq!(located(name, &shelves), Err(refusal));
    }
    let nameless = locations(&["--"]);
    assert_eq!(
        located("++", &nameless),
        Err("Storage location '++' was not found. Valid active storage locations: --.".into())
    );
    assert_eq!(
        located("Attic", &[]),
        Err(
            "Storage location 'Attic' was not found. There are no active storage locations.".into()
        )
    );
}

/// One seller's records, and a small Catalog.
#[derive(Default)]
struct Known {
    links: Vec<Link>,
    barcodes: Vec<(&'static str, &'static str)>,
    skus: Vec<(&'static str, Mapping)>,
    products: Vec<(&'static str, Mapping)>,
    items: Vec<(&'static str, &'static str)>,
}

fn found<T: Clone>(of: &[(&str, T)], key: &str) -> Option<T> {
    let mut of = of.iter();
    of.find(|(known, _)| *known == key)
        .map(|(_, value)| value.clone())
}

impl Records for &Known {
    type Error = Infallible;

    async fn links(&mut self, skus: &[String]) -> Result<Vec<Link>, Infallible> {
        let asked = self.links.iter().filter(|link| skus.contains(&link.sku));
        Ok(asked.cloned().collect())
    }

    async fn by_barcode(&mut self, gtin: &str) -> Result<Option<String>, Infallible> {
        Ok(found(&self.barcodes, gtin).map(str::to_owned))
    }

    async fn by_sku(&mut self, sku: &str) -> Result<Vec<Mapping>, Infallible> {
        let asked = self
            .skus
            .iter()
            .filter(|(known, _)| *known == sku.to_lowercase());
        Ok(asked.map(|(_, mapping)| mapping.clone()).collect())
    }

    async fn by_product(&mut self, of: &Reference) -> Result<Option<Mapping>, Infallible> {
        Ok(found(
            &self.products,
            &format!("{}:{}", of.provider, of.key),
        ))
    }

    async fn by_item(&mut self, of: &Reference) -> Result<Option<String>, Infallible> {
        let item = found(&self.items, &format!("{}:{}", of.provider, of.key));
        Ok(item.map(str::to_owned))
    }

    async fn item(&mut self, id: &str) -> Result<Option<Item>, Infallible> {
        let schema = match id {
            "cat_card" => Schema::read(&schema()),
            "cat_broken" => Schema::read(&json!({ "dimensions": [] })),
            "cat_plain" | "cat_draft" => None,
            _ => return Ok(None),
        };
        Ok(Some(Item {
            active: id != "cat_draft",
            schema,
        }))
    }

    async fn locations(&mut self) -> Result<Vec<(String, String)>, Infallible> {
        Ok(vec![("loc_1".into(), "Shelf A".into())])
    }

    async fn archived(&mut self, location: &str) -> Result<Option<bool>, Infallible> {
        Ok(found(&[("loc_1", false), ("loc_old", true)], location))
    }
}

/// A card in a condition, maybe foil, and graded in one of its conditions.
fn schema() -> Value {
    let option =
        |id: &str, code: &str, label: &str| json!({ "optionId": id, "code": code, "label": label });
    json!({
        "canonicalDimensionOrder": [
            { "dimensionId": "condition" }, { "dimensionId": "grade" }, { "dimensionId": "printing" },
        ],
        "dimensions": [
            {
                "dimensionId": "printing", "dimensionName": "Printing", "required": false, "appliesWhen": [],
                "allowedOptions": [option("opt_foil", "F", "Holo Foil")],
            },
            {
                "dimensionId": "condition", "dimensionName": "Card Condition", "required": true, "appliesWhen": [],
                "allowedOptions": [option("near_mint", "NM", "Near Mint"), option("graded", "G", "Graded")],
            },
            {
                "dimensionId": "grade", "dimensionName": "Grade", "required": true,
                "appliesWhen": [{ "dimensionId": "condition", "optionIds": ["graded"] }],
                "allowedOptions": [option("ten", "10", "Gem Mint 10")],
            },
        ],
    })
}

fn choices(of: &[(&str, &str)]) -> Vec<Choice> {
    let choice = |(dimension, option): &(&str, &str)| Choice {
        dimension: (*dimension).into(),
        option: (*option).into(),
    };
    of.iter().map(choice).collect()
}

/// A row of one card that goes on a shelf, with these values and references.
fn card(values: &[(&str, &str)], references: &[(&str, &str, Option<Intent>)]) -> SourceRow {
    let mut card = row(values);
    for (name, value) in [("totalQuantity", "1"), ("storageLocationId", "loc_1")] {
        if card.value(name).is_none() {
            card.values.push((name.into(), value.into()));
        }
    }
    card.references = references
        .iter()
        .map(|(provider, key, intent)| Reference {
            intent: *intent,
            ..reference(provider, key)
        })
        .collect();
    card
}

async fn came(row: &SourceRow, known: &Known) -> Validated {
    let Ok(came) = validate(row, import(Mode::Add, true), None, &mut &*known).await;
    came
}

#[tokio::test]
async fn a_named_item_is_taken_with_the_options_its_columns_say() {
    let known = Known::default();
    let mut said = card(
        &[
            ("catalogItemId", " cat_card "),
            ("option:Card Condition", "nm"),
            ("rowNote", " x "),
        ],
        &[],
    );
    said.options = vec![("Printing".into(), "holo-foil".into())];
    let native = came(&said, &known).await;
    assert_eq!(native.errors, Vec::<String>::new());
    assert_eq!(
        (native.status(), native.resolution),
        ("accepted", Resolution::Native)
    );
    assert_eq!(
        native.product.as_deref(),
        Some("cat_card::condition:near_mint|grade:-|printing:opt_foil")
    );
    let expected = choices(&[("condition", "near_mint"), ("printing", "opt_foil")]);
    assert_eq!(native.choices, expected);
    assert_eq!((native.total, native.note.as_deref()), (Some(1), Some("x")));

    let refusal = async |values: &[(&str, &str)]| {
        let came = came(&card(values, &[]), &known).await;
        assert_eq!(
            (came.product, came.resolution),
            (None, Resolution::Unresolved)
        );
        came.errors.join(" ")
    };
    for (values, error) in [
        (&[][..], "Catalog item id is required."),
        (
            &[("catalogItemId", "cat_none")],
            "Catalog item was not found.",
        ),
        (
            &[("catalogItemId", "cat_draft")],
            "Catalog item must be active.",
        ),
        (
            &[("catalogItemId", "cat_plain"), ("option:condition", "nm")],
            "Selected options are not allowed for this catalog item.",
        ),
        (
            &[("catalogItemId", "cat_card")],
            "Selected options must include Card Condition.",
        ),
        (
            &[("catalogItemId", "cat_card"), ("option:condition", "mint")],
            "Selected options must use an allowed option for Card Condition.",
        ),
        (
            &[("catalogItemId", "cat_card"), ("option:condition", "G")],
            "Selected options must include Grade.",
        ),
        (
            &[
                ("catalogItemId", "cat_card"),
                ("option:condition", "nm"),
                ("option:grade", "10"),
            ],
            "Selected options cannot include inactive dimensions.",
        ),
        (
            &[
                ("catalogItemId", "cat_card"),
                ("option:condition", "nm"),
                ("option:size", "xl"),
            ],
            "Selected options cannot include unknown dimensions.",
        ),
        (
            &[
                ("catalogItemId", "cat_card"),
                ("option:condition", "nm"),
                ("option:cardcondition", "nm"),
            ],
            "Selected options may include each dimension at most once.",
        ),
        (
            &[("catalogItemId", "cat_broken")],
            "Selected options schema is invalid.",
        ),
        (
            &[
                ("catalogItemId", "cat_plain"),
                ("productId", "cat_plain::condition:x"),
            ],
            "The source Product no longer matches the current Catalog selection.",
        ),
    ] {
        assert_eq!(refusal(values).await, error);
    }
}

/// The incumbent's `manualSelection`.
#[tokio::test]
async fn what_a_seller_picks_stands_as_it_is() {
    let picked = async |values: &[(&str, &str)], picks: &[(&str, &str)]| {
        let import = import(Mode::Add, true);
        let picks = choices(picks);
        let Ok(came) = validate(
            &card(values, &[]),
            import,
            Some(&picks),
            &mut &Known::default(),
        )
        .await;
        came
    };
    // The options of its columns and the product of its source no longer count.
    let values = [
        ("catalogItemId", "cat_card"),
        ("option:condition", "graded"),
        ("option:Printing", "foil"),
        ("productId", "cat_plain::"),
    ];
    let came = picked(&values, &[("condition", "near_mint")]).await;
    assert_eq!(came.errors, Vec::<String>::new());
    assert_eq!(
        came.product.as_deref(),
        Some("cat_card::condition:near_mint|grade:-|printing:-")
    );
    // A pick is an option's id, and not another word for it.
    let named = picked(&values, &[("condition", "NM")]).await;
    let refusal = "Selected options must use an allowed option for Card Condition.";
    assert_eq!(named.errors, [refusal]);
    let none = picked(&values, &[]).await;
    assert_eq!(
        none.errors,
        ["Selected options must include Card Condition."]
    );
}

#[tokio::test]
async fn a_row_is_matched_by_the_first_reference_that_is_known() {
    let product = |item: &str, of: &[(&str, &str)]| (item.to_owned(), choices(of));
    let known = Known {
        barcodes: vec![("04006381333931", "cat_plain")],
        skus: vec![
            ("a-1", product("cat_card", &[("condition", "near_mint")])),
            ("two", product("cat_plain", &[])),
            (
                "two",
                product("cat_card", &[("condition", "graded"), ("grade", "ten")]),
            ),
        ],
        products: vec![(
            "tcgplayer:sku:5",
            product("cat_card", &[("condition", "near_mint")]),
        )],
        items: vec![
            ("tcgplayer:sku:5", "cat_draft"),
            ("tcgplayer:product:6", "cat_plain"),
        ],
        ..Known::default()
    };
    let sku = Some(Intent::AccountSku);
    let barcode = Some(Intent::Gtin);
    let matched = async |references: &[(&str, &str, Option<Intent>)]| {
        let came = came(&card(&[("sellerSku", "A-1")], references), &known).await;
        let by = came.reference.map(|of| of.key).unwrap_or_default();
        (came.item, by, came.errors.join(" "))
    };
    let to = |item: &str, by: &str| (Some(item.to_owned()), by.to_owned(), String::new());
    // A barcode goes before the seller's own SKU, whichever is written first.
    let both = [
        ("account", "sku:a-1", sku),
        ("gtin", "4006381333931", barcode),
    ];
    assert_eq!(matched(&both).await, to("cat_plain", "4006381333931"));
    let unread = [
        ("gtin", "4006381333932", barcode),
        ("Account", " SKU:A-1 ", sku),
    ];
    assert_eq!(matched(&unread).await, to("cat_card", "sku:a-1"));
    assert_eq!(
        matched(&[("tcgplayer", "sku:5", None)]).await,
        to("cat_card", "sku:5")
    );
    assert_eq!(
        matched(&[("tcgplayer", "product:6", None)]).await,
        to("cat_plain", "product:6")
    );
    let item = Some(Intent::CatalogItem);
    let of_item = [("account", "sku:b", sku), ("tcgplayer", "product:6", item)];
    assert_eq!(matched(&of_item).await, to("cat_plain", "product:6"));

    let refused = async |references: &[(&str, &str, Option<Intent>)]| {
        let (item, by, errors) = matched(references).await;
        assert_eq!(item, None);
        let errors = errors.strip_suffix(" Catalog item id is required.");
        (by, errors.unwrap().to_owned())
    };
    let says = |by: &str, error: &str| (by.to_owned(), error.to_owned());
    assert_eq!(
        refused(&[("account", "sku:b", sku), ("tcgplayer", "sku:9", None)]).await,
        says("sku:b", "Seller SKU 'b' is not mapped for this account.")
    );
    assert_eq!(
        refused(&[
            ("account", "sku:two", sku),
            ("tcgplayer", "product:6", None)
        ])
        .await,
        says(
            "sku:two",
            "Seller SKU 'two' has multiple mappings for this account: cat_plain (no options), cat_card (condition:graded|grade:ten)."
        )
    );
    assert_eq!(
        refused(&[("tcgplayer", "product:6", Some(Intent::Product))]).await,
        says(
            "product:6",
            "External product reference is not mapped to a Chase Sets catalog item."
        )
    );
    assert_eq!(
        refused(&[("tcgplayer", "sku:9", None), ("ebay", "7", None)]).await,
        says(
            "sku:9",
            "External product references are not mapped to Chase Sets catalog items: tcgplayer:sku:9, ebay:7."
        )
    );
}

#[tokio::test]
async fn the_sellers_own_link_decides_before_a_looser_reference() {
    let sku = [("tcgplayer", "sku:7", Some(Intent::Product))];
    let link = matched(
        "7",
        "cat_card",
        "cat_card::condition:near_mint|grade:-|printing:-",
    );
    let known = |link: Link| Known {
        links: vec![link],
        products: vec![("tcgplayer:sku:7", ("cat_plain".into(), Vec::new()))],
        ..Known::default()
    };
    let came = async |values: &[(&str, &str)], link: &Link| {
        let came = came(&card(values, &sku), &known(link.clone())).await;
        (came.item, came.resolution, came.held, came.errors)
    };
    let (item, resolution, held, errors) = came(&[], &link).await;
    assert_eq!(
        (item.as_deref(), resolution, held),
        (Some("cat_card"), Resolution::Resolved, false)
    );
    assert_eq!(errors, Vec::<String>::new());

    let elsewhere = "This TCGplayer listing is matched to a different product. Correct this import row's product to stock it.";
    let (_, resolution, held, errors) = came(&[("catalogItemId", "cat_plain")], &link).await;
    assert_eq!((resolution, held), (Resolution::Native, false));
    assert_eq!(errors, [elsewhere]);

    let waiting = Link {
        state: "matching".into(),
        readable: true,
        ..link
    };
    let (item, _, held, errors) = came(&[], &waiting).await;
    assert_eq!((item, held), (None, true));
    assert_eq!(
        errors,
        [
            "We're still matching this TCGplayer listing to the catalog. Check the import again in a few minutes.",
            "Catalog item id is required.",
        ]
    );
}

#[tokio::test]
async fn a_row_goes_to_one_storage_location_of_the_seller() {
    let refusal = async |values: &[(&str, &str)]| {
        let mut row = row(values);
        row.values.push(("totalQuantity".into(), "1".into()));
        row.values
            .push(("catalogItemId".into(), "cat_plain".into()));
        let came = came(&row, &Known::default()).await;
        (came.location, came.errors.join(" "))
    };
    let to = |id: &str, error: &str| (Some(id.to_owned()), error.to_owned());
    assert_eq!(
        refusal(&[("storageLocation", "shelf a")]).await,
        to("loc_1", "")
    );
    let both = [("storageLocation", "Attic"), ("storageLocationId", "loc_1")];
    assert_eq!(refusal(&both).await, to("loc_1", ""));
    let old = to("loc_old", "Storage location is archived.");
    assert_eq!(refusal(&[("storageLocationId", "loc_old")]).await, old);
    let none = to("loc_9", "Storage location was not found.");
    assert_eq!(refusal(&[("storageLocationId", "loc_9")]).await, none);
    let (location, error) = refusal(&[("storageLocationId", " ")]).await;
    assert_eq!(location, None);
    assert_eq!(
        error,
        "storageLocationId or defaultStorageLocationId is required."
    );
    // As a file's row is kept that names a location and has no id for it.
    let named = [("storageLocationId", ""), ("storageLocation", " Attic ")];
    let (location, error) = refusal(&named).await;
    assert_eq!(location, None);
    assert!(error.starts_with("Storage location 'Attic' was not found."));
}

#[tokio::test]
async fn a_row_its_source_leaves_out_keeps_only_why() {
    let left = card(
        &[
            ("importSkipReason", " Pending change. "),
            ("catalogItemId", "cat_plain"),
            ("sellerSku", "A-1"),
            ("rowNote", "x"),
        ],
        &[("tcgplayer", "sku:7", None)],
    );
    let came = came(&left, &Known::default()).await;
    assert_eq!(came.errors, ["Pending change."]);
    assert_eq!((came.status(), came.total), ("rejected", Some(0)));
    assert_eq!((came.item, came.sku, came.reference), (None, None, None));
    assert_eq!(came.quantity, Quantity::default());
    assert_eq!(
        (came.location.as_deref(), came.note.as_deref()),
        (Some("loc_1"), Some("x"))
    );
}

#[test]
fn a_reference_is_named_once() {
    let named = card(
        &[],
        &[
            (" TCGplayer ", "SKU:5", None),
            ("tcgplayer", "sku:5", Some(Intent::Product)),
            // Two pairs that read the same once joined.
            ("a:b", "c", None),
            ("a", "b:c", None),
        ],
    );
    let kept: Vec<_> = references(&named)
        .into_iter()
        .map(|of| (of.provider, of.key, of.intent))
        .collect();
    let first = ("tcgplayer".to_owned(), "sku:5".to_owned(), None);
    assert_eq!(kept, [first, ("a:b".to_owned(), "c".to_owned(), None)]);
}
