//! How a refund of a wallet funding is asked for and looked for.
use super::*;
use crate::refunds::*;

const KEY: &str = "payments:wallet-funding:wfp_1:refund:wfr_1";

fn wanted() -> NewRefund<'static> {
    NewRefund {
        intent: "pi_1",
        payment_id: "wfp_1",
        refund_id: "wfr_1",
        amount: 550,
        reason: "Wallet Funding Refund",
        purpose: "wallet-funding",
        idempotency_key: KEY,
    }
}

/// An answer with Stripe's id of the request.
fn answered(status: &str, id: &str, body: Value) -> String {
    let id = format!("\r\nRequest-Id: {id}\r\nConnection: close");
    reply(status, &body.to_string()).replacen("\r\nConnection: close", &id, 1)
}

#[tokio::test]
async fn a_refund_is_asked_for_as_the_incumbent_asks() {
    let ask = async |s: &Stripe| s.refund(&wanted()).await;
    for (status, read) in [
        (json!("succeeded"), Status::Succeeded),
        (json!("failed"), Status::Failed),
        (json!("canceled"), Status::Cancelled),
        (json!(" pending "), Status::Pending),
        (json!("requires_action"), Status::Unknown),
        (json!(""), Status::Unknown),
        (json!(null), Status::Pending),
    ] {
        let made = ok(json!({ "id": "re_1", "status": status }));
        let (refunded, requests) = asking(&[made], ask).await;
        assert_eq!(refunded, Ok(("re_1".into(), read)), "{status}");
        let body = "payment_intent=pi_1&amount=550&reason=requested_by_customer\
                    &metadata%5Bpayment_id%5D=wfp_1&metadata%5Brefund_id%5D=wfr_1\
                    &metadata%5Border_ids%5D=&metadata%5Brefund_reason%5D=Wallet+Funding+Refund\
                    &metadata%5Bpurpose%5D=wallet-funding";
        let sent = ("POST /v1/refunds", Some(KEY), body);
        assert_eq!(parts(&requests[0]), sent);
    }
    for unread in [
        json!({}),
        json!({ "id": " " }),
        json!({ "id": "re_1", "status": 4 }),
    ] {
        let unsure = Err(NotMade::Unsure(Error::Unreadable));
        assert_eq!(asking(&[ok(unread)], ask).await.0, unsure);
    }
}

#[tokio::test]
async fn a_refund_stripe_did_not_make_keeps_only_closed_fields() {
    let ask = async |s: &Stripe| s.refund(&wanted()).await;
    let refused = async |answer: String| match asking(&[answer], ask).await.0 {
        Err(NotMade::Rejected(rejection)) => *rejection,
        other => panic!("{other:?}"),
    };
    let error = json!({ "error": {
        "type": "invalid_request_error",
        "code": "charge_already_refunded",
        "message_code": "refund_more_than_charge",
        "decline_code": "Some words",
        "param": "metadata[refund_id]",
        "message": "Charge ch_1 has already been refunded.",
    } });
    let own = |text: &str| Some(text.to_owned());
    let expected = Rejection {
        status: 400,
        request_id: own("req_A1"),
        kind: own("invalid_request_error"),
        code: own("charge_already_refunded"),
        message_code: own("refund_more_than_charge"),
        decline_code: None,
        param: own("metadata[refund_id]"),
    };
    let rejection = refused(answered("400 Bad Request", "req_A1", error)).await;
    assert_eq!(rejection, expected);

    // An answer that cannot be read is still an answer.
    let bare = Rejection {
        status: 502,
        request_id: None,
        kind: None,
        code: None,
        message_code: None,
        decline_code: None,
        param: None,
    };
    let gateway = reply("502 Bad Gateway", "<html>");
    assert_eq!(refused(gateway).await, bare);
    for (id, error) in [
        ("req_", json!({ "type": 4, "code": "1st", "param": "a b" })),
        (
            "ch_1",
            json!({ "type": "", "code": "a".repeat(129), "param": "" }),
        ),
        ("req_a b", json!("invalid_request_error")),
        ("req_a_b", json!(null)),
    ] {
        let answer = answered("502 Bad Gateway", id, json!({ "error": error }));
        assert_eq!(refused(answer).await, bare, "{id}");
    }

    let closed = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        format!("http://{}", listener.local_addr().unwrap())
    };
    let stripe = Stripe::new("fixture-key", Some(&closed)).unwrap();
    let unsure = Err(NotMade::Unsure(Error::Unreachable));
    assert_eq!(stripe.refund(&wanted()).await, unsure);
}

