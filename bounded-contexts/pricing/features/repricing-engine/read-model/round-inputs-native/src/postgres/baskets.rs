//! What each seller sold together, for the sellers whose rules mind the shipping
//! of an order. A port of `readShippingBaskets` and `readShippingEvidencePage`.

use std::collections::{BTreeMap, HashMap};

use chase_sets_pricing_repricing_round_planner::{
    CostSource, Document, Guardrail, Listing, Round, ShippingThreshold, sha256,
};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::{Value, json};
use tokio_postgres::types::Json;

use super::{before, column, rows};
use crate::shipping::Order;

/// The orders of the window that are whole: every line in it, none excluded and
/// all in one currency.
const BASKETS: &str = "WITH candidates AS MATERIALIZED (
       SELECT DISTINCT seller_account_id, order_id
       FROM pricing_market_trades
       WHERE seller_account_id = ANY($1)
         AND sold_at BETWEEN $2::text::timestamptz AND $3::text::timestamptz
     ), orders AS (
       SELECT seller_account_id, order_id, min(currency_code) AS currency_code,
         sum(unit_price_amount * quantity) AS total
       FROM candidates JOIN pricing_market_trades USING (seller_account_id, order_id)
       GROUP BY seller_account_id, order_id
       HAVING bool_and(NOT excluded AND currency_code IS NOT NULL AND sold_at IS NOT NULL
         AND sold_at BETWEEN $2::text::timestamptz AND $3::text::timestamptz
         AND updated_at <= $3::text::timestamptz AND unit_price_amount > 0)
         AND min(currency_code) = max(currency_code)
     ), baskets AS (
       SELECT orders.seller_account_id, orders.currency_code,
         (trade.unit_price_amount * 100)::bigint AS unit_cents,
         ((orders.total - trade.unit_price_amount) * 100)::bigint AS remaining_cents,
         sum(trade.quantity) AS units
       FROM orders JOIN pricing_market_trades AS trade USING (seller_account_id, order_id)
       GROUP BY orders.seller_account_id, orders.currency_code, trade.unit_price_amount, orders.total
     )
     SELECT seller_account_id, currency_code, jsonb_agg(jsonb_build_object(
         'unitCents', unit_cents, 'remainingCents', remaining_cents, 'units', units
       ) ORDER BY unit_cents, remaining_cents)
     FROM baskets
     GROUP BY seller_account_id, currency_code";
/// The last 500 orders of each seller and currency that are settled whole, with
/// what is known of their postage.
const ORDERS: &str = "WITH recent AS MATERIALIZED (
       SELECT seller, currency, candidate.order_id
       FROM unnest($1::text[], $2::text[]) AS scopes(seller, currency)
       CROSS JOIN LATERAL (
         SELECT order_id, max(sold_at) AS sold
         FROM pricing_market_trades
         WHERE seller_account_id = seller AND currency_code = currency
           AND sold_at BETWEEN $3::text::timestamptz AND $4::text::timestamptz
         GROUP BY order_id
         ORDER BY sold DESC, order_id
         LIMIT 500
       ) AS candidate
     ), orders AS (
       SELECT seller, currency, order_id,
         jsonb_agg(jsonb_build_object(
           'lineId', line_id, 'sku', inventory_item_id,
           'unitCents', (unit_price_amount * 100)::bigint, 'quantity', quantity,
           'shipmentId', shipment_id) ORDER BY line_id) AS lines,
         array_agg(DISTINCT shipment_id) AS shipments
       FROM recent JOIN pricing_market_trades USING (order_id)
       GROUP BY seller, currency, order_id
       HAVING bool_and(seller_account_id = seller
         AND currency_code IS NOT NULL AND currency_code = currency AND NOT excluded
         AND settled_at IS NOT NULL AND settled_at <= $4::text::timestamptz
         AND updated_at <= $4::text::timestamptz AND shipment_id IS NOT NULL
         AND sold_at IS NOT NULL
         AND sold_at BETWEEN $3::text::timestamptz AND $4::text::timestamptz)
     )
     SELECT seller, currency, jsonb_build_object(
       'lines', lines,
       'facts', COALESCE((
         SELECT jsonb_agg(fact)
         FROM pricing_shipping_evidence
         WHERE subject_id = orders.order_id AND recorded_at <= $4::text::timestamptz
       ), '[]'),
       'postage', COALESCE((
         SELECT jsonb_agg(fact)
         FROM pricing_shipping_evidence
         WHERE subject_id = ANY(orders.shipments) AND recorded_at <= $4::text::timestamptz
       ), '[]'))
     FROM orders
     ORDER BY seller, currency, order_id";

