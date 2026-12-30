//! How the evidence for a dispute is sent.
use super::*;
use crate::disputes::*;

const KEY: &str = "payments:dispute:dp_1:evidence";

fn evidence() -> Evidence {
    let given = |text: &str| Some(text.to_owned());
    Evidence {
        dispute: "dp_1".into(),
        payment_id: "pay_1".into(),
        payment: "pi_1".into(),
        charge: given("ch_1"),
        customer_email: given(" buyer@example.test "),
        customer_name: given("  "),
        product_description: given("2 x Card\nOther"),
        shipping_address: None,
        shipping_carrier: given("USPS"),
        shipping_date: given("2026-10-04"),
        tracking_number: given("9400"),
        text: given("Sent."),
        idempotency_key: KEY.into(),
    }
}

async fn send(replies: &[String]) -> (Result<Sent, Error>, Vec<String>) {
    let ask = async |s: &Stripe| s.submit_evidence(&evidence()).await;
    asking(replies, ask).await
}

fn stands(taken: bool, status: &str) -> Result<Sent, Error> {
    Ok(Sent {
        taken,
        dispute: Some("dp_1".into()),
        status: status.into(),
    })
}

fn dispute(status: Value, count: Value) -> String {
    let details = json!({ "submission_count": count });
    ok(json!({ "id": "dp_1", "status": status, "evidence_details": details }))
}

#[tokio::test]
async fn evidence_is_sent_as_the_incumbent_sends_it() {
    let (sent, requests) = send(&[ok(json!({ "id": "dp_1", "status": " under_review " }))]).await;
    assert_eq!(sent, stands(true, "under_review"));
    let body = "evidence%5Bcustomer_email_address%5D=buyer%40example.test\
                &evidence%5Bproduct_description%5D=2+x+Card%0AOther\
                &evidence%5Bshipping_carrier%5D=USPS&evidence%5Bshipping_date%5D=2026-10-04\
                &evidence%5Bshipping_tracking_number%5D=9400&evidence%5Buncategorized_text%5D=Sent.\
                &submit=true&metadata%5Bpayment_id%5D=pay_1\
                &metadata%5Bprocessor_payment_reference%5D=pi_1\
                &metadata%5Bprovider_charge_reference%5D=ch_1";
    let expected = ("POST /v1/disputes/dp_1", Some(KEY), body);
    assert_eq!(parts(&requests[0]), expected);

    for (answer, read) in [
        (json!({ "id": "dp_1" }), stands(true, "unknown")),
        (json!({ "id": "dp_1", "status": " " }), stands(true, "")),
        (json!({ "id": 1 }), Err(Error::Unreadable)),
        (json!({ "id": "dp_1", "status": 1 }), Err(Error::Unreadable)),
        (json!(null), Err(Error::Unreadable)),
    ] {
        assert_eq!(send(&[ok(answer.clone())]).await.0, read, "{answer}");
    }
    for unnamed in [
        json!({}),
        json!({ "id": null }),
        json!({ "id": " " }),
        json!({ "id": "\u{feff}" }),
    ] {
        let sent = send(&[ok(unnamed)]).await.0.unwrap();
        assert_eq!(sent.dispute, None);
    }
}

#[tokio::test]
async fn space_is_what_javascript_trims() {
    let given = |text: &str| Some(text.to_owned());
    let evidence = Evidence {
        customer_name: given("\u{feff}Ada\u{a0}"),
        customer_email: given("\u{feff}"),
        product_description: given("\u{85}"),
        ..evidence()
    };
    let ask = async |s: &Stripe| s.submit_evidence(&evidence).await;
    let answer = json!({ "id": "dp_1", "status": "\u{feff}won\u{85}" });
    let (sent, requests) = asking(&[ok(answer)], ask).await;
    assert_eq!(sent, stands(true, "won\u{85}"));
    let body = parts(&requests[0]).2;
    let name = "evidence%5Bcustomer_name%5D=Ada&evidence%5Bproduct_description%5D=%C2%85&";
    assert!(body.starts_with(name), "{body}");
}

#[tokio::test]
async fn an_answer_that_may_hide_evidence_has_the_dispute_asked() {
    for status in ["400 Bad Request", "500 Internal Server Error"] {
        let refused = reply(status, r#"{"error":{"type":"idempotency_error"}}"#);
        let own = Err(Error::Refused(status[..3].parse().unwrap()));
        let ask = async |then: String| send(&[refused.clone(), then]).await;
        let (sent, requests) = ask(dispute(json!("under_review"), json!(1))).await;
        assert_eq!(sent, stands(true, "under_review"));
        assert_eq!(parts(&requests[1]), ("GET /v1/disputes/dp_1", None, ""));
        // An operator's evidence counts, also once the dispute is over.
        let sent = ask(dispute(json!("lost"), json!(2))).await.0;
        assert_eq!(sent, stands(true, "lost"));
        for over in ["won", "lost", "warning_closed", "prevented"] {
            for count in [json!(0), json!(null)] {
                assert_eq!(
                    ask(dispute(json!(over), count)).await.0,
                    stands(false, over)
                );
            }
        }
        for open in [json!("needs_response"), json!("under_review"), json!(null)] {
            assert_eq!(ask(dispute(open, json!(0))).await.0, own);
        }
        let without = ok(json!({ "id": "dp_1", "status": "lost" }));
        assert_eq!(ask(without).await.0, stands(false, "lost"));
        for (then, error) in [
            (reply("503 Unavailable", "{}"), Error::Refused(503)),
            (reply("404 Not Found", "{}"), Error::Refused(404)),
            (reply("200 OK", "<html>"), Error::Unreadable),
            (ok(json!(null)), Error::Unreadable),
        ] {
            assert_eq!(ask(then).await.0, Err(error));
        }
    }
}

#[tokio::test]
async fn no_other_answer_has_it_asked() {
    for (status, error) in [
        ("401 Unauthorized", 401),
        ("404 Not Found", 404),
        ("409 Conflict", 409),
        ("429 Too Many Requests", 429),
        ("503 Unavailable", 503),
    ] {
        let sent = send(&[reply(status, "{}")]).await.0;
        assert_eq!(sent, Err(Error::Refused(error)));
    }
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{".to_owned();
    assert_eq!(send(&[cut]).await.0, Err(Error::Unreachable));
}

#[test]
fn the_request_is_the_incumbent_s() {
    let gateway = include_str!("../../../../stripe-payments/index.ts").replace("\r\n", "\n");
    let written = |from: &str, until: &str| {
        let start = gateway.find(from).unwrap();
        super::creation::fnv(&gateway[start..start + gateway[start..].find(until).unwrap()])
    };
    // `disputes.rs` writes out these rules. It must follow a change here.
    let fields = written(
        "function disputeEvidenceEntries(",
        "function paymentIntentReferenceFromSession(",
    );
    assert_eq!(fields, 0xbdcf_3134_89c1_1950);
    let call = written(
        "    async submitDisputeEvidence(input) {",
        "    async parseWebhook(input) {",
    );
    assert_eq!(call, 0xbb6d_ce97_3416_e5c2);
}
