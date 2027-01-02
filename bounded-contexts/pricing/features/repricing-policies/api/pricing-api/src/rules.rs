//! Whether a policy that was asked for is one a seller could still save: `parseRepricingPolicyState`
//! of `configuration-state.ts`. The TypeScript answers 500 for one it refuses.

use crate::{authored, configuration::is_time};
use chase_sets_pricing_repricing_round_planner::Rule;
use chase_sets_projection_runner::js;
use serde_json::Value;

pub fn is_policy(state: &Value) -> bool {
    let text = |name: &str| state[name].as_str();
    let starts = |name: &str, with: &str| text(name).is_some_and(|text| text.starts_with(with));
    let is_known = |status: &str| ["active", "paused", "deleted"].contains(&status);
    starts("policyId", "rpp_")
        && starts("accountId", "acc_")
        && text("name").is_some_and(|name| !js::trim(name).is_empty())
        && text("status").is_some_and(is_known)
        && is_time(&state["createdAt"])
        && is_time(&state["updatedAt"])
        && state["excludedListingIds"].is_array()
        && authored::kept(state).is_ok()
}

/// The rules of a policy that reads as one.
pub fn read(state: &Value) -> Option<Vec<Rule>> {
    let rules = state.get("rules")?.as_array()?;
    let rules = rules.iter().map(serde::Deserialize::deserialize);
    rules.collect::<Result<_, _>>().ok()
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
                (json!({ "type": "item-grading", "grading": "sealed-wrapper" }), true),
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
