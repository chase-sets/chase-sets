use super::*;

fn line(value: Value) -> Line {
    Line {
        row: value.as_object().expect("a row").clone(),
        evidence: Value::Null,
    }
}

fn offered(id: &str, offer: &str) -> Line {
    line(json!({
        "line_id": id,
        "line_type": "selected-offer",
        "offer_id": offer,
        "listing_id": "lst_1",
        "item_title": "Card",
        "product_id": "cat_1::",
        "quantity": 2,
    }))
}

fn product(quantity: i64) -> Line {
    line(json!({
        "line_id": "sll_2",
        "line_type": "product",
        "offer_id": null,
        "listing_id": null,
        "item_title": "Box",
        "product_id": "cat_2::",
        "quantity": quantity,
    }))
}

/// What Checkout knows of `off_<quantity>_<price>`, and nothing of any other Offer.
struct Known;

impl Offers for Known {
    async fn found(&self, id: &str) -> Result<Option<Row>, Failed> {
        let mut parts = id.split('_').skip(1);
        let quantity: Option<i64> = parts.next().and_then(|part| part.parse().ok());
        let row = quantity.zip(parts.next()).map(|(quantity, price)| {
            json!({
                "product_id": if price == "0" { "cat_9::" } else { "cat_2::" },
                "quantity_requested": quantity,
                "price_amount": format!("{price}.00"),
                "listing_id": "lst_2",
                "created_at": "2026-06-09T00:00:00.000Z",
            })
        });
        Ok(row.and_then(|row| row.as_object().cloned()))
    }
}

async fn planned(lines: &[Line], selections: Value) -> Value {
    let selections = Selections::told(&selections).expect("selections");
    let mut told = plan(lines, &selections, &Known).await.expect("a plan");
    told["lines"].take()
}

#[test]
fn selections_of_another_shape_are_refused() {
    let nothing = Selections::told(&json!({})).expect("selections");
    assert_eq!(nothing, Selections::default());
    let trimmed = json!({ "bulkOfferIds": [" off_1 ", " "], "lines": [{ "lineId": " sll_1 " }] });
    let told = Selections::told(&trimmed).expect("selections");
    assert_eq!(told.bulk, ["off_1"]);
    assert_eq!(told.lines[0].line, "sll_1");
    for wrong in [
        json!(null),
        json!([]),
        json!({ "bulkOfferIds": null }),
        json!({ "bulkOfferIds": [1] }),
        json!({ "lines": {} }),
        json!({ "lines": [null] }),
        json!({ "lines": [{ "lineId": 1 }] }),
        json!({ "lines": [{ "productOffers": ["off_1"] }] }),
        json!({ "lines": [{ "fallbackListing": "inv_1" }] }),
        json!({ "lines": [{ "fallbackListing": { "quantityCap": 1 } }] }),
    ] {
        let stop = Selections::told(&wrong).expect_err("no selections");
        let is_told = matches!(&stop, Stop::Refused { code, message }
            if *code == INVALID && message == MISSHAPEN);
        assert!(is_told, "{wrong}");
    }
}

#[tokio::test]
async fn a_chosen_offer_is_planned_with_the_terms_it_was_reviewed_with() {
    let lines = [offered("sll_1", "off_1"), offered("sll_3", "")];
    let reviewed = json!([{ "lineId": "sll_1", "selectedOfferFeeQuoteFingerprint": "one" }]);
    let told = planned(&lines, json!({ "lines": reviewed })).await;
    let chosen = json!({ "offerId": "off_1", "listingId": "lst_1", "feeQuoteFingerprint": "one" });
    assert_eq!(told[0]["selectedOffer"], chosen);
    assert_eq!(told[0]["skippedReasons"], json!([]));
    let missing = json!(["Card: selected offer is missing."]);
    assert_eq!(told[1]["skippedReasons"], missing);

    let told = planned(&lines[..1], json!({})).await;
    let stale = json!(["Card: offer terms need refresh."]);
    assert_eq!(told[0]["skippedReasons"], stale);

    // What is accepted at once leaves the other lines in the list and says nothing of them.
    let bulk = json!({ "bulkOfferIds": ["off_7"], "lines": reviewed });
    let told = planned(&lines[..1], bulk).await;
    assert_eq!(told[0]["selectedOffer"], Value::Null);
    assert_eq!(told[0]["skippedReasons"], json!([]));
    let kept = decisions(&json!({ "lines": told })).expect("decisions");
    let outcome = json!([{ "lineId": "sll_1", "outcome": "keep-in-list" }]);
    assert_eq!(kept["lineOutcomes"], outcome);
}

