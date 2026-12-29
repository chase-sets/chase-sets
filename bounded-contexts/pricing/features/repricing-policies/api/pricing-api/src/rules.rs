//! Whether a policy that was asked for is one a seller could still save: `parseRepricingPolicyState`
//! of `configuration-state.ts`, which runs `domain.ts`'s create command over it. The TypeScript answers
//! 500 for one it refuses.

use crate::configuration::is_time;
use chase_sets_api_mounts::money::cents;
use chase_sets_pricing_repricing_round_planner::{
    Adjustment, Anchor, Band, Condition, CostSource, Directive, Document, Floor, Guardrail,
    Rounding, Rule, ShippingThreshold, Strata, Terminal, ThresholdPreset, Thresholds, goals,
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};
use std::collections::HashSet;

/// `REPRICING_POLICY_PERCENT_MAGNITUDE_CAP`
const MOST_PERCENT: f64 = 1_000.0;

pub fn is_policy(state: &Value) -> bool {
    let text = |name: &str| state[name].as_str();
    let starts = |name: &str, with: &str| text(name).is_some_and(|text| text.starts_with(with));
    let is_known = |status: &str| ["active", "paused", "deleted"].contains(&status);
    starts("policyId", "rpp_")
        && starts("accountId", "acc_")
        && text("name").is_some_and(is_said)
        && text("status").is_some_and(is_known)
        && is_time(&state["createdAt"])
        && is_time(&state["updatedAt"])
        && is_count(&state["maxChangesPerDay"], 500.0)
        && are_ids(&state["excludedListingIds"])
        && is_scope(&state["scope"])
        && are_rules(&state["rules"])
}

/// The rules of a policy that reads as one.
pub fn read(state: &Value) -> Option<Vec<Rule>> {
    let rules = state.get("rules")?.as_array()?;
    let rules = rules.iter().map(serde::Deserialize::deserialize);
    rules.collect::<Result<_, _>>().ok()
}

fn is_said(text: &str) -> bool {
    !js::trim(text).is_empty()
}

fn is_count(value: &Value, most: f64) -> bool {
    value
        .as_f64()
        .is_some_and(|count| is_whole(count, 1.0, most))
}

fn is_whole(number: f64, least: f64, most: f64) -> bool {
    number.fract() == 0.0 && (least..=most).contains(&number)
}

fn are_ids(ids: &Value) -> bool {
    let is_id = |id: &Value| id.as_str().is_some_and(is_said);
    ids.as_array().is_some_and(|ids| ids.iter().all(is_id))
}

fn is_scope(scope: &Value) -> bool {
    let some = |ids: &Value| are_ids(ids) && ids.as_array().is_some_and(|ids| !ids.is_empty());
    match scope["kind"].as_str() {
        Some("all-listings") => true,
        Some("catalog-filter") => some(&scope["categoryIds"]),
        Some("listing-set") => some(&scope["listingIds"]),
        _ => false,
    }
}

/// The last rule is the one without conditions.
fn are_rules(rules: &Value) -> bool {
    let Some(rules) = rules.as_array().filter(|rules| rules.len() <= 20) else {
        return false;
    };
    let last = rules.len().wrapping_sub(1);
    !rules.is_empty()
        && rules.iter().enumerate().all(|(place, rule)| {
            let rule: Option<Rule> = serde::Deserialize::deserialize(rule).ok();
            rule.is_some_and(|rule| {
                rule.conditions.is_empty() == (place == last)
                    && rule.conditions.iter().all(is_condition)
                    && is_directive(&rule.directive)
            })
        })
}

fn is_condition(condition: &Condition) -> bool {
    let is_some = |count: f64| count.fract() == 0.0 && count > 0.0;
    match condition {
        Condition::Category { category_id } => is_said(category_id),
        Condition::QuantityAtLeast { quantity } => is_some(*quantity),
        Condition::ListingAgeAtLeast { days } => is_some(*days),
        Condition::CompetingListingCountAtLeast { count } => is_some(*count),
        Condition::ScheduleWindow {
            days_of_week: days,
            start_time,
            end_time,
        } => {
            !days.is_empty()
                && days.iter().all(|day| is_whole(*day, 0.0, 6.0))
                && is_clock(start_time)
                && is_clock(end_time)
        }
        Condition::ItemGrading { .. }
        | Condition::CostBasisPresent
        | Condition::CostBasisAbsent => true,
    }
}

