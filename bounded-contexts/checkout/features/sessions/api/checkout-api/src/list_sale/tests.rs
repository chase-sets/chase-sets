use super::*;

fn row(value: Value) -> Row {
    value.as_object().expect("a row").clone()
}

fn offered(line: &str, quantity: i64, fingerprint: &str) -> Value {
    json!({
        "lineId": line,
        "quantity": quantity,
        "selectedOffer": { "offerId": "off_1", "feeQuoteFingerprint": fingerprint },
        "productOfferTargets": [],
        "fallbackListing": null,
    })
}

fn matched(line: &str, listing: Value) -> Value {
    json!({
        "lineId": line,
        "quantity": 4,
        "selectedOffer": null,
        "productOfferTargets": [
            { "offerId": "off_2", "feeQuoteFingerprint": "two", "quantity": 2 },
        ],
        "fallbackListing": listing,
    })
}

fn reviews() -> (Vec<Value>, Vec<Value>) {
    let terms = |hash: &str, net: &str| json!({ "fee_quote_fingerprint": hash, "seller_net_unit_amount": net });
    let offers = vec![json!({ "lineId": "sll_1", "terms": terms("one", "90.10") })];
    let offer = json!({ "offer": { "offer_id": "off_2" }, "terms": terms("two", "3") });
    (
        offers,
        vec![json!({ "lineId": "sll_2", "offers": [offer] })],
    )
}

#[test]
fn a_plan_pays_its_offers_and_lists_the_rest() {
    let (offers, products) = reviews();
    let listing = json!({ "quantityCap": 2, "priceAmount": "5.00", "inventoryItemId": "inv_1" });
    let plan = json!({ "lines": [
        offered("sll_1", 3, "one"),
        matched("sll_2", listing),
        offered("sll_3", 1, "one"),
    ] });
    let ready = json!({ "includedLineIds": ["sll_1", "sll_2"] });
    let told = planned(&plan, &ready, Some((&offers, &products))).expect("an estimate");
    let listing = json!({ "quantity": 2, "priceAmount": "5.00" });
    let expected = json!({
        "payoutAmount": "276.30",
        "lines": [
            { "lineId": "sll_1", "saleQuantity": 3, "payoutAmount": "270.30", "listing": null },
            { "lineId": "sll_2", "saleQuantity": 2, "payoutAmount": "6.00", "listing": listing },
        ],
    });
    assert_eq!(told, expected);
}

#[test]
fn terms_that_moved_or_are_unknown_leave_the_payout_unknown() {
    let (offers, products) = reviews();
    let ready = json!({ "includedLineIds": ["sll_1", "sll_2"] });
    let of = |plan: Value, review: Option<(&[Value], &[Value])>| {
        planned(&plan, &ready, review).expect("an estimate")["payoutAmount"].clone()
    };
    let moved = json!({ "lines": [offered("sll_1", 1, "other"), matched("sll_2", Value::Null)] });
    assert_eq!(of(moved, Some((&offers, &products))), Value::Null);
    let known = json!({ "lines": [offered("sll_1", 1, "one")] });
    assert_eq!(of(known.clone(), Some((&offers, &products))), "90.10");
    assert_eq!(of(known, None), Value::Null);
    assert_eq!(of(json!({ "lines": [] }), None), Value::Null);
}

#[test]
fn a_line_that_neither_sells_nor_lists_is_not_guessed_at() {
    let mut nothing = matched("sll_2", Value::Null);
    nothing["productOfferTargets"] = json!([]);
    let mut listed = nothing.clone();
    listed["fallbackListing"] = json!({ "quantityCap": 4, "priceAmount": "5.00" });
    let ready = json!({ "includedLineIds": ["sll_2"] });
    for (line, payout) in [(nothing, json!(null)), (listed, json!("0.00"))] {
        let told = planned(&json!({ "lines": [line] }), &ready, None).expect("an estimate");
        assert_eq!(told["payoutAmount"], payout);
        assert_eq!(told["lines"][0]["saleQuantity"], 0);
    }
}

#[test]
fn a_guests_product_is_a_listing() {
    let lines = [
        row(json!({ "line_id": "sll_1", "line_type": "selected-offer", "quantity": 2 })),
        row(json!({
            "line_id": "sll_2",
            "line_type": "product",
            "quantity": 4,
            "minimum_listing_price_amount": "5.00",
        })),
        row(json!({ "line_id": "sll_3", "line_type": "product", "quantity": 1 })),
    ];
    let (offers, _) = reviews();
    let ready = json!({ "includedLineIds": ["sll_1", "sll_2"] });
    let told = guest(&lines, &ready, &offers).expect("an estimate");
    assert_eq!(told["payoutAmount"], "180.20");
    let listing = json!({ "quantity": 4, "priceAmount": "5.00" });
    assert_eq!(told["lines"][1]["listing"], listing);

    let without = [json!({ "lineId": "sll_1", "terms": null })];
    let told = guest(&lines, &ready, &without).expect("an estimate");
    assert_eq!(told["payoutAmount"], Value::Null);
    let all = json!({ "includedLineIds": ["sll_1", "sll_2", "sll_3"] });
    let told = guest(&lines, &all, &offers).expect("an estimate");
    assert_eq!(told["payoutAmount"], Value::Null);
}
