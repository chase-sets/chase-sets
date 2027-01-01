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

#[test]
fn what_can_be_used_once_is_the_incumbent_s_request() {
    let payment = NewPayment {
        three_d_secure: Some(("any", &["new-device"])),
        risk: &[("tier", "gold")],
        consent: Some(("spc_1", "Save this payment method.")),
        return_url: Some(" https://shop.example.test/checkout/payments/pay_1 "),
        ..new_payment()
    };
    let form = |only_cards| Card { only_cards };
    let request = payment.with_card("ctoken_1", form(true)).unwrap();
    assert_eq!(request.endpoint, "/v1/payment_intents");
    assert_eq!(
        fields(&request),
        "amount=2640
currency=usd
capture_method=automatic
confirm=true
confirmation_token=ctoken_1
use_stripe_sdk=false
return_url=https://shop.example.test/checkout/payments/pay_1
description=Chase Sets order ord_1
statement_descriptor_suffix=CHASESETS
transfer_group=payment:pay_1
customer=cus_1
payment_method_options[card][request_three_d_secure]=any
metadata[payment_id]=pay_1
metadata[buyer_account_id]=acc_1
metadata[order_ids]=ord_1
metadata[order_count]=1
metadata[payment_method_category]=card
metadata[explicit_payment_method_selection]=true
metadata[funds_strategy]=platform-held
metadata[three_d_secure_requested]=any
metadata[three_d_secure_reason_codes]=new-device
metadata[tier]=gold
setup_future_usage=off_session
metadata[saved_payment_consent_id]=spc_1
metadata[saved_payment_consent_text]=Save this payment method.
allowed_payment_method_types[0]=card
"
    );
    // What pays is not shown.
    assert!(!format!("{request:?}").contains("ctoken_1"));
    let any = new_payment().with_card("ctoken_1", form(false)).unwrap();
    let any = fields(&any);
    assert!(!any.contains("allowed_payment_method_types"));
    assert!(!any.contains("setup_future_usage"));
    for nowhere in [None, Some(" ")] {
        let payment = NewPayment {
            return_url: nowhere,
            ..new_payment()
        };
        assert_eq!(payment.with_card("ctoken_1", form(true)), None);
    }

    let request = NewPayment {
        consent: None,
        ..payment
    }
    .with_grant("spt_1");
    assert_eq!(request.endpoint, "/v1/payment_intents");
    assert_eq!(
        fields(&request),
        "amount=2640
currency=usd
customer=cus_1
shared_payment_granted_token=spt_1
confirm=true
description=Chase Sets order ord_1
statement_descriptor_suffix=CHASESETS
transfer_group=payment:pay_1
payment_method_options[card][request_three_d_secure]=any
metadata[payment_id]=pay_1
metadata[buyer_account_id]=acc_1
metadata[order_ids]=ord_1
metadata[order_count]=1
metadata[payment_method_category]=card
metadata[explicit_payment_method_selection]=true
metadata[funds_strategy]=platform-held
metadata[transfer_group]=payment:pay_1
metadata[ucp_payment_handler]=stripe-shared-payment-token
metadata[three_d_secure_requested]=any
metadata[three_d_secure_reason_codes]=new-device
metadata[tier]=gold
"
    );
}

#[test]
fn a_card_token_is_the_incumbent_s() {
    let longest = format!("ctoken_{}", "a".repeat(200));
    for id in ["ctoken_1", "ctoken_a_B9", &longest] {
        assert!(is_card_token(id), "{id}");
    }
    let longer = format!("{longest}a");
    for id in [
        "",
        "ctoken_",
        "ctoken_a-b",
        "ctoken_a/b",
        " ctoken_1",
        "tok_1",
        &longer,
    ] {
        assert!(!is_card_token(id), "{id}");
    }
}

