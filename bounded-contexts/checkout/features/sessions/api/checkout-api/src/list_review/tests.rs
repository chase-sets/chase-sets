use super::*;

fn row(value: Value) -> Row {
    value.as_object().unwrap().clone()
}

fn offer(status: &str, version: i64) -> Row {
    row(json!({
        "catalog_catalog_item_id": "cat_1", "product_id": "prd_1", "price_amount": "10.00",
        "price_currency_code": "USD", "last_stream_version": version, "status": status,
    }))
}

fn line(version: Value) -> Row {
    row(json!({
        "catalog_catalog_item_id": "cat_1", "product_id": "prd_1", "offer_price_amount": "10.00",
        "offer_price_currency_code": "USD", "offer_stream_version": version,
    }))
}

#[test]
fn a_line_is_for_the_offer_as_it_was() {
    assert!(is_of(&offer("submitted", 2), &line(json!(2))));
    assert!(!is_of(&offer("submitted", 3), &line(json!(2))));
    assert!(!is_of(&offer("submitted", 3), &line(Value::Null)));
    for (column, value, is_same) in [
        ("product_id", "", true),
        ("product_id", "prd_2", false),
        ("offer_price_amount", "10.0", false),
        ("offer_price_currency_code", "EUR", false),
        ("catalog_catalog_item_id", "cat_2", false),
    ] {
        let mut line = line(json!(2));
        line.insert(column.into(), value.into());
        assert_eq!(is_of(&offer("submitted", 2), &line), is_same, "{column}");
    }
}

#[test]
fn a_seller_hears_why_an_offer_cannot_be_taken() {
    let submitted = offer("submitted", 1);
    let enough = row(json!({ "can_fulfill": true }));
    let few = row(json!({ "can_fulfill": false }));
    let why = |why: &str| Some(why.to_owned());
    for (offer, reason, found, is_other, told) in [
        (None, why(GONE), None, false, GONE),
        (Some("accepted"), why(CHANGED), None, false, ACCEPTED),
        (
            Some("withdrawn"),
            None,
            None,
            false,
            "Offer is no longer submitted (withdrawn).",
        ),
        (
            Some("submitted"),
            why(CHANGED),
            Some(&enough),
            true,
            CHANGED,
        ),
        (Some("submitted"), None, Some(&enough), true, UNPRICED),
        (Some("submitted"), why(""), None, false, UNPRICED),
        (Some("submitted"), why(NO_OFFER), Some(&few), false, TOO_FEW),
        (
            Some("submitted"),
            why(NO_OFFER),
            Some(&enough),
            false,
            NOT_NOW,
        ),
        (
            Some("submitted"),
            why(NO_OFFER),
            Some(&enough),
            true,
            OTHER_LISTING,
        ),
        (Some("submitted"), why(NO_OFFER), None, false, NO_LISTING),
    ] {
        let offer = offer.map(|status| super::tests::offer(status, 1));
        let said = refused(offer.as_ref(), reason, found, is_other);
        assert_eq!(said, Ok(told.to_owned()));
    }
    assert!(is_of(&submitted, &line(json!(1))));
}

#[test]
fn terms_are_held_against_the_standard_ones() {
    let terms = |net: &str, fee: &str, bps: i64, account: &str| {
        json!({
            "seller_net_unit_amount": net, "marketplace_sales_fee_unit_amount": fee,
            "shipping_allowance_percentage_bps": bps, "account_type": account,
        })
    };
    let standard = terms("9.00", "1.00", 100, "personal");
    let same = compared(&terms("9.0", "1", 100, "personal"), Some(&standard));
    assert_eq!(same["status"], "same");
    assert_eq!(same["changedFields"], json!([]));
    let other = compared(&terms("9.10", "0.90", 0, "business"), Some(&standard));
    assert_eq!(other["status"], "changed");
    assert_eq!(
        other["changedFields"],
        json!([
            "seller-net",
            "marketplace-fee",
            "shipping-allowance",
            "terms-source"
        ])
    );
    let none = compared(&standard, None);
    assert_eq!(none["status"], "standard-preview-unavailable");
}

#[test]
fn offers_are_tried_from_the_nearest_price_and_told_from_the_best_buyer() {
    let offer = |id: &str, bps: i64, price: &str, quantity: i64, reviews: i64, created: &str| {
        row(json!({
            "offer_id": id, "offer_to_listing_price_bps": bps, "price_amount": price,
            "quantity_requested": quantity, "buyer_review_count": reviews, "created_at": created,
        }))
    };
    let early = "2026-01-01 00:00:00+00";
    let late = "2026-01-02 00:00:00+00";
    let offers = [
        offer("off_e", 9_000, "9.00", 1, 0, early),
        offer("off_d", 9_000, "9.00", 1, 0, early),
        offer("off_c", 9_000, "9.00", 2, 0, early),
        offer("off_b", 9_000, "10.00", 1, 0, late),
        offer("off_a", 9_500, "1.00", 1, 3, "infinity"),
    ];
    let candidates = || -> Vec<Candidate<'_>> {
        let candidates = offers.iter().map(Candidate::of);
        candidates.collect::<Result<_, Failed>>().unwrap()
    };
    let ids = |candidates: Vec<Candidate<'_>>| -> Vec<String> {
        candidates.iter().map(|one| one.id.to_owned()).collect()
    };
    let mut nearest = candidates();
    nearest.sort_by(Candidate::by_price);
    assert_eq!(ids(nearest), ["off_a", "off_b", "off_c", "off_d", "off_e"]);
    let mut best = candidates();
    best.sort_by(Candidate::by_buyer);
    assert_eq!(ids(best), ["off_a", "off_b", "off_c", "off_d", "off_e"]);
}

#[test]
fn a_listing_without_requirements_proves_nothing() {
    for stored in [
        json!(null),
        json!("no"),
        json!({}),
        json!({ "requirements": 1 }),
    ] {
        let row = row(json!({ "evidence_requirements": stored }));
        assert_eq!(proved(&row), Ok(Value::Null));
    }
}

#[test]
fn a_listing_without_photos_shows_what_it_lacks() {
    let row = row(json!({
        "listing_id": "lst_1", "status": "seller-unavailable", "evidence": null,
        "updated_at": "2026-01-01T00:00:00.000Z",
        "evidence_requirements": {
            "policyHash": "h", "policyVersion": null,
            "requirements": { "minimumPhotoCount": 1, "requiredSlots": [] },
        },
    }));
    let told = proved(&row).unwrap();
    let names: Vec<&str> = told
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        names,
        [
            "listingId",
            "listingStatus",
            "evidence",
            "policyHash",
            "policyVersion",
            "requirements",
            "coverage",
            "updatedAt",
        ]
    );
    assert_eq!(told["listingStatus"], "active");
    assert_eq!(told["evidence"], json!([]));
    assert_eq!(told["policyVersion"], Value::Null);
    assert_eq!(told["coverage"]["complete"], false);
}

#[test]
fn an_address_is_told_whole() {
    let told = addressed(&json!({ "name": "Ann", "line1": 7, "company": null, "extra": 1 }));
    assert_eq!(
        told.unwrap().to_string(),
        r#"{"name":"Ann","company":null,"line1":"7","line2":null,"city":"","state":"","postalCode":"","country":"US","phone":null,"email":null}"#
    );
    assert_eq!(addressed(&Value::Null).unwrap()["country"], "US");
}
