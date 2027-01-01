//! What agents read of Ordering at `/mcp`: the `mcp.ts` of its two features. Each tool tells what a route tells, and the
//! read of that route finds it. What an agent that shops reads of an order is in `agents.rs`.

use crate::{
    NAME, not_found,
    orders::{self, Side},
    postage, postage_changes,
    routes::{POLICIES, POLICY, POLICY_PREVIEW, PURCHASE, PURCHASES, SALE, SALES},
};
use chase_sets_api_mounts::{
    Failed,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_public_gallery::Base;
use chase_sets_projection_runner::js;
use http::Method;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const LIST_ORDERS: &str = "ordering.list-orders";
const GET_ORDER: &str = "ordering.get-order";
const ONE_ORDER: &str = "chase-sets://ordering/{accountId}/orders/{orderId}";
const LIST_POLICIES: &str = "ordering.list-postage-policies";
const GET_POLICY: &str = "ordering.get-postage-policy";
const PREVIEW_POLICY: &str = "ordering.preview-postage-policy";

pub(crate) const UNSUPPORTED: &str = "Unsupported ordering order resource URI.";
pub(crate) const NOT_FOUND: &str = "Order not found.";
pub(crate) const NEITHER_SIDE: &str = "side must be purchase or sale.";

/// What of a policy is a list of names, in the order they are looked at.
pub(crate) const NAMED: [&str; 5] = [
    "parcelRequiredShippingOptions",
    "letterRequiredPhysicalFlags",
    "parcelRequiredPhysicalFlags",
    "signatureRequiredShippingOptions",
    "signatureRequiredPhysicalFlags",
];

const fn tool(
    name: &'static str,
    method: Method,
    path: &'static str,
    reads_too: &'static [&'static str],
) -> Tool {
    Tool {
        name,
        same_as: (method, path),
        answers_once: false,
        reads_too,
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(LIST_ORDERS, Method::GET, PURCHASES, &[SALES]),
        tool(GET_ORDER, Method::GET, PURCHASE, &[SALE]),
        tool(ONE_ORDER, Method::GET, PURCHASE, &[SALE]),
        tool(LIST_POLICIES, Method::GET, POLICIES, &[]),
        tool(GET_POLICY, Method::GET, POLICY, &[]),
        // It is sent what to work out, and stores nothing.
        tool(PREVIEW_POLICY, Method::POST, POLICY_PREVIEW, &[]),
    ],
    runs: |hosted| {
        Arc::new(Agents {
            db: hosted.database(NAME),
            photos: Base::configured(|name| hosted.setting(name)),
        })
    },
};

struct Agents {
    db: Pool,
    photos: Option<Base>,
}

impl Runs for Agents {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.answer(&call).await })
    }
}

impl Agents {
    async fn answer(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let db = &self.db;
        match call.tool.name {
            LIST_ORDERS => self.orders(call).await,
            GET_ORDER => {
                let account = call.own_account()?;
                let id = call.id("orderId", "ord")?;
                self.order(&account, &id).await
            }
            ONE_ORDER => {
                let part = |name| {
                    let part = call.arguments.get(name).and_then(Value::as_str);
                    let part = part.filter(|part| !part.is_empty());
                    part.ok_or_else(|| Stopped::told(UNSUPPORTED))
                };
                self.order(part("accountId")?, part("orderId")?).await
            }
            LIST_POLICIES => {
                let query = call.asked(50, &[])?;
                let policies = Stopped::of(postage::list(db, &query).await?)?;
                Ok(json!({
                    "items": policies["items"],
                    "total": policies["total"],
                    "count": policies["count"],
                }))
            }
            GET_POLICY => {
                let id = call.id("id", "opp")?;
                let policy = Stopped::of(postage::single(db, &id).await?)?;
                Ok(json!({ "policy": policy }))
            }
            PREVIEW_POLICY => {
                let plan = postage_changes::preview(&asked(&call.arguments)?);
                Stopped::of(plan.or_else(|stop| stop.answer())?)
            }
            _ => Err(Failed("a tool nobody runs".into()).into()),
        }
    }

