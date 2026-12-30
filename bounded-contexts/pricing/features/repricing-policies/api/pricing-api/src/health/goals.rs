//! What a seller may have a policy aim for, and with which parameters: `selectableGoalChoices`,
//! `validateGoalParameterRequests` and `buildCandidateBody` of `goal-comparison.ts`.

use crate::economics::Economics;
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_pricing_economics_resolver::Request;
use chase_sets_pricing_repricing_round_planner::{Goal, goals, money};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

const MOST_SAFE: f64 = 9_007_199_254_740_991.0;

/// The listing whose Economics stand for all of a policy's.
const LISTING: &str = "SELECT inventory_item_id, catalog_catalog_item_id, price_amount::text, price_currency_code \
    FROM pricing_market_listing_inputs AS listing \
    WHERE seller_account_id = $1 AND status = 'active' \
        AND ($2::text = 'all-listings' \
            OR ($2::text = 'listing-set' AND listing_id = ANY($3::text[])) \
            OR ($2::text = 'catalog-filter' AND EXISTS ( \
                SELECT 1 FROM pricing_catalog_item_inputs AS item \
                WHERE item.catalog_item_id = listing.catalog_catalog_item_id AND item.category_ids && $3::text[]))) \
        AND NOT (listing_id = ANY($4::text[])) \
    ORDER BY catalog_catalog_item_id, product_id, listing_id LIMIT 1";

/// A goal with the parameters it is compared by.
#[derive(Clone, Debug)]
pub struct Choice {
    pub goal: &'static Goal,
    pub parameters: Map<String, Value>,
}

impl Choice {
    fn usual(goal: &'static Goal) -> Self {
        let parameters = goal.parameters.iter();
        Self {
            goal,
            parameters: parameters
                .map(|own| (own.name.to_owned(), own.default.into()))
                .collect(),
        }
    }

    fn key(&self) -> String {
        format!("{}@{}", self.goal.id, self.goal.version)
    }

    /// `GoalChoice`, where `economics` are those of the policy's listings.
    pub fn told(&self, economics: &Value) -> Value {
        let schema = self.goal.parameters.iter();
        let schema: Map<String, Value> = schema
            .map(|own| {
                let bounds = json!({ "default": own.default, "minimum": own.minimum, "maximum": own.maximum });
                (own.name.to_owned(), bounds)
            })
            .collect();
        json!({
            "goalId": self.goal.id,
            "goalVersion": self.goal.version,
            "lifecycle": "selectable",
            "parameterSchema": schema,
            "parameters": self.parameters,
            "requiredCurveFeatures": self.goal.required_curve_features,
            "requiresEconomics": self.goal.requires_economics,
            "economics": if self.goal.requires_economics { economics } else { &Value::Null },
        })
    }

    /// `buildCandidateBody` of a policy with one rule: the same policy with this goal as its one anchor.
    pub fn candidate(&self, body: &Value) -> Option<Value> {
        let mut body = body.clone();
        let directive = body.pointer_mut("/rules/0/directive")?.as_object_mut()?;
        let anchor = json!({
            "source": "curve-objective",
            "goalId": self.goal.id,
            "goalVersion": self.goal.version,
            "parameters": self.parameters,
        });
        directive.insert("anchorChain".into(), json!([anchor]));
        Some(body)
    }
}

/// Every goal, with the parameters asked for or else its usual ones. An error is what to tell of each
/// request that cannot be followed.
pub fn asked(requests: &[Value]) -> Result<Vec<Choice>, Vec<String>> {
    let mut choices: Vec<Choice> = goals().iter().map(Choice::usual).collect();
    let mut seen = Vec::new();
    let mut errors = Vec::new();
    for request in requests {
        let version = request["goalVersion"].as_f64();
        let version = version.filter(|own| own.fract() == 0.0 && own.abs() <= MOST_SAFE);
        let (Some(id), Some(version)) = (request["goalId"].as_str(), version) else {
            errors.push("goal request must include a goal id and integer version".into());
            continue;
        };
        // As JavaScript writes the number.
        let key = format!("{id}@{}", version + 0.0);
        let is_known =
            |name: &String| ["goalId", "goalVersion", "parameters"].contains(&name.as_str());
        if !request
            .as_object()
            .into_iter()
            .flat_map(Map::keys)
            .all(is_known)
        {
            errors.push(format!("goal request has unknown keys: {key}"));
            continue;
        }
        let Some(given) = request["parameters"].as_object() else {
            errors.push(format!("parameters must be an object: {key}"));
            continue;
        };
        if seen.contains(&key) {
            errors.push(format!("duplicate goal {key}"));
            continue;
        }
        let choice = choices.iter_mut().find(|own| own.key() == key);
        seen.push(key.clone());
        let Some(choice) = choice else {
            errors.push(format!("goal is not selectable: {key}"));
            continue;
        };
        match parameters(choice.goal, given) {
            Ok(filled) => choice.parameters = filled,
            Err(rejected) => {
                errors.extend(
                    rejected
                        .into_iter()
                        .map(|(reason, name)| format!("{reason}: {key}.{name}")),
                );
            }
        }
    }
    if errors.is_empty() {
        Ok(choices)
    } else {
        Err(errors)
    }
}

