use super::*;
use chase_sets_event_store::Stored;

const WAYS: [Way; 3] = [Way::Shipping, Way::Authenticity, Way::Goal];

fn told(kind: &str, payload: Value) -> Stored {
    Stored {
        id: "evt_1".into(),
        version: 1,
        position: 1,
        kind: format!("checkout.session.{kind}"),
        payload,
        metadata: json!({}),
        performed_by_user_id: String::new(),
        for_account_id: String::new(),
    }
}

/// A session of this kind that has come this far.
pub(crate) fn session(from: &str, more: &[(&str, Value)]) -> State {
    session_with(from, json!([]), more)
}

pub(crate) fn session_with(from: &str, lines: Value, more: &[(&str, Value)]) -> State {
    let started = json!({
        "sessionId": "chk_1", "buyerAccountId": "acc_1", "sourceType": from, "shippingOption": "standard",
        "lines": lines, "createdAt": "T1",
    });
    let mut history = vec![told("started", started)];
    history.extend(more.iter().map(|(kind, data)| told(kind, data.clone())));
    State::of(&history).unwrap()
}

fn decided(way: Way, body: Value, state: &State) -> Result<(String, Value), Stop> {
    let event = way.asked(&body)?.decided(state, "T9")?;
    Ok((event.kind.to_owned(), event.payload))
}

#[test]
fn a_choice_is_read_as_javascript_reads_it() {
    for (body, option) in [
        (json!({}), Some("standard")),
        (json!([]), Some("standard")),
        (json!("priority"), Some("standard")),
        (json!({ "shippingOption": null }), Some("standard")),
        (json!({ "shippingOption": " priority\n" }), Some("priority")),
        (
            json!({ "shippingOption": ["expedited"] }),
            Some("expedited"),
        ),
        (json!({ "shippingOption": "" }), None),
        (json!({ "shippingOption": "Priority" }), None),
        (json!({ "shippingOption": false }), None),
    ] {
        let asked = Way::Shipping.asked(&body);
        let wanted = option.map(Choice::Shipping);
        assert_eq!(
            asked,
            wanted.ok_or_else(|| refused(NO_SUCH_OPTION, NOT_OFFERED)),
            "{body}"
        );
    }
    let odd = json!({ "shippingOption": { "toString": 1 } });
    assert_eq!(Way::Shipping.asked(&odd), Err(invalid(NO_TEXT)));

    for (body, is_chosen, quote) in [
        (
            json!({ "selected": true, "quoteFingerprint": " q " }),
            true,
            Some("q"),
        ),
        (
            json!({ "selected": "true", "quoteFingerprint": 7 }),
            false,
            None,
        ),
        (
            json!({ "selected": 1, "quoteFingerprint": "  " }),
            false,
            None,
        ),
        (json!(7), false, None),
    ] {
        let wanted = Choice::Authenticity(is_chosen, quote.map(str::to_owned));
        assert_eq!(Way::Authenticity.asked(&body), Ok(wanted), "{body}");
    }

    for (goal, wanted) in [
        (json!("fewest-shipments"), "fewest-shipments"),
        (json!("fewest-shipments "), "lowest-total"),
        (json!(["fewest-shipments"]), "lowest-total"),
        (Value::Null, "lowest-total"),
    ] {
        let asked = Way::Goal.asked(&json!({ "optimizationGoal": goal }));
        assert_eq!(asked, Ok(Choice::Goal(wanted)));
    }

    for way in WAYS {
        let Err(Stop::Refused { code, message }) = way.asked(&Value::Null) else {
            panic!("a refusal");
        };
        assert_eq!(code, INVALID);
        assert!(message.starts_with("Cannot read properties of null (reading '"));
    }
}

