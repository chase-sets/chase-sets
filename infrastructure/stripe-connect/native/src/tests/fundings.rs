use super::{asking, ok, reply};
use crate::{Error, fundings::*, payments::Hidden};
use serde_json::{Value, json};

const KEY: &str = "payments:wallet-funding:wfp_1:create";

fn new(saved: Option<Saved<'_>>) -> NewFunding<'_> {
    NewFunding {
        funding: "wfp_1",
        account: "acc_1",
        is_debit: false,
        amount: 2606,
        saved,
        idempotency_key: KEY,
    }
}

fn hidden(secret: &str) -> Option<Hidden> {
    Some(Hidden(secret.into()))
}

/// The bodies are what the incumbent's `toFormBody` makes of the same.
#[tokio::test]
async fn money_is_added_with_one_card_payment() {
    let head = "amount=2606&currency=usd&allowed_payment_method_types%5B0%5D=card\
                &description=Wallet+Funding+Payment";
    let tail = "&metadata%5Bpayment_id%5D=wfp_1&metadata%5Bpurpose%5D=wallet-funding\
                &metadata%5Bbuyer_account_id%5D=acc_1&metadata%5Border_ids%5D=\
                &metadata%5Border_count%5D=0&metadata%5Bpayment_method_category%5D=card\
                &metadata%5Bexplicit_payment_method_selection%5D=true\
                &payment_method_options%5Bcard%5D%5Brequest_three_d_secure%5D=any";
    let saved = |customer| Saved {
        reference: "pm_1",
        customer,
    };
    for (card, middle) in [
        (None, ""),
        (
            Some(saved(Some(" cus_1 "))),
            "&customer=cus_1&payment_method=pm_1",
        ),
        (Some(saved(Some(" "))), "&payment_method=pm_1"),
        (Some(saved(None)), "&payment_method=pm_1"),
    ] {
        let made =
            json!({ "id": "pi_1", "client_secret": " pi_1_secret ", "status": "requires_action" });
        let begin = async |s: &crate::Stripe| s.begin_funding(&new(card)).await;
        let (made, sent) = asking(&[ok(made)], begin).await;
        let right = Funding {
            reference: "pi_1".into(),
            client_secret: hidden("pi_1_secret"),
        };
        assert_eq!(made, Ok(right));
        assert!(sent[0].starts_with("POST /v1/payment_intents HTTP/1.1\r\n"));
        assert!(
            sent[0]
                .to_ascii_lowercase()
                .contains(&format!("idempotency-key: {KEY}\r\n"))
        );
        assert!(
            sent[0].ends_with(&format!("\r\n\r\n{head}{middle}{tail}")),
            "{}",
            sent[0]
        );
    }
}

#[tokio::test]
async fn a_debit_takes_only_a_bank_account_that_is_confirmed_at_once() {
    let saved = Saved {
        reference: "pm_1",
        customer: Some("cus_1"),
    };
    let debit = NewFunding {
        is_debit: true,
        ..new(Some(saved))
    };
    let body = "amount=2606&currency=usd&allowed_payment_method_types%5B0%5D=us_bank_account\
                &description=Wallet+Funding+Payment&customer=cus_1&payment_method=pm_1\
                &metadata%5Bpayment_id%5D=wfp_1&metadata%5Bpurpose%5D=wallet-funding\
                &metadata%5Bbuyer_account_id%5D=acc_1&metadata%5Border_ids%5D=\
                &metadata%5Border_count%5D=0&metadata%5Bpayment_method_category%5D=bank-account\
                &metadata%5Bexplicit_payment_method_selection%5D=true\
                &payment_method_options%5Bus_bank_account%5D%5Bverification_method%5D=instant";
    let made = json!({ "id": "pi_1", "client_secret": "s", "status": "requires_payment_method" });
    let begin = async |s: &crate::Stripe| s.begin_funding(&debit).await;
    let (made, sent) = asking(&[ok(made)], begin).await;
    assert!(made.is_ok());
    assert!(sent[0].ends_with(&format!("\r\n\r\n{body}")), "{}", sent[0]);
}

#[tokio::test]
async fn a_payment_nobody_can_name_is_not_known() {
    for (answer, error) in [
        (ok(json!({ "id": " " })), Error::Unreadable),
        (ok(json!({ "client_secret": "s" })), Error::Unreadable),
        (
            ok(json!({ "id": "pi_1", "client_secret": 5 })),
            Error::Unreadable,
        ),
        (ok(json!({ "id": "pi_1", "status": 5 })), Error::Unreadable),
        (reply("402 Payment Required", "{}"), Error::Refused(402)),
        (
            reply("500 Internal Server Error", "{}"),
            Error::Refused(500),
        ),
    ] {
        let begin = async |s: &crate::Stripe| s.begin_funding(&new(None)).await;
        assert_eq!(asking(&[answer], begin).await.0, Err(error));
    }
}

#[tokio::test]
async fn only_the_fundings_own_payment_tells_its_secret() {
    let named = json!({ "payment_id": "wfp_1", "purpose": "wallet-funding" });
    for (id, metadata, secret, told) in [
        ("pi_1", named.clone(), json!(" s "), Ok(hidden("s"))),
        ("pi_1", named.clone(), json!(""), Ok(hidden(""))),
        ("pi_1", named.clone(), Value::Null, Ok(None)),
        ("pi_1", named.clone(), json!(5), Err(Error::Unreadable)),
        ("pi_2", named.clone(), json!("s"), Ok(None)),
        ("pi_1", Value::Null, json!("s"), Ok(None)),
        (
            "pi_1",
            json!({ "payment_id": "wfp_2", "purpose": "wallet-funding" }),
            json!("s"),
            Ok(None),
        ),
        (
            "pi_1",
            json!({ "payment_id": "wfp_1" }),
            json!("s"),
            Ok(None),
        ),
    ] {
        let intent = json!({ "id": id, "metadata": metadata, "client_secret": secret });
        let ask = async |s: &crate::Stripe| s.funding_secret("wfp_1", "pi_1").await;
        let (found, sent) = asking(&[ok(intent)], ask).await;
        assert_eq!(found, told, "{id} {metadata} {secret}");
        assert!(sent[0].starts_with("GET /v1/payment_intents/pi_1 HTTP/1.1\r\n"));
    }
}