/// `ShippingBaskets` of each seller and currency in the `days` before `at`.
pub(super) async fn read(
    handler: &Handler<'_>,
    rounds: &[Document<Round>],
    at: &str,
    days: i32,
) -> Result<HashMap<(String, String), Value>, Error> {
    // Whether each seller's own orders say what shipping costs.
    let mut sellers = BTreeMap::new();
    for listing in rounds.iter().flat_map(|round| &round.listings) {
        for own in thresholds(listing) {
            let from_orders = sellers.entry(&listing.seller_account_id).or_insert(false);
            *from_orders |= own.cost_source == Some(CostSource::Orders);
        }
    }
    if sellers.is_empty() {
        return Ok(HashMap::new());
    }
    let since = before(at, days.into())?;
    let accounts: Vec<_> = sellers.keys().collect();
    let found = rows(handler, BASKETS, &[&accounts, &since, &at]).await?;
    let found = found
        .iter()
        .map(|row| Ok(((column(row, 0)?, column(row, 1)?), column(row, 2)?)))
        .collect::<Result<Vec<((String, String), Value)>, Error>>()?;
    let mut observed: HashMap<_, _> = found
        .iter()
        .filter(|((seller, _), _)| sellers[seller])
        .map(|(scope, _)| (scope.clone(), (Vec::new(), Vec::new())))
        .collect();
    if !observed.is_empty() {
        let (accounts, currencies): (Vec<_>, Vec<_>) = observed.keys().cloned().unzip();
        let orders = rows(handler, ORDERS, &[&accounts, &currencies, &since, &at]).await?;
        for row in &orders {
            let scope: (String, String) = (column(row, 0)?, column(row, 1)?);
            // An order with a fact this port cannot read is not observed.
            let Ok(Json(order)) = row.try_get::<_, Json<Order>>(2) else {
                continue;
            };
            let Some(own) = order.net_shipping(&scope.0, &scope.1) else {
                continue;
            };
            let (observations, samples) = observed.entry(scope).or_default();
            observations.push(json!({ "subtotal": own.subtotal, "netCents": own.net_cents }));
            samples.extend(order.lines.iter().map(|line| {
                json!({
                    "unitCents": line.unit_cents,
                    "remainingCents": own.subtotal - line.unit_cents,
                    "units": line.quantity,
                })
            }));
        }
    }

    Ok(found
        .into_iter()
        .map(|(scope, samples)| {
            let (seller, currency) = &scope;
            let mut basket = json!({
                "sellerAccountId": seller,
                "currencyCode": currency,
                "samples": samples,
            });
            let version = match observed.remove(&scope) {
                Some((observations, own)) => {
                    let version = sha256(&json!([seller, currency, samples, observations, own]));
                    basket["observations"] = observations.into();
                    basket["observedSamples"] = own.into();
                    version
                }
                None => sha256(&json!([seller, currency, samples])),
            };
            basket["version"] = version.into();
            (scope, basket)
        })
        .collect())
}

/// The baskets of a listing's seller in the currency of its price, as it is spelled.
pub(super) fn of(baskets: &HashMap<(String, String), Value>, listing: &Listing) -> Value {
    let currency = listing.price_currency_code.clone().unwrap_or_default();
    let own = baskets.get(&(listing.seller_account_id.clone(), currency));
    own.cloned().unwrap_or_default()
}

/// Whether any rule of a listing's policy minds a shipping threshold.
pub(super) fn prices_shipping(listing: &Listing) -> bool {
    thresholds(listing).next().is_some()
}

fn thresholds(listing: &Listing) -> impl Iterator<Item = &ShippingThreshold> {
    let guardrails = listing
        .rules
        .iter()
        .flat_map(|rule| &rule.directive.guardrails);
    guardrails.filter_map(|guardrail| match guardrail {
        Guardrail::ShippingThresholdSnap(own) if guardrail.uses_shipping() => Some(own),
        _ => None,
    })
}