/// `validateParameters`
pub fn parameters(
    goal: &Goal,
    given: &Map<String, Value>,
) -> Result<Map<String, Value>, Vec<(&'static str, String)>> {
    let is_known = |name: &String| goal.parameters.iter().any(|own| own.name == name);
    let mut unknown: Vec<String> = given
        .keys()
        .filter(|name| !is_known(name))
        .cloned()
        .collect();
    unknown.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let unknown = unknown.into_iter();
    let mut rejected: Vec<_> = unknown
        .map(|name| ("goal-parameter-unknown", name))
        .collect();
    let mut filled = Map::new();
    for own in goal.parameters {
        let value = given.get(own.name).map_or(Some(own.default), Value::as_f64);
        match value.filter(|value| (own.minimum..=own.maximum).contains(value)) {
            Some(value) => drop(filled.insert(own.name.to_owned(), value.into())),
            None => rejected.push(("goal-parameter-out-of-bounds", own.name.to_owned())),
        }
    }
    if rejected.is_empty() {
        Ok(filled)
    } else {
        Err(rejected)
    }
}

/// `EconomicsProvenance` of the first listing a policy covers. Null without one, or when it names no
/// stock or no currency.
pub async fn economics(
    db: &Pool,
    economics: Economics<'_>,
    account: &str,
    body: &Value,
    now: &str,
) -> Result<Value, Failed> {
    let scope = &body["scope"];
    let ids = |ids: &Value| -> Vec<String> {
        let ids = ids.as_array().into_iter().flatten();
        ids.filter_map(Value::as_str).map(str::to_owned).collect()
    };
    let covered = match scope["kind"].as_str() {
        Some("listing-set") => ids(&scope["listingIds"]),
        Some("catalog-filter") => ids(&scope["categoryIds"]),
        _ => Vec::new(),
    };
    let covered: Vec<&str> = covered.iter().map(String::as_str).collect();
    let excluded = ids(&body["excludedListingIds"]);
    let excluded: Vec<&str> = excluded.iter().map(String::as_str).collect();
    let of = [
        Bind::Text(account),
        Bind::Text(scope["kind"].as_str().unwrap_or_default()),
        Bind::Texts(&covered),
        Bind::Texts(&excluded),
    ];
    let Some(row) = rows::all(db, LISTING, &of).await?.pop() else {
        return Ok(Value::Null);
    };
    let some = |name: &str| {
        row.get(name)
            .and_then(Value::as_str)
            .filter(|own| !own.is_empty())
    };
    let (Some(item), Some(currency)) = (some("inventory_item_id"), some("price_currency_code"))
    else {
        return Ok(Value::Null);
    };
    let price = money::cents(crate::text(&row, "price_amount")?).and_then(money::amount);
    let request = Request {
        account_id: account.to_owned(),
        catalog_item_id: crate::text(&row, "catalog_catalog_item_id")?.to_owned(),
        inventory_item_id: item.to_owned(),
        unit_price: price.map_err(|_| rows::unread())?,
        currency: currency.to_lowercase(),
        quantity: 1,
    };
    let resolved = economics.resolve(now, &[request]).await?.pop();
    let resolved = resolved.ok_or_else(rows::unread)?;
    let resolved = resolved.map_err(|refused| Failed(refused.to_string()))?;
    Ok(provenance(&resolved.json()))
}

fn provenance(resolution: &Value) -> Value {
    let is_resolved = resolution["kind"] == "resolved";
    let own = if is_resolved {
        &resolution["economics"]
    } else {
        resolution
    };
    let facts = own["facts"].as_object().into_iter().flatten();
    let facts: Map<String, Value> = facts
        .map(|(name, fact)| {
            let told = json!({
                "effectiveValue": fact["effectiveValue"],
                "observedAt": fact["observedAt"],
                "source": fact["source"]["kind"],
                "sourceReason": fact["source"]["reason"],
                "override": fact["override"],
            });
            (name.clone(), told)
        })
        .collect();
    json!({
        "availability": if is_resolved { "resolved" } else { "unavailable" },
        "currency": own["currency"],
        "effectiveAt": own["effectiveAt"],
        "reason": if is_resolved { &Value::Null } else { &own["reason"] },
        "facts": facts,
    })
}

