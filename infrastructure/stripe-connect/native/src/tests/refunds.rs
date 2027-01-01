//! How a refund is asked for and looked for.
use super::*;
use crate::refunds::*;

const KEY: &str = "payments:wallet-funding:wfp_1:refund:wfr_1";

fn wanted() -> NewRefund<'static> {
    NewRefund {
        intent: "pi_1",
        payment_id: "wfp_1",
        refund_id: "wfr_1",
        order_ids: &[],
        amount: 550,
        reason: "Wallet Funding Refund",
        purpose: Some("wallet-funding"),
        idempotency_key: KEY,
    }
}

fn made_as(status: Status, word: &str, why: Option<&str>) -> Made {
    Made {
        reference: "re_1".into(),
        status,
        word: word.into(),
        failure_reason: why.map(str::to_owned),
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
        let word = status.as_str().unwrap_or("pending").trim();
        assert_eq!(refunded, Ok(made_as(read, word, None)), "{status}");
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
        refusal: Refusal::Final,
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
        refusal: Refusal::Unavailable,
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
        currency: Some("usd".into()),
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

#[tokio::test]
async fn an_order_s_refund_carries_its_orders_and_says_why_it_failed() {
    let wanted = NewRefund {
        payment_id: "pay_1",
        refund_id: "ref_1",
        order_ids: &["ord_1", "ord_2"],
        reason: "Refund",
        purpose: None,
        idempotency_key: "payments:refund:ref_1",
        ..wanted()
    };
    let ask = async |s: &Stripe| s.refund(&wanted).await;
    let answer = |status: &str, why: Value| {
        ok(json!({ "id": "re_1", "status": status, "failure_reason": why }))
    };
    let why = "insufficient_funds";
    for (status, said, read, known) in [
        ("failed", json!(why), Status::Failed, Some(why)),
        ("canceled", json!(why), Status::Cancelled, Some(why)),
        ("failed", json!("Some words"), Status::Failed, None),
        ("succeeded", json!(why), Status::Succeeded, None),
    ] {
        let (made, requests) = asking(&[answer(status, said)], ask).await;
        assert_eq!(made, Ok(made_as(read, status, known)));
        let end = "&metadata%5Border_ids%5D=ord_1%2Cord_2&metadata%5Brefund_reason%5D=Refund";
        assert!(requests[0].ends_with(end), "{}", requests[0]);
    }

    // Stripe keeps a value of 500 characters at most. Orders whose ids do not fit are left out, and it is told so.
    let ids: Vec<String> = (0..20).map(|at| format!("ord_{at:030}")).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let many = NewRefund {
        order_ids: &ids,
        ..wanted
    };
    let ask = async |s: &Stripe| s.refund(&many).await;
    let (_, requests) = asking(&[answer("succeeded", json!(null))], ask).await;
    let end = format!(
        "&metadata%5Border_ids%5D={}&metadata%5Border_ids_truncated%5D=true\
         &metadata%5Brefund_reason%5D=Refund",
        ids[..14].join("%2C")
    );
    assert!(requests[0].ends_with(&end), "{}", requests[0]);
}

#[tokio::test]
async fn an_answer_says_whether_a_refund_can_still_be_made() {
    let ask = async |s: &Stripe| s.refund(&wanted()).await;
    let bad = "400 Bad Request";
    for (status, error, refusal) in [
        (
            bad,
            json!({ "type": "idempotency_error" }),
            Refusal::KeyConflict,
        ),
        (
            bad,
            json!({ "code": "idempotency_error" }),
            Refusal::KeyConflict,
        ),
        (
            bad,
            json!({ "type": "idempotency_error", "code": "charge_disputed" }),
            Refusal::Final,
        ),
        (bad, json!({ "code": "amount_too_large" }), Refusal::Final),
        (
            "409 Conflict",
            json!({ "code": "amount_too_large" }),
            Refusal::Other,
        ),
        (
            "409 Conflict",
            json!({ "type": "idempotency_error" }),
            Refusal::Other,
        ),
        (
            bad,
            json!({ "message": "Insufficient funds." }),
            Refusal::Balance,
        ),
        (
            bad,
            json!({ "message": "Missing requirement auth" }),
            Refusal::Other,
        ),
        (
            bad,
            json!({ "message": "Invalid API Key" }),
            Refusal::Access,
        ),
        ("500 Error", json!({ "message": "Bad URL" }), Refusal::Other),
        (bad, json!({ "message": "No such charge" }), Refusal::Other),
        ("401 Unauthorized", json!({}), Refusal::Access),
        ("403 Forbidden", json!({}), Refusal::Access),
        ("429 Too Many Requests", json!({}), Refusal::Unavailable),
        ("500 Error", json!({ "message": 4 }), Refusal::Unavailable),
        ("404 Not Found", json!({}), Refusal::Other),
    ] {
        let answer = reply(status, &json!({ "error": error.clone() }).to_string());
        let Err(NotMade::Rejected(rejection)) = asking(&[answer], ask).await.0 else {
            panic!("{status} {error}");
        };
        assert_eq!(rejection.refusal, refusal, "{status} {error}");
    }
    let rules = include_str!("../../../../../contracts/http/provider-errors.ts");
    for text in [
        r#"normalized.includes("balance") || normalized.includes("insufficient")"#,
        r#"normalized.includes("capability") || normalized.includes("requirement")"#,
        r#"normalized.includes("api key") || normalized.includes("auth")"#,
        r#"normalized.includes("config") || normalized.includes("url")"#,
        "status === 401 || status === 403",
        "status === 429 || status >= 500",
    ] {
        assert!(rules.contains(text), "{text}");
    }
    let gateway = include_str!("../../../../stripe-payments/index.ts").replace("\r\n", "\n");
    for text in [
        "const idempotencyKeyReusedCode = \"idempotency_error\";",
        "(error?.type === idempotencyKeyReusedCode ? idempotencyKeyReusedCode : undefined);",
        "definitiveRefundRefusalCodes: ReadonlySet<string> = new Set([
  \"charge_already_refunded\",
  \"charge_disputed\",
  \"charge_not_refundable\",
  \"refund_disputed_payment\",
  \"amount_too_large\",
]);",
    ] {
        assert!(gateway.contains(text), "{text}");
    }
}

