use super::*;

fn line(id: &str, listing: &str, quantity: f64) -> Draft {
    Draft {
        listing: Some(listing.into()),
        cart_line: Some(id.into()),
        item: "cat_1".into(),
        product: "cat_1::".into(),
        title: "Pikachu".into(),
        quantity,
        availability: "available".into(),
        ..Draft::default()
    }
}

/// A cart of two lines of one seller and one of another.
fn cart() -> (Vec<Draft>, Value) {
    let shown = |id: &str, amount: &str| json!({ "lineId": id, "price": { "amount": amount, "currency": "USD" } });
    let readiness = json!({
        "snapshotId": "cr_1",
        "fulfillmentGroups": [
            { "groupId": "cfg_2", "sellerAccountId": "acc_2", "lineIds": ["cli_3"] },
            { "groupId": "cfg_1", "sellerAccountId": "acc_1", "lineIds": ["cli_1", "cli_2"] },
        ],
        "linePresentations": [shown("cli_1", "6.00"), shown("cli_2", "3.00"), shown("cli_3", "5.00")],
    });
    let lines = vec![
        line("cli_1", "lst_1", 2.0),
        line("cli_2", "lst_1", 1.0),
        line("cli_3", "lst_2", 1.0),
    ];
    (lines, readiness)
}

fn sent(listing: &str, seller: &str, quantity: i64, [unit, total]: [&str; 2]) -> Value {
    json!({
        "lineKey": "cat_1:::1", "listingId": listing, "sellerAccountId": seller, "productId": "cat_1::",
        "catalogItemId": "cat_1", "quantity": quantity, "priceState": "locked", "materialChangeReasons": [],
        "estimatedUnitPriceAmount": unit, "estimatedLineTotalAmount": total,
    })
}

fn parcel(seller: &str, [items, shipping, tax, total]: [&str; 4], lines: &[Value]) -> Value {
    json!({
        "sellerAccountId": seller, "itemSubtotalAmount": items, "shippingChargeAmount": shipping,
        "salesTaxAmount": tax, "totalAmount": total, "lines": lines,
        "deliveryEstimate": { "earliestDate": "2026-12-21", "latestDate": "2026-12-23" },
    })
}

/// The first seller sends from two places.
fn preview() -> Value {
    let mut later = parcel(
        "acc_1",
        ["3.00", "1.00", "0.00", "4.00"],
        &[sent("lst_1", "acc_1", 1, ["3.00", "3.00"])],
    );
    later["deliveryEstimate"] = json!({ "earliestDate": "2026-12-20", "latestDate": "2026-12-22" });
    json!({
        "readyLineKeys": ["cli_1", "cli_2", "cli_3"],
        "unavailableLineKeys": [], "unavailableLines": [], "materialChangeReasons": [],
        "totals": { "itemSubtotalAmount": "14.00", "shippingAmount": "4.00", "salesTaxAmount": "1.00", "totalAmount": "19.00" },
        "sellerGroups": [
            parcel("acc_1", ["6.00", "1.00", "0.50", "7.50"], &[sent("lst_1", "acc_1", 2, ["3.00", "6.00"])]),
            parcel("acc_2", ["5.00", "2.00", "0.50", "7.50"], &[sent("lst_2", "acc_2", 1, ["5.00", "5.00"])]),
            later,
        ],
    })
}

#[test]
fn what_ordering_sends_is_the_cart_its_buyer_sees() {
    let (lines, readiness) = cart();
    let told = parcels(&preview(), &lines, &readiness).unwrap();
    let whole = Amounts {
        items: 1_400,
        shipping: 400,
        tax: 100,
    };
    assert_eq!((told.len(), Amounts::of(&told)), (3, whole));
    assert_eq!((&*told[1].seller, told[1].amounts.total()), ("acc_2", 750));

    // A line without a lock is told as available, under its Listing.
    let open = |key: &str| {
        let mut open = preview();
        let line = &mut open["sellerGroups"][1]["lines"][0];
        line["priceState"] = "available".into();
        line["lineKey"] = key.into();
        parcels(&open, &lines, &readiness).is_some()
    };
    assert!(open("lst_2") && !open("cli_3"));
}

