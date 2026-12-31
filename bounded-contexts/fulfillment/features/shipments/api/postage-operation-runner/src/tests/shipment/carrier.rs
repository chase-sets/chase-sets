use super::*;
use crate::shipment::carrier::*;

fn told<'a>(status: &'a str, detail: Option<&'a str>, at: &'a Value) -> News<'a> {
    News {
        status: Some(status),
        detail,
        message: None,
        reference: "rf_1",
        at,
    }
}
fn at() -> Value {
    json!(AT)
}
fn step(history: Vec<Fact>, kind: &str) -> Vec<Fact> {
    with(history, &format!("fulfillment.shipment.{kind}"), json!({}))
}
fn dispatched() -> Value {
    json!({
        "shipmentId": "shp_1", "orderId": "ord_1", "buyerAccountId": "acc_2",
        "sellerAccountId": "acc_1", "trackingIdentifier": "track pl_1", "dispatchedAt": AT,
    })
}
fn delivered() -> Value {
    json!({
        "shipmentId": "shp_1", "orderId": "ord_1", "buyerAccountId": "acc_2",
        "shippingDestinationSnapshot": place("Buyer"), "trackingIdentifier": "track pl_1",
        "deliveredAt": AT,
    })
}
fn is(events: Vec<(&'static str, Value)>, result: &'static str) -> Result<Recorded, Unrecorded> {
    Ok(Recorded {
        events,
        result,
        settles: None,
    })
}

#[test]
fn a_scan_sends_a_shipment_off_and_ends_it() {
    let track = |history: &[Fact], status| fold(history).track(&told(status, None, &at()));
    let label = labelled("pl_1");
    let sent = step(label.clone(), "dispatched");
    for status in [" In_Transit ", "out_for_delivery", "available_for_pickup"] {
        assert_eq!(
            track(&label, status),
            is(vec![(DISPATCHED, dispatched())], "dispatched")
        );
        assert_eq!(track(&sent, status), is(vec![], "recorded"));
    }
    let both = vec![(DISPATCHED, dispatched()), (DELIVERED, delivered())];
    assert_eq!(track(&label, "delivered"), is(both, "delivered"));
    assert_eq!(
        track(&sent, "delivered"),
        is(vec![(DELIVERED, delivered())], "delivered")
    );
    let over = step(sent.clone(), "delivered");
    for status in ["delivered", "in_transit", "return_to_sender", "pre_transit"] {
        assert_eq!(track(&over, status), is(vec![], "recorded"), "{status}");
    }
    let back = |reason: &str| {
        let event = json!({ "shipmentId": "shp_1", "reason": reason, "returnedAt": AT });
        is(vec![(RETURNED, event)], "returned")
    };
    let words = "Carrier marked the shipment return to sender.";
    assert_eq!(track(&sent, "return_to_sender"), back(words));
    let refused = fold(&sent).track(&told("return_to_sender", Some(" Refused "), &at()));
    assert_eq!(refused, back("Refused"));
}

#[test]
fn trouble_on_the_way_is_an_exception_until_the_shipment_is_over() {
    let sent = step(labelled("pl_1"), "dispatched");
    let raise =
        |history: &[Fact], status, detail| fold(history).track(&told(status, detail, &at()));
    for (status, detail, kind, notes) in [
        (
            "unknown",
            Some("Package LOST"),
            "lost-in-transit",
            "Package LOST",
        ),
        ("unknown", Some("damaged"), "damaged-package", "damaged"),
        (
            "unknown",
            Some("held at customs"),
            "carrier-delay",
            "held at customs",
        ),
        (
            "failure",
            Some("return requested"),
            "return-to-sender",
            "return requested",
        ),
        ("failure", None, "other", "failure"),
    ] {
        let event = json!({
            "shipmentId": "shp_1", "exceptionType": kind, "notes": notes, "raisedAt": AT,
        });
        assert_eq!(
            raise(&sent, status, detail),
            is(vec![(RAISED, event)], "exception-raised"),
            "{kind}"
        );
    }
    for end in ["delivered", "returned", "cancelled"] {
        let over = step(sent.clone(), end);
        assert_eq!(
            raise(&over, "failure", None),
            is(vec![], "recorded"),
            "{end}"
        );
    }
}

#[test]
fn a_time_no_date_can_be_read_from_changes_nothing() {
    let sent = step(labelled("pl_1"), "dispatched");
    let soon = json!("soon");
    let refused = fold(&sent).track(&told("delivered", None, &soon));
    assert_eq!(refused, Err(Unrecorded::Refused));
}

#[test]
fn an_event_is_about_the_label_the_shipment_shows() {
    let shipment = fold(&labelled("pl_1"));
    assert!(shipment.shows(Some(" track pl_1 "), None));
    assert!(!shipment.shows(Some("track pl_2"), Some("shp_e")));
    assert!(!fold(&packed()).shows(Some(""), Some(" ")));
}

fn void<'a>(label: Option<&'a str>, refund: Option<&'a str>, unused: bool) -> Void<'a> {
    Void {
        unused,
        label,
        refund,
    }
}

#[test]
fn a_refund_ends_the_label_the_shipment_gave_up() {
    let refund = |history: &[Fact], status, void: Option<&Void<'_>>| {
        fold(history).refund(&told(status, None, &at()), void)
    };
    let label = labelled("pl_1");
    let asked = with(label.clone(), VOIDED, given_up("submitted"));
    let own = void(Some("pl_1"), Some("submitted"), false);
    let ended = |label, status| vec![(REFUND, resolved(label, status))];
    assert_eq!(
        refund(&asked, "REFUND_SUCCESSFUL", None),
        is(ended("pl_1", "refunded"), "refund-refunded")
    );
    let settled = |recorded: Result<Recorded, _>, refund| {
        recorded.map(|recorded: Recorded| Recorded {
            settles: Some(refund),
            ..recorded
        })
    };
    assert_eq!(
        refund(&asked, "rejected", Some(&own)),
        settled(is(ended("pl_1", "rejected"), "refund-rejected"), "rejected")
    );
    // Nobody asked for it, or it says nothing of an end.
    assert_eq!(refund(&label, "refunded", None), is(vec![], "recorded"));
    assert_eq!(
        refund(&asked, "submitted", Some(&own)),
        is(vec![], "recorded")
    );
    // The same end again, and another one.
    let over = with(asked.clone(), REFUND, resolved("pl_1", "refunded"));
    let ignored = || is(vec![], "terminal-refund-status-ignored");
    assert_eq!(refund(&over, "refunded", None), ignored());
    assert_eq!(
        refund(&over, "refunded", Some(&own)),
        settled(ignored(), "refunded")
    );
    assert_eq!(
        refund(&over, "rejected", Some(&own)),
        Err(Unrecorded::Conflict)
    );
    // The shipment has another label since.
    let next = json!({ "postageProviderLabelId": "pl_2", "trackingIdentifier": "2" });
    let again = with(asked, ATTACHED, next);
    assert_eq!(
        refund(&again, "refunded", Some(&own)),
        settled(
            is(ended("pl_1", "refunded"), "refund-resolved-after-rebuy"),
            "refunded"
        )
    );
    assert_eq!(
        refund(&label, "refunded", Some(&void(None, None, false))),
        Err(Unrecorded::Poisoned)
    );
}

