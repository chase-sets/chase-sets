//! What each rule of a policy says of shipping, beside what the seller's own orders say: `shippingTerms`
//! of `shipping-terms.ts`, with `readShippingEvidencePage` of `market-trades/read-model/shipping-evidence.ts`.

use crate::{
    policy, rules,
    suggestion::{self, Observed},
    text,
};
use chase_sets_api_mounts::{
    Failed,
    money::amount,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_pricing_repricing_round_inputs::shipping::Order;
use chase_sets_pricing_repricing_round_planner::{
    CostSource, Guardrail, Rule, ShippingThreshold, Thresholds,
};
use serde_json::{Map, Value};
use std::collections::HashMap;

/// The last 500 orders of a seller in each currency that are settled whole, with what is known of
/// their postage.
const ORDERS: &str = "WITH recent AS MATERIALIZED ( \
        SELECT currency, candidate.order_id FROM unnest($2::text[]) AS scopes(currency) CROSS JOIN LATERAL ( \
            SELECT order_id, max(sold_at) AS sold FROM pricing_market_trades \
            WHERE seller_account_id = $1 AND currency_code = currency \
                AND sold_at BETWEEN $3::timestamptz - make_interval(hours => 24 * $4::integer) AND $3::timestamptz \
            GROUP BY order_id ORDER BY sold DESC, order_id LIMIT 500 \
        ) AS candidate \
    ), baskets AS ( \
        SELECT currency, order_id, \
            jsonb_agg(jsonb_build_object('lineId', line_id, 'sku', inventory_item_id, \
                'unitCents', (unit_price_amount * 100)::bigint, 'quantity', quantity, 'shipmentId', shipment_id) \
                ORDER BY line_id) AS lines, \
            array_agg(DISTINCT shipment_id) AS shipments \
        FROM recent JOIN pricing_market_trades USING (order_id) \
        GROUP BY currency, order_id \
        HAVING bool_and(seller_account_id = $1 AND currency_code IS NOT NULL AND currency_code = currency \
            AND NOT excluded AND settled_at IS NOT NULL AND settled_at <= $3::timestamptz \
            AND updated_at <= $3::timestamptz AND shipment_id IS NOT NULL AND sold_at IS NOT NULL \
            AND sold_at BETWEEN $3::timestamptz - make_interval(hours => 24 * $4::integer) AND $3::timestamptz) \
    ) SELECT currency, order_id, jsonb_build_object('lines', lines, \
        'facts', COALESCE((SELECT jsonb_agg(fact) FROM pricing_shipping_evidence \
            WHERE subject_id = baskets.order_id AND recorded_at <= $3::timestamptz), '[]'), \
        'postage', COALESCE((SELECT jsonb_agg(fact) FROM pricing_shipping_evidence \
            WHERE subject_id = ANY(baskets.shipments) AND recorded_at <= $3::timestamptz), '[]')) AS facts \
    FROM baskets ORDER BY currency, order_id";

/// What a seller's orders in one currency show.
#[derive(Default)]
struct Coverage {
    /// Orders that are settled whole, observed or not.
    eligible: usize,
    observed: Vec<Observed>,
    /// What a unit was sold for, and how many were.
    units: Vec<(i64, i64)>,
}

type Coverages = HashMap<String, Coverage>;

/// The terms of every rule that has a currency.
pub async fn terms(
    db: &Pool,
    account: &str,
    state: &Value,
    revision: i64,
) -> Result<Vec<Value>, Failed> {
    let rules = rules::read(state).ok_or_else(rows::unread)?;
    let mut currencies: Vec<&str> = Vec::new();
    for rule in &rules {
        let is_read = shipping(rule).is_none_or(|own| single(own).is_some());
        if let Some(currency) = currency(rule).filter(|_| is_read)
            && !currencies.contains(&currency)
        {
            currencies.push(currency);
        }
    }
    let coverages = if currencies.is_empty() {
        None
    } else {
        // The policy is worth showing without them.
        coverages(db, account, &currencies)
            .await
            .inspect_err(|error| {
                tracing::warn!(
                    r#type = "pricing.shipping-evidence.read-failed",
                    reason = %error,
                    "The orders behind a policy's shipping terms could not be read."
                );
            })
            .ok()
    };
    let told = rules.iter().enumerate().filter_map(|(place, rule)| {
        let currency = currency(rule)?;
        let mut told = terms_of(shipping(rule), currency, coverages.as_ref());
        told.insert("ruleIndex".into(), place.into());
        told.insert("revision".into(), revision.into());
        Some(told.into())
    });
    Ok(told.collect())
}

fn currency(rule: &Rule) -> Option<&str> {
    let currency = rule.directive.currency_code.as_deref();
    currency.filter(|currency| !currency.is_empty())
}

fn shipping(rule: &Rule) -> Option<&ShippingThreshold> {
    let mut guardrails = rule.directive.guardrails.iter();
    guardrails.find_map(|guardrail| match guardrail {
        Guardrail::ShippingThresholdSnap(own) => Some(own),
        _ => None,
    })
}

/// The threshold of a rule that has one, and none of a rule that has several.
fn single(own: &ShippingThreshold) -> Option<i64> {
    match &own.thresholds_cents {
        Thresholds::Cents(cents) => match cents[..] {
            [threshold] => Some(threshold),
            _ => None,
        },
        Thresholds::Preset(_) => None,
    }
}

async fn coverages(db: &Pool, account: &str, currencies: &[&str]) -> Result<Coverages, Failed> {
    let now = now();
    let days = policy::shipping_days(db, &now).await?;
    let of = [
        Bind::Text(account),
        Bind::Texts(currencies),
        Bind::Text(&now),
        Bind::Whole(days),
    ];
    let mut coverages = Coverages::new();
    for mut row in rows::all(db, ORDERS, &of).await? {
        let facts = row.remove("facts").unwrap_or_default();
        let currency = text(&row, "currency")?;
        let coverage = coverages.entry(currency.to_owned()).or_default();
        coverage.eligible += 1;
        // An order with a fact this port cannot read is not observed.
        let Ok(order) = serde_json::from_value::<Order>(facts) else {
            continue;
        };
        let Some(own) = order.net_shipping(account, currency) else {
            continue;
        };
        coverage.observed.push(Observed {
            order_id: text(&row, "order_id")?.to_owned(),
            subtotal: own.subtotal,
            net: own.net_cents,
        });
        let units = order
            .lines
            .iter()
            .map(|line| (line.unit_cents, line.quantity));
        coverage.units.extend(units);
    }
    Ok(coverages)
}

/// `shippingTerms` of one rule. What it leaves out is not known, or not of this kind of rule.
fn terms_of(
    own: Option<&ShippingThreshold>,
    currency: &str,
    coverages: Option<&Coverages>,
) -> Map<String, Value> {
    let is_on = own.is_none_or(|own| own.enabled != Some(false));
    let threshold = own.map(single);
    let mut told = Map::from_iter([
        ("currencyCode".to_owned(), currency.into()),
        ("enabled".to_owned(), is_on.into()),
        ("multiple".to_owned(), (threshold == Some(None)).into()),
    ]);
    let nothing = Coverage::default();
    let read = coverages.map(|all| all.get(currency).unwrap_or(&nothing));
    let mut tell = |name: &str, value: Value| {
        told.insert(name.into(), value);
    };
    let (own, threshold) = match (own, threshold.flatten()) {
        (Some(own), Some(threshold)) => (own, threshold),
        (Some(_), None) => return told,
        (None, _) => {
            for name in ["threshold", "costBelow", "costAbove"] {
                tell(name, "".into());
            }
            for name in ["observedBelow", "observedAbove"] {
                tell(name, Value::Null);
            }
            tell("evidenceUnavailable", false.into());
            let suggested = read.and_then(|read| suggestion::threshold(&read.observed));
            if let Some((threshold, [below, above])) = suggested {
                tell("suggestedThreshold", amount(threshold).into());
                tell("suggestedBelow", amount(below).into());
                tell("suggestedAbove", amount(above).into());
            }
            return told;
        }
    };
    let is_from_orders = own.cost_source == Some(CostSource::Orders);
    let cost = |side: usize| match own.net_cost_cents.get(side) {
        Some(cents) if !is_from_orders => amount(*cents),
        _ => String::new(),
    };
    tell("threshold", amount(threshold).into());
    tell("costBelow", cost(0).into());
    tell("costAbove", cost(1).into());
    let is_unknown = is_from_orders && read.is_none();
    tell("evidenceUnavailable", is_unknown.into());
    let bands = read.map(|read| suggestion::bands(&read.observed, threshold));
    let costs = bands.as_ref().and_then(|bands| bands.costs);
    for (side, name) in ["observedBelow", "observedAbove"].into_iter().enumerate() {
        tell(name, costs.map(|costs| amount(costs[side])).into());
    }
    if !is_from_orders {
        tell("costSource", "manual".into());
    } else if read.is_some() {
        let source = if costs.is_some() { "orders" } else { "waiting" };
        tell("costSource", source.into());
    }
    if let (Some(read), Some(bands)) = (read, bands) {
        tell("eligibleOrders", read.eligible.into());
        tell("observedOrders", read.observed.len().into());
        tell("belowOrders", bands.below.into());
        tell("aboveOrders", bands.above.into());
        if is_from_orders && is_on && costs.is_some() {
            // `nearbyShippingSamples`: units sold for a price near the threshold.
            let near = suggestion::half(threshold)..=threshold * 2;
            let sold = read.units.iter().filter(|(cents, _)| near.contains(cents));
            let sold: i64 = sold.map(|(_, units)| units).sum();
            let needed = own.minimum_samples as i64 - sold;
            if needed > 0 {
                tell("nearbySalesNeeded", needed.into());
                tell("nearbyMinimum", amount(*near.start()).into());
                tell("nearbyMaximum", amount(*near.end()).into());
            }
        }
    }
    told
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn own(change: Value) -> ShippingThreshold {
        let mut own = json!({
            "thresholdsCents": [500], "netCostCents": [100, -50], "minimumSamples": 20, "rangeBps": 1_000,
        });
        for (name, value) in change.as_object().unwrap() {
            own[name] = value.clone();
        }
        serde_json::from_value(own).unwrap()
    }

    fn from_orders() -> ShippingThreshold {
        own(json!({ "costSource": "orders", "netCostCents": [] }))
    }

    /// So many orders on each side of 5.00, of one unit each.
    fn read(each: i64) -> Coverages {
        let mut coverage = Coverage::default();
        for n in 0..each * 2 {
            let is_above = n % 2 == 1;
            let subtotal = if is_above { 500 } else { 499 };
            coverage.observed.push(Observed {
                order_id: format!("ord_{n}"),
                subtotal,
                net: if is_above { 450 } else { -8 },
            });
            coverage.units.push((if is_above { 1_001 } else { 250 }, 1));
        }
        coverage.eligible = coverage.observed.len() + 3;
        Coverages::from([("USD".to_owned(), coverage)])
    }

    fn told(own: Option<&ShippingThreshold>, coverages: Option<&Coverages>) -> Value {
        terms_of(own, "USD", coverages).into()
    }

    #[test]
    fn a_rule_with_several_thresholds_says_no_more() {
        for several in [
            json!({ "thresholdsCents": [500, 900], "netCostCents": [1, 2, 3], "enabled": false }),
            json!({ "thresholdsCents": "founder-usd", "netCostCents": [1, 2, 3, 4], "enabled": false }),
        ] {
            let expected = json!({ "currencyCode": "USD", "enabled": false, "multiple": true });
            assert_eq!(told(Some(&own(several)), Some(&read(20))), expected);
        }
    }

    #[test]
    fn a_rule_without_a_threshold_is_open_to_one() {
        let expected = json!({
            "currencyCode": "USD", "enabled": true, "multiple": false, "threshold": "", "costBelow": "",
            "costAbove": "", "evidenceUnavailable": false, "observedBelow": null, "observedAbove": null,
        });
        assert_eq!(told(None, None), expected);
        assert_eq!(told(None, Some(&read(20))), expected);
    }

    #[test]
    fn costs_a_seller_wrote_stand_beside_those_of_their_orders() {
        let mut expected = json!({
            "currencyCode": "USD", "enabled": true, "multiple": false, "threshold": "5.00", "costBelow": "1.00",
            "costAbove": "-0.50", "costSource": "manual", "evidenceUnavailable": false, "observedBelow": null,
            "observedAbove": null,
        });
        assert_eq!(told(Some(&own(json!({}))), None), expected);
        expected["eligibleOrders"] = 43.into();
        expected["observedOrders"] = 40.into();
        expected["belowOrders"] = 20.into();
        expected["aboveOrders"] = 20.into();
        expected["observedBelow"] = "-0.08".into();
        expected["observedAbove"] = "4.50".into();
        assert_eq!(told(Some(&own(json!({}))), Some(&read(20))), expected);
    }

    #[test]
    fn costs_of_orders_wait_until_there_are_enough() {
        let told = |own: &ShippingThreshold, each: Option<i64>| {
            let read = each.map(read);
            let told = told(Some(own), read.as_ref());
            let of = |name: &str| told.get(name).cloned();
            assert_eq!(of("costBelow"), Some("".into()));
            let needed = of("nearbySalesNeeded");
            (of("costSource"), of("evidenceUnavailable"), needed)
        };
        let (no, yes) = (Some(false.into()), Some(true.into()));
        assert_eq!(told(&from_orders(), None), (None, yes, None));
        let waiting = (Some("waiting".into()), no.clone(), None);
        assert_eq!(told(&from_orders(), Some(19)), waiting);
        // Those sold for 10.01 are not near 5.00.
        let known = (Some("orders".into()), no.clone(), None);
        assert_eq!(told(&from_orders(), Some(20)), known);
        let many = own(json!({ "costSource": "orders", "netCostCents": [], "minimumSamples": 25 }));
        let short = (Some("orders".into()), no, Some(5.into()));
        assert_eq!(told(&many, Some(20)), short);
        let off = own(json!({
            "costSource": "orders", "netCostCents": [], "minimumSamples": 25, "enabled": false,
        }));
        assert_eq!(told(&off, Some(20)), known);
    }
}
