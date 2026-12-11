//! Discovery offer-standing state and outbox effects for Marketplace availability
//! facts. A host must supply the same Discovery-owned transaction for all effects.

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const PAGE_SIZE: usize = 100;
const PROJECTION: &str = "discovery-market-projection";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    #[serde(rename = "type")]
    pub event_type: String,
    pub stream_version: i32,
    pub global_position: String,
    pub timing: Timing,
    pub data: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Timing {
    pub recorded_at: String,
}

#[derive(Debug)]
pub enum Failure<E> {
    InvalidEvent,
    InvalidRow,
    InvalidPage,
    Transaction(E),
}

/// The port represents a borrowed, already admitted projection transaction.
/// The writer owns outbox validation, persistence, replay scope and wake signals.
pub trait StandingTransaction {
    type Error;

    fn update(
        &mut self,
        sql: &'static str,
        account: &str,
        away: bool,
        version: i32,
    ) -> impl Future<Output = Result<bool, Self::Error>> + Send;

    fn submitted_after(
        &mut self,
        sql: &'static str,
        account: &str,
        cursor: &str,
    ) -> impl Future<Output = Result<Vec<String>, Self::Error>> + Send;

    fn load(
        &mut self,
        sql: &'static str,
        offer_id: &str,
    ) -> impl Future<Output = Result<Option<Value>, Self::Error>> + Send;

    fn record(
        &mut self,
        effect: Effect<'_>,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Effect<'a> {
    pub source_global_position: &'a str,
    pub projection_name: &'static str,
    pub patch_key: String,
    pub recorded_at: &'a str,
    pub patch: Value,
}

pub async fn project<T: StandingTransaction + Send>(
    tx: &mut T,
    event: &Event,
) -> Result<(), Failure<T::Error>> {
    let away = match event.event_type.as_str() {
        "marketplace.seller-listing-availability.offers-disabled" => true,
        "marketplace.seller-listing-availability.offers-enabled" => false,
        _ => return Ok(()),
    };
    let account = event
        .data
        .get("accountId")
        .and_then(Value::as_str)
        .ok_or(Failure::InvalidEvent)?;
    if !tx
        .update(TRANSITION, account, away, event.stream_version)
        .await
        .map_err(Failure::Transaction)?
    {
        return Ok(());
    }
    let mut cursor = String::new();
    loop {
        let ids = tx
            .submitted_after(SUBMITTED, account, &cursor)
            .await
            .map_err(Failure::Transaction)?;
        if ids.len() > PAGE_SIZE || ids.len() == PAGE_SIZE && ids.last() == Some(&cursor) {
            return Err(Failure::InvalidPage);
        }
        for id in &ids {
            if let Some(row) = tx.load(OFFER, id).await.map_err(Failure::Transaction)? {
                let patch = offer_patch(row, id).ok_or(Failure::InvalidRow)?;
                tx.record(Effect {
                    source_global_position: &event.global_position,
                    projection_name: PROJECTION,
                    patch_key: format!("offer-away:{id}"),
                    recorded_at: &event.timing.recorded_at,
                    patch,
                })
                .await
                .map_err(Failure::Transaction)?;
            }
        }
        if ids.len() < PAGE_SIZE {
            return Ok(());
        }
        cursor = ids.into_iter().last().expect("full page");
    }
}

fn offer_patch(mut offer: Value, expected_id: &str) -> Option<Value> {
    if offer["offer_id"].as_str()? != expected_id {
        return None;
    }
    let catalog_id = offer["catalog_catalog_item_id"].as_str()?;
    let topics = [format!("item:{catalog_id}"), "public:market".to_owned()];
    let active_account = match offer.get("buyer_account_status") {
        None | Some(Value::Null) => true,
        Some(status) => status.as_str()? == "active",
    };
    let version = match offer.get("offer_stream_version") {
        None | Some(Value::Null) => 1,
        Some(version) => version.as_i64()?,
    };
    let away = match offer.get("buyer_offers_away") {
        None | Some(Value::Null) => false,
        Some(away) => away.as_bool()?,
    };
    let visible = offer["status"].as_str()? == "submitted"
        && active_account
        && !away
        && !offer["price_currency_code"].is_null()
        && version > 0;
    let change = if visible {
        if !offer["selected_options"].is_array() {
            offer["selected_options"] = json!([]);
        }
        json!({"op": "upsert", "entity": "discovery.buyerOffer", "id": expected_id, "value": offer})
    } else {
        json!({"op": "remove", "entity": "discovery.buyerOffer", "id": expected_id})
    };
    Some(json!({
        "kind": "projection.patch", "context": "discovery", "projection": PROJECTION,
        "topics": topics, "changes": [change],
    }))
}

const TRANSITION: &str = "WITH previous AS (
  SELECT offers_away FROM discovery_buyer_offer_standing WHERE account_id = $1
), updated AS (
  INSERT INTO discovery_buyer_offer_standing (account_id, offers_away, away_stream_version)
  VALUES ($1, $2, $3)
  ON CONFLICT (account_id) DO UPDATE SET
    offers_away = EXCLUDED.offers_away, away_stream_version = EXCLUDED.away_stream_version
  WHERE discovery_buyer_offer_standing.away_stream_version < EXCLUDED.away_stream_version
  RETURNING account_id, offers_away
)
SELECT account_id FROM updated
WHERE offers_away <> COALESCE((SELECT offers_away FROM previous), FALSE)";

const SUBMITTED: &str = "SELECT offer_id
FROM discovery_offer_demand_matches
WHERE buyer_account_id = $1
  AND status = 'submitted'
  AND offer_id > $2
ORDER BY offer_id ASC
LIMIT 100";

const OFFER: &str = "SELECT
  offer.*,
  account.seller_slug AS buyer_slug,
  account.status AS buyer_account_status,
  COALESCE(standing.offers_away, FALSE) AS buyer_offers_away,
  account.seller_display_name AS buyer_display_name,
  account.average_rating_as_buyer::text AS buyer_average_rating,
  account.review_count_as_buyer AS buyer_review_count
FROM discovery_offer_demand_matches AS offer
INNER JOIN discovery_market_accounts AS account
  ON account.account_id = offer.buyer_account_id
LEFT JOIN discovery_buyer_offer_standing AS standing
  ON standing.account_id = offer.buyer_account_id
WHERE offer.offer_id = $1";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_an_offer_for_the_wrong_binding() {
        let row = json!({"offer_id": "off_foreign", "catalog_catalog_item_id": "cat_one"});
        assert!(offer_patch(row, "off_owned").is_none());
    }

    #[test]
    fn removes_an_away_offer_without_serializing_its_body() {
        let row = json!({
            "offer_id": "off_owned", "catalog_catalog_item_id": "cat_one",
            "status": "submitted", "buyer_offers_away": true, "price_currency_code": "USD",
            "offer_stream_version": 1, "buyer_display_name": "not in the removal patch"
        });
        let patch = offer_patch(row, "off_owned").unwrap();
        assert_eq!(patch["topics"], json!(["item:cat_one", "public:market"]));
        assert_eq!(
            patch["changes"],
            json!([
                {"op": "remove", "entity": "discovery.buyerOffer", "id": "off_owned"}
            ])
        );
    }
}
