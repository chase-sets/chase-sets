//! What a seller can make a policy of: `getRepricingAuthoringFacts` of `read-model/controls.ts`, with
//! the presets of `domain/authoring-intent.ts` and which goals may be chosen.

use crate::{Row, invalid};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_pricing_repricing_round_planner::goals;
use serde_json::{Value, json};

const FACTS: &str = "SELECT COALESCE(array_agg(DISTINCT listing.price_currency_code ORDER BY listing.price_currency_code) \
            FILTER (WHERE listing.price_currency_code IS NOT NULL), ARRAY[]::text[]) AS \"listingCurrencyCodes\", \
        EXISTS ( \
            SELECT 1 FROM pricing_market_listing_inputs AS cost_listing \
            JOIN pricing_inventory_item_inputs AS inventory \
                ON inventory.item_id = cost_listing.inventory_item_id \
                AND inventory.seller_account_id = cost_listing.seller_account_id \
            WHERE cost_listing.seller_account_id = $1 AND inventory.acquisition_cost_amount IS NOT NULL \
        ) AS \"hasCostBasis\" \
    FROM pricing_market_listing_inputs AS listing WHERE listing.seller_account_id = $1";

/// `GET /account/repricing-policies/authoring-prerequisites`, which is of the whole account.
pub async fn prerequisites(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    if query.names().next().is_some() {
        return Ok(invalid());
    }
    let facts = rows::all(db, FACTS, &[Bind::Text(account)]).await?.pop();
    told(facts.ok_or_else(rows::unread)?).map(Answer::ok)
}

fn told(mut facts: Row) -> Result<Value, Failed> {
    let currencies = facts.get("listingCurrencyCodes").and_then(Value::as_array);
    let currency = match currencies.ok_or_else(rows::unread)?.as_slice() {
        [only] => only.clone(),
        _ => Value::Null,
    };
    let has_cost = facts.get("hasCostBasis").and_then(Value::as_bool);
    let floor = if has_cost.ok_or_else(rows::unread)? {
        json!({ "mode": "cost-basis-plus-margin", "marginPercent": 10 })
    } else {
        json!({ "mode": "absolute" })
    };
    facts.insert(
        "goalAdoption".into(),
        goals().iter().map(adoption).collect(),
    );
    facts.insert("presets".into(), presets());
    let defaults = json!({ "currencyCode": currency, "floor": floor });
    facts.insert("editorDefaults".into(), defaults);
    Ok(Value::Object(facts))
}

/// `goalAdoptions` of a first version, which needs no grade. A test fails once a goal has another.
fn adoption(goal: &chase_sets_pricing_repricing_round_planner::Goal) -> Value {
    json!({
        "goalId": goal.id,
        "goalVersion": goal.version,
        "lifecycle": "selectable",
        "incumbentVersion": null,
        "selectable": true,
        "promotable": true,
        "reason": null,
    })
}

/// `repricingPresetControls`: how far the one knob of each goes, and where it starts.
fn presets() -> Value {
    let range =
        |[min, max, default]: [i64; 3]| json!({ "min": min, "max": max, "defaultValue": default });
    let preset = |name: &str, knob, age: Option<[i64; 3]>| json!({ "preset": name, "knob": range(knob), "ageDays": age.map(range) });
    json!([
        preset("track-market", [-25, 25, 0], None),
        preset("beat-lowest", [0, 15, 2], None),
        preset("premium", [0, 30, 5], None),
        preset("slow-stock", [0, 30, 10], Some([14, 180, 45])),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of(currencies: Value, has_cost: Value) -> Result<Value, Failed> {
        let facts = json!({ "listingCurrencyCodes": currencies, "hasCostBasis": has_cost });
        told(facts.as_object().unwrap().clone())
    }

    #[test]
    fn an_editor_starts_from_what_a_seller_has() {
        let absolute = json!({ "mode": "absolute" });
        let margin = json!({ "mode": "cost-basis-plus-margin", "marginPercent": 10 });
        for (currencies, has_cost, currency, floor) in [
            (json!([]), false, Value::Null, &absolute),
            (json!(["USD"]), true, json!("USD"), &margin),
            (json!(["EUR", "USD"]), true, Value::Null, &margin),
        ] {
            let told = of(currencies, has_cost.into()).unwrap();
            let expected = json!({ "currencyCode": currency, "floor": floor });
            assert_eq!(told["editorDefaults"], expected);
        }
        assert_eq!(of(Value::Null, true.into()), Err(rows::unread()));
        assert_eq!(of(json!([]), Value::Null), Err(rows::unread()));
    }

    /// A later version is told by its grades, which this does not read.
    #[test]
    fn every_goal_is_a_first_version() {
        assert!(goals().iter().all(|goal| goal.version == 1));
        assert!(goals().is_sorted_by_key(|goal| goal.id));
    }
}
