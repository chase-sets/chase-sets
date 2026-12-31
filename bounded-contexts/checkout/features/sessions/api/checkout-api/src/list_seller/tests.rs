use super::*;
use crate::list_readiness;

const AT: &str = "2026-06-09T00:00:00.000Z";

fn origin() -> Value {
    json!({
        "name": "Card Shop",
        "line1": "1 Example Street",
        "line2": null,
        "city": "Wichita",
        "state": "KS",
        "postalCode": "67202",
        "country": "US",
    })
}

fn row(value: Value) -> Row {
    value.as_object().expect("a row").clone()
}

/// One line of each kind that sells: an Offer that was chosen, a product that is matched and one that is
/// listed.
fn lines() -> Vec<Line> {
    let proof = json!({ "listingId": "lst_1", "ready": true, "updatedAt": AT });
    let line = |row: Value, evidence: Value| Line {
        row: self::row(row),
        evidence,
    };
    vec![
        line(
            json!({
                "line_id": "sll_1",
                "line_type": SELECTED,
                "offer_id": "off_1",
                "listing_id": "lst_1",
                "offer_price_amount": "10.00",
                "offer_price_currency_code": "USD",
                "quantity": 2,
                "updated_at": AT,
            }),
            proof,
        ),
        line(
            json!({
                "line_id": "sll_2",
                "line_type": "product",
                "fallback_mode": "none",
                "quantity": 3,
                "updated_at": AT,
            }),
            Value::Null,
        ),
        line(
            json!({
                "line_id": "sll_3",
                "line_type": "product",
                "product_id": "cat_3::",
                "fallback_mode": "create-listing",
                "minimum_listing_price_amount": "4.00",
                "quantity": 1,
                "updated_at": AT,
            }),
            Value::Null,
        ),
    ]
}

fn review() -> Reviewed {
    let net = |net: &str| json!({ "seller_net_unit_amount": net });
    let proof = json!({
        "listingId": "lst_2",
        "coverage": { "complete": true },
        "policyHash": "ph",
        "policyVersion": 1,
        "updatedAt": AT,
    });
    let matched = json!({
        "offer": {
            "offer_id": "off_2",
            "listing_id": "lst_2",
            "quantity_requested": 2,
            "price_currency_code": "USD",
        },
        "terms": net("5.05"),
        "evidence": proof,
    });
    Reviewed {
        offers: vec![json!({ "lineId": "sll_1", "status": "ready", "terms": net("9.10") })],
        products: vec![json!({ "lineId": "sll_2", "status": "ready", "offers": [matched] })],
        stock: vec![row(
            json!({ "item_id": "inv_1", "product_id": "cat_3::", "available_quantity": 1 }),
        )],
    }
}

fn judged(lines: &[Line]) -> Snapshot {
    let decided = json!({ "lineActions": [{ "lineId": "sll_2", "action": MATCHED }] });
    let decided = list_readiness::decisions(Some(&decided));
    list_readiness::snapshot(lines, &decided, None).expect("a snapshot")
}

fn reads() -> Reads {
    Reads {
        owner: owner("acc_1"),
        risk: json!({ "status": "clear", "policyRevision": "seller-checkout-risk-v1" }),
        origin: json!({ "status": "accepted" }),
        fulfillment: json!({
            "label": { "status": "ready" },
            "provider": { "status": "ready" },
        }),
        is_bound: true,
        selected: Some(origin()),
        address: None,
        preference: Some("seller-label-later"),
    }
}

fn paid() -> Value {
    json!({ "account_id": "acc_1", "status": "ready", "updated_at": AT })
}

