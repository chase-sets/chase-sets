//! The payment methods an account saved: `listSavedCheckoutInstruments`.

use crate::Row;
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const SAVED: &str = "\
SELECT
  instrument_id,
  account_id,
  payment_method_category,
  provider,
  display_label,
  confirmation_experience,
  readiness,
  is_default,
  created_at,
  updated_at,
  allow_redisplay,
  consent_id,
  removed_at,
  provider_customer_reference,
  provider_reference
FROM payments_saved_checkout_instruments
WHERE account_id = $1
ORDER BY is_default DESC, readiness ASC, updated_at DESC, instrument_id ASC";

/// Not told on either page: the provider's names for the account and the method.
const REFERENCES: [&str; 2] = ["provider_customer_reference", "provider_reference"];
/// Only told to who manages the methods.
const MANAGED: [&str; 3] = ["allow_redisplay", "consent_id", "removed_at"];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum View {
    /// What a buyer can pay with now.
    Checkout,
    /// All there are, for the page that manages them.
    Management,
}

pub async fn list(db: &Pool, account: &str, view: View) -> Result<Answer, Failed> {
    let rows = all(db, SAVED, &[Bind::Text(account)]).await?;
    let items = rows.into_iter().filter_map(|row| view.shown(row));
    Ok(Answer::ok(json!({ "items": items.collect::<Vec<_>>() })))
}

impl View {
    /// `savedCheckoutInstrumentSnapshot`
    fn shown(self, mut row: Row) -> Option<Row> {
        let is_named = |field: &str| {
            let reference = row.get(field).and_then(Value::as_str);
            reference.is_some_and(|reference| !js::trim(reference).is_empty())
        };
        let is_ready = row.get("readiness").is_some_and(|told| told == "ready");
        let is_usable = is_ready && REFERENCES.iter().all(|field| is_named(field));
        if self == Self::Checkout && !is_usable {
            return None;
        }
        row.retain(|field, _| {
            let field = field.as_str();
            let is_managed = self == Self::Checkout && MANAGED.contains(&field);
            !REFERENCES.contains(&field) && !is_managed
        });
        Some(row)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(readiness: &str, customer: Value, reference: Value) -> Row {
        let row = json!({
            "instrument_id": "sci_1", "readiness": readiness, "consent_id": "cst_1",
            "provider_customer_reference": customer, "provider_reference": reference,
        });
        let Value::Object(row) = row else {
            unreachable!()
        };
        row
    }

    #[test]
    fn only_a_method_that_can_be_used_is_offered_at_checkout() {
        for (readiness, customer, reference, is_offered) in [
            ("ready", json!("cus_1"), json!("pm_1"), true),
            ("removed", json!("cus_1"), json!("pm_1"), false),
            ("ready", json!(null), json!("pm_1"), false),
            ("ready", json!("cus_1"), json!(" \u{feff}"), false),
        ] {
            let row = row(readiness, customer, reference);
            assert_eq!(View::Checkout.shown(row.clone()).is_some(), is_offered);
            assert!(View::Management.shown(row).is_some());
        }
    }

    #[test]
    fn the_provider_s_names_are_not_told() {
        let told = |view: View| {
            let told = view.shown(row("ready", json!("cus_1"), json!("pm_1")));
            told.unwrap().keys().cloned().collect::<Vec<_>>()
        };
        assert_eq!(told(View::Checkout), ["instrument_id", "readiness"]);
        assert_eq!(
            told(View::Management),
            ["instrument_id", "readiness", "consent_id"]
        );
    }
}
