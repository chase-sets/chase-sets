//! The requests that create a payment and what comes of them.
use super::{standing::session, *};

fn new_payment<'a>() -> NewPayment<'a> {
    NewPayment {
        payment_id: "pay_1",
        buyer_account_id: "acc_1",
        order_ids: &["ord_1"],
        amount: 2640,
        currency: "usd",
        method: "card",
        description: "Chase Sets order ord_1",
        return_url: Some("https://shop.example.test/account/payments/pay_1"),
        customer: Some("cus_1"),
        ip_collected: true,
        user_agent_collected: false,
        three_d_secure: None,
        risk: &[],
        saved: None,
        consent: None,
    }
}

/// A form's fields, decoded, one to a line.
fn fields(request: &Request) -> String {
    let url = Url::parse(&format!("http://form/?{}", request.body)).unwrap();
    let fields = url.query_pairs();
    fields
        .map(|(name, value)| format!("{name}={value}\n"))
        .collect()
}

#[test]
fn a_saved_method_s_payment_is_the_incumbent_s_request() {
    let saved = Saved {
        id: "sci_1",
        reference: Some("pm_1"),
        customer: Some("cus_9"),
        confirmation: "off-session-token",
        category: None,
    };
    let payment = NewPayment {
        three_d_secure: Some(("any", &["new-device", "high-value"])),
        risk: &[
            ("Buyer Tier!", " gold "),
            ("blank", " "),
            ("payment_method_category", "true"),
            ("risk-_score--", "0.5"),
            ("!!", "true"),
        ],
        saved: Some(saved),
        ..new_payment()
    };
    let request = payment.request();
    assert_eq!(request.endpoint, "/v1/payment_intents");
    assert_eq!(
        fields(&request),
        "amount=2640
currency=usd
customer=cus_9
payment_method=pm_1
confirm=true
off_session=true
description=Chase Sets order ord_1
statement_descriptor_suffix=CHASESETS
transfer_group=payment:pay_1
payment_method_options[card][request_three_d_secure]=any
metadata[payment_id]=pay_1
metadata[buyer_account_id]=acc_1
metadata[order_ids]=ord_1
metadata[order_count]=1
metadata[payment_method_category]=true
metadata[explicit_payment_method_selection]=true
metadata[funds_strategy]=platform-held
metadata[transfer_group]=payment:pay_1
metadata[saved_checkout_instrument_id]=sci_1
metadata[saved_checkout_instrument_confirmation]=off-session-token
metadata[three_d_secure_requested]=any
metadata[three_d_secure_reason_codes]=new-device,high-value
metadata[buyer_tier]=gold
metadata[risk__score]=0.5
"
    );
    // Encoded as `URLSearchParams` does it.
    let start = "amount=2640&currency=usd&customer=cus_9&payment_method=pm_1&confirm=true\
                 &off_session=true&description=Chase+Sets+order+ord_1\
                 &statement_descriptor_suffix=CHASESETS&transfer_group=payment%3Apay_1\
                 &payment_method_options%5Bcard%5D%5Brequest_three_d_secure%5D=any&";
    assert!(request.body.starts_with(start), "{}", request.body);

    let present = NewPayment {
        saved: Some(Saved {
            customer: None,
            confirmation: "hosted",
            ..saved
        }),
        ..new_payment()
    };
    let present = fields(&present.request());
    assert!(present.contains("\ncustomer=cus_1\n"));
    assert!(present.contains("\noff_session=false\n"));

    // What may pay is what the method is, whatever the payment says of itself.
    for (category, types) in [
        (
            "bank-account",
            "allowed_payment_method_types[0]=us_bank_account\n",
        ),
        (
            "card",
            "allowed_payment_method_types[0]=card\nallowed_payment_method_types[1]=link\n",
        ),
    ] {
        let named = NewPayment {
            saved: Some(Saved {
                category: Some(category),
                ..saved
            }),
            ..payment
        };
        let named = fields(&named.request());
        let without = fields(&request);
        let (before, after) = without.split_once("confirm=true\n").unwrap();
        assert_eq!(named, format!("{before}{types}confirm=true\n{after}"));
    }
}

