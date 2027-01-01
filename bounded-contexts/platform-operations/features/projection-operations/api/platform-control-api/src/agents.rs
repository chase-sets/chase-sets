//! What operators' agents read at `/mcp` of what offers cost and bring: `offer-economics/api/mcp.ts`.

use crate::{NAME, economics::Economics, routes::OFFER};
use chase_sets_api_mounts::{
    Failed, Query,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce,
};
use http::Method;
use serde_json::Value;
use std::sync::Arc;

const GET_ECONOMICS: &str = "platform-operations.get-offer-economics-summary";
const ECONOMICS: &str = "chase-sets://platform-operations/offer-economics/summary";

const fn tool(name: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::GET, OFFER),
        answers_once: false,
        reads_too: &[],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[tool(GET_ECONOMICS), tool(ECONOMICS)],
    runs: |hosted| {
        Arc::new(Agents {
            economics: Economics::new(hosted),
        })
    },
};

struct Agents {
    economics: Economics,
}

impl Runs for Agents {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.answer(&call).await })
    }
}

impl Agents {
    async fn answer(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let query = match call.tool.name {
            GET_ECONOMICS => asked(call)?,
            ECONOMICS => Query::parse(None),
            _ => return Err(Failed("a tool nobody runs".into()).into()),
        };
        Stopped::of(self.economics.snapshot(&query).await?)
    }
}

/// The days the route would be asked for. What says nothing is not asked.
fn asked(call: &ToolCall) -> Result<Query, Stopped> {
    let mut asked = Vec::new();
    for name in ["to", "from"] {
        let day = call.arguments.get(name).and_then(Value::as_str);
        let Some(day) = day.filter(|day| !day.is_empty()) else {
            continue;
        };
        if !crate::days::is_day(day) {
            let example = "a real date written as YYYY-MM-DD, for example 2026-12-28";
            return Err(Stopped::Told(format!("{name} must be {example}.")));
        }
        asked.push(format!("{name}={}", coerce::encode_uri_component(day)));
    }
    Ok(Query::parse(Some(&asked.join("&"))))
}