/// `HH:MM`
fn is_clock(text: &str) -> bool {
    let is_written = text.len() == 5
        && text.bytes().enumerate().all(|(at, byte)| match at {
            2 => byte == b':',
            _ => byte.is_ascii_digit(),
        });
    is_written && text[..2] < *"24" && text[3..] < *"60"
}

fn is_directive(directive: &Document<Directive>) -> bool {
    let currency = directive.currency_code.as_deref().map(js::trim);
    let currency = currency
        .filter(|code| code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_alphabetic()));
    let Some(floor) = floor(&directive.floor) else {
        return false;
    };
    let is_below = match &directive.ceiling {
        None => true,
        Some(Adjustment::Absolute { amount }) => price(amount).is_some_and(|most| floor < most),
        Some(Adjustment::Percent { percent }) => *percent > 0.0 && *percent <= MOST_PERCENT,
    };
    let is_offset = match &directive.offset {
        Adjustment::Percent { percent } => percent.abs() <= MOST_PERCENT,
        Adjustment::Absolute { amount } => cents(js::trim(amount)).is_some(),
    };
    let is_tolerance = match &directive.tolerance {
        Adjustment::Percent { percent } => (0.0..=MOST_PERCENT).contains(percent),
        Adjustment::Absolute { amount } => unsigned(amount).is_some(),
    };
    let is_rounding = match &directive.rounding {
        Rounding::None | Rounding::Charm => true,
        Rounding::Increment { increment_amount } => price(increment_amount).is_some(),
    };
    let is_terminal = match &directive.terminal {
        Terminal::Hold | Terminal::PriceAtFloor | Terminal::NotifyOnly => true,
        Terminal::Pause => {
            let reason = directive.json()["terminal"]["reason"].as_str();
            reason.is_some_and(is_said)
        }
        Terminal::FallbackPrice { amount } => price(amount).is_some_and(|price| price >= floor),
    };
    let is_moved = |most: f64| most > 0.0 && most <= 100.0;
    currency.is_some_and(|currency| are_guardrails(directive, currency))
        && are_anchors(directive)
        && is_below
        && is_offset
        && is_tolerance
        && is_rounding
        && is_terminal
        && directive.max_move_percent.is_none_or(is_moved)
}

/// `tryMoneyToCents`
fn unsigned(amount: &str) -> Option<i64> {
    let amount = js::trim(amount);
    cents(amount).filter(|_| !amount.starts_with('-'))
}

/// `normalizeMoneyAmount`
fn price(amount: &str) -> Option<i64> {
    unsigned(amount).filter(|cents| *cents > 0)
}

/// The least a floor can come to: `worstCaseRepricingFloorAmount` of `floor-resolution.ts`.
fn floor(floor: &Floor) -> Option<i64> {
    match floor {
        Floor::Absolute { amount } => price(amount),
        Floor::CostBasisPlusMargin {
            margin_percent,
            absolute_fallback_amount,
        } => {
            let is_margin = (0.0..=MOST_PERCENT).contains(margin_percent);
            price(absolute_fallback_amount).filter(|_| is_margin)
        }
    }
}

fn are_anchors(directive: &Document<Directive>) -> bool {
    let anchors = &directive.anchor_chain;
    let written = directive.json()["anchorChain"].as_array();
    let written = written.into_iter().flatten();
    (1..=5).contains(&anchors.len())
        && anchors
            .iter()
            .zip(written)
            .all(|(anchor, written)| is_anchor(anchor, written))
}

fn is_anchor(anchor: &Anchor, written: &Value) -> bool {
    let has = |name: &str| written.get(name).is_some();
    if let Anchor::LowestCompetingAsk { strata, band } = anchor {
        return match (strata, band) {
            (
                Some(Strata::Any),
                Some(Band {
                    min_percent_of_ground: least,
                }),
            ) => written["band"]["ground"] == "market-estimate" && (50.0..=100.0).contains(least),
            (Some(Strata::Hard), _) => !has("band"),
            (None, _) => !has("strata") && !has("band"),
            (Some(Strata::Any), None) => false,
        };
    }
    if has("strata") || has("band") {
        return false;
    }
    match anchor {
        Anchor::CompPercentile { percentile } => *percentile > 0.0 && *percentile < 100.0,
        Anchor::CurveObjective {
            goal_id,
            goal_version,
            parameters,
        } => is_goal(goal_id, *goal_version, parameters),
        _ => true,
    }
}

