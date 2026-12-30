//! What each rule of a policy says of shipping, beside what the seller's own orders say: `shippingTerms`
//! of `shipping-terms.ts`, with `readShippingEvidencePage` of `market-trades/read-model/shipping-evidence.ts`.

use crate::{
    Row, authored, policy, rules,
    suggestion::{self, Observed},
    text,
};
use chase_sets_api_mounts::{
    Failed,
    money::{amount, cents},
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_pricing_repricing_round_inputs::shipping::Order;
use chase_sets_pricing_repricing_round_planner::{
    CostSource, Guardrail, Rule, ShippingThreshold, Thresholds,
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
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

/// `shippingEdit`: what a seller sets of a rule's shipping.
#[derive(Debug)]
pub struct Edit {
    /// The version of the policy it was made for.
    pub revision: i64,
    rule: usize,
    is_enabled: bool,
    /// The threshold, and what an order below and above it costs.
    amounts: [Option<String>; 3],
}

const AMOUNTS: [&str; 3] = ["threshold", "costBelow", "costAbove"];

impl Edit {
    pub fn read(body: &Value) -> Option<Self> {
        let body = body.as_object()?;
        let is_known = |name: &str| {
            AMOUNTS.contains(&name) || ["revision", "ruleIndex", "enabled"].contains(&name)
        };
        if !body.keys().all(|name| is_known(name)) {
            return None;
        }
        // A whole number may be written with a point.
        let whole = |name: &str, least: f64| {
            let number = body.get(name);
            let is_one = authored::whole(number, least, authored::MOST_SAFE);
            Some(number.filter(|_| is_one)?.as_f64()? as i64)
        };
        let mut amounts = [None, None, None];
        for (name, amount) in AMOUNTS.into_iter().zip(&mut amounts) {
            let Some(given) = body.get(name) else {
                continue;
            };
            let given = js::trim(given.as_str()?);
            if !(1..=16).contains(&js::zod_length(given)) {
                return None;
            }
            *amount = Some(given.to_owned());
        }
        Some(Self {
            revision: whole("revision", 1.0)?,
            rule: usize::try_from(whole("ruleIndex", 0.0)?).ok()?,
            is_enabled: body.get("enabled")?.as_bool()?,
            amounts,
        })
    }

    /// The edit as it is read, by which it is known.
    pub fn told(&self) -> Value {
        let mut told = Map::from_iter([
            ("revision".to_owned(), self.revision.into()),
            ("ruleIndex".to_owned(), self.rule.into()),
            ("enabled".to_owned(), self.is_enabled.into()),
        ]);
        for (name, amount) in AMOUNTS.into_iter().zip(&self.amounts) {
            if let Some(amount) = amount {
                told.insert(name.to_owned(), amount.as_str().into());
            }
        }
        told.into()
    }

    /// `reviseShippingTerms`: the body of the policy with it. None where the rule cannot have it.
    pub fn revised(&self, policy: &Row) -> Option<Value> {
        let given = |name: &str| {
            let given = policy.get(name);
            given.filter(|_| !authored::is_falsy(given))
        };
        let mut rules = policy.get("rules")?.as_array()?.clone();
        let directive = rules.get_mut(self.rule)?.get_mut("directive")?;
        let directive = directive.as_object_mut()?;
        if authored::is_falsy(directive.get("currencyCode")) {
            return None;
        }

        let guardrails = directive.get("guardrails").and_then(Value::as_array);
        let mut guardrails = guardrails.cloned().unwrap_or_default();
        let is_own = |guard: &Value| guard["kind"] == "shipping-threshold-snap";
        let place = guardrails.iter().position(is_own);
        let prior = place.map(|place| &guardrails[place]);
        let mut guard = match self.guard(prior)? {
            Value::Object(guard) => guard,
            _ => return None,
        };
        guard.insert("enabled".into(), self.is_enabled.into());
        match place {
            Some(place) => guardrails[place] = guard.into(),
            None => guardrails.push(guard.into()),
        }
        directive.insert("guardrails".into(), guardrails.into());
        Some(json!({
            "name": given("name")?,
            "scope": given("scope")?,
            "maxChangesPerDay": given("maxChangesPerDay")?,
            "excludedListingIds": policy.get("excludedListingIds")?,
            "rules": rules,
        }))
    }

    /// The threshold there is, or the one the amounts make in its place.
    fn guard(&self, prior: Option<&Value>) -> Option<Value> {
        let [threshold, below, above] = &self.amounts;
        if self.amounts.iter().all(Option::is_none) {
            return prior.cloned();
        }
        // One threshold never takes the place of several.
        if prior.is_some_and(|prior| {
            let several = prior["thresholdsCents"].as_array();
            several.is_none_or(|several| several.len() > 1)
        }) {
            return None;
        }
        let threshold = threshold.as_deref().and_then(authored::unsigned)?;
        let mut guard = Map::from_iter([
            ("kind".to_owned(), "shipping-threshold-snap".into()),
            ("thresholdsCents".to_owned(), json!([threshold])),
        ]);
        let costs = match (below, above) {
            (None, None) => {
                guard.insert("costSource".into(), "orders".into());
                json!([])
            }
            (below, above) => json!([cents(below.as_deref()?)?, cents(above.as_deref()?)?]),
        };
        guard.insert("netCostCents".into(), costs);
        for (name, usual) in [("minimumSamples", 20), ("rangeBps", 1_000)] {
            let own = prior.and_then(|prior| prior.get(name));
            let own = own.filter(|own| !own.is_null()).cloned();
            guard.insert(name.into(), own.unwrap_or_else(|| usual.into()));
        }
        Some(guard.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn policy(guardrails: Value) -> Row {
        let directive = json!({ "currencyCode": "USD", "guardrails": guardrails, "terminal": 1 });
        let policy = json!({
            "name": "A", "scope": { "kind": "all-listings" }, "maxChangesPerDay": 5,
            "excludedListingIds": ["lst_1"], "rules": [{}, { "directive": directive }],
        });
        policy.as_object().unwrap().clone()
    }

    fn edit(change: Value) -> Option<Edit> {
        let mut edit = json!({ "revision": 3, "ruleIndex": 1, "enabled": true });
        for (name, value) in change.as_object().unwrap() {
            edit[name] = value.clone();
        }
        Edit::read(&edit)
    }

    #[test]
    fn an_edit_is_read_strictly() {
        let told = |change: Value| edit(change).map(|edit| js::stringify(&edit.told()));
        let amounts = json!({ "costAbove": "-0.50 ", "threshold": " 5", "revision": 3.0 });
        let known =
            r#"{"revision":3,"ruleIndex":1,"enabled":true,"threshold":"5","costAbove":"-0.50"}"#;
        assert_eq!(told(amounts).as_deref(), Some(known));
        for refused in [
            json!({ "revision": 0 }),
            json!({ "revision": 1.5 }),
            json!({ "revision": "3" }),
            json!({ "ruleIndex": -1 }),
            json!({ "enabled": 1 }),
            json!({ "enabled": null }),
            json!({ "threshold": null }),
            json!({ "threshold": 5 }),
            json!({ "threshold": " " }),
            json!({ "threshold": "0".repeat(17) }),
            json!({ "policyId": "rpp_1" }),
        ] {
            assert_eq!(told(refused.clone()), None, "{refused}");
        }
        assert!(Edit::read(&Value::Null).is_none());
        assert!(Edit::read(&json!([])).is_none());
    }

    #[test]
    fn an_edit_keeps_what_it_does_not_name() {
        let prior = json!({
            "kind": "shipping-threshold-snap", "thresholdsCents": [500], "netCostCents": [100, -50],
            "minimumSamples": 30, "rangeBps": 900, "enabled": true,
        });
        let other = json!({ "kind": "other" });
        let revised = |guardrails: Value, change: Value| {
            let revised = edit(change)?.revised(&policy(guardrails))?;
            Some(js::stringify(
                &revised["rules"][1]["directive"]["guardrails"],
            ))
        };
        let both = json!([prior, other]);
        let off = r#"[{"kind":"shipping-threshold-snap","thresholdsCents":[500],"netCostCents":[100,-50],"minimumSamples":30,"rangeBps":900,"enabled":false},{"kind":"other"}]"#;
        assert_eq!(
            revised(both.clone(), json!({ "enabled": false })).as_deref(),
            Some(off)
        );
        let orders = r#"[{"kind":"shipping-threshold-snap","thresholdsCents":[700],"costSource":"orders","netCostCents":[],"minimumSamples":30,"rangeBps":900,"enabled":true},{"kind":"other"}]"#;
        assert_eq!(
            revised(both.clone(), json!({ "threshold": "7.00" })).as_deref(),
            Some(orders)
        );
        let costs = json!({ "threshold": "7.0", "costBelow": "1.00", "costAbove": "-0.10" });
        let added = r#"[{"kind":"other"},{"kind":"shipping-threshold-snap","thresholdsCents":[700],"netCostCents":[100,-10],"minimumSamples":20,"rangeBps":1000,"enabled":true}]"#;
        assert_eq!(
            revised(json!([other]), costs.clone()).as_deref(),
            Some(added)
        );
        assert!(revised(Value::Null, costs).is_some());

        for (guardrails, change) in [
            (json!([]), json!({})),
            (
                both.clone(),
                json!({ "costBelow": "1.00", "costAbove": "1.00" }),
            ),
            (
                both.clone(),
                json!({ "threshold": "7.00", "costBelow": "1.00" }),
            ),
            (both.clone(), json!({ "threshold": "-7.00" })),
            (both.clone(), json!({ "ruleIndex": 0 })),
            (both, json!({ "ruleIndex": 2 })),
        ] {
            assert_eq!(revised(guardrails, change.clone()), None, "{change}");
        }
        // Several thresholds are turned off and on, and nothing else.
        for several in [json!("founder-usd"), json!([500, 900])] {
            let several =
                json!([{ "kind": "shipping-threshold-snap", "thresholdsCents": several }]);
            assert!(revised(several.clone(), json!({ "enabled": false })).is_some());
            assert_eq!(revised(several, json!({ "threshold": "7.00" })), None);
        }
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