#[tokio::test]
async fn a_product_takes_offers_while_units_are_left() {
    let offer = |id: &str, hash: &str| json!({ "offerId": id, "feeQuoteFingerprint": hash });
    let offers = json!([
        offer("off_2_5", "a"),
        offer("off_2_5", "b"),
        offer("off_9_5", "c"),
        offer("off_1_0", "d"),
        offer("off_1_4", ""),
        offer("other", "e"),
    ]);
    let listing = json!({
        "inventoryItemId": "inv_1",
        "priceAmount": "7.00",
        "priceCurrencyCode": "USD",
        "quantityCap": "9",
    });
    let asked = json!({ "lineId": "sll_2", "productOffers": offers, "fallbackListing": listing });
    let told = planned(&[product(5)], json!({ "lines": [asked] })).await;
    let targets = json!([{
        "offerId": "off_2_5",
        "listingId": "lst_2",
        "feeQuoteFingerprint": "a",
        "quantity": 2,
    }]);
    assert_eq!(told[0]["productOfferTargets"], targets);
    assert_eq!(told[0]["fallbackListing"]["quantityCap"], 3);
    let reasons = json!([
        "Box: matching offer off_9_5 exceeds remaining quantity.",
        "Box: matching offer off_1_0 no longer matches this product.",
        "Box: matching offer terms need refresh.",
        "Box: Offer match not found.",
    ]);
    assert_eq!(told[0]["skippedReasons"], reasons);
}

#[tokio::test]
async fn a_listing_needs_all_it_is_made_of() {
    let of = async |most: &str, price: &str| {
        let listing = json!({
            "inventoryItemId": "inv_1",
            "priceAmount": price,
            "priceCurrencyCode": "USD",
            "quantityCap": most,
        });
        let asked = json!([{ "lineId": "sll_2", "fallbackListing": listing }]);
        planned(&[product(5)], json!({ "lines": asked })).await[0].take()
    };
    for (most, listed) in [("", 5), ("2", 2), ("2.0", 2), ("1e9", 5), ("5.5", 5)] {
        let told = of(most, "7.00").await;
        assert_eq!(told["fallbackListing"]["quantityCap"], listed, "{most}");
        assert_eq!(told["skippedReasons"], json!([]));
    }
    let missing = json!(["Box: listing needs inventory, price, currency, and quantity."]);
    for (most, price) in [("0", "7.00"), ("1.5", "7.00"), ("some", "7.00"), ("2", "")] {
        let told = of(most, price).await;
        assert_eq!(told["fallbackListing"], Value::Null, "{most}");
        assert_eq!(told["skippedReasons"], missing);
    }
    let told = planned(&[product(5)], json!({})).await;
    let uncovered = json!(["Box: matching offers do not cover the requested quantity."]);
    assert_eq!(told[0]["skippedReasons"], uncovered);
}

#[test]
fn one_sale_takes_the_best_paying_offers_and_the_oldest_among_equals() {
    let target = |id: usize, cents: i64, created: i64| Target {
        id: format!("off_{id:03}"),
        cents,
        created,
        told: Value::Null,
    };
    let ids = |targets: Vec<Target>| -> Vec<String> {
        targets.into_iter().map(|target| target.id).collect()
    };
    // As many as fit stay in the order they were chosen in.
    let few: Vec<Target> = (0..MOST).map(|id| target(id, id as i64, 0)).collect();
    assert_eq!(ids(for_one_sale(few))[0], "off_000");

    let mut many: Vec<Target> = (0..MOST).map(|id| target(id, 500, 10)).collect();
    many.push(target(900, 500, 9));
    many.push(target(901, 501, 99));
    let kept = ids(for_one_sale(many));
    assert_eq!(kept.len(), MOST);
    assert_eq!(kept[..3], ["off_901", "off_900", "off_000"]);
}

#[test]
fn a_plan_decides_what_becomes_of_each_line() {
    let line = |id: &str, kind: &str, selected: Value, targets: Value, listing: Value| {
        json!({
            "lineId": id,
            "lineType": kind,
            "selectedOffer": selected,
            "productOfferTargets": targets,
            "fallbackListing": listing,
            "skippedReasons": [],
        })
    };
    let nothing = Value::Null;
    let mut skipped = line("e", "product", json!(null), json!([{}]), nothing.clone());
    skipped["skippedReasons"] = json!(["Box: Offer match not found."]);
    let told = decisions(&json!({ "lines": [
        line("a", SELECTED, json!({}), json!([]), nothing.clone()),
        line("b", "product", json!(null), json!([{}]), json!({})),
        line("c", "product", json!(null), json!([]), json!({})),
        line("d", "product", json!(null), json!([]), nothing),
        skipped,
    ] }));
    let expected = json!({
        "lineActions": [
            { "lineId": "a", "action": SELECTED },
            { "lineId": "b", "action": MATCHED },
            { "lineId": "c", "action": LISTED },
        ],
        "lineOutcomes": [
            { "lineId": "d", "outcome": "keep-in-list" },
            { "lineId": "e", "outcome": "keep-in-list" },
        ],
    });
    assert_eq!(told.expect("decisions"), expected);
}