fn refunded(id: &str, more: Value) -> Value {
    let mut refund = json!({
        "id": id,
        "status": "succeeded",
        "payment_intent": "pi_1",
        "amount": 550,
        "currency": "usd",
        "metadata": { "payment_id": "wfp_1", "refund_id": "wfr_1", "purpose": "wallet-funding" },
    });
    let more = more.as_object().unwrap().clone();
    refund.as_object_mut().unwrap().extend(more);
    refund
}

#[tokio::test]
async fn a_refund_is_looked_up_by_its_reference_and_must_be_its_own() {
    let ask = async |s: &Stripe| {
        let reference = Some("re_1");
        s.wallet_refund("wfp_1", "wfr_1", "pi_1", reference).await
    };
    let mut expected = Refund {
        reference: "re_1".into(),
        amount: 550,
        status: Status::Succeeded,
        failure_reason: None,
        failure_transaction: None,
    };
    let (found, requests) = asking(&[ok(refunded("re_1", json!({})))], ask).await;
    assert_eq!(found, Lookup::Found(expected.clone()));
    assert_eq!(parts(&requests[0]), ("GET /v1/refunds/re_1", None, ""));

    expected.status = Status::Failed;
    expected.failure_reason = Some("lost_or_stolen_card".into());
    expected.failure_transaction = Some("txn_1".into());
    for transaction in [json!("txn_1"), json!({ "id": "txn_1", "amount": 550 })] {
        let failed = json!({
            "status": "failed",
            "failure_reason": "lost_or_stolen_card",
            "failure_balance_transaction": transaction,
        });
        let (found, _) = asking(&[ok(refunded("re_1", failed))], ask).await;
        assert_eq!(found, Lookup::Found(expected.clone()));
    }

    let kept = |payment: &str, refund: &str, purpose: &str| {
        let kept = json!({ "payment_id": payment, "refund_id": refund, "purpose": purpose });
        json!({ "metadata": kept })
    };
    for another in [
        kept("wfp_2", "wfr_1", "wallet-funding"),
        kept("wfp_1", "wfr_2", "wallet-funding"),
        kept("wfp_1", "wfr_1", "marketplace"),
        json!({ "metadata": null }),
        json!({ "payment_intent": "pi_2" }),
        json!({ "currency": "eur" }),
        json!({ "amount": 0 }),
        json!({ "amount": 5.5 }),
        json!({ "id": "" }),
    ] {
        let reply = ok(refunded("re_1", another.clone()));
        let (found, _) = asking(&[reply], ask).await;
        assert_eq!(found, Lookup::Unclear, "{another}");
    }
    let gone = [reply("404 Not Found", "{}")];
    assert_eq!(asking(&gone, ask).await.0, Lookup::Unclear);
}

