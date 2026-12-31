//! What each source's columns come to, as its adapter reads them.
use crate::adapters::{Unread, normalize};

const COLUMNS: [(&str, &str); 3] = [
    ("Item number", "1001"),
    ("Available quantity", "2"),
    ("Current price", "$12.50"),
];

/// A row's value, by its source's columns.
fn read(source: &str, columns: &[(&str, &str)], key: &str) -> Option<String> {
    let row = normalize(source, 2, columns, Some("loc_default")).unwrap();
    row.value(key).map(str::to_owned)
}

#[test]
fn a_marketplace_s_columns_are_told_in_our_words() {
    let ebay = [
        &COLUMNS[..],
        &[
            ("Custom label", "Box-1"),
            ("CD:Professional Grader - (ID: 27501)", "PSA"),
            ("CDA:Certification Number - (ID: 27503) ", " 101 "),
            ("Title", "Charizard"),
            ("Condition", "Near Mint"),
        ],
    ];
    let row = normalize("ebay-csv", 7, &ebay.concat(), Some(" loc_1 ")).unwrap();
    for (key, value) in [
        ("storageLocationId", "loc_1"),
        ("ebayItemId", "1001"),
        ("ebayGrader", "PSA"),
        ("ebayCertificate", "101"),
        ("totalQuantity", "2"),
        ("listingPriceAmount", "12.50"),
        ("sourcePriceAmount", "12.50"),
        ("listingQuantityCap", "2"),
        ("rowNote", "Charizard | Near Mint"),
    ] {
        assert_eq!(row.value(key), Some(value), "{key}");
    }
    assert_eq!(row.value("storageLocation"), None);
    let references = row.references.iter();
    let references: Vec<_> = references.map(|of| of.key.as_str()).collect();
    assert_eq!(references, ["listing:1001", "sku:box-1"]);
    assert_eq!(
        row.references[0].name.as_deref(),
        Some("Charizard | Near Mint")
    );
    assert_eq!(row.options, [("condition".into(), "Near Mint".into())]);
    assert_eq!(
        row.fingerprint,
        "ebay-csv|7|ebay:listing:1001:product-reference,ebay:sku:box-1:account-sku|condition:nearmint||loc_1|2||12.50|"
    );
}

#[test]
fn our_own_columns_are_kept_beside_what_they_say() {
    let columns = [
        ("catalogItemId", "cat_1"),
        ("totalQuantity", "2"),
        ("Option: Condition ", " Near Mint "),
        ("option:condition", "near_mint"),
        ("option:", "x"),
        ("Seller SKU", "Box-A"),
    ];
    let row = normalize("native-csv", 2, &columns, None).unwrap();
    assert_eq!(row.value("Seller SKU"), Some("Box-A"));
    assert_eq!(row.value("sellerSku"), Some("Box-A"));
    assert_eq!(row.options, [("Condition".into(), "Near Mint".into())]);
    assert_eq!(row.references[0].key, "sku:box-a");
    let row = normalize("saved-list", 2, &columns, Some("loc_1")).unwrap();
    assert_eq!(row.value("storageLocationId"), None);
    assert!(row.references.is_empty());
}

#[test]
fn a_number_loses_only_the_commas_between_its_thousands() {
    for (written, quantity, price) in [
        ("1,200", "1200", "1200"),
        ("$1,050.00", "$1,050.00", "1050.00"),
        ("-1,000", "-1000", "-1000"),
        ("10,50", "10,50", "10,50"),
        ("1.050,00", "1.050,00", "1.050,00"),
        ("1,20,000", "1,20,000", "1,20,000"),
        ("0,100", "0,100", "0,100"),
        ("1,000.", "1,000.", "1,000."),
    ] {
        let columns = [("Quantity", written), ("Price", written)];
        let read = |key| read("whatnot-csv", &columns, key).unwrap();
        assert_eq!(read("totalQuantity"), quantity, "{written}");
        assert_eq!(read("listingPriceAmount"), price, "{written}");
        // An offer is made only of stock there is.
        let cap = if quantity == "1200" { quantity } else { "" };
        assert_eq!(read("listingQuantityCap"), cap, "{written}");
    }
}

