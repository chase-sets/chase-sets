//! What a buyer pays, as Checkout was told of it: the queries of `integrations/payments`.

use crate::{Row, found, text};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all},
};
use chase_sets_event_store::Pool;
use serde_json::{Value, json};

pub(crate) const SUMMARY: &str = "\
SELECT payment_id, amount, currency_code, marketplace_checkout_fee_amount, status
FROM checkout_payment_summary_pages
WHERE payment_id = $1 AND buyer_account_id = $2";

pub(crate) const CONFIRMATION: &str = "\
SELECT
  payment.payment_id,
  payment.amount,
  payment.currency_code,
  payment.status,
  payment.processor_client_secret
FROM checkout_session_pages AS session
JOIN checkout_payment_summary_pages AS payment
  ON payment.payment_id = session.payment_id
WHERE session.session_id = $1
  AND session.buyer_account_id = $2";

pub(crate) const SAVED: &str = "\
SELECT
  instrument_id,
  payment_method_category,
  display_label,
  confirmation_experience,
  readiness,
  is_default,
  removed_at,
  created_at,
  updated_at
FROM checkout_payment_affordance_pages
WHERE account_id = $1
  AND checkout_eligible = true
  AND readiness = 'ready'
  AND removed_at IS NULL
ORDER BY is_default DESC, updated_at DESC, instrument_id ASC";

pub(crate) const NOT_FOUND: &str = "Payment summary not found.";

pub async fn summary(db: &Pool, buyer: &str, payment: &str) -> Result<Answer, Failed> {
    let rows = all(db, SUMMARY, &[Bind::Text(payment), Bind::Text(buyer)]).await?;
    Ok(found(rows.into_iter().next(), NOT_FOUND))
}

/// What confirms the payment of a buyer's own session.
pub async fn confirmation(
    db: &Pool,
    publishable_key: Option<&str>,
    buyer: &str,
    session: &str,
) -> Result<Answer, Failed> {
    let rows = all(db, CONFIRMATION, &[Bind::Text(session), Bind::Text(buyer)]).await?;
    let row = rows.into_iter().next();
    let row = row.map(|row| exposed(row, publishable_key)).transpose()?;
    Ok(found(row, NOT_FOUND))
}

/// `exposeCheckoutPaymentConfirmation`: a payment that waits for nothing has nothing to confirm it.
fn exposed(mut row: Row, publishable_key: Option<&str>) -> Result<Row, Failed> {
    let secret = row.get("processor_client_secret").and_then(Value::as_str);
    let is_named = secret.is_some_and(|secret| !secret.is_empty());
    let can_confirm = is_named && text(&row, "status")? == "pending-confirmation";
    if !can_confirm {
        row.insert("processor_client_secret".into(), Value::Null);
    }
    let key = publishable_key.filter(|_| can_confirm);
    row.insert("processor_publishable_key".into(), key.into());
    Ok(row)
}

/// The saved payment methods a checkout can use now.
pub async fn saved(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let items = all(db, SAVED, &[Bind::Text(account)]).await?;
    Ok(Answer::ok(json!({ "items": items })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_payment_that_waits_for_it_tells_what_confirms_it() {
        let named = json!("pi_1_words");
        for (status, stored, can_confirm) in [
            ("pending-confirmation", named.clone(), true),
            ("pending-confirmation", json!(""), false),
            ("pending-confirmation", Value::Null, false),
            ("captured", named.clone(), false),
        ] {
            let row = json!({ "status": status, "processor_client_secret": stored });
            let row = exposed(row.as_object().unwrap().clone(), Some("pk_1")).unwrap();
            let told = if can_confirm {
                (named.clone(), json!("pk_1"))
            } else {
                (Value::Null, Value::Null)
            };
            let shown = (
                row["processor_client_secret"].clone(),
                row["processor_publishable_key"].clone(),
            );
            assert_eq!(shown, told, "{status}");
        }
    }
}