#[tokio::test]
async fn a_refund_without_a_reference_is_the_only_one_made_with_its_id() {
    let ask = async |s: &Stripe| s.wallet_refund("wfp_1", "wfr_1", "pi_1", None).await;
    let page = |refunds: &[Value], more: bool| {
        let page = json!({ "data": refunds, "has_more": more });
        answered("200 OK", "req_A1", page)
    };
    let other = |id: &str| refunded(id, json!({ "metadata": { "refund_id": "wfr_9" } }));
    let own = |id: &str| refunded(id, json!({}));

    let pages = [
        page(&[other("re_1"), other("re_2")], true),
        page(&[own("re_3")], false),
    ];
    let (found, requests) = asking(&pages, ask).await;
    let Lookup::Found(found) = found else {
        panic!("{found:?}");
    };
    assert_eq!(found.reference, "re_3");
    let list = "GET /v1/refunds?payment_intent=pi_1&limit=100";
    assert_eq!(parts(&requests[0]), (list, None, ""));
    let next = format!("{list}&starting_after=re_2");
    assert_eq!(parts(&requests[1]), (&*next, None, ""));

    let nameless = |status: Value| refunded("re_4", json!({ "status": status }));
    for pages in [
        // Two of them, on one page or two.
        vec![page(&[own("re_1"), own("re_2")], false)],
        vec![page(&[own("re_1")], true), page(&[own("re_2")], false)],
        // Pages that do not go on.
        vec![page(&[], true)],
        vec![page(&[other("re_1")], true), page(&[other("re_1")], true)],
        // A page that cannot be read, or one that has something else on it.
        vec![ok(json!({ "data": [] }))],
        vec![ok(json!({ "data": {}, "has_more": false }))],
        vec![page(&[json!(null)], false)],
        vec![page(&[nameless(json!(null))], false)],
        vec![page(&[other("")], false)],
        vec![
            page(&[other("re_1")], true),
            reply("500 Internal Server Error", "{}"),
        ],
        // Without Stripe's id of the request there is no evidence.
        vec![ok(json!({ "data": [], "has_more": false }))],
    ] {
        assert_eq!(asking(&pages, ask).await.0, Lookup::Unclear, "{pages:?}");
    }
    let endless: Vec<_> = (0..10)
        .map(|at| page(&[other(&format!("re_{at}"))], true))
        .collect();
    assert_eq!(asking(&endless, ask).await.0, Lookup::Unclear);
}

#[tokio::test]
async fn a_whole_list_without_the_refund_says_what_it_has_instead() {
    let ask = async |s: &Stripe| s.wallet_refund("wfp_1", "wfr_1", "pi_1", None).await;
    let page = |id: &str, refunds: &[Value], more: bool| {
        let page = json!({ "data": refunds, "has_more": more });
        answered("200 OK", id, page)
    };
    let kept = |metadata: Value| json!({ "metadata": metadata });
    let ours = json!({ "refund_id": "wfr_2", "payment_id": "wfp_1", "purpose": "wallet-funding" });
    let odd = json!({
        "status": "Some words",
        "amount": -5,
        "currency": "USD",
        "metadata": { "refund_id": "", "payment_id": 4, "purpose": "x".repeat(201) },
    });
    let pages = [
        page("req_A1", &[refunded("re_1", kept(ours))], true),
        page(
            "req_B2",
            &[refunded("re_2", odd), refunded("re_3", kept(json!(null)))],
            false,
        ),
    ];
    let own = |text: &str| Some(text.to_owned());
    let bare = |id: &str, status: &str, amount, currency| Listed {
        reference: id.to_owned(),
        status: status.to_owned(),
        refund_id: None,
        payment_id: None,
        purpose: None,
        amount,
        currency,
    };
    let refunds = vec![
        Listed {
            refund_id: own("wfr_2"),
            payment_id: own("wfp_1"),
            purpose: own("wallet-funding"),
            ..bare("re_1", "succeeded", Some(550), own("usd"))
        },
        bare("re_2", "unknown", None, None),
        bare("re_3", "succeeded", Some(550), own("usd")),
    ];
    let evidence = "req_B2".to_owned();
    let expected = Lookup::Absent { evidence, refunds };
    assert_eq!(asking(&pages, ask).await.0, expected);
    let expected = Lookup::Absent {
        evidence: "req_A1".to_owned(),
        refunds: Vec::new(),
    };
    let none = [page("req_A1", &[], false)];
    assert_eq!(asking(&none, ask).await.0, expected);
}