#[tokio::test]
async fn a_new_card_is_read_twice_at_most() {
    let told = |more: Value| {
        let mut token = json!({ "payment_method_preview": { "type": "card" } });
        let more = more.as_object().unwrap().clone();
        token.as_object_mut().unwrap().extend(more);
        ok(token)
    };
    let failing = || reply("500 Internal Server Error", "{}");
    let card = |only_cards| Some(Card { only_cards });
    let only = json!({ "metadata": { "allowed_payment_method_types": "card" } });
    let other = json!({ "metadata": { "allowed_payment_method_types": "link" } });
    let link = json!({ "payment_method_preview": { "type": "link" } });
    let bank = json!({ "payment_method_preview": { "type": "us_bank_account" } });
    let saved = json!({ "setup_future_usage": "off_session" });
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{".to_owned();
    for (saves, answers, known) in [
        (false, vec![told(json!({}))], card(false)),
        (false, vec![told(only.clone())], card(true)),
        (false, vec![told(other)], card(false)),
        (false, vec![told(link)], card(false)),
        (false, vec![told(bank)], None),
        // It is only saved if the buyer agreed here as well.
        (false, vec![told(saved.clone())], None),
        (true, vec![told(saved)], card(false)),
        (false, vec![ok(json!({}))], None),
        (false, vec![failing(), told(only.clone())], card(true)),
        (false, vec![String::new(), told(only)], card(true)),
        (false, vec![failing(), failing()], None),
        (false, vec![reply("404 Not Found", "{}")], None),
        // It answered, so it is not asked again.
        (false, vec![cut], None),
    ] {
        let ask = async |s: &Stripe| s.card("ctoken_1", saves).await;
        let (told, requests) = asking(&answers, ask).await;
        assert_eq!(told, known, "{answers:?}");
        assert_eq!(requests.len(), answers.len());
        for request in &requests {
            let read = ("GET /v1/confirmation_tokens/ctoken_1", None, "");
            assert_eq!(parts(request), read);
        }
    }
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
            "message": "Your card was declined.",
            "payment_intent": { "id": "pi_1", "status": "requires_payment_method" },
        });
        let more = more.as_object().unwrap().clone();
        error.as_object_mut().unwrap().extend(more);
        json!({ "error": error }).to_string()
    };
    let answered = async |status: &str, body: &str| asking(&[reply(status, body)], ask).await.0;
    let refused = "402 Payment Required";
    let known = answered(refused, &declined(json!({}))).await;
    let card = |code: Option<&str>, message: &str| {
        Ok(Created::Declined(Declined {
            reference: "pi_1".into(),
            code: code.map(str::to_owned),
            message: message.into(),
        }))
    };
    let said = "Your card was declined.";
    assert_eq!(known, card(Some("card_declined"), said));
    for code in [json!(null), json!("Not a code"), json!("9"), json!(7)] {
        let known = answered(refused, &declined(json!({ "code": code }))).await;
        assert_eq!(known, card(None, said), "{code}");
    }
    let silent = answered(refused, &declined(json!({ "message": null }))).await;
    let status = "Stripe request failed with status 402.";
    assert_eq!(silent, card(Some("card_declined"), status));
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
    assert_eq!(asking(&[cut], ask).await.0, Err(Error::Unreadable));
    assert_eq!(
        asking(&[String::new()], ask).await.0,
        Err(Error::Unreachable)
    );

    // What an agent pays with is sent once, and nothing but a payment says what came of it.
    let ask = async |s: &Stripe| s.create_for_agent(&saved, key).await;
    for (status, body) in [
        (refused, declined(json!({}))),
        (
            bad,
            json!({ "error": { "type": "invalid_request_error" } }).to_string(),
        ),
    ] {
        let said: u16 = status[..3].parse().unwrap();
        let known = asking(&[reply(status, &body)], ask).await.0;
        assert_eq!(known, Err(Error::Refused(said)));
    }
    let made = asking(&[ok(intent(json!({})))], ask).await.0;
    assert_eq!(made.map(|made| made.reference), Ok("pi_1".to_owned()));
    let other = asking(&[ok(json!({}))], ask).await.0;
    assert_eq!(other, Err(Error::Unreadable));

    // What is recorded of a payment depends on what it is paid with, and why one failed is recorded of none.
    let told = ok(intent(json!({
        "status": "requires_payment_method",
        "client_secret": "pi_1_secret_1",
        "last_payment_error": { "code": "card_declined", "message": "Your card was declined." },
        "next_action": { "redirect_to_url": { "url": "https://bank.example.test/1" } },
    })));
    let told = &[told];
    let made = |created: Result<Created, Error>| match created {
        Ok(Created::Made(made)) => *made,
        other => panic!("{other:?}"),
    };
    let again = made(
        asking(told, async |s: &Stripe| s.create(&saved, key).await)
            .await
            .0,
    );
    let card = made(
        asking(told, async |s: &Stripe| {
            s.create_with_card(&saved, key).await
        })
        .await
        .0,
    );
    let agent = asking(told, ask).await.0.unwrap();
    for (made, has_secret, has_address) in [
        (again, true, true),
        (card, false, true),
        (agent, true, false),
    ] {
        assert_eq!(made.outcome, Outcome::Failed);
        assert_eq!((made.failure_code, made.failure_message), (None, None));
        assert_eq!(made.client_secret.is_some(), has_secret);
        assert_eq!(made.redirect_url.is_some(), has_address);
    }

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
    let card = written(
        "      if (input.confirmationTokenId) {",
        "      return sendReplayablePayment(input, window);",
    );
    assert_eq!(card, 0xdae3_1634_87b8_c0a5);
    let agent = written(
        "    async createAgenticPaymentSession(",
        "    async retrieveCheckoutSessionPaymentIntentReference(",
    );
    assert_eq!(agent, 0x0c84_743f_5a52_7746);
    let answers = written(
        "export function classifyPaymentCreateRejection(",
        "function mapWebhookEvent(",
    );
    assert_eq!(answers, 0xf7d4_e5a2_8ed1_a471);
    let invalid = written("function isInvalidRequest(", "\n}\n");
    assert_eq!(invalid, 0xb996_d7e5_304a_890c);
    let twice = written("async function readTwice<T>(", "\n}\n");
    assert_eq!(twice, 0x0e08_a333_16ef_d405);
    for text in [
        "DEFAULT_STRIPE_STATEMENT_DESCRIPTOR_SUFFIX = \"CHASESETS\";",
        "const STRIPE_METADATA_VALUE_MAX_LENGTH = 500;",
        "const FORM_METHODS_KEY = \"allowed_payment_method_types\";",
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
