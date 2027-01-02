//! What agents of who operates the platform ask providers for at `/mcp`:
//! `catalog.create-scopes-from-proposals` of `features/provider-scope-discovery/api/mcp.ts`. It ends in
//! what the route does, and tells by a code why nothing was done. The host keeps the keys.

pub mod syncs;

use crate::{NAME, scopes::Desk};
use chase_sets_api_mounts::{
    Commits, Failed,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_catalog_api::{
    agents::changes::SIGNED_OUT,
    creating::{CREATE, INVALID, Item},
    requests::{Stop, without_nul},
};
use chase_sets_event_store::Context;
use http::Method;
use serde_json::Value;
use std::sync::Arc;

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[Tool {
        name: "catalog.create-scopes-from-proposals",
        same_as: (Method::POST, CREATE),
        answers_once: false,
        reads_too: &[],
    }],
    runs: |hosted| Arc::new(Agents(Desk::of(hosted))),
};

/// None where the TypeScript API answers.
struct Agents(Option<Desk>);

impl Runs for Agents {
    fn makes_too(&self, _: &Tool) -> Option<&'static [(Method, &'static str)]> {
        self.0.as_ref().map(|_| &[][..])
    }

    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move {
            let desk = self.0.as_ref();
            let desk = desk.ok_or_else(|| Failed("nobody here asks TCGdex".into()))?;
            create(desk, &call).await
        })
    }
}

async fn create(desk: &Desk, call: &ToolCall) -> Result<Value, Stopped> {
    let caller = call.caller.as_ref();
    // The host lets in nobody else.
    let caller = caller.filter(|_| call.is_admins());
    let caller = caller.ok_or_else(|| Stopped::told(SIGNED_OUT))?;
    let items = items(call)?;
    let context = Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace: None,
    };
    let created = desk.create(context, &Commits::default(), &items).await;
    created.map_err(|stop| match stop {
        Stop::Told(answer) => match answer.body["error"]["code"].as_str() {
            Some(code) => Stopped::told(code),
            None => Failed("a refusal without a code".into()).into(),
        },
        Stop::Failed(failed) => failed.into(),
    })
}

fn items(call: &ToolCall) -> Result<Vec<Item>, Stopped> {
    let sent = call.arguments.get("proposals").unwrap_or(&Value::Null);
    without_nul(sent).map_err(|refused| Stopped::Told(refused.0))?;
    Item::all(sent).ok_or_else(|| Stopped::told(INVALID))
}
