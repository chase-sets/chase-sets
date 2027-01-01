//! What agents read of a seller's channels at `/mcp`: `sale-earnings/api/mcp.ts`.

use crate::{
    NAME,
    earnings::{self, Books},
    routes::EARNINGS,
};
use chase_sets_api_mounts::{
    Failed,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce,
};
use http::Method;
use serde_json::{Map, Value};
use std::sync::Arc;

const GET_EARNINGS: &str = "channels.get-sale-earnings";

pub(crate) const NO_PERIOD: &str =
    "days must be one of 7, 30, 90, and offset a whole number from 0.";

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[Tool {
        name: GET_EARNINGS,
        same_as: (Method::GET, EARNINGS),
        answers_once: false,
        reads_too: &[],
    }],
    runs: |hosted| {
        Arc::new(Agents {
            books: Books::of(hosted),
        })
    },
};

struct Agents {
    books: Books,
}

impl Runs for Agents {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.answer(&call).await })
    }
}

impl Agents {
    async fn answer(&self, call: &ToolCall) -> Result<Value, Stopped> {
        if call.tool.name != GET_EARNINGS {
            return Err(Failed("a tool nobody runs".into()).into());
        }
        let account = call.own_account()?;
        let nobody = || Failed("a caller nobody knows".into());
        let caller = call.caller.as_ref().ok_or_else(nobody)?;
        if let Some(missing) = earnings::NEEDS.iter().find(|needed| !caller.may(needed)) {
            let words = format!("Missing required permission: {missing}.");
            return Err(Stopped::Told(words));
        }
        let number = |name: &str, usual| match call.arguments.get(name) {
            None | Some(Value::Null) => usual,
            Some(Value::String(text)) => coerce::number_of(text),
            Some(value) => value.as_f64().unwrap_or(f64::NAN),
        };
        let page = earnings::page_of(number("days", earnings::USUAL), number("offset", 0.0));
        let (days, offset) = page.ok_or_else(|| Stopped::told(NO_PERIOD))?;
        let mut told = Map::new();
        told.insert("accountId".into(), account.into());
        if let Value::Object(read) = earnings::read(&self.books, caller, days, offset).await? {
            told.extend(read);
        }
        Ok(told.into())
    }
}
