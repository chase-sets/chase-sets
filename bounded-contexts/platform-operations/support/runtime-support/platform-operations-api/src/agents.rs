//! What agents read of support requests at `/mcp`: `support-requests/api/mcp.ts`. Each tool tells a buyer or a seller what a
//! route tells them, and the read of that route finds it.

use crate::{
    NAME,
    list::Row,
    parties::{self, NOT_FOUND, Party},
    routes::{CASE, PURCHASES, SALES},
};
use chase_sets_api_mounts::{
    Failed,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_event_store::Pool;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const LIST_REQUESTS: &str = "platform-operations.list-support-requests";
const GET_REQUEST: &str = "platform-operations.get-support-request";
const ONE_REQUEST: &str =
    "chase-sets://platform-operations/{accountId}/support-requests/{supportRequestId}";

/// What is told of an address with nothing in one of its places.
pub(crate) const UNSUPPORTED: &str = "Unsupported support request resource URI.";
pub(crate) const NEITHER_SIDE: &str = "side must be buyer or seller.";

const fn tool(name: &'static str, path: &'static str, reads_too: &'static [&'static str]) -> Tool {
    Tool {
        name,
        same_as: (Method::GET, path),
        answers_once: false,
        reads_too,
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(LIST_REQUESTS, PURCHASES, &[SALES]),
        tool(GET_REQUEST, CASE, &[]),
        tool(ONE_REQUEST, CASE, &[]),
    ],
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
        Box::pin(async move { self.answer(&call).await })
    }
}

impl Agents {
    async fn answer(&self, call: &ToolCall) -> Result<Value, Stopped> {
        match call.tool.name {
            LIST_REQUESTS => self.requests(call).await,
            GET_REQUEST => {
                let account = call.own_account()?;
                let id = call.id("supportRequestId", "sup")?;
                self.request(&account, &id).await
            }
            ONE_REQUEST => {
                let part = |name| {
                    let part = call.arguments.get(name).and_then(Value::as_str);
                    let part = part.filter(|part| !part.is_empty());
                    part.ok_or_else(|| Stopped::told(UNSUPPORTED))
                };
                self.request(part("accountId")?, part("supportRequestId")?)
                    .await
            }
            _ => Err(Failed("a tool nobody runs".into()).into()),
        }
    }

    /// The cases of what an account bought, or of what it sold.
    async fn requests(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let account = call.own_account()?;
        let side = call.text("side");
        let party = match side.as_deref().unwrap_or("buyer") {
            "buyer" => Party::Buyer,
            "seller" => Party::Seller,
            _ => return Err(Stopped::told(NEITHER_SIDE)),
        };
        let query = call.asked(50, &[])?;
        let page = parties::requests(&self.db, &query, party, &account).await?;
        let page = Stopped::of(page)?;
        Ok(json!({
            "accountId": account,
            "side": party.role(),
            "items": page["items"],
            "total": page["total"],
            "count": page["count"],
        }))
    }

    /// A case as the side of it that the account is on reads it.
    async fn request(&self, account: &str, id: &str) -> Result<Value, Stopped> {
        let request = parties::request(&self.db, id, account).await?;
        let request = request.ok_or_else(|| Stopped::told(NOT_FOUND))?.told;
        let status = status(&request);
        Ok(json!({ "accountId": account, "supportRequest": request, "status": status }))
    }
}

/// How far a case has come.
fn status(request: &Row) -> Value {
    let told = [
        ("supportRequestId", "support_request_id"),
        ("orderId", "order_id"),
        ("flowType", "flow_type"),
        ("status", "status"),
        ("priority", "priority"),
        ("pendingOffer", "pending_offer"),
        ("resolution", "resolution"),
        ("closedAt", "closed_at"),
    ];
    let told = told.into_iter().filter_map(|(name, column)| {
        let value = request.get(column)?;
        Some((name.to_owned(), value.clone()))
    });
    Value::Object(told.collect())
}