/// Every goal the planner knows can be chosen.
fn is_goal(id: &str, version: f64, given: &Map<String, Value>) -> bool {
    let mut goals = goals().iter();
    let Some(goal) = goals.find(|goal| goal.id == id && f64::from(goal.version) == version) else {
        return false;
    };
    let own = goal.parameters;
    let is_known = |name: &String| own.iter().any(|own| own.name == name);
    given.keys().all(is_known)
        && own.iter().all(|own| {
            let within = |value: f64| (own.minimum..=own.maximum).contains(&value);
            let given = given.get(own.name);
            given.is_none_or(|value| value.as_f64().is_some_and(within))
        })
}

fn are_guardrails(directive: &Document<Directive>, currency: &str) -> bool {
    let has_goal = || {
        let mut anchors = directive.anchor_chain.iter();
        anchors.any(|anchor| matches!(anchor, Anchor::CurveObjective { .. }))
    };
    let written = match directive.json().get("guardrails") {
        None => return true,
        Some(Value::Array(written)) => written,
        Some(_) => return false,
    };
    let mut seen = HashSet::new();
    let only = |written: &Value, names: &[&str]| {
        let mut keys = written.as_object().into_iter().flat_map(Map::keys);
        keys.all(|key| key == "kind" || names.contains(&key.as_str()))
    };
    directive
        .guardrails
        .iter()
        .zip(written)
        .all(|(guardrail, written)| {
            let is_first = seen.insert(written["kind"].as_str());
            is_first
                && match guardrail {
                    Guardrail::MarketEvidenceFloor {
                        percent_of_estimate: percent,
                    } => {
                        only(written, &["percentOfEstimate"])
                            && percent.is_some_and(|percent| (50.0..=100.0).contains(&percent))
                    }
                    Guardrail::HopelessForecastHold => only(written, &[]) && has_goal(),
                    Guardrail::ShippingThresholdSnap(own) => {
                        only(written, &SHIPPING) && is_shipping(own, written, currency)
                    }
                    Guardrail::Unregistered(_) => false,
                }
        })
}

const SHIPPING: [&str; 6] = [
    "enabled",
    "costSource",
    "thresholdsCents",
    "netCostCents",
    "minimumSamples",
    "rangeBps",
];