/// Whether a policy's id is one a caller may name: something, and of 256 UTF-16 units at most.
pub fn is_named(id: &str) -> bool {
    (1..=256).contains(&js::length(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn errors(requests: Value) -> Vec<String> {
        asked(requests.as_array().unwrap()).unwrap_err()
    }

    #[test]
    fn a_goal_has_its_usual_parameters_unless_others_are_asked_for() {
        let usual = asked(&[]).unwrap();
        let ids: Vec<_> = usual.iter().map(Choice::key).collect();
        let all = [
            "cash-target@1",
            "fixed-percentile@1",
            "hold-value@1",
            "profit-per-day@1",
            "target-horizon@1",
        ];
        assert_eq!(ids, all);
        assert_eq!(
            js::stringify(&usual[0].parameters.clone().into()),
            r#"{"amount":100,"days":30}"#
        );

        let given = json!([
            { "goalId": "target-horizon", "goalVersion": 1.0, "parameters": { "horizonDays": 365 } },
            { "goalId": "cash-target", "goalVersion": 1, "parameters": { "days": 1 } },
            { "goalId": "hold-value", "goalVersion": 1, "parameters": {} },
        ]);
        let asked = asked(given.as_array().unwrap()).unwrap();
        assert_eq!(
            js::stringify(&asked[0].parameters.clone().into()),
            r#"{"amount":100,"days":1}"#
        );
        assert_eq!(
            js::stringify(&asked[4].parameters.clone().into()),
            r#"{"horizonDays":365}"#
        );
    }

    #[test]
    fn each_request_that_cannot_be_followed_is_told() {
        let unnamed = "goal request must include a goal id and integer version";
        for request in [
            json!(null),
            json!("cash-target"),
            json!([]),
            json!({ "goalVersion": 1, "parameters": {} }),
            json!({ "goalId": 1, "goalVersion": 1, "parameters": {} }),
            json!({ "goalId": "cash-target", "goalVersion": "1", "parameters": {} }),
            json!({ "goalId": "cash-target", "goalVersion": 1.5, "parameters": {} }),
            json!({ "goalId": "cash-target", "goalVersion": 9_007_199_254_740_992_i64, "parameters": {} }),
        ] {
            assert_eq!(errors(json!([request.clone()])), [unnamed], "{request}");
        }
        let of = |parameters: Value| json!({ "goalId": "cash-target", "goalVersion": 1, "parameters": parameters });
        let mut more = of(json!({}));
        more["more"] = 1.into();
        assert_eq!(
            errors(json!([more])),
            ["goal request has unknown keys: cash-target@1"]
        );
        for parameters in [json!(null), json!([]), json!(1), json!("")] {
            let told = ["parameters must be an object: cash-target@1"];
            assert_eq!(errors(json!([of(parameters)])), told);
        }
        let told = errors(json!([
            of(json!({ "z": 1, "a": 1, "amount": 0, "days": "30" })),
            of(json!({})),
            { "goalId": "cash-target", "goalVersion": -0.0, "parameters": {} },
            { "goalId": "nothing", "goalVersion": 2, "parameters": {} },
        ]));
        let expected = [
            "goal-parameter-unknown: cash-target@1.a",
            "goal-parameter-unknown: cash-target@1.z",
            "goal-parameter-out-of-bounds: cash-target@1.amount",
            "goal-parameter-out-of-bounds: cash-target@1.days",
            "duplicate goal cash-target@1",
            "goal is not selectable: cash-target@0",
            "goal is not selectable: nothing@2",
        ];
        assert_eq!(told, expected);
    }

    #[test]
    fn a_candidate_is_the_policy_with_another_anchor() {
        let body = json!({ "scope": 1, "rules": [{ "conditions": [], "directive": { "anchorChain": [1, 2], "a": 3 } }] });
        let choice = Choice::usual(&goals()[4]);
        let anchor = json!({
            "source": "curve-objective", "goalId": "target-horizon", "goalVersion": 1,
            "parameters": { "horizonDays": 30.0 },
        });
        let mut expected = body.clone();
        expected["rules"][0]["directive"]["anchorChain"] = json!([anchor]);
        assert_eq!(choice.candidate(&body), Some(expected));
        assert_eq!(choice.candidate(&json!({ "rules": [] })), None);
    }

    #[test]
    fn economics_are_told_with_where_each_came_from() {
        let fact = json!({
            "sourceValue": 1, "effectiveValue": 2, "observedAt": "1", "source": { "kind": "k", "reason": "r" },
            "override": null,
        });
        let told = json!({ "effectiveValue": 2, "observedAt": "1", "source": "k", "sourceReason": "r", "override": null });
        let own = json!({ "currency": "usd", "effectiveAt": "1", "reason": "late", "facts": { "a": fact } });
        let mut unavailable = own.clone();
        unavailable["kind"] = "unavailable".into();
        let mut expected = json!({
            "availability": "unavailable", "currency": "usd", "effectiveAt": "1", "reason": "late",
            "facts": { "a": told },
        });
        assert_eq!(provenance(&unavailable), expected);
        expected["availability"] = "resolved".into();
        expected["reason"] = Value::Null;
        assert_eq!(
            provenance(&json!({ "kind": "resolved", "economics": own })),
            expected
        );
    }
}