#[test]
fn a_checkout_session_is_the_incumbent_s_request() {
    let payment = NewPayment {
        order_ids: &["ord_1", "ord_2"],
        description: "Chase Sets checkout for 2 orders",
        three_d_secure: Some(("automatic", &[])),
        risk: &[("tier", "false")],
        consent: Some(("spc_1", "Save this payment method.")),
        ..new_payment()
    };
    let request = payment.request();
    assert_eq!(request.endpoint, "/v1/checkout/sessions");
    assert_eq!(
        fields(&request),
        "mode=payment
ui_mode=elements
return_url=https://shop.example.test/account/payments/pay_1
allowed_payment_method_types[0]=card
allowed_payment_method_types[1]=link
client_reference_id=pay_1
line_items[0][quantity]=1
line_items[0][price_data][currency]=usd
line_items[0][price_data][unit_amount]=2640
line_items[0][price_data][product_data][name]=Chase Sets checkout for 2 orders
payment_intent_data[transfer_group]=payment:pay_1
payment_intent_data[statement_descriptor_suffix]=CHASESETS
customer=cus_1
payment_intent_data[metadata][payment_id]=pay_1
payment_intent_data[metadata][buyer_account_id]=acc_1
payment_intent_data[metadata][order_ids]=ord_1,ord_2
payment_intent_data[metadata][order_count]=2
payment_intent_data[metadata][payment_method_category]=card
payment_intent_data[metadata][explicit_payment_method_selection]=true
payment_intent_data[metadata][three_d_secure_requested]=automatic
payment_intent_data[setup_future_usage]=off_session
payment_intent_data[metadata][saved_payment_consent_id]=spc_1
metadata[saved_payment_consent_id]=spc_1
metadata[saved_payment_consent_text]=Save this payment method.
payment_intent_data[metadata][tier]=false
metadata[payment_id]=pay_1
metadata[buyer_account_id]=acc_1
metadata[order_ids]=ord_1,ord_2
metadata[order_count]=2
metadata[payment_method_category]=card
metadata[explicit_payment_method_selection]=true
metadata[three_d_secure_requested]=automatic
metadata[funds_strategy]=platform-held
metadata[transfer_group]=payment:pay_1
metadata[client_ip_collected]=true
metadata[user_agent_collected]=false
metadata[tier]=false
"
    );

    // Orders whose ids do not fit are counted, not named.
    let ids: Vec<String> = (0..20).map(|at| format!("ord_{at:030}")).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let bank = NewPayment {
        order_ids: &ids,
        method: "bank-account",
        // Nothing is asked of a card.
        three_d_secure: Some(("any", &[])),
        return_url: None,
        customer: None,
        saved: Some(Saved {
            id: "sci_1",
            reference: None,
            customer: None,
            confirmation: "hosted",
            category: Some("card"),
        }),
        ..new_payment()
    };
    let fields = fields(&bank.request());
    let named = ids[..14].join(",");
    for field in [
        "return_url=http://localhost/account/payments",
        "allowed_payment_method_types[0]=us_bank_account",
        // In the place a card's options have.
        "payment_intent_data[statement_descriptor_suffix]=CHASESETS\n\
         payment_method_options[us_bank_account][verification_method]=instant\n\
         payment_intent_data[metadata][payment_id]=pay_1",
        &format!("metadata[order_ids]={named}"),
        "metadata[order_count]=20",
        "metadata[order_ids_truncated]=true",
        "metadata[payment_method_category]=bank-account",
        "metadata[saved_checkout_instrument_id]=sci_1",
        "payment_intent_data[metadata][saved_checkout_instrument_confirmation]=hosted",
    ] {
        assert!(fields.contains(&format!("\n{field}\n")), "{field}");
    }
    assert!(!fields.contains("customer="));
    assert!(!fields.contains("types[1]"));
    assert!(!fields.contains("[card]"));
}