/// `settings` and `validateParameters` of `shipping-threshold-snap.ts`.
fn is_shipping(own: &ShippingThreshold, written: &Value, currency: &str) -> bool {
    let bands = match &own.thresholds_cents {
        Thresholds::Preset(ThresholdPreset::FounderUsd) => {
            currency.eq_ignore_ascii_case("USD").then_some(3)
        }
        Thresholds::Cents(cents) => {
            let is_rising = cents.windows(2).all(|pair| pair[0] < pair[1]);
            let is_read = (1..=16).contains(&cents.len()) && cents[0] >= 2 && is_rising;
            is_read.then_some(cents.len())
        }
    };
    let costs = &own.net_cost_cents;
    let is_priced = bands.is_some_and(|bands| match own.cost_source {
        Some(CostSource::Orders) => bands == 1 && costs.is_empty(),
        None => costs.len() == bands + 1,
    });
    let is_null = |name: &str| written.get(name).is_some_and(Value::is_null);
    is_priced
        && costs.iter().all(|cost| cost.abs() <= 1_000_000)
        && own.minimum_samples >= 20
        && (0..=10_000).contains(&own.range_bps)
        && !is_null("enabled")
        && !is_null("costSource")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn policy() -> Value {
        json!({
            "policyId": "rpp_1", "accountId": "acc_1", "name": "Mine", "scope": { "kind": "all-listings" },
            "excludedListingIds": [], "maxChangesPerDay": 250, "status": "active",
            "createdAt": "2026-12-01T10:00:00.000Z", "updatedAt": "2026-12-01T10:00:00.000Z",
            "rules": [
                { "conditions": [{ "type": "quantity-at-least", "quantity": 4 }], "directive": directive() },
                { "conditions": [], "directive": directive() },
            ],
        })
    }

    fn directive() -> Value {
        json!({
            "currencyCode": "USD", "anchorChain": [{ "source": "market-estimate" }],
            "offset": { "mode": "percent", "percent": -2.5 }, "floor": { "mode": "absolute", "amount": "1.00" },
            "ceiling": null, "tolerance": { "mode": "percent", "percent": 1 }, "rounding": { "mode": "none" },
            "maxMovePercent": 20, "terminal": { "kind": "hold" },
        })
    }

    fn with(name: &str, value: Value) -> Value {
        let mut policy = policy();
        let (of, last) = name.rsplit_once('/').unwrap();
        let of = policy.pointer_mut(of).unwrap();
        match of.as_array_mut() {
            Some(of) => of[last.parse::<usize>().unwrap()] = value,
            None => of[last] = value,
        }
        policy
    }

    /// Each value of a part of the policy, with whether it is one a seller can save.
    fn holds(name: &str, values: &[(Value, bool)]) {
        for (value, holds) in values {
            let policy = with(name, value.clone());
            assert_eq!(is_policy(&policy), *holds, "{name} {value}");
        }
    }

    #[test]
    fn a_policy_has_what_every_policy_has() {
        assert!(is_policy(&policy()));
        assert!(!is_policy(&Value::Null));
        holds(
            "/policyId",
            &[(json!("pol_1"), false), (Value::Null, false)],
        );
        holds("/accountId", &[(json!("rpp_1"), false)]);
        holds(
            "/name",
            &[(json!(" \u{feff}"), false), (json!(" A "), true)],
        );
        holds(
            "/status",
            &[(json!("deleted"), true), (json!("archived"), false)],
        );
        holds(
            "/createdAt",
            &[(Value::Null, false), (json!("soon"), false)],
        );
        holds("/updatedAt", &[(Value::Null, false)]);
        let counts = [(json!(1), true), (json!(500), true), (json!(0), false)];
        holds("/maxChangesPerDay", &counts);
        holds(
            "/maxChangesPerDay",
            &[(json!(501), false), (json!(1.5), false)],
        );
        let ids = [
            (json!(["lst_1"]), true),
            (json!([" "]), false),
            (Value::Null, false),
        ];
        holds("/excludedListingIds", &ids);
        holds(
            "/scope",
            &[
                (
                    json!({ "kind": "catalog-filter", "categoryIds": ["cat_1"] }),
                    true,
                ),
                (
                    json!({ "kind": "catalog-filter", "categoryIds": [] }),
                    false,
                ),
                (
                    json!({ "kind": "listing-set", "listingIds": ["lst_1"] }),
                    true,
                ),
                (json!({ "kind": "listing-set", "listingIds": [""] }), false),
                (json!({ "kind": "another" }), false),
                (Value::Null, false),
            ],
        );
    }

    #[test]
    fn the_last_rule_alone_has_no_conditions() {
        let rule =
            |conditions: Value| json!({ "conditions": conditions, "directive": directive() });
        let some = json!([{ "type": "cost-basis-absent" }]);
        holds(
            "/rules",
            &[
                (json!([rule(json!([]))]), true),
                (json!([]), false),
                (json!([rule(some.clone())]), false),
                (json!([rule(json!([])), rule(json!([]))]), false),
                (Value::Null, false),
            ],
        );
        let many = |count: usize| {
            let mut rules = vec![rule(some.clone()); count - 1];
            rules.push(rule(json!([])));
            Value::from(rules)
        };
        holds("/rules", &[(many(20), true), (many(21), false)]);
    }

    #[test]
    fn a_condition_says_something() {
        let window = |days: Value, from: &str, to: &str| json!({ "type": "schedule-window", "daysOfWeek": days, "startTime": from, "endTime": to });
        holds(
            "/rules/0/conditions/0",
            &[
                (json!({ "type": "category", "categoryId": "cat_1" }), true),
                (json!({ "type": "category", "categoryId": " " }), false),
                (json!({ "type": "item-grading", "grading": "raw" }), true),
                (json!({ "type": "cost-basis-present" }), true),
                (json!({ "type": "quantity-at-least", "quantity": 0 }), false),
                (
                    json!({ "type": "listing-age-at-least", "days": 1.5 }),
                    false,
                ),
                (json!({ "type": "listing-age-at-least", "days": 45 }), true),
                (
                    json!({ "type": "competing-listing-count-at-least", "count": -1 }),
                    false,
                ),
                (
                    json!({ "type": "competing-listing-count-at-least", "count": 3 }),
                    true,
                ),
                (window(json!([0, 6]), "00:00", "23:59"), true),
                (window(json!([]), "00:00", "23:59"), false),
                (window(json!([7]), "00:00", "23:59"), false),
                (window(json!([1]), "24:00", "23:59"), false),
                (window(json!([1]), "09:60", "23:59"), false),
                (window(json!([1]), "9:00", "23:59"), false),
                (window(json!([1]), "09:00", "23:59\n"), false),
                (json!({ "type": "another" }), false),
            ],
        );
    }

    #[test]
    fn a_directive_keeps_to_its_limits() {
        let of = |name: &str| format!("/rules/1/directive/{name}");
        let absolute = |amount: &str| json!({ "mode": "absolute", "amount": amount });
        let percent = |percent: f64| json!({ "mode": "percent", "percent": percent });
        let margin = |margin: f64, amount: &str| json!({ "mode": "cost-basis-plus-margin", "marginPercent": margin, "absoluteFallbackAmount": amount });
        for (name, values) in [
            (
                "currencyCode",
                vec![
                    (json!(" eur "), true),
                    (json!("EURO"), false),
                    (Value::Null, false),
                ],
            ),
            (
                "offset",
                vec![
                    (percent(-1_000.0), true),
                    (percent(1_000.5), false),
                    (absolute("-0.50"), true),
                    (absolute("a"), false),
                ],
            ),
            (
                "floor",
                vec![
                    (absolute("0.01"), true),
                    (absolute("0.00"), false),
                    (absolute("-1.00"), false),
                    (margin(0.0, "0.50"), true),
                    (margin(1_000.0, "0.50"), true),
                    (margin(-1.0, "0.50"), false),
                    (margin(1_001.0, "0.50"), false),
                    (margin(10.0, "0"), false),
                ],
            ),
            (
                "ceiling",
                vec![
                    (absolute("1.01"), true),
                    (absolute("1.00"), false),
                    (percent(150.0), true),
                    (percent(0.0), false),
                    (percent(1_001.0), false),
                ],
            ),
            (
                "tolerance",
                vec![
                    (percent(0.0), true),
                    (percent(-1.0), false),
                    (absolute("0"), true),
                    (absolute("-0.01"), false),
                ],
            ),
            (
                "rounding",
                vec![
                    (json!({ "mode": "charm" }), true),
                    (
                        json!({ "mode": "increment", "incrementAmount": "0.25" }),
                        true,
                    ),
                    (
                        json!({ "mode": "increment", "incrementAmount": "0.00" }),
                        false,
                    ),
                ],
            ),
            (
                "maxMovePercent",
                vec![
                    (Value::Null, true),
                    (json!(100), true),
                    (json!(0), false),
                    (json!(100.5), false),
                ],
            ),
            (
                "terminal",
                vec![
                    (json!({ "kind": "notify-only" }), true),
                    (json!({ "kind": "pause", "reason": "Too few sales" }), true),
                    (json!({ "kind": "pause", "reason": " " }), false),
                    (json!({ "kind": "pause" }), false),
                    (json!({ "kind": "fallback-price", "amount": "1.00" }), true),
                    (json!({ "kind": "fallback-price", "amount": "0.99" }), false),
                ],
            ),
        ] {
            holds(&of(name), &values);
        }
    }

    #[test]
    fn an_anchor_is_one_that_can_be_chosen() {
        let any = |band: Value| json!({ "source": "lowest-competing-ask", "strata": "any", "band": band });
        let band = |least: f64| json!({ "ground": "market-estimate", "minPercentOfGround": least });
        let goal = |id: &str, version: f64, parameters: Value| json!({ "source": "curve-objective", "goalId": id, "goalVersion": version, "parameters": parameters });
        holds(
            "/rules/1/directive/anchorChain/0",
            &[
                (json!({ "source": "last-sold" }), true),
                (json!({ "source": "last-sold", "strata": "hard" }), false),
                (json!({ "source": "market-estimate", "band": null }), false),
                (json!({ "source": "lowest-competing-ask" }), true),
                (
                    json!({ "source": "lowest-competing-ask", "strata": "hard" }),
                    true,
                ),
                (
                    json!({ "source": "lowest-competing-ask", "strata": null }),
                    false,
                ),
                (
                    json!({ "source": "lowest-competing-ask", "band": band(80.0) }),
                    false,
                ),
                (any(band(50.0)), true),
                (any(band(49.9)), false),
                (
                    any(json!({ "ground": "last-sold", "minPercentOfGround": 80 })),
                    false,
                ),
                (any(Value::Null), false),
                (
                    json!({ "source": "comp-percentile", "percentile": 99.5 }),
                    true,
                ),
                (
                    json!({ "source": "comp-percentile", "percentile": 0 }),
                    false,
                ),
                (
                    json!({ "source": "comp-percentile", "percentile": 100 }),
                    false,
                ),
                (
                    goal("target-horizon", 1.0, json!({ "horizonDays": 30 })),
                    true,
                ),
                (goal("target-horizon", 1.0, json!({})), true),
                (
                    goal("target-horizon", 1.0, json!({ "horizonDays": 366 })),
                    false,
                ),
                (goal("target-horizon", 1.0, json!({ "days": 30 })), false),
                (goal("target-horizon", 2.0, json!({})), false),
                (goal("another", 1.0, json!({})), false),
            ],
        );
        let anchors = |count: usize| Value::from(vec![json!({ "source": "last-sold" }); count]);
        let counts = [(anchors(5), true), (anchors(6), false), (anchors(0), false)];
        holds("/rules/1/directive/anchorChain", &counts);
    }

    #[test]
    fn a_guardrail_is_one_that_can_be_set() {
        let shipping = |change: Value| {
            let mut own = json!({
                "kind": "shipping-threshold-snap", "thresholdsCents": [500], "netCostCents": [100, -50],
                "minimumSamples": 20, "rangeBps": 1_000,
            });
            for (name, value) in change.as_object().unwrap() {
                own[name] = value.clone();
            }
            json!([own])
        };
        let hold = json!({ "kind": "hopeless-forecast-hold" });
        let floor =
            |percent: f64| json!({ "kind": "market-evidence-floor", "percentOfEstimate": percent });
        let founder = json!({ "thresholdsCents": "founder-usd", "netCostCents": [1, 2, 3, 4] });
        let from_orders = json!({ "costSource": "orders", "netCostCents": [] });
        holds(
            "/rules/1/directive/guardrails",
            &[
                (json!([]), true),
                (Value::Null, false),
                (json!([floor(50.0)]), true),
                (json!([floor(49.0)]), false),
                (json!([floor(60.0), floor(60.0)]), false),
                (
                    json!([{ "kind": "market-evidence-floor", "percentOfEstimate": 60, "a": 1 }]),
                    false,
                ),
                (json!([hold]), false),
                (json!([{ "kind": "another" }]), false),
                (shipping(json!({})), true),
                (shipping(json!({ "enabled": false })), true),
                (shipping(json!({ "enabled": null })), false),
                (shipping(json!({ "costSource": null })), false),
                (shipping(json!({ "a": 1 })), false),
                (shipping(founder.clone()), true),
                (shipping(from_orders), true),
                (shipping(json!({ "costSource": "orders" })), false),
                (
                    shipping(json!({ "thresholdsCents": [500, 500], "netCostCents": [1, 2, 3] })),
                    false,
                ),
                (
                    shipping(json!({ "thresholdsCents": [500, 900], "netCostCents": [1, 2, 3] })),
                    true,
                ),
                (shipping(json!({ "thresholdsCents": [1] })), false),
                (shipping(json!({ "thresholdsCents": [] })), false),
                (shipping(json!({ "netCostCents": [1] })), false),
                (shipping(json!({ "netCostCents": [1, 1_000_001] })), false),
                (shipping(json!({ "minimumSamples": 19 })), false),
                (shipping(json!({ "rangeBps": 10_001 })), false),
                (shipping(json!({ "rangeBps": -1 })), false),
            ],
        );
        let mut euros = with("/rules/1/directive/guardrails", shipping(founder));
        euros["rules"][1]["directive"]["currencyCode"] = "EUR".into();
        assert!(!is_policy(&euros));
        let mut goal = with("/rules/1/directive/guardrails", json!([hold]));
        goal["rules"][1]["directive"]["anchorChain"] = json!([{ "source": "curve-objective", "goalId": "hold-value", "goalVersion": 1, "parameters": {} }]);
        assert!(is_policy(&goal));
    }
}
