use super::*;

fn row(value: Value) -> Row {
    value.as_object().unwrap().clone()
}

fn line(id: &str, kind: &str, price: Value, quantity: i64) -> Row {
    row(json!({
        "line_id": id, "line_type": kind, "catalog_catalog_item_id": "cat_1", "product_id": "prd_1",
        "offer_price_amount": price, "minimum_listing_price_amount": price, "fallback_mode": "none",
        "selected_options": [], "quantity": quantity,
    }))
}

fn terms(fee: &str, net: &str) -> Value {
    json!({ "marketplace_sales_fee_unit_amount": fee, "seller_net_unit_amount": net })
}

fn proof(is_complete: bool) -> Value {
    let unmet = if is_complete {
        json!([])
    } else {
        json!(["photo-missing"])
    };
    json!({ "coverage": { "complete": is_complete, "unmetCodes": unmet } })
}

fn offer(quantity: i64, evidence: Value) -> Value {
    json!({
        "offer": { "quantity_requested": quantity }, "terms": terms("1.00", "9.00"), "evidence": evidence,
    })
}

fn seller(status: &str) -> Viewer<'static> {
    Viewer::Seller {
        payout: Some(json!({ "status": status })),
        path: DESK_PATH,
    }
}

fn screen(lines: &[Row], review: Reviewed, viewer: Viewer<'_>) -> Value {
    derive(lines, review, viewer).unwrap()["screen"].clone()
}

fn found(offers: Value, products: Value, stock: Value) -> Reviewed {
    let all = |list: Value| list.as_array().unwrap().clone();
    Reviewed {
        offers: all(offers),
        products: all(products),
        stock: all(stock).into_iter().map(row).collect(),
    }
}

#[test]
fn a_stored_price_is_a_whole_number_of_cents() {
    for (price, told) in [
        ("12.50", Some(1_250)),
        (" 12.5 ", Some(1_250)),
        ("12", Some(1_200)),
        ("12.5000", Some(1_250)),
        ("0", Some(0)),
        ("12.501", None),
        ("12.", None),
        (".5", None),
        ("-1", None),
        ("1e3", None),
        ("", None),
    ] {
        assert_eq!(cents(price), told, "{price}");
    }
    assert_eq!(amount(1_205), "12.05");
}

#[test]
fn an_empty_list_goes_on_with_a_search() {
    let told = screen(&[], found(json!([]), json!([]), json!([])), Viewer::Guest);
    assert_eq!(
        told,
        json!({
            "lines": {}, "lineCount": 0, "totalQuantity": 0, "readyLineCount": 0, "blockedLineCount": 0,
            "blockedSubmissionLineCount": 0, "canContinue": false, "payoutIsReady": true,
            "payoutReadiness": null,
            "payoutSetupHref": "/account/payouts/setup?returnTo=%2Faccount%2Fsell-list",
            "recoveryHref": "/search", "recoveryCode": "keep-selling", "hasMultipleOffers": false,
            "selectedOfferGross": "0.00", "futureListingGross": "0.00", "estimatedSalesFees": "0.00",
            "expectedSellerPayout": "0.00",
        })
    );
}

#[test]
fn an_offer_goes_ahead_with_its_terms_and_its_photos() {
    let lines = [line("sll_1", SELECTED, json!("10.00"), 2)];
    let review = |evidence: Value| {
        let review = json!([{
            "lineId": "sll_1", "status": "ready", "terms": terms("1.00", "9.00"), "evidence": evidence,
        }]);
        found(review, json!([]), json!([]))
    };
    let told = screen(&lines, review(proof(true)), seller("ready"));
    let of_line = &told["lines"]["sll_1"];
    assert_eq!(of_line["detailCode"], "selected-offer-ready");
    assert_eq!(
        of_line["setupHref"],
        "/account/listings/new?catalogItemId=cat_1&recommendedPrice=10.00"
    );
    assert_eq!(of_line["recoveryHref"], of_line["setupHref"]);
    assert_eq!(told["canContinue"], true);
    assert_eq!(told["selectedOfferGross"], "20.00");
    assert_eq!(told["estimatedSalesFees"], "2.00");
    assert_eq!(told["expectedSellerPayout"], "18.00");
    for (evidence, detail, unmet) in [
        (Value::Null, "evidence-unavailable", json!([])),
        (
            proof(false),
            "evidence-incomplete",
            json!(["photo-missing"]),
        ),
    ] {
        let told = screen(&lines, review(evidence), seller("ready"));
        let of_line = &told["lines"]["sll_1"];
        assert_eq!(of_line["labelCode"], "evidence-needs-action");
        assert_eq!(of_line["detailCode"], detail);
        assert_eq!(of_line["unmetEvidenceCodes"], unmet);
        assert_eq!(told["recoveryCode"], "resolve-items");
        assert_eq!(told["recoveryHref"], of_line["recoveryHref"]);
        assert_eq!(told["canContinue"], false);
    }
}

