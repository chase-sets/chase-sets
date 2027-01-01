//! A Sell List and what its seller needs to confirm it: `queries.ts` of the Sell List and
//! `identity-queries.ts` of the cart.

use crate::{Row, listed_options, text, whole};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use serde_json::{Value, json};

pub(crate) const LINES: &str = "\
SELECT
  seller_account_id,
  line_id,
  line_type,
  offer_id,
  listing_id,
  buyer_account_id,
  buyer_display_name,
  offer_price_amount,
  offer_price_currency_code,
  offer_stream_version,
  listing_price_amount,
  listing_price_currency_code,
  listing_stream_version,
  catalog_catalog_item_id,
  product_id,
  item_title,
  item_subtitle,
  selected_options,
  product_summary,
  COALESCE(offer_terms.quantity_requested, quantity) AS quantity,
  fallback_mode,
  minimum_listing_price_amount,
  created_at,
  updated_at
FROM checkout_sell_list_line_pages
LEFT JOIN LATERAL (
  SELECT selected_offer.quantity_requested
  FROM checkout_sell_offer_pages AS selected_offer
  WHERE checkout_sell_list_line_pages.line_type = 'selected-offer'
    AND selected_offer.offer_id = checkout_sell_list_line_pages.offer_id
) AS offer_terms ON true
WHERE seller_account_id = $1
ORDER BY updated_at DESC, line_id ASC";

pub(crate) const CONFIRMATION: &str = "\
SELECT
  seller_account_id,
  confirmation_id,
  confirmed_at,
  readiness_evidence,
  seller_evidence,
  handoff_summary
FROM checkout_sell_list_confirmation_pages
WHERE seller_account_id = $1
ORDER BY confirmed_at DESC, confirmation_id DESC
LIMIT 1";

pub(crate) const READINESS: &str = "\
SELECT
  account_id,
  status,
  missing_requirements,
  updated_at
FROM checkout_sell_payout_readiness_pages
WHERE account_id = $1";

pub(crate) const ADDRESSES: &str = "\
SELECT
  shipping_address_id,
  account_id,
  label,
  recipient_name,
  company,
  line1,
  line2,
  city,
  state,
  postal_code,
  country,
  phone,
  email,
  is_default,
  updated_at::text AS updated_at
FROM checkout_ship_from_addresses
WHERE account_id = $1
  AND is_archived = false
ORDER BY is_default DESC, updated_at DESC, shipping_address_id ASC";

/// `Number.MAX_SAFE_INTEGER`
const MOST: i64 = 9_007_199_254_740_991;

/// What an account's Sell List holds, and the last confirmation it made of one.
pub async fn account(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let (items, count) = lines(db, account).await?;
    let latest = all(db, CONFIRMATION, &[Bind::Text(account)]).await?;
    let latest = latest.into_iter().next().map(confirmation);
    Ok(Answer::ok(json!({
        "items": items,
        "count": count,
        "latestConfirmation": latest,
    })))
}

/// The same for a list no account has. One that is not named has nothing in it.
pub async fn guest(db: &Pool, owner: Option<&str>) -> Result<Answer, Failed> {
    let (items, count) = match owner {
        Some(owner) => lines(db, owner).await?,
        None => (Vec::new(), 0),
    };
    Ok(Answer::ok(json!({ "items": items, "count": count })))
}

pub(crate) async fn lines(db: &Pool, owner: &str) -> Result<(Vec<Row>, i64), Failed> {
    let mut lines = all(db, LINES, &[Bind::Text(owner)]).await?;
    let mut count = 0;
    for line in &mut lines {
        mapped(line)?;
        count += whole(line, "quantity")?;
    }
    Ok((lines, count))
}

/// `mapSellListLine`
fn mapped(line: &mut Row) -> Result<(), Failed> {
    for column in ["offer_stream_version", "listing_stream_version"] {
        let version = line.get_mut(column).ok_or_else(unread)?;
        *version = stream_version(version)?;
    }
    for (column, other, usual) in [
        ("line_type", "selected-offer", "product"),
        ("fallback_mode", "create-listing", "none"),
    ] {
        if text(line, column)? != other {
            line.insert(column.into(), usual.into());
        }
    }
    listed_options(line);
    Ok(())
}

/// `streamVersion` of a `BIGINT`, which a row holds as text.
pub(crate) fn stream_version(stored: &Value) -> Result<Value, Failed> {
    let Some(stored) = stored.as_str() else {
        return Ok(Value::Null);
    };
    let version: Option<i64> = stored.parse().ok();
    let version = version.filter(|version| (1..=MOST).contains(version));
    version.map(Value::from).ok_or_else(unread)
}

