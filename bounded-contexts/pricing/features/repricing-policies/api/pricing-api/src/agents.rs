//! What agents read of Pricing at `/mcp`: `recommendations/api/mcp.ts`.

use crate::{NAME, recommendations, routes::RECOMMENDATIONS, signals};
use chase_sets_api_mounts::{
    Query,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce::encode_uri_component,
};
use chase_sets_event_store::Pool;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const RECOMMEND: &str = "pricing.recommend-price";
const EXPLAIN: &str = "pricing.explain-signals";
const OF_A_CARD: &str = "chase-sets://pricing/catalog-items/{catalogItemId}/recommendations";

pub(crate) const UNSUPPORTED: &str = "Unsupported pricing recommendation resource URI.";
pub(crate) const NO_ACCOUNT: &str = "An account-scoped actor is required.";

/// Each tells of one card what the list of an account's recommendations tells of all. What those were made of is told
/// by no route, so it goes by the same one.
const fn tool(name: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::GET, RECOMMENDATIONS),
        answers_once: false,
        reads_too: &[],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[tool(RECOMMEND), tool(EXPLAIN), tool(OF_A_CARD)],
    runs: |hosted| {
        Arc::new(Agents {
            db: hosted.database(NAME),
        })
    },
};

struct Agents {
    db: Pool,
}

impl Runs for Agents {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move {
            match call.tool.name {
                RECOMMEND => recommend(&self.db, &call).await,
                EXPLAIN => explain(&self.db, &call).await,
                _ => of_a_card(&self.db, &call).await,
            }
        })
    }
}

/// What to ask for a card now, and what else could be done about its prices.
async fn recommend(db: &Pool, call: &ToolCall) -> Result<Value, Stopped> {
    let account = call.own_account()?;
    let card = call.id("catalogItemId", "cat")?;
    let query = call.asked(10, &[])?;
    let found = recommendations::of_a_card(db, &account, &card, &query).await?;
    Ok(told(&account, &card, Stopped::of(found)?))
}

/// What the recommendations for a card were made of.
async fn explain(db: &Pool, call: &ToolCall) -> Result<Value, Stopped> {
    let account = call.own_account()?;
    let card = call.id("catalogItemId", "cat")?;
    let product = call.text("productId");
    signals::explained(db, &account, &card, product.as_deref()).await
}

fn told(account: &str, card: &str, found: Value) -> Value {
    let count = found["items"].as_array().map_or(0, Vec::len);
    let first = |name: &str| found["items"][0][name].clone();
    let name = encode_uri_component(card);
    json!({
        "accountId": account,
        "catalogItemId": card,
        "items": found["items"],
        "total": found["total"],
        "count": count,
        "recommendedPriceAmount": first("recommended_list_amount"),
        "recommendationId": first("recommendation_id"),
        "resourceUri": format!("chase-sets://pricing/catalog-items/{name}/recommendations"),
    })
}

/// The first of them for the caller's own account, which the address does not name.
async fn of_a_card(db: &Pool, call: &ToolCall) -> Result<Value, Stopped> {
    let card = call.arguments.get("catalogItemId").and_then(Value::as_str);
    let card = card.filter(|card| !card.is_empty());
    let card = card.ok_or_else(|| Stopped::told(UNSUPPORTED))?;
    let account = call
        .caller
        .as_ref()
        .map(|caller| caller.account_id.as_str());
    let account = account.filter(|account| !account.is_empty());
    let account = account.ok_or_else(|| Stopped::told(NO_ACCOUNT))?;
    let query = Query::parse(None);
    Stopped::of(recommendations::of_a_card(db, account, card, &query).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_of_a_page_is_what_to_ask_for() {
        let found = json!({
            "items": [
                { "recommendation_id": "rec_1", "recommended_list_amount": "12.50" },
                { "recommendation_id": "rec_2", "recommended_list_amount": null },
            ],
            "total": 7,
        });
        let first = told("acc_1", "cat_a b", found);
        assert_eq!(first["recommendedPriceAmount"], "12.50");
        assert_eq!(first["recommendationId"], "rec_1");
        assert_eq!((&first["count"], &first["total"]), (&json!(2), &json!(7)));
        let uri = "chase-sets://pricing/catalog-items/cat_a%20b/recommendations";
        assert_eq!(first["resourceUri"], uri);
        let none = told("acc_1", "cat_1", json!({ "items": [], "total": 0 }));
        for name in ["recommendedPriceAmount", "recommendationId"] {
            assert_eq!(none[name], Value::Null);
        }
        assert_eq!(none["count"], 0);
    }
}