#[tokio::test]
async fn the_refund_stripe_holds_for_a_payment_is_one_that_moves_money() {
    let ask = async |s: &Stripe| s.held_refund("pay_1", "ref_1", "pi_1").await;
    let page = |refunds: &[Value]| ok(json!({ "data": refunds, "has_more": false }));
    let kept = |payment: &str| json!({ "payment_id": payment, "refund_id": "ref_1" });
    let own = |id: &str, status: &str| {
        refunded(id, json!({ "metadata": kept("pay_1"), "status": status }))
    };
    let (held, requests) = asking(
        &[page(&[own("re_1", "failed"), own("re_2", "pending")])],
        ask,
    )
    .await;
    let expected = Refund {
        reference: "re_2".into(),
        amount: 550,
        currency: Some("usd".into()),
        status: Status::Pending,
        failure_reason: None,
        failure_transaction: None,
    };
    assert_eq!(held, Ok(Some(expected.clone())));
    for (said, currency) in [
        (json!("eur"), Some("eur".to_owned())),
        (json!("USD"), None),
        (json!(null), None),
    ] {
        let more = json!({ "metadata": kept("pay_1"), "status": "pending", "currency": said });
        let (held, _) = asking(&[page(&[refunded("re_2", more)])], ask).await;
        let expected = Refund {
            currency,
            ..expected.clone()
        };
        assert_eq!(held, Ok(Some(expected)));
    }
    let list = "GET /v1/refunds?payment_intent=pi_1&limit=100";
    assert_eq!(parts(&requests[0]), (list, None, ""));
    for none in [
        vec![],
        vec![own("re_1", "failed"), own("re_2", "canceled")],
        vec![refunded("re_9", json!({}))],
    ] {
        assert_eq!(asking(&[page(&none)], ask).await.0, Ok(None));
    }
    for unclear in [
        page(&[refunded("re_1", json!({ "metadata": kept("pay_2") }))]),
        page(&[
            own("re_1", "succeeded"),
            refunded("re_9", json!({ "amount": 0 })),
        ]),
        page(&[json!({})]),
        ok(json!({ "data": [] })),
    ] {
        assert_eq!(asking(&[unclear], ask).await.0, Err(Error::Unreadable));
    }
    let failed = [reply("500 Error", "{}")];
    assert_eq!(asking(&failed, ask).await.0, Err(Error::Refused(500)));
}