/// `mapSellListConfirmation`
fn confirmation(mut row: Row) -> Row {
    if let Some(summary) = row.get_mut("handoff_summary")
        && !(summary.is_object() || summary.is_array())
    {
        *summary = json!({});
    }
    row
}

/// Whether an account can be paid for what it sells, as far as Settlement has told.
pub async fn payout_readiness(db: &Pool, account: &str) -> Result<Answer, Failed> {
    payout(db, account).await.map(Answer::ok)
}

pub(crate) async fn payout(db: &Pool, account: &str) -> Result<Value, Failed> {
    let rows = all(db, READINESS, &[Bind::Text(account)]).await?;
    Ok(match rows.into_iter().next() {
        Some(row) => Value::Object(readiness(row)?),
        None => json!({
            "account_id": account,
            "status": "not-started",
            "missing_requirements": ["provider-onboarding", "seller-agreement"],
            "updated_at": null,
        }),
    })
}

/// `mapPayoutReadiness`
fn readiness(mut row: Row) -> Result<Row, Failed> {
    if !["pending", "ready", "restricted"].contains(&text(&row, "status")?) {
        row.insert("status".into(), "not-started".into());
    }
    match row.get_mut("missing_requirements").ok_or_else(unread)? {
        Value::Array(missing) => missing.retain(Value::is_string),
        other => *other = json!([]),
    }
    Ok(row)
}

/// The addresses an account can ship from, its usual one first.
pub async fn ship_from_addresses(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let items = addresses(db, account).await?;
    Ok(Answer::ok(json!({ "items": items })))
}

pub(crate) async fn addresses(db: &Pool, account: &str) -> Result<Vec<Row>, Failed> {
    all(db, ADDRESSES, &[Bind::Text(account)]).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(value: Value) -> Row {
        let Value::Object(row) = value else {
            unreachable!()
        };
        row
    }

    fn told(version: Value, kind: &str, fallback: &str, options: Value) -> String {
        let mut line = row(json!({
            "line_type": kind, "offer_stream_version": version, "listing_stream_version": null,
            "selected_options": options, "fallback_mode": fallback,
        }));
        mapped(&mut line).unwrap();
        Value::Object(line).to_string()
    }

    #[test]
    fn a_line_is_told_in_the_words_there_are() {
        let options = json!([{ "optionId": "opt_1" }]);
        assert_eq!(
            told(json!("7"), "selected-offer", "create-listing", options),
            r#"{"line_type":"selected-offer","offer_stream_version":7,"listing_stream_version":null,"selected_options":[{"optionId":"opt_1"}],"fallback_mode":"create-listing"}"#
        );
        assert_eq!(
            told(Value::Null, "bundle", "", json!({ "a": 1 })),
            r#"{"line_type":"product","offer_stream_version":null,"listing_stream_version":null,"selected_options":[],"fallback_mode":"none"}"#
        );
    }

    #[test]
    fn a_version_no_stream_has_is_not_told() {
        for (stored, told) in [
            ("1", Ok(json!(1))),
            ("9007199254740991", Ok(json!(MOST))),
            ("9007199254740992", Err(unread())),
            ("0", Err(unread())),
            ("-1", Err(unread())),
        ] {
            assert_eq!(stream_version(&json!(stored)), told, "{stored}");
        }
        assert_eq!(stream_version(&Value::Null), Ok(Value::Null));
    }

    #[test]
    fn a_confirmation_always_has_a_summary() {
        for (stored, told) in [
            (json!({ "acceptedOfferCount": 1 }), None),
            (json!([1]), None),
            (Value::Null, Some(json!({}))),
            (json!("done"), Some(json!({}))),
        ] {
            let told = told.unwrap_or_else(|| stored.clone());
            let row = confirmation(row(json!({ "handoff_summary": stored })));
            assert_eq!(row["handoff_summary"], told);
        }
    }

    #[test]
    fn readiness_keeps_only_what_a_seller_can_act_on() {
        let told = |status: &str, missing: Value| {
            let row = row(json!({ "status": status, "missing_requirements": missing }));
            Value::Object(readiness(row).unwrap())
        };
        assert_eq!(
            told("restricted", json!(["a", 1, null])),
            json!({ "status": "restricted", "missing_requirements": ["a"] })
        );
        assert_eq!(
            told("closed", json!({ "a": 1 })),
            json!({ "status": "not-started", "missing_requirements": [] })
        );
    }
}
