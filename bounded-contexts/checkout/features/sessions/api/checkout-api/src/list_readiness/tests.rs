use super::*;

const AT: &str = "2026-06-09T00:00:00.000Z";

fn offer() -> Line {
    let row = json!({
        "line_id": "sll_b",
        "line_type": "selected-offer",
        "offer_id": "off_1",
        "listing_id": "lst_1",
        "offer_price_amount": "120.00",
        "product_id": "cat_1::",
        "item_title": "Card",
        "quantity": 1,
        "fallback_mode": "none",
        "minimum_listing_price_amount": null,
        "updated_at": AT,
    });
    let evidence = json!({
        "listingId": "lst_1",
        "ready": true,
        "policyHash": "ph",
        "policyVersion": 1,
        "unmetCodes": [],
        "updatedAt": AT,
    });
    line(row, evidence)
}

fn product() -> Line {
    let row = json!({
        "line_id": "sll_a",
        "line_type": "product",
        "offer_id": null,
        "listing_id": null,
        "offer_price_amount": null,
        "product_id": "cat_2::",
        "item_title": "Card",
        "quantity": 2,
        "fallback_mode": "none",
        "minimum_listing_price_amount": null,
        "updated_at": AT,
    });
    line(row, Value::Null)
}

fn line(row: Value, evidence: Value) -> Line {
    let row = row.as_object().expect("a row").clone();
    Line { row, evidence }
}