#[tokio::test]
async fn what_stripe_holds_of_a_payment_is_told_whole_or_not_at_all() {
    let ask = |reference: &'static str| {
        async move |s: &Stripe| s.refunds_held("pay_1", "rfd_1", reference).await
    };
    let page = |refunds: &[Value], more: bool| ok(json!({ "data": refunds, "has_more": more }));
    let of = |payment: &str, refund: &str| json!({ "metadata": { "payment_id": payment, "refund_id": refund } });
    let held = |reference: &str, refund: Option<&str>, currency: Option<&str>, status: &str| Held {
        reference: reference.into(),
        refund_id: refund.map(str::to_owned),
        amount: 550,
        currency: currency.map(str::to_owned),
        status: status.into(),
    };
    let own = refunded("re_1", of("pay_1", " rfd_1 "));
    let failed = refunded(
        "re_2",
        json!({ "status": "failed", "metadata": { "refund_id": 5 } }),
    );
    let bare = refunded(
        "re_3",
        json!({ "metadata": null, "currency": "EUR", "status": "pending" }),
    );
    let other = refunded("re_4", of("pay_2", "rfd_2"));
    let pages = [
        page(&[own.clone(), failed], true),
        page(&[bare, other], false),
    ];
    let (told, requests) = asking(&pages, ask("pi_1")).await;
    let expected = vec![
        held("re_1", Some("rfd_1"), Some("usd"), "succeeded"),
        held("re_3", None, None, "pending"),
        held("re_4", Some("rfd_2"), Some("usd"), "succeeded"),
    ];
    assert_eq!(told, Ok(expected.clone()));
    let list = "GET /v1/refunds?payment_intent=pi_1&limit=100";
    assert_eq!(parts(&requests[0]), (list, None, ""));
    let next = format!("{list}&starting_after=re_2");
    assert_eq!(parts(&requests[1]), (&*next, None, ""));

    // A payment that is known by its session has its intent looked up.
    let session = |intent: Value| {
        ok(json!({ "id": "cs_1", "object": "checkout.session", "payment_intent": intent }))
    };
    for intent in [json!("pi_1"), json!({ "id": "pi_1" })] {
        let answers = [session(intent), page(std::slice::from_ref(&own), false)];
        let (told, requests) = asking(&answers, ask("cs_1")).await;
        assert_eq!(told.as_deref(), Ok(&expected[..1]));
        assert_eq!(parts(&requests[0]).0, "GET /v1/checkout/sessions/cs_1");
        assert_eq!(parts(&requests[1]).0, list);
    }
    let none = asking(&[session(json!(null))], ask("cs_1")).await.0;
    assert_eq!(none, Err(Error::Unreadable));

    for unread in [
        refunded("re_1", of("pay_2", "rfd_1")),
        refunded("re_1", json!({ "metadata": { "refund_id": 5 } })),
        refunded("", json!({})),
        refunded("re_1", json!({ "status": "" })),
        refunded("re_1", json!({ "status": null })),
        refunded("re_1", json!({ "status": "failed", "amount": 0 })),
        refunded("re_1", json!({ "amount": 5.5 })),
    ] {
        let told = asking(&[page(std::slice::from_ref(&unread), false)], ask("pi_1"))
            .await
            .0;
        assert_eq!(told, Err(Error::Unreadable), "{unread}");
    }
    let half = [page(&[own], true), reply("500 Internal Server Error", "{}")];
    assert_eq!(asking(&half, ask("pi_1")).await.0, Err(Error::Refused(500)));
}
