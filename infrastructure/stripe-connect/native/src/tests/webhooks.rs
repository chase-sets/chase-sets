//! What makes a webhook delivery one of Stripe's.
use super::*;
use crate::webhooks::{Refused, Secrets};
use ring::hmac;

const NOW: i64 = 1_798_000_000;
const BODY: &str = r#"{"id":"evt_1","type":"payout.paid"}"#;

fn signed(secret: &str, at: &str, body: &str) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let tag = hmac::sign(&key, format!("{at}.{body}").as_bytes());
    tag.as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn read(body: &str, header: Option<&str>) -> Result<Value, Refused> {
    Secrets::new(["whsec_now", "whsec_before"]).event(body.as_bytes(), header, NOW)
}

/// The signature of one body by Node's `createHmac`, so that both sides are known to sign the same.
#[test]
fn a_delivery_is_signed_as_stripe_does_it() {
    let right = "1595ebbfb8350e0c15af1962177079fa816c1c68392eb1315cb9da61208192d3";
    assert_eq!(signed("whsec_now", "1798000000", BODY), right);
}

#[test]
fn a_delivery_counts_with_any_secret_that_is_in_use() {
    let now = NOW.to_string();
    let with = |secret: &str| signed(secret, &now, BODY);
    let event = json!({ "id": "evt_1", "type": "payout.paid" });
    for header in [
        format!("t={now},v1={}", with("whsec_now")),
        format!("t={now},v1={}", with("whsec_before")),
        format!(
            "t={now},v1={},v1={}",
            with("whsec_other"),
            with("whsec_now")
        ),
        format!(
            " v1 = no , v0=x,v1={} , t={now} ,t=1",
            with("whsec_now").to_uppercase()
        ),
        format!("t={now},v1={}zz=more", with("whsec_now")),
    ] {
        assert_eq!(read(BODY, Some(&header)), Ok(event.clone()), "{header}");
    }
    // A mark for the order of bytes is not a part of the text.
    let header = format!("t={now},v1={}", with("whsec_now"));
    assert_eq!(read(&format!("\u{feff}{BODY}"), Some(&header)), Ok(event));
}

#[test]
fn anything_else_is_refused_and_told_why() {
    let of = |at: i64| {
        let at = at.to_string();
        format!("t={at},v1={}", signed("whsec_now", &at, BODY))
    };
    let missing = "Stripe-Signature header is required.";
    let malformed = "Stripe webhook signature is malformed.";
    let no_time = "Stripe webhook signature timestamp is malformed.";
    let late = "Stripe webhook signature timestamp is outside tolerance.";
    let wrong = "Stripe webhook signature verification failed.";
    let now = NOW.to_string();
    let half = signed("whsec_now", &now, BODY)[..62].to_owned();
    for (header, why) in [
        (None, missing),
        (Some(String::new()), missing),
        (Some("nothing".into()), malformed),
        (Some(format!("t={now}")), malformed),
        (Some(format!("t={now},v1=")), malformed),
        (Some("t=,v1=aa".into()), malformed),
        (Some("t=soon,v1=aa".into()), no_time),
        (Some(of(NOW - 301)), late),
        (Some(of(NOW + 301)), late),
        (Some(format!("t=-{now},v1=aa")), late),
        (Some(format!("t={now},v1=aa")), wrong),
        (Some(format!("t={now},v1={half}")), wrong),
        (
            Some(format!("t={now},v1={}", signed("whsec_other", &now, BODY))),
            wrong,
        ),
        (
            Some(format!("t={now}0,v1={}", signed("whsec_now", &now, BODY))),
            late,
        ),
    ] {
        let refused = read(BODY, header.as_deref());
        assert_eq!(refused, Err(Refused::Signature(why)), "{header:?}");
    }
    for at in [NOW - 300, NOW + 300] {
        assert!(read(BODY, Some(&of(at))).is_ok());
    }
    assert_eq!(read(" {}", Some(&of(NOW))), Err(Refused::Signature(wrong)));
}

#[test]
fn a_signed_delivery_has_to_be_an_event() {
    let now = NOW.to_string();
    for body in [
        "",
        "{",
        "null",
        "[]",
        r#"{"id":1,"type":"a"}"#,
        r#"{"id":"evt_1"}"#,
    ] {
        let header = format!("t={now},v1={}", signed("whsec_now", &now, body));
        assert_eq!(read(body, Some(&header)), Err(Refused::Malformed), "{body}");
    }
    // An event for all anybody here knows, so whoever sent it is not told that it was none.
    let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
    for part in [r#""\ud83d""#, "1e999", &deep] {
        let body = format!(r#"{{"id":"evt_1","type":"a","x":{part}}}"#);
        let header = format!("t={now},v1={}", signed("whsec_now", &now, &body));
        assert_eq!(read(&body, Some(&header)), Err(Refused::Unreadable));
    }
    assert!(!format!("{:?}", Secrets::new(["whsec_now"])).contains("whsec"));
}