#[test]
fn a_row_goes_where_it_says_before_where_its_file_goes() {
    for source in crate::snapshot::SOURCES {
        let place = |columns: &[(&str, &str)]| {
            ["storageLocationId", "storageLocation"].map(|key| read(source, columns, key))
        };
        let some = |text: &str| Some(text.to_owned());
        if source == "saved-list" {
            assert_eq!(place(&[("Storage Location", "Back Room")]), [None, None]);
            continue;
        }
        assert_eq!(place(&[("Quantity", "1")]), [some("loc_default"), None]);
        for (columns, id) in [
            (&[("Storage Location", "Back Room")][..], ""),
            (
                &[
                    ("Storage Location ID", "loc_own"),
                    ("storageLocation", "Back Room"),
                ],
                "loc_own",
            ),
            (
                &[("Location", "Main St"), ("Storage Location", "Back Room")],
                "",
            ),
        ] {
            assert_eq!(place(columns), [some(id), some("Back Room")], "{source}");
        }
        // On eBay it is where an item ships from.
        let shipped = place(&[("Location", "Austin, Texas")]);
        let is_ours = source != "ebay-csv";
        assert_eq!(shipped[1].is_some(), is_ours, "{source}");
    }
}

#[test]
fn a_live_export_keeps_its_stock_and_nothing_else() {
    let live = [
        ("TCGplayer Id", "5001"),
        ("Product Name", "Weedle"),
        ("Set Name", "Base Set"),
        ("Condition", "Near Mint"),
        ("Total Quantity", "3"),
        ("Add to Quantity", "-1"),
        ("TCG Marketplace Price", "1.5"),
        ("Seller SKU", "Box-1"),
    ];
    let row = normalize("tcgplayer-csv", 4, &live, Some("loc_1")).unwrap();
    for (key, value) in [
        ("storageLocationId", Some("loc_1")),
        ("tcgplayerSku", Some("5001")),
        ("totalQuantity", Some("3")),
        ("pendingQuantityDelta", Some("-1")),
        ("askingPriceAmount", Some("1.5")),
        ("sourcePriceAmount", Some("1.50")),
        ("rowNote", Some("Weedle | Base Set | Near Mint")),
        ("sellerSku", None),
        ("listingPriceAmount", None),
    ] {
        assert_eq!(row.value(key), value, "{key}");
    }
    assert_eq!(row.references.len(), 1);
    // What is left of it reads as it did.
    let kept = row.values.iter();
    let kept: Vec<_> = kept.map(|(key, value)| (&**key, &**value)).collect();
    assert_eq!(normalize("tcgplayer-csv", 4, &kept, None).unwrap(), row);
    let told = |id: &str, total: &str| {
        let columns = [
            ("TCGplayer Id", id),
            ("Total Quantity", total),
            ("Title", "Lot"),
        ];
        normalize("tcgplayer-csv", 4, &columns, None)
    };
    let refused = |why| {
        Err(Unread::Row(format!(
            "Invalid TCGplayer Live stock row 4: {why}."
        )))
    };
    assert_eq!(told("some", "3"), refused("invalid-input"));
    assert_eq!(told("5001", "3.5"), refused("invalid-integer"));
    let custom = told("C-12", "some").unwrap();
    assert_eq!(
        custom.value("rowNote"),
        Some("Not imported: custom TCGplayer listing C-12 | Lot has no TCGplayer SKU to link.")
    );
    assert!(custom.value("importSkipReason").is_some());
    assert!(custom.references.is_empty());
}

#[test]
fn a_price_is_evidence_only_when_it_is_whole_in_cents() {
    for (written, price) in [
        ("0", "0.00"),
        ("12.500", "12.50"),
        ("9999999999.99", "9999999999.99"),
        ("10000000000", ""),
        ("12.501", ""),
        ("012.50", ""),
        ("1.", ""),
        ("$1", ""),
        ("1.\u{e9}", ""),
        ("99999999999999999999", ""),
    ] {
        let columns = [
            ("TCGplayer Id", "5001"),
            ("Total Quantity", "1"),
            ("TCG Marketplace Price", written),
        ];
        let read = read("tcgplayer-csv", &columns, "sourcePriceAmount");
        assert_eq!(read.as_deref(), Some(price), "{written}");
    }
}

#[test]
fn an_unknown_source_has_no_rows() {
    let read = normalize("another-csv", 2, &COLUMNS, None);
    assert_eq!(read, Err(Unread::Source));
}
