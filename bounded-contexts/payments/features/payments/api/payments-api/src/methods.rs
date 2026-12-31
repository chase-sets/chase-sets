//! The payment methods an account saved: `listSavedCheckoutInstruments` and `getSavedCheckoutInstrument`.

use crate::Row;
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Param, Pool, Session, Type};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use serde_json::{Value, json};

macro_rules! methods {
    ($rest:literal) => {
        concat!(
            "\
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
  provider_reference,
  provider_fingerprint
FROM payments_saved_checkout_instruments
WHERE account_id = $1",
            $rest
        )
    };
}

const SAVED: &str =
    methods!("\nORDER BY is_default DESC, readiness ASC, updated_at DESC, instrument_id ASC");
const ONE: &str = methods!("\n  AND instrument_id = $2");

/// The provider's names for the account and the method. Without them there is nothing to pay with.
const REFERENCES: [&str; 2] = ["provider_customer_reference", "provider_reference"];
/// Not told on either page.
const PRIVATE: [&str; 3] = [REFERENCES[0], REFERENCES[1], "provider_fingerprint"];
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

/// The same rows, as a transaction sees them.
pub async fn saved(session: &mut Session, account: &str) -> Result<Vec<Row>, Failed> {
    rows(session, SAVED, &[(&account, Type::TEXT)]).await
}

pub async fn one(session: &mut Session, account: &str, id: &str) -> Result<Option<Row>, Failed> {
    let of: [Param<'_>; 2] = [(&account, Type::TEXT), (&id, Type::TEXT)];
    Ok(rows(session, ONE, &of).await?.into_iter().next())
}

async fn rows(session: &mut Session, sql: &str, of: &[Param<'_>]) -> Result<Vec<Row>, Failed> {
    let rows = session.query(sql, of).await?;
    let rows = rows.iter().map(|row| node_row(row).map_err(|_| unread()));
    rows.collect()
}

/// Whether the provider knows the account and the method.
pub fn is_backed(row: &Row) -> bool {
    REFERENCES.iter().all(|field| {
        let reference = row.get(*field).and_then(Value::as_str);
        reference.is_some_and(|reference| !js::trim(reference).is_empty())
    })
}

impl View {
    /// `savedCheckoutInstrumentSnapshot`
    pub fn shown(self, mut row: Row) -> Option<Row> {
        let is_ready = row.get("readiness").is_some_and(|told| told == "ready");
        if self == Self::Checkout && !(is_ready && is_backed(&row)) {
            return None;
        }
        row.retain(|field, _| {
            let field = field.as_str();
            let is_managed = self == Self::Checkout && MANAGED.contains(&field);
            !PRIVATE.contains(&field) && !is_managed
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
            "provider_fingerprint": "print",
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