#[tokio::test]
async fn only_a_declined_card_proves_that_no_payment_was_made() {
    let key = "payments:payment:pay_1:create";
    let saved = Request {
        endpoint: "/v1/payment_intents",
        body: "amount=2640".into(),
    };
    let ask = async |s: &Stripe| s.create(&saved, key).await;
    let processing = ok(intent(json!({ "status": "processing" })));
    let (made, requests) = asking(&[processing], ask).await;
    let Ok(Created::Made(made)) = made else {
        panic!("{made:?}");
    };
    assert_eq!((made.kind, made.outcome), (Kind::Intent, Outcome::Pending));
    let sent = ("POST /v1/payment_intents", Some(key), "amount=2640");
    assert_eq!(parts(&requests[0]), sent);

    let declined = |more: Value| {
        let mut error = json!({
            "type": "card_error",
            "code": "card_declined",
            "payment_intent": { "id": "pi_1", "status": "requires_payment_method" },
        });
        let more = more.as_object().unwrap().clone();
        error.as_object_mut().unwrap().extend(more);
        json!({ "error": error }).to_string()
    };
    let answered = async |status: &str, body: &str| asking(&[reply(status, body)], ask).await.0;
    let refused = "402 Payment Required";
    let known = answered(refused, &declined(json!({}))).await;
    assert_eq!(known, Ok(Created::Declined("pi_1".into())));
    let kept = |id: &str, status: &str| json!({ "payment_intent": { "id": id, "status": status } });
    for more in [
        json!({ "type": "api_error" }),
        json!({ "payment_intent": null }),
        kept("pi_1", "requires_action"),
        kept("pi_", "requires_payment_method"),
        kept("pi_1/2", "requires_payment_method"),
    ] {
        let known = answered(refused, &declined(more.clone())).await;
        assert_eq!(known, Err(Error::Refused(402)), "{more}");
    }
    for (status, error) in [
        ("409 Conflict", Error::Refused(409)),
        ("500 Internal Server Error", Error::Refused(500)),
    ] {
        // Not even when it says that a card was declined.
        let known = answered(status, &declined(json!({}))).await;
        assert_eq!(known, Err(error));
    }
    // A refusal of the request is told from any other, and proves nothing of one before it.
    let bad = "400 Bad Request";
    let not_taken = |invalid| Ok(Created::NotTaken { invalid });
    for (error, invalid) in [
        (json!({ "type": "invalid_request_error" }), true),
        (
            json!({ "type": "invalid_request_error", "payment_intent": null }),
            true,
        ),
        (
            json!({ "type": "invalid_request_error", "payment_intent": { "id": "pi_1" } }),
            false,
        ),
        (json!({ "type": "idempotency_error" }), false),
        (json!({}), false),
        (json!("invalid_request_error"), false),
    ] {
        let known = answered(bad, &json!({ "error": error }).to_string()).await;
        assert_eq!(known, not_taken(invalid), "{error}");
    }
    assert_eq!(answered(bad, "Bad Request").await, not_taken(false));
    let known = answered(bad, &declined(json!({}))).await;
    assert_eq!(known, not_taken(false));
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{".to_owned();
    assert_eq!(asking(&[cut], ask).await.0, Err(Error::Unreachable));
    let other = asking(&[ok(json!({}))], ask).await.0;
    assert_eq!(other, Err(Error::Unreadable));

    let checkout = Request {
        endpoint: "/v1/checkout/sessions",
        body: "mode=payment".into(),
    };
    let ask = async |s: &Stripe| s.create(&checkout, key).await;
    let (made, requests) = asking(&[ok(session(json!({})))], ask).await;
    let Ok(Created::Made(made)) = made else {
        panic!("{made:?}");
    };
    assert_eq!((made.kind, made.outcome), (Kind::Session, Outcome::Pending));
    let sent = ("POST /v1/checkout/sessions", Some(key), "mode=payment");
    assert_eq!(parts(&requests[0]), sent);
    let other = asking(&[ok(intent(json!({})))], ask).await.0;
    assert_eq!(other, Err(Error::Unreadable));
}

#[test]
fn the_creation_requests_are_the_incumbent_s() {
    let gateway = include_str!("../../../../stripe-payments/index.ts").replace("\r\n", "\n");
    let written = |from: &str, until: &str| {
        let start = gateway.find(from).unwrap();
        fnv(&gateway[start..start + gateway[start..].find(until).unwrap()])
    };
    // `creation.rs` writes out these fields and their order. It must follow a change here.
    let request = written(
        "  function replayablePaymentRequest(",
        "  async function sendReplayablePayment(",
    );
    assert_eq!(request, 0x214f_c314_5ecf_6d8f);
    let metadata = written(
        "function boundedOrderIdsMetadataValue(",
        "function disputeEvidenceEntries(",
    );
    assert_eq!(metadata, 0x13e9_9ba9_94eb_8e76);
    let options = written(
        "function orderMethodOptions(",
        "type MicrodepositNextAction = ",
    );
    assert_eq!(options, 0x98f0_d25c_cce7_af19);
    for text in [
        "DEFAULT_STRIPE_STATEMENT_DESCRIPTOR_SUFFIX = \"CHASESETS\";",
        "const STRIPE_METADATA_VALUE_MAX_LENGTH = 500;",
        "/detach`,\n        { method: \"POST\", body: toFormBody({}) },",
        "`/v1/charges/${encodeURIComponent(chargeReference)}`, {\n            method: \"GET\",",
        "\"payment_method_options[card][request_three_d_secure]\": \"any\",",
    ] {
        assert!(gateway.contains(text), "{text}");
    }
}

/// FNV-1a, to notice when a text these requests were written from changes.
pub(super) fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}