#[test]
fn a_void_the_shipment_was_not_told_of_is_recorded_with_its_end() {
    let refund = |history: &[Fact], void: Void<'_>| {
        fold(history).refund(&told("refunded", None, &at()), Some(&void))
    };
    let label = labelled("pl_1");
    let events = vec![
        (VOIDED, given_up("refunded")),
        (REFUND, resolved("pl_1", "refunded")),
    ];
    let known = Recorded {
        events,
        result: "refund-refunded",
        settles: Some("refunded"),
    };
    assert_eq!(refund(&label, void(Some("pl_1"), None, false)), Ok(known));
    // It left with the label, or never had it: only the void learns of it.
    let only = Recorded {
        events: vec![],
        result: "refund-refunded",
        settles: Some("refunded"),
    };
    let sent = step(label.clone(), "dispatched");
    for (history, unused) in [(&sent, false), (&label, true)] {
        let of = |known| void(Some("pl_1"), known, unused);
        assert_eq!(refund(history, of(Some("submitted"))).as_ref(), Ok(&only));
        let ignored = is(vec![], "terminal-refund-status-ignored");
        assert_eq!(refund(history, of(Some("refunded"))), ignored);
        assert_eq!(
            refund(history, of(Some("rejected"))),
            Err(Unrecorded::Conflict)
        );
    }
}
