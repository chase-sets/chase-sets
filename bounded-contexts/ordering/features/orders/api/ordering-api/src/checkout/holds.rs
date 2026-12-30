//! Whose a checkout is and what it holds in stock now, from Checkout's own events:
//! `createCheckoutBuyerReader` and `createCheckoutHoldReader`.

use super::asked::Asked;
use crate::changes::{Stop, history, unknown};
use chase_sets_event_store::{Pool, Stored};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::Value;

/// Units of one item that are kept for the checkout.
#[derive(Clone, Debug, PartialEq)]
pub struct Hold {
    pub id: String,
    pub seller: String,
    pub item: String,
    pub quantity: f64,
}

async fn events(checkout: &Pool, id: &str) -> Result<Vec<Stored>, Stop> {
    let stream = format!("checkout.session-{id}");
    history(&mut checkout.session().await?, &stream).await
}

/// `createCheckoutBuyerReader`: whose checkout this is, whatever its source or state. None is one that
/// Checkout does not know.
pub async fn buyer(checkout: &Pool, id: &str) -> Result<Option<String>, Stop> {
    Ok(started_for(&events(checkout, id).await?))
}

fn started_for(history: &[Stored]) -> Option<String> {
    let mut latest = history.iter().rev();
    let started = latest.find(|event| event.kind == "checkout.session.started")?;
    started.payload["buyerAccountId"]
        .as_str()
        .map(str::to_owned)
}

pub async fn read(checkout: &Pool, asked: &Asked, buyer: &str) -> Result<Vec<Hold>, Stop> {
    let history = events(checkout, &asked.checkout).await?;
    let now = match time::parse(&chase_sets_event_store::now()) {
        Parsed::Ms(now) => now,
        _ => return Err(unknown().into()),
    };
    held(&history, asked, buyer, now)
}

/// The holds of a checkout that is this buyer's and can still become orders.
fn held(history: &[Stored], asked: &Asked, buyer: &str, now: i64) -> Result<Vec<Hold>, Stop> {
    let (mut started, mut reserved) = (&Value::Null, &Value::Null);
    for event in history {
        match event.kind.as_str() {
            "checkout.session.started" => (started, reserved) = (&event.payload, &Value::Null),
            "checkout.session.reservations-recorded" => reserved = &event.payload["reservations"],
            "checkout.session.cancelled" | "checkout.session.orders-created" => {
                return Ok(Vec::new());
            }
            _ => {}
        }
    }
    let sells = match started["sourceType"].as_str() {
        Some("cart") => "cart-checkout",
        Some("buy-now") => "buy-now",
        _ => return Ok(Vec::new()),
    };
    let is_of_it = started["sessionId"] == *asked.checkout
        && started["buyerAccountId"] == buyer
        && sells == asked.source;
    if !is_of_it {
        return Ok(Vec::new());
    }
    let reserved = reserved.as_array().into_iter().flatten();
    let current = reserved.filter(|hold| {
        let until = hold["expiresAt"].as_str().map(time::parse);
        hold["status"] == "active" && matches!(until, Some(Parsed::Ms(until)) if until > now)
    });
    let holds = current.map(|hold| {
        let text = |name: &str| hold[name].as_str().map(str::to_owned);
        Some(Hold {
            id: text("holdId")?,
            seller: text("sellerAccountId")?,
            item: text("inventoryItemId")?,
            quantity: hold["quantity"].as_f64()?,
        })
    });
    let holds: Option<Vec<Hold>> = holds.collect();
    holds.ok_or_else(|| unknown().into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_checkout_has_the_holds_it_can_still_order() {
        let asked = |source: &str| {
            let body = json!({ "checkoutSessionId": "chk_1", "sourceType": source });
            Asked::read(&body, false).unwrap()
        };
        let event = |kind: &str, payload: Value| Stored {
            id: String::new(),
            version: 1,
            position: 1,
            kind: format!("checkout.session.{kind}"),
            payload,
            metadata: json!({}),
            performed_by_user_id: String::new(),
            for_account_id: String::new(),
        };
        let hold = |id: &str, status: &str, until: &str| {
            json!({
                "holdId": id, "sellerAccountId": "acc_s", "inventoryItemId": "itm_1", "quantity": 2,
                "status": status, "expiresAt": until,
            })
        };
        let started =
            json!({ "sessionId": "chk_1", "buyerAccountId": "acc_b", "sourceType": "cart" });
        let later = "2026-01-01T00:00:01.000Z";
        let reserved =
            |holds: Value| event("reservations-recorded", json!({ "reservations": holds }));
        let history = vec![
            event("started", started),
            reserved(json!([hold("hld_0", "active", later)])),
            reserved(json!([
                hold("hld_1", "active", later),
                hold("hld_2", "released", later),
                hold("hld_3", "active", "2026-01-01T00:00:00.000Z"),
            ])),
            event("payment-started", json!({})),
        ];
        let Parsed::Ms(now) = time::parse("2026-01-01T00:00:00.000Z") else {
            panic!("a time");
        };
        let held =
            |history: &[Stored], source, buyer| held(history, &asked(source), buyer, now).unwrap();
        let holds = held(&history, "cart-checkout", "acc_b");
        assert_eq!(holds.len(), 1);
        assert_eq!((holds[0].id.as_str(), holds[0].quantity), ("hld_1", 2.0));
        assert!(held(&history, "buy-now", "acc_b").is_empty());
        assert!(held(&history, "cart-checkout", "acc_c").is_empty());
        assert!(held(&[], "cart-checkout", "acc_b").is_empty());
        assert_eq!(started_for(&[]), None);
        for ended in ["cancelled", "orders-created"] {
            let mut history = history.clone();
            history.push(event(ended, json!({})));
            assert!(
                held(&history, "cart-checkout", "acc_b").is_empty(),
                "{ended}"
            );
            assert_eq!(started_for(&history).as_deref(), Some("acc_b"));
        }
    }
}
