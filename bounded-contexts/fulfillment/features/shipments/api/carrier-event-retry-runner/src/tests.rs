use super::*;
use serde_json::json;

mod text;

fn event() -> Value {
    json!({
        "providerEventId": "evt_a",
        "providerName": " easypost ",
        "providerMode": "test",
        "eventKind": "tracking-status",
        "providerObjectReference": "trk_a",
        "providerShipmentId": null,
        "trackingIdentifier": " 9400 ",
        "status": "delivered",
        "statusDetail": "",
        "message": " Left at the \"door\" ",
        "occurredAt": "2026-12-30T10:00:00Z",
    })
}
fn with(name: &str, value: Value) -> Value {
    let mut event = event();
    event[name] = value;
    event
}

#[test]
fn an_event_is_read_as_its_adapter_stored_it() {
    let event = event();
    let told = Told::read(&event).unwrap();
    assert_eq!((told.provider, told.mode), ("easypost", "test"));
    assert_eq!(told.names(), (Some("9400"), None));
    assert_eq!(told.detail(), Some("Left at the \"door\""));
    assert_eq!(told.news().detail, Some(""));
    let blank = with("trackingIdentifier", json!("  "));
    assert_eq!(Told::read(&blank).unwrap().names(), (None, None));
}

#[test]
fn an_event_with_a_member_that_is_no_text_is_not_read() {
    for name in ["trackingIdentifier", "status", "statusDetail", "occurredAt"] {
        assert!(Told::read(&with(name, json!(7))).is_none(), "{name}");
    }
    assert!(Told::read(&with("providerName", Value::Null)).is_none());
    assert!(Told::read(&with("status", Value::Null)).is_some());
}

#[test]
fn a_returns_receipt_is_recognized_by_the_sorted_members() {
    let expected = concat!(
        "return-tracking-webhook/v1\n",
        r#"{"eventKind":"tracking-status","message":" Left at the \"door\" ","#,
        r#""occurredAt":"2026-12-30T10:00:00Z","providerMode":"test","#,
        r#""providerName":" easypost ","providerObjectReference":"trk_a","#,
        r#""providerShipmentId":null,"status":"delivered","statusDetail":"","#,
        r#""trackingIdentifier":" 9400 "}"#,
    );
    assert_eq!(sealed(&event()).as_deref(), Some(expected));
    let mut without = event();
    without
        .as_object_mut()
        .unwrap()
        .remove("providerShipmentId");
    assert_eq!(sealed(&without).as_deref(), Some(expected));
    for (name, value) in [
        ("providerObjectReference", json!("")),
        ("occurredAt", json!("soon")),
    ] {
        assert_eq!(sealed(&with(name, value)), None, "{name}");
    }
}

#[test]
fn a_try_waits_longer_each_time() {
    assert!(MINUTES.windows(2).all(|pair| pair[0] < pair[1]));
    assert_eq!(OLDEST, 7110);
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_try_begins_in_time_for_the_pass_to_end() {
    use crate::postgres::may_try;
    use std::time::Duration;
    let late = Duration::from_secs(35);
    let just = late - Duration::from_millis(1);
    assert!(may_try(0, late) && may_try(1, just));
    assert!(!may_try(1, late) && !may_try(2, late));
}