#[test]
fn a_seller_says_where_from_and_how_or_nothing() {
    let told = |body: Value| Choices::told(Some(&body));
    let saved = told(json!({
        "shipFrom": { "addressId": "adr_1" },
        "label": { "preference": "prepaid-label" },
    }));
    assert_eq!(saved.from, Some(From::Saved("adr_1".into())));
    assert_eq!(saved.label, Some("prepaid-label"));
    let mut request = Row::new();
    saved.told_in(&mut request);
    let expected = json!({
        "shipFrom": { "addressId": "adr_1" },
        "label": { "preference": "prepaid-label" },
    });
    assert_eq!(Value::Object(request), expected);

    let mut without = origin();
    without.as_object_mut().expect("an address").remove("line2");
    let said = told(json!({ "shipFrom": without }));
    assert_eq!(said.from, Some(From::Said(origin())));

    let with = |name: &str, value: Value| {
        let mut origin = origin();
        origin[name] = value;
        json!({ "shipFrom": origin })
    };
    for wrong in [
        json!({ "shipFrom": { "addressId": " " } }),
        json!({ "shipFrom": { "addressId": "adr_1", "name": "Card Shop" } }),
        with("city", json!("")),
        with("city", json!("x".repeat(201))),
        with("line2", json!(2)),
        with("phone", json!("none")),
        json!({ "label": { "preference": "other" } }),
        json!({ "label": { "preference": "prepaid-label", "carrier": "any" } }),
        json!([]),
    ] {
        assert_eq!(told(wrong), Choices::default());
    }
    assert_eq!(Choices::told(None), Choices::default());
}

#[test]
fn a_seller_is_an_account_or_the_name_of_a_guests_list() {
    let account = json!({ "kind": "account", "accountId": "acc_1" });
    assert_eq!(owner("acc_1"), account);
    assert_eq!(owner("acc_anonymous_sell_list"), Value::Null);
    assert_eq!(owner("usr_1"), Value::Null);
    let long = format!("acc_{}", "x".repeat(157));
    assert_eq!(owner(&long), Value::Null);
}

#[test]
fn a_price_has_two_digits_after_the_point() {
    assert_eq!(cents(&json!("12.05")), Some(1205));
    assert_eq!(cents(&json!("90071992547409.91")), Some(SAFE));
    for wrong in [
        "12",
        "12.5",
        "12.050",
        ".50",
        "-1.00",
        "1e2.00",
        "90071992547409.92",
    ] {
        assert_eq!(cents(&json!(wrong)), None, "{wrong}");
    }
    assert_eq!(cents(&json!(12.05)), None);
}

#[test]
fn an_estimate_adds_up_what_is_sold_now() {
    let lines = lines();
    let told = estimate(&lines, Some(&review()), &judged(&lines));
    let complete = json!({ "status": "complete", "amount": "28.30", "currencyCode": "USD" });
    assert_eq!(told, complete);

    let listed = &lines[2..];
    let told = estimate(listed, Some(&review()), &judged(listed));
    let nothing = json!({ "status": "complete", "amount": "0.00", "currencyCode": null });
    assert_eq!(told, nothing);
}

#[test]
fn an_estimate_that_lacks_anything_is_none() {
    let lines = lines();
    let snapshot = judged(&lines);
    let mut reviews: Vec<Option<Reviewed>> = vec![None];
    let mut change = |change: fn(&mut Reviewed)| {
        let mut review = review();
        change(&mut review);
        reviews.push(Some(review));
    };
    change(|review| review.offers[0]["status"] = "unavailable".into());
    change(|review| review.offers[0]["terms"]["seller_net_unit_amount"] = "9.1".into());
    change(|review| review.products[0]["offers"] = json!([]));
    change(|review| review.products[0]["offers"][0]["offer"]["quantity_requested"] = 4.into());
    change(|review| review.products[0]["offers"][0]["offer"]["price_currency_code"] = "EUR".into());
    change(|review| review.stock.clear());
    for (at, review) in reviews.iter().enumerate() {
        let told = estimate(&lines, review.as_ref(), &snapshot);
        assert_eq!(told["status"], "unavailable", "{at}");
        assert_eq!(told["amount"], Value::Null, "{at}");
    }
    // A line that nobody decided on.
    let open = list_readiness::snapshot(&lines, &json!({}), None).expect("a snapshot");
    assert_eq!(
        estimate(&lines, Some(&review()), &open)["status"],
        "unavailable"
    );
}