fn ready() -> Value {
    json!({
        "shipFrom": {
            "status": "ready",
            "addressId": "adr_1",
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
        "label": { "status": "ready", "preference": "prepaid-label" },
        "risk": { "status": "clear" },
        "provider": { "status": "ready" },
        "freshness": { "status": "current" },
        "authorityRevision": "{}",
    })
}

fn judged(lines: &[Line], body: Value, evidence: Option<&Value>) -> Value {
    snapshot(lines, &decisions(Some(&body)), evidence)
        .expect("a snapshot")
        .told
}

/// The hashes are what `createSellListReadinessSnapshot` gives for the same lines.
#[test]
fn a_list_has_the_hashes_the_typescript_gives_it() {
    let lines = [offer(), product()];
    let matched = json!({ "lineActions": [{ "lineId": "sll_a", "action": "smart-match" }] });
    let ready = ready();

    let told = judged(&lines, matched, Some(&ready));
    assert_eq!(told["sourceRevision"], "slr_oucsqo");
    assert_eq!(told["snapshotId"], "slr_1r85exv");
    assert_eq!(told["sellerReadiness"]["evidenceRevision"], "slr_2u56x7");
    assert_eq!(told["status"], READY);
    assert_eq!(told["lineCount"], 3);
    assert_eq!(told["includedLineIds"], json!(["sll_a", "sll_b"]));
    let facts = json!(["Ready for seller checkout."]);
    assert_eq!(told["customerSafeFacts"], facts);

    let told = judged(&lines, json!({}), None);
    assert_eq!(told["sourceRevision"], "slr_oucsqo");
    assert_eq!(told["snapshotId"], "slr_dyqw02");
    assert_eq!(told["status"], "needs-resolution");
    assert_eq!(told["unresolvedLineIds"], json!(["sll_a"]));
    assert_eq!(told["sellerReadiness"]["evidenceRevision"], Value::Null);
    assert_eq!(told["sellerReadiness"]["listingEvidence"], READY);

    let told = judged(&[], json!({}), Some(&ready));
    assert_eq!(told["sourceRevision"], "slr_w7k42t");
    assert_eq!(told["snapshotId"], "slr_pcyzml");
    assert_eq!(told["status"], BLOCKED);
    assert_eq!(told["sellerReadiness"]["status"], READY);
}

#[test]
fn a_line_says_what_it_lacks() {
    let reason = |line: Line, body: Value| {
        let told = judged(&[line], body, None);
        told["lineOutcomes"][0]["reason"].clone()
    };
    let with = |mut line: Line, name: &str, value: Value| {
        line.row.insert(name.into(), value);
        line
    };
    assert_eq!(reason(offer(), json!({})), READY);
    for name in ["offer_id", "listing_id", "offer_price_amount"] {
        let line = with(offer(), name, Value::Null);
        assert_eq!(reason(line, json!({})), "missing-selected-offer", "{name}");
    }
    let unproved = Line {
        evidence: Value::Null,
        ..offer()
    };
    assert_eq!(reason(unproved, json!({})), "missing-listing-evidence");

    let listed = with(product(), "fallback_mode", "create-listing".into());
    assert_eq!(reason(product(), json!({})), "missing-sale-action");
    assert_eq!(reason(listed.clone(), json!({})), "missing-listing-price");
    let priced = with(listed, "minimum_listing_price_amount", "3.00".into());
    assert_eq!(reason(priced, json!({})), READY);
}

#[test]
fn what_is_kept_in_the_list_does_not_stand_in_the_way() {
    let unproved = Line {
        evidence: Value::Null,
        ..offer()
    };
    let lines = [unproved, product()];
    let matched = json!([{ "lineId": "sll_a", "action": "smart-match" }]);
    let told = judged(&lines, json!({ "lineActions": matched }), Some(&ready()));
    assert_eq!(told["status"], "needs-resolution");
    let photos = &told["sellerReadiness"]["outcomes"][3];
    assert_eq!(photos["reason"], "listing-evidence-unavailable");

    let kept = json!({
        "lineActions": matched,
        "lineOutcomes": [{ "lineId": "sll_b", "outcome": "keep-in-list" }],
    });
    let told = judged(&lines, kept, Some(&ready()));
    assert_eq!(told["status"], READY);
    assert_eq!(told["includedLineIds"], json!(["sll_a"]));
    assert_eq!(told["sellerReadiness"]["status"], READY);
}

#[test]
fn each_part_of_a_seller_can_stand_in_the_way() {
    for (of, name, value, reason) in [
        ("shipFrom", "region", json!(""), "ship-from-not-ready"),
        ("payout", "method", json!("other"), "payout-not-ready"),
        ("label", "preference", json!("none"), "label-not-ready"),
        ("risk", "status", json!("hold"), "risk-not-clear"),
        ("provider", "status", json!("blocked"), "provider-not-ready"),
        (
            "freshness",
            "status",
            json!("stale"),
            "seller-evidence-stale",
        ),
    ] {
        let mut evidence = ready();
        evidence[of][name] = value;
        let told = judged(&[offer()], json!({}), Some(&evidence));
        assert_eq!(told["sellerReadiness"]["status"], BLOCKED, "{of}");
        let outcomes = told["sellerReadiness"]["outcomes"].as_array();
        let reasons = outcomes.into_iter().flatten().map(|told| &told["reason"]);
        let reasons: Vec<&Value> = reasons.filter(|reason| **reason != READY).collect();
        assert_eq!(reasons, [reason], "{of}");
    }
}

#[test]
fn what_is_no_decision_is_left_aside_and_the_last_word_counts() {
    let told = decisions(Some(&json!({
        "line_outcomes": [
            { "line_id": " sll_1 ", "outcome": "removed" },
            { "lineId": "sll_1", "outcome": "checkout" },
            "removed",
        ],
        "lineActions": [
            { "lineId": "sll_a", "action": "smart-match" },
            { "lineId": "sll_a", "action": "fallback-listing" },
            { "lineId": "", "action": "smart-match" },
            { "lineId": "sll_a", "action": "sell" },
        ],
    })));
    assert_eq!(told["lineOutcomes"].as_array().map(Vec::len), Some(1));
    assert_eq!(told["lineActions"].as_array().map(Vec::len), Some(2));
    let judged = snapshot(&[product()], &told, None).expect("a snapshot");
    assert_eq!(judged.action("sll_a"), Some(LISTED));
    assert!(judged.is_resolved());

    let nothing = json!({ "lineOutcomes": [], "lineActions": [] });
    for body in [None, Some(json!([])), Some(json!({ "lineActions": {} }))] {
        assert_eq!(decisions(body.as_ref()), nothing);
    }
}
