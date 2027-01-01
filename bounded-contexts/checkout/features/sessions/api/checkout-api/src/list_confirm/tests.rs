use super::*;
use crate::list_confirmation::found;
use chase_sets_event_store::Stored;

const NAMED: &str = r#"{
    "confirmation_id": " slc_1 ",
    "readiness_snapshot_id": "slr_1",
    "readinessSourceRevision": 7,
    "shipFrom": { "addressId": "adr_1" }
}"#;

fn asked() -> Asked {
    Asked::told(serde_json::from_str(NAMED).ok().as_ref()).unwrap()
}

fn evidence() -> Value {
    json!({
        "shipFrom": { "status": "ready", "country": "US", "region": "TX", "postalCode": "78701" },
        "payout": { "status": "ready", "readinessStatus": "ready" },
        "label": { "status": "ready" },
        "risk": { "status": "clear" },
        "provider": { "status": "ready" },
        "freshness": { "status": "current" },
    })
}

#[test]
fn a_confirmation_is_read_under_either_name() {
    let asked = asked();
    let said = (&*asked.id, &*asked.snapshot, &*asked.revision);
    assert_eq!(said, ("slc_1", "slr_1", "7"));
    let nothing = json!({ "lineOutcomes": [], "lineActions": [] });
    assert_eq!(asked.decisions, nothing);
    for body in [None, Some(json!([])), Some(json!("slc_1")), Some(json!({}))] {
        assert!(Asked::told(body.as_ref()).unwrap().id.is_empty());
    }
    assert!(Asked::told(Some(&Value::Null)).is_err());
}

/// The hash is over what was said. What was not is left out of it.
#[test]
fn a_request_has_the_hash_of_all_it_says() {
    let request = json!({
        "sellerAccountId": "acc_1",
        "confirmationId": "slc_1",
        "readinessSnapshotId": "slr_1",
        "readinessSourceRevision": "7",
        "readinessDecisions": { "lineOutcomes": [], "lineActions": [] },
        "shipFrom": { "addressId": "adr_1" },
    });
    assert_eq!(asked().hash("acc_1"), hash(&request));
    assert_ne!(asked().hash("acc_2"), hash(&request));
}

#[test]
fn a_seller_is_told_what_is_not_ready_yet() {
    assert_eq!(unready(&evidence()), None);
    for (path, value, words) in [
        ("/shipFrom/status", "missing", NOT_PROVEN),
        ("/payout/status", "missing", NOT_PROVEN),
        ("/label/status", "missing", NOT_PROVEN),
        ("/risk/status", "hold", NOT_PROVEN),
        ("/provider/status", "missing", NOT_PROVEN),
        ("/freshness/status", "stale", NOT_PROVEN),
        ("/shipFrom/region", "", NOWHERE),
        ("/payout/readinessStatus", "pending", UNPAID),
    ] {
        let mut odd = evidence();
        *odd.pointer_mut(path).unwrap() = value.into();
        assert_eq!(unready(&odd), Some(words), "{path}");
    }
}

fn stored(version: i64, kind: &str, payload: Value) -> Stored {
    Stored {
        id: format!("evt_{version}"),
        version,
        position: version,
        kind: kind.into(),
        payload,
        metadata: json!({}),
        performed_by_user_id: String::new(),
        for_account_id: String::new(),
    }
}

/// What this stores is what both APIs find again, for the request that made it alone.
#[test]
fn what_is_stored_is_found_by_its_request() {
    let handoff = Handoff {
        completed: vec!["sll_1".into()],
        remaining: Vec::new(),
        summary: json!({ "acceptedOfferCount": 1, "publishedListingCount": 0 }),
    };
    let request = asked().hash("acc_1");
    let readiness = json!({ "snapshotId": "slr_1" });
    let said = [&readiness, &evidence()];
    let event = confirmation("acc_1", &asked(), &request, said, &handoff);
    let line = json!({ "sellerAccountId": "acc_1", "lineId": "sll_1", "quantity": 1 });
    let history = [
        stored(1, "checkout.sell-list.line-added", line),
        stored(2, CONFIRMED, event.clone()),
    ];
    let find = |request| found(&history, "acc_1", "slc_1", request);
    assert_eq!(find(Some(&request)), Found::Confirmed(&history[1]));
    assert_eq!(find(None), Found::Confirmed(&history[1]));
    assert_eq!(find(Some("another")), Found::Changed);
    assert_eq!(found(&history, "acc_1", "slc_2", None), Found::Nothing);
    let mut odd = event;
    odd["handoffSummary"]["acceptedOfferCount"] = 2.into();
    let history = [history[0].clone(), stored(2, CONFIRMED, odd)];
    let found = found(&history, "acc_1", "slc_1", Some(&request));
    assert_eq!(found, Found::Incomplete);
}

#[test]
fn a_seller_whose_sale_stopped_is_told_to_review_it_again_only_where_that_helps() {
    let told = |is_stale| {
        let interrupted = Interrupted {
            message: "No.".into(),
            is_stale,
            sold_nothing: false,
            lines: vec![json!({ "lineId": "sll_1" })],
        };
        stopped(interrupted).body
    };
    let error = json!({
        "code": "checkout_handoff_interrupted",
        "message": "No.",
        "lines": [{ "lineId": "sll_1" }],
    });
    assert_eq!(told(false), json!({ "error": error }));
    let recovery = json!({ "kind": "readiness-stale", "detail": "No." });
    assert_eq!(told(true)["error"]["recovery"], recovery);
}