#[test]
fn a_seller_of_whom_all_is_known_is_ready() {
    let (lines, review) = (lines(), review());
    let snapshot = judged(&lines);
    let sum = estimate(&lines, Some(&review), &snapshot);
    let evidence = |reads: &Reads, payout: Option<&Value>, review: &Reviewed| {
        evidence(reads, payout, &sum, &lines, Some(review), &snapshot).expect("evidence")
    };
    let told = evidence(&reads(), Some(&paid()), &review);
    let expected = json!({
        "shipFrom": {
            "status": "ready",
            "addressId": null,
            "country": "US",
            "region": "KS",
            "postalCode": "67202",
        },
        "payout": {
            "status": "ready",
            "method": "saved-payout",
            "readinessStatus": "ready",
            "lastCheckedAt": AT,
        },
        "label": { "status": "ready", "preference": "seller-label-later" },
        "risk": { "status": "clear" },
        "provider": { "status": "ready" },
        "freshness": { "status": "current" },
        "authorityRevision": told["authorityRevision"],
    });
    assert_eq!(told, expected);
    let authority = told["authorityRevision"].as_str().expect("a text");
    let start = "{\"owner\":{\"kind\":\"account\",\"accountId\":\"acc_1\"},\"origin\":";
    assert!(authority.starts_with(start), "{authority}");
    let proof = "{\\\"lineId\\\":\\\"sll_2\\\",\\\"offerId\\\":\\\"off_2\\\",";
    assert!(authority.contains(proof), "{authority}");

    // An estimate that was stored comes back with its names in another order.
    let stored = json!({ "currencyCode": "USD", "status": "complete", "amount": "28.30" });
    let again = super::evidence(
        &reads(),
        Some(&paid()),
        &stored,
        &lines,
        Some(&review),
        &snapshot,
    );
    assert_eq!(again.expect("evidence"), told);

    // Another account's payout, and one that was never looked at.
    let mut foreign = paid();
    foreign["account_id"] = "acc_2".into();
    let mut unseen = paid();
    unseen["updated_at"] = Value::Null;
    for payout in [None, Some(&foreign), Some(&unseen)] {
        let told = evidence(&reads(), payout, &review);
        assert_eq!(told["payout"]["status"], "blocked");
    }
    let told = evidence(&reads(), None, &review);
    assert_eq!(told["payout"]["readinessStatus"], "not-started");
    assert_eq!(told["payout"]["lastCheckedAt"], Value::Null);

    // Photos of another listing than the one that is sold from.
    let mut moved = self::review();
    moved.products[0]["offers"][0]["evidence"]["listingId"] = "lst_9".into();
    let told = evidence(&reads(), Some(&paid()), &moved);
    assert_eq!(told["freshness"]["status"], "stale");
}

#[test]
fn nothing_is_ready_of_a_seller_nobody_could_ask_about() {
    let lines = lines();
    let snapshot = judged(&lines);
    let sum = estimate(&lines, None, &snapshot);
    let told = evidence(&Reads::default(), None, &sum, &lines, None, &snapshot);
    let told = told.expect("evidence");
    for of in ["shipFrom", "payout", "label", "provider"] {
        assert_eq!(told[of]["status"], "blocked", "{of}");
    }
    assert_eq!(told["shipFrom"]["country"], "");
    assert_eq!(told["label"]["preference"], "prepaid-label");
    assert_eq!(told["risk"]["status"], "not-clear");
    assert_eq!(told["freshness"]["status"], "stale");
    // A line that is matched to nothing leaves its place.
    let authority = told["authorityRevision"].as_str().expect("a text");
    assert!(authority.ends_with("\"matchedEvidenceRevisions\":[\"null\"]}"));
}
