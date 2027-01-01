//! What agents read of the list at `/mcp`: `mcp.ts`. It is the one of the route, without what its caller may not see.

use crate::{
    NAME,
    queue::{CHANNELS, REPRICING, Source},
    routes::{Desk, QUEUE},
};
use chase_sets_api_mounts::{
    Failed,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use http::Method;
use serde_json::Value;
use std::sync::Arc;

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[Tool {
        name: "marketplace.get-seller-attention-queue",
        same_as: (Method::GET, QUEUE),
        reads_too: &[],
    }],
    runs: |hosted| Arc::new(Agents(Desk::new(hosted))),
};

/// `PERMISSIONED_SOURCES`: what is left out for a caller without a permission, and what they are told of it. The
/// catalog asks for the other permissions before the tool runs.
pub(crate) const PERMISSIONED: [(&Source, &str, &str); 2] = [
    (
        &CHANNELS,
        "channels.view",
        "No permission to view sales channels.",
    ),
    (
        &REPRICING,
        "pricing.view",
        "No permission to view repricing.",
    ),
];
/// `UNREADABLE_SOURCE_REASON`
pub(crate) const UNREADABLE: &str = "This could not be read right now. Try again later.";
/// `MAX_ATTENTION_ITEMS`: the most items one call tells. The counts have the others too.
pub(crate) const MOST: usize = 100;

struct Agents(Desk);

impl Runs for Agents {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.queue(&call).await })
    }
}

impl Agents {
    async fn queue(&self, call: &ToolCall) -> Result<Value, Stopped> {
        call.own_account()?;
        let nobody = || Failed("an account without a caller".into());
        let caller = call.caller.as_ref().ok_or_else(nobody)?;
        let withheld = withheld(&caller.permissions);
        let ids: Vec<&str> = withheld.iter().map(|(id, _)| *id).collect();
        let queue = self.0.queue(caller, call.trace.clone(), &ids).await?;
        let mut queue = queue.ok_or(Stopped::Relayed)?;
        for_an_agent(&mut queue, &withheld);
        Ok(queue)
    }
}

/// The sources that are left out for somebody who may do this, each with why.
fn withheld(permissions: &[String]) -> Vec<(&'static str, &'static str)> {
    let may = |permission: &str| permissions.iter().any(|one| one == permission);
    let left_out = PERMISSIONED
        .iter()
        .filter(|(_, permission, _)| !may(permission));
    left_out.map(|(source, _, why)| (source.id, *why)).collect()
}

/// `toAgentQueue`: the most urgent items, and of a source without any whether to ask again can help.
fn for_an_agent(queue: &mut Value, withheld: &[(&str, &str)]) {
    if let Some(items) = queue["items"].as_array_mut() {
        items.truncate(MOST);
    }
    let sources = queue["sources"].as_array_mut().into_iter().flatten();
    for source in sources.filter(|source| source["status"] == "unavailable") {
        let why = withheld.iter().find(|(id, _)| source["id"] == *id);
        let (code, why) = why.map_or(("read-failed", UNREADABLE), |(_, why)| {
            ("permission-required", *why)
        });
        source["reason"] = why.into();
        source["reasonCode"] = code.into();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queue::{self, LISTINGS, MISSHAPEN, MISSING, OFFERS};
    use serde_json::json;

    #[test]
    fn what_somebody_may_not_see_is_left_out_by_name() {
        let ids = |permissions: &[&str]| {
            let permissions: Vec<String> = permissions.iter().map(|&it| it.into()).collect();
            let withheld = withheld(&permissions);
            withheld.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
        };
        assert_eq!(ids(&[]), ["channel-action", "pricing-repricing"]);
        assert_eq!(ids(&["channels.view"]), ["pricing-repricing"]);
        assert_eq!(ids(&["pricing.view", "listings.view"]), ["channel-action"]);
        assert_eq!(ids(&["pricing.view", "channels.view"]), [""; 0]);
    }

    #[test]
    fn an_agent_is_told_the_first_items_and_why_a_source_has_none() {
        let listing = |n: usize| {
            let since = "2026-12-01T00:00:00.000Z";
            LISTINGS.item(&n.to_string(), "info", "code", json!({}), since)
        };
        let mut queue = queue::told(vec![
            (&LISTINGS, Ok((0..=MOST).map(listing).collect())),
            (&CHANNELS, Err(MISSING)),
            (&REPRICING, Err(MISSING)),
            (&OFFERS, Err(MISSHAPEN)),
        ])
        .unwrap();
        for_an_agent(&mut queue, &withheld(&["pricing.view".into()]));
        assert_eq!(queue["items"].as_array().unwrap().len(), MOST);
        assert_eq!(queue["rollup"]["total"], MOST + 1);
        let unavailable = |id: &str, why: &str, code: &str| {
            json!({
                "id": id, "status": "unavailable", "itemCount": 0, "reason": why, "reasonCode": code,
            })
        };
        let why = "No permission to view sales channels.";
        assert_eq!(
            queue["sources"],
            json!([
                { "id": "listing-action", "status": "available", "itemCount": MOST + 1 },
                unavailable("channel-action", why, "permission-required"),
                unavailable("pricing-repricing", UNREADABLE, "read-failed"),
                unavailable("offer-response", UNREADABLE, "read-failed"),
            ])
        );
    }
}