#[test]
fn a_seller_who_cannot_be_paid_is_sent_there_first() {
    for viewer in [
        seller("pending"),
        Viewer::Seller {
            payout: None,
            path: DESK_PATH,
        },
    ] {
        let told = screen(&[], found(json!([]), json!([]), json!([])), viewer);
        assert_eq!(told["recoveryCode"], "set-up-payouts");
        assert_eq!(told["recoveryHref"], told["payoutSetupHref"]);
        assert_eq!(
            told["recoveryHref"],
            "/account/payouts/setup?returnTo=%2Faccount%2Fdesk%2Foffers"
        );
    }
}

#[test]
fn an_offer_without_terms_leaves_the_sum_open() {
    let lines = [line("sll_1", SELECTED, json!("10.00"), 1)];
    let review = json!([{
        "lineId": "sll_1", "status": "unavailable", "terms": null, "evidence": null, "message": "Gone.",
    }]);
    let told = screen(&lines, found(review, json!([]), json!([])), Viewer::Guest);
    let of_line = &told["lines"]["sll_1"];
    assert_eq!(of_line["detailCode"], "offer-terms-need-refresh");
    assert_eq!(of_line["message"], "Gone.");
    assert_eq!(told["selectedOfferGross"], "10.00");
    assert_eq!(told["estimatedSalesFees"], Value::Null);
    assert_eq!(told["expectedSellerPayout"], Value::Null);
}

#[test]
fn a_product_is_sold_to_offers_and_the_rest_is_listed() {
    let mut product = line("sll_1", "product", json!("5.00"), 5);
    product.insert("fallback_mode".into(), LISTED.into());
    let stock = json!([{ "product_id": "prd_1", "item_id": "itm_1" }]);
    let review = |offers: Value, stock: Value| {
        found(
            json!([]),
            json!([{ "lineId": "sll_1", "offers": offers, "message": "None." }]),
            stock,
        )
    };
    let lines = [product];
    let offers = json!([offer(1, proof(true)), offer(2, proof(true))]);
    let told = screen(&lines, review(offers, stock.clone()), seller("ready"));
    let of_line = &told["lines"]["sll_1"];
    assert_eq!(of_line["detailCode"], "smart-match-ready");
    assert_eq!(of_line["parameters"], json!({ "count": 2 }));
    assert_eq!(told["hasMultipleOffers"], true);
    assert_eq!(told["futureListingGross"], "10.00");
    assert_eq!(told["estimatedSalesFees"], "3.00");
    let told = screen(&lines, review(json!([]), stock.clone()), seller("ready"));
    let of_line = &told["lines"]["sll_1"];
    assert_eq!(of_line["detailCode"], "fallback-listing-ready");
    assert_eq!(
        of_line["setupHref"],
        "/account/listings/new?inventoryItemId=itm_1&recommendedPrice=5.00"
    );
    assert_eq!(told["futureListingGross"], "25.00");
    assert_eq!(told["estimatedSalesFees"], Value::Null);
    let told = screen(&lines, review(json!([]), json!([])), seller("ready"));
    let of_line = &told["lines"]["sll_1"];
    assert_eq!(of_line["detailCode"], "choose-sale-action");
    assert_eq!(of_line["message"], "None.");
    assert_eq!(of_line["recoveryHref"], of_line["inventoryHref"]);
    let told = screen(
        &lines,
        review(json!([offer(1, Value::Null)]), stock),
        seller("ready"),
    );
    let detail = &told["lines"]["sll_1"]["detailCode"];
    assert_eq!(detail, "evidence-unavailable");
}

#[test]
fn a_price_nobody_can_tell_holds_its_line_back() {
    let lines = [line("sll_1", SELECTED, json!("10.005"), 1)];
    let review = json!([{
        "lineId": "sll_1", "status": "ready", "terms": terms("1.00", "9.00"), "evidence": proof(true),
    }]);
    let told = screen(&lines, found(review, json!([]), json!([])), Viewer::Guest);
    let of_line = &told["lines"]["sll_1"];
    assert_eq!(of_line["labelCode"], "needs-refresh");
    assert_eq!(told["expectedSellerPayout"], Value::Null);
}

#[test]
fn chosen_options_go_along_in_the_address() {
    let mut product = line("sll_1", "product", Value::Null, 1);
    product.insert("selected_options".into(), json!([{ "a": "b c*~" }]));
    let told = screen(
        &[product],
        found(json!([]), json!([]), json!([])),
        Viewer::Guest,
    );
    assert_eq!(
        told["lines"]["sll_1"]["inventoryHref"],
        "/account/inventory?catalogItemId=cat_1&returnTo=%2Faccount%2Fsell-list&selectedOptions=%5B%7B%22a%22%3A%22b+c*%7E%22%7D%5D"
    );
}