#[test]
fn anything_else_than_the_cart_is_not_quoted() {
    let (lines, readiness) = cart();
    for (path, value) in [
        ("/unavailableLineKeys", json!(["cli_1"])),
        ("/unavailableLines", json!([{}])),
        ("/materialChangeReasons", json!(["price-changed"])),
        ("/readyLineKeys", json!(["cli_1", "cli_2"])),
        ("/readyLineKeys", json!(["cli_1", "cli_2", "cli_2"])),
        ("/totals/totalAmount", json!("19.01")),
        ("/totals/shippingAmount", json!("4.0.0")),
        ("/totals", Value::Null),
        ("/sellerGroups/1/sellerAccountId", json!("acc_1")),
        ("/sellerGroups/1/sellerAccountId", json!("acc_3")),
        ("/sellerGroups/1/lines", json!([])),
        ("/sellerGroups/1/totalAmount", json!("7.51")),
        ("/sellerGroups/1/lines/0/listingId", json!("lst_9")),
        ("/sellerGroups/1/lines/0/productId", json!("cat_2::")),
        ("/sellerGroups/1/lines/0/catalogItemId", json!("cat_2")),
        ("/sellerGroups/1/lines/0/sellerAccountId", json!("acc_1")),
        ("/sellerGroups/1/lines/0/quantity", json!(2)),
        ("/sellerGroups/1/lines/0/quantity", json!(0)),
        ("/sellerGroups/1/lines/0/quantity", json!(1.5)),
        ("/sellerGroups/1/lines/0/priceState", json!("changed")),
        (
            "/sellerGroups/1/lines/0/materialChangeReasons",
            json!(["x"]),
        ),
        (
            "/sellerGroups/1/lines/0/estimatedUnitPriceAmount",
            json!("5.01"),
        ),
        (
            "/sellerGroups/1/lines/0/estimatedLineTotalAmount",
            json!("4.99"),
        ),
        ("/sellerGroups/2/lines/0/quantity", json!(2)),
    ] {
        let mut other = preview();
        *other.pointer_mut(path).unwrap() = value.clone();
        assert_eq!(parcels(&other, &lines, &readiness), None, "{path} {value}");
    }
    let mut less = preview();
    less["sellerGroups"].as_array_mut().unwrap().pop();
    assert_eq!(parcels(&less, &lines, &readiness), None);

    for (path, value) in [
        ("/linePresentations/0/price", Value::Null),
        ("/linePresentations/0/price/currency", json!("EUR")),
        ("/linePresentations/0/price/amount", json!("6.01")),
        // Two lines of one Listing that do not agree about its price.
        ("/linePresentations/0/price/amount", json!("8.00")),
        ("/fulfillmentGroups/1/lineIds", json!(["cli_1"])),
        ("/fulfillmentGroups/1/sellerAccountId", Value::Null),
    ] {
        let mut other = readiness.clone();
        *other.pointer_mut(path).unwrap() = value.clone();
        assert_eq!(parcels(&preview(), &lines, &other), None, "{path} {value}");
    }
}

