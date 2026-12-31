use super::*;

mod text;

const NOW: i64 = 1_796_860_800_000;

fn history(events: &[(&str, Value)]) -> Vec<Fact> {
    let facts = events
        .iter()
        .zip(1..)
        .map(|((kind, payload), version)| Fact {
            id: format!("evt_{version}"),
            stream: "inventory.hold-hld_a".into(),
            version,
            position: version,
            kind: format!("inventory.hold.{kind}"),
            payload: payload.clone(),
            recorded_at: String::new(),
            occurred_at: String::new(),
            trace_id: None,
        });
    facts.collect()
}
fn placed(purpose: &str, until: Value) -> (&'static str, Value) {
    let payload = json!({
        "holdId": "hld_a",
        "accountId": "acc_seller",
        "itemId": "itm_a",
        "quantity": 1,
        "reason": "Checkout",
        "notes": null,
        "purpose": purpose,
        "sourceRef": { "checkoutSessionId": "chk_a", "lineKey": "1" },
        "expiresAt": until,
    });
    ("placed", payload)
}
/// A time as many milliseconds after `NOW`.
fn at(after: i64) -> Value {
    json!(time::iso(NOW + after).unwrap())
}
/// Whether there is something to end.
fn ends(events: &[(&str, Value)]) -> Result<bool, &'static str> {
    lapsed(&history(events), NOW).map(|hold| hold.is_some())
}

#[test]
fn a_checkout_hold_lapses_at_its_time() {
    assert_eq!(ends(&[placed("checkout", at(0))]), Ok(true));
    assert_eq!(ends(&[placed("checkout", at(1))]), Ok(false));
    let hold = lapsed(&history(&[placed("checkout", at(-1))]), NOW)
        .unwrap()
        .unwrap();
    assert_eq!(hold.account, "acc_seller");
    let expected = json!({ "holdId": "hld_a", "expiredAt": "2026-12-10T00:00:00.000Z" });
    assert_eq!(hold.expired("2026-12-10T00:00:00.000Z"), expected);
}

#[test]
fn only_an_active_checkout_hold_is_ended() {
    assert_eq!(ends(&[]), Ok(false));
    let lapsed = || placed("checkout", at(-1));
    for end in ["released", "consumed", "expired"] {
        assert_eq!(ends(&[lapsed(), (end, json!({}))]), Ok(false), "{end}");
    }
    let order = json!({ "purpose": "order", "expiresAt": null });
    assert_eq!(ends(&[lapsed(), ("converted", order)]), Ok(false));
    for purpose in ["manual", "order"] {
        assert_eq!(ends(&[placed(purpose, at(-1))]), Ok(false), "{purpose}");
    }
    assert_eq!(ends(&[placed("checkout", Value::Null)]), Ok(false));
}

#[test]
fn the_last_extension_decides() {
    let extended = |after| ("extended", json!({ "expiresAt": at(after) }));
    let hold = placed("checkout", at(-9));
    assert_eq!(ends(&[hold.clone(), extended(9)]), Ok(false));
    assert_eq!(ends(&[hold, extended(9), extended(-1)]), Ok(true));
}

#[test]
fn what_cannot_be_read_is_refused() {
    let known = placed("checkout", at(-1));
    let unknown = ("noted", json!({}));
    assert_eq!(ends(&[known, unknown]), Err("event-unknown"));
    let never = placed("checkout", json!(""));
    assert_eq!(ends(&[never]), Ok(false));
    for odd in [json!("soon"), json!(12)] {
        let odd = placed("checkout", odd);
        assert_eq!(ends(&[odd]), Err("time-unreadable"));
    }
    for member in ["holdId", "accountId"] {
        let (kind, mut payload) = placed("checkout", at(-1));
        payload[member] = json!("");
        assert_eq!(ends(&[(kind, payload)]), Err("owner-unreadable"));
    }
}