    /// What an account bought, or what it sold.
    async fn orders(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let account = call.own_account()?;
        let named = call.text("side");
        let (named, side) = match named.as_deref().unwrap_or("purchase") {
            "purchase" => ("purchase", Side::Buyer),
            "sale" => ("sale", Side::Seller),
            _ => return Err(Stopped::told(NEITHER_SIDE)),
        };
        let query = call.asked(50, &[])?;
        let orders = Stopped::of(orders::list(&self.db, side, &account, &query).await?)?;
        Ok(json!({
            "accountId": account,
            "side": named,
            "items": orders["items"],
            "total": orders["total"],
            "count": orders["count"],
        }))
    }

    /// An order as whichever side of it the account is on reads it.
    async fn order(&self, account: &str, id: &str) -> Result<Value, Stopped> {
        for (named, side) in [("purchase", Side::Buyer), ("sale", Side::Seller)] {
            let order = orders::whole(&self.db, self.photos.as_ref(), side, account, id).await?;
            if let Some(order) = order {
                return Ok(json!({ "accountId": account, "side": named, "order": order }));
            }
        }
        Stopped::of(not_found(NOT_FOUND))
    }
}

/// What the route would be sent for what an agent asks of a policy: texts without what is around them, and no name
/// that says nothing.
fn asked(arguments: &Map<String, Value>) -> Result<Value, Stopped> {
    let mut asked = arguments.clone();
    let policy = asked.get_mut("policy").and_then(Value::as_object_mut);
    let policy = policy.ok_or_else(|| Stopped::told("policy is required."))?;
    trim(policy, "policyVersion");
    for name in NAMED {
        names(policy, name)?;
    }
    for name in ["shippingOption", "itemSubtotalAmount"] {
        trim(&mut asked, name);
    }
    names(&mut asked, "physicalFlags")?;
    Ok(Value::Object(asked))
}

/// A text without what is around it. One that says nothing is as if it were not there.
pub(crate) fn trim(of: &mut Map<String, Value>, name: &str) {
    let Some(text) = of.get(name).and_then(Value::as_str) else {
        return;
    };
    match js::trim(text).to_owned() {
        text if text.is_empty() => _ = of.remove(name),
        text => _ = of.insert(name.into(), text.into()),
    }
}

pub(crate) fn names(of: &mut Map<String, Value>, name: &str) -> Result<(), Stopped> {
    let Some(items) = of.get_mut(name).and_then(Value::as_array_mut) else {
        return Ok(());
    };
    for item in items {
        let text = item.as_str().map(js::trim).filter(|text| !text.is_empty());
        let text = text.ok_or_else(|| Stopped::Told(format!("{name} must contain strings.")))?;
        *item = Value::from(text);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(given: Value) -> Result<Value, Stopped> {
        asked(given.as_object().unwrap())
    }

    #[test]
    fn a_policy_is_asked_about_as_its_route_is() {
        let given = json!({
            "policy": {
                "policyVersion": " v1 ",
                "maxLetterUnits": 4,
                "letterRequiredPhysicalFlags": [" bendable "],
                "signatureRequiredDeclaredValueAmount": null,
            },
            "shippingOption": "priority",
            "itemSubtotalAmount": " ",
            "quantity": 2,
            "physicalFlags": [],
        });
        let sent = json!({
            "policy": {
                "policyVersion": "v1",
                "maxLetterUnits": 4,
                "letterRequiredPhysicalFlags": ["bendable"],
                "signatureRequiredDeclaredValueAmount": null,
            },
            "shippingOption": "priority",
            "quantity": 2,
            "physicalFlags": [],
        });
        assert_eq!(read(given), Ok(sent));
    }

    #[test]
    fn a_name_that_says_nothing_is_refused_where_it_is_first_met() {
        for (given, name) in [
            (
                json!({ "policy": { NAMED[4]: [""], NAMED[1]: ["metal", " "] }, "physicalFlags": [""] }),
                NAMED[1],
            ),
            (
                json!({ "policy": {}, "physicalFlags": ["\u{feff}"] }),
                "physicalFlags",
            ),
        ] {
            let words = format!("{name} must contain strings.");
            assert_eq!(read(given), Err(Stopped::Told(words)));
        }
    }
}