#[test]
fn a_cart_has_one_fee_of_which_every_seller_has_a_share() {
    let (lines, readiness) = cart();
    let sent = parcels(&preview(), &lines, &readiness).unwrap();
    let told = allocated(&readiness, &sent, Some(101)).unwrap();
    assert_eq!(told.total, Some(2_001));
    // 11.50 of 19.00, cut to the cent, and what is left.
    assert_eq!(
        told.told,
        json!({
            "snapshotId": "cr_1",
            "unavailableReason": null,
            "items": { "state": "exact", "amount": "14.00" },
            "shipping": { "state": "exact", "amount": "4.00" },
            "tax": { "state": "estimated", "amount": "1.00" },
            "fees": { "state": "estimated", "amount": "1.01" },
            "deliveredTotal": { "state": "estimated", "amount": "20.01" },
            "sellers": [{
                "groupId": "cfg_1",
                "items": { "state": "exact", "amount": "9.00" },
                "shipping": { "state": "exact", "amount": "2.00" },
                "tax": { "state": "estimated", "amount": "0.50" },
                "fees": { "state": "estimated", "amount": "0.61" },
                "deliveredTotal": { "state": "estimated", "amount": "12.11" },
                "deliveryEstimate": { "earliestDate": "2026-12-20", "latestDate": "2026-12-23" },
            }, {
                "groupId": "cfg_2",
                "items": { "state": "exact", "amount": "5.00" },
                "shipping": { "state": "exact", "amount": "2.00" },
                "tax": { "state": "estimated", "amount": "0.50" },
                "fees": { "state": "estimated", "amount": "0.40" },
                "deliveredTotal": { "state": "estimated", "amount": "7.90" },
                "deliveryEstimate": { "earliestDate": "2026-12-21", "latestDate": "2026-12-23" },
            }],
        })
    );
    let mut undated = preview();
    undated["sellerGroups"][2]["deliveryEstimate"] = Value::Null;
    let sent = parcels(&undated, &lines, &readiness).unwrap();
    let free = allocated(&readiness, &sent, None).unwrap();
    assert_eq!(free.total, None);
    assert_eq!(free.told["unavailableReason"], NO_FEES);
    for figures in [&free.told, &free.told["sellers"][0]] {
        assert_eq!(figures["fees"], unavailable());
        assert_eq!(figures["deliveredTotal"], unavailable());
    }
    assert_eq!(free.told["sellers"][0]["deliveryEstimate"], Value::Null);
}

#[test]
fn a_fee_is_of_this_amount_and_a_card() {
    let status = json!({
        "amount": "19.00", "currency_code": "usd", "can_start_payment": true,
        "marketplace_checkout_fee": {
            "payment_method_category": "card", "external_basis_amount": "19.00",
            "marketplace_checkout_fee_amount": "1.01", "total_amount": "20.01",
        },
    });
    assert_eq!(charged(&status, 1_900), Some(101));
    assert_eq!(charged(&status, 1_901), None);
    for (path, value) in [
        ("/can_start_payment", json!(false)),
        ("/currency_code", json!("eur")),
        ("/marketplace_checkout_fee", Value::Null),
        (
            "/marketplace_checkout_fee/payment_method_category",
            json!("bank-account"),
        ),
        (
            "/marketplace_checkout_fee/external_basis_amount",
            json!("18.00"),
        ),
        ("/marketplace_checkout_fee/total_amount", json!("20.00")),
    ] {
        let mut other = status.clone();
        *other.pointer_mut(path).unwrap() = value;
        assert_eq!(charged(&other, 1_900), None, "{path}");
    }
}

#[test]
fn nothing_is_sent_to_a_post_office_box_or_out_of_the_states() {
    let address = json!({
        "name": "A Buyer", "line1": "1 Main St", "line2": null, "city": "Bend", "state": "OR",
        "postalCode": "97701", "country": " us ",
    });
    assert_eq!(unserved(&address), None);
    for (part, value, why) in [
        ("name", json!(" "), NO_ADDRESS),
        ("city", Value::Null, NO_ADDRESS),
        ("postalCode", json!(""), NO_ADDRESS),
        ("country", json!("CA"), NOT_SERVED),
        ("state", json!(" pr "), NOT_SERVED),
        ("line2", json!("PO Box 7"), NO_STREET),
    ] {
        let mut other = address.clone();
        other[part] = value;
        assert_eq!(unserved(&other), Some(why), "{part}");
    }
    for street in [
        "PO Box 1",
        "p.o. box 1",
        "P. O. BOX",
        "Post Office Box 9",
        "post.office.box",
        "POBOX 1",
        "Post O Box 2",
        "P\u{a0}Office Box",
        "Unit 3, p o box 4",
        "caf\u{e9}PO Box 1",
    ] {
        assert!(has_post_office_box(street), "{street}");
    }
    for street in [
        "1 Boxwood Ln",
        "PO Boxes 1",
        "Depot Box 1",
        "XPO Box 1",
        "Post Box 1",
        "P..O Box 1",
        "PO",
        "PO Box_1",
        "\u{1f4ec} P",
        "",
    ] {
        assert!(!has_post_office_box(street), "{street}");
    }
}