#[test]
fn a_choice_is_stored_with_when_it_was_made() {
    let state = session("cart", &[]);
    let told = decided(
        Way::Shipping,
        json!({ "shippingOption": "priority" }),
        &state,
    );
    let (kind, data) = told.unwrap();
    assert_eq!(kind, "checkout.session.shipping-option-selected");
    let text = r#"{"sessionId":"chk_1","shippingOption":"priority","selectedAt":"T9"}"#;
    assert_eq!(data.to_string(), text);
    let quoted = |selected: bool| json!({ "selected": selected, "quoteFingerprint": "q" });
    for (selected, quote) in [(true, json!("q")), (false, Value::Null)] {
        let (kind, data) = decided(Way::Authenticity, quoted(selected), &state).unwrap();
        assert_eq!(kind, "checkout.session.authenticity-check-opt-in-selected");
        assert_eq!(
            (&data["selected"], &data["quoteFingerprint"]),
            (&json!(selected), &quote)
        );
    }
    let (kind, data) = decided(Way::Goal, json!({}), &state).unwrap();
    assert_eq!(kind, "checkout.session.optimization-goal-selected");
    assert_eq!(data["optimizationGoal"], "lowest-total");
}

#[test]
fn a_session_whose_orders_cannot_be_read_is_not_chosen_for() {
    let odd = ("orders-created", json!({ "orderIds": null }));
    let state = session("cart", &[odd]);
    for way in WAYS {
        let told = decided(way, json!({}), &state);
        assert!(matches!(told, Err(Stop::Failed(_))), "{way:?}");
    }
}

#[test]
fn a_session_that_went_on_is_not_chosen_for_any_more() {
    let ordered = (
        "orders-created",
        json!({ "sessionId": "chk_1", "orderIds": ["ord_1"] }),
    );
    let cancelled = json!({ "cancelledAt": "T2", "releasedReservationIds": [] });
    let cancelled = ("cancelled", cancelled);
    let offered = ("offer-submitted", json!({ "offerId": "off_1" }));
    let priority = json!({ "shippingOption": "priority", "selected": true });
    let quoted = json!({ "selected": true, "quoteFingerprint": "q" });
    for (from, more, way, body, refusal) in [
        (
            "cart",
            vec![ordered.clone()],
            Way::Shipping,
            &quoted,
            Some((INVALID, SHIPPED_AS_ORDERED)),
        ),
        (
            "cart",
            vec![ordered.clone()],
            Way::Authenticity,
            &quoted,
            Some((INVALID, CHECKED_AS_ORDERED)),
        ),
        (
            "cart",
            vec![ordered.clone()],
            Way::Goal,
            &quoted,
            Some((INVALID, OPTIMIZED_AS_ORDERED)),
        ),
        // That it was cancelled is said first.
        (
            "cart",
            vec![ordered, cancelled.clone()],
            Way::Goal,
            &quoted,
            Some((INVALID, CANCELLED)),
        ),
        (
            "cart",
            vec![cancelled],
            Way::Authenticity,
            &priority,
            Some((INVALID, CANCELLED)),
        ),
        (
            "cart",
            vec![],
            Way::Authenticity,
            &priority,
            Some((INVALID, UNQUOTED)),
        ),
        (
            "offer-intent",
            vec![],
            Way::Shipping,
            &priority,
            Some((NO_SUCH_OPTION, STANDARD_ALONE)),
        ),
        ("offer-intent", vec![], Way::Shipping, &quoted, None),
        (
            "offer-intent",
            vec![],
            Way::Authenticity,
            &quoted,
            Some((INVALID, UNCHECKED)),
        ),
        ("offer-intent", vec![], Way::Goal, &quoted, None),
        (
            "offer-intent",
            vec![offered.clone()],
            Way::Shipping,
            &priority,
            Some((INVALID, SHIPPED_AS_OFFERED)),
        ),
        (
            "offer-intent",
            vec![offered.clone()],
            Way::Authenticity,
            &quoted,
            Some((INVALID, CHECKED_AS_OFFERED)),
        ),
        ("offer-intent", vec![offered], Way::Goal, &quoted, None),
    ] {
        let told = decided(way, body.clone(), &session(from, &more));
        let refusal = refusal.map(|(code, message)| refused(code, message));
        assert_eq!(told.err(), refusal, "{from} {way:?}");
    }
}
