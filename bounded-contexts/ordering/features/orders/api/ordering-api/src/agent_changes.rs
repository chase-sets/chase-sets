//! What agents change of the postage policies at `/mcp`: the changes of `postage-policies/api/mcp.ts`. Each tool ends in
//! the change of a route, and refuses before it in the order and the words of its `mcp.ts`. The host keeps the keys.

use crate::{
    NAME,
    agent_reads::{NAMED, names, trim},
    changes::{Maker, OVERTAKEN, Stop},
    postage_changes,
    routes::{ACTIVATE, CLONE, POLICIES, POLICY, RETIRE},
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_event_store::Pool;
use http::Method;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const CREATE: &str = "ordering.create-postage-policy";
const REVISE: &str = "ordering.revise-postage-policy";
const PUT_IN_FORCE: &str = "ordering.activate-postage-policy";
const END: &str = "ordering.retire-postage-policy";
const COPY: &str = "ordering.clone-postage-policy";

const fn tool(name: &'static str, method: Method, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (method, path),
        answers_once: false,
        reads_too: &[],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(CREATE, Method::POST, POLICIES),
        tool(REVISE, Method::PUT, POLICY),
        tool(PUT_IN_FORCE, Method::POST, ACTIVATE),
        tool(END, Method::POST, RETIRE),
        tool(COPY, Method::POST, CLONE),
    ],
    runs: |hosted| Arc::new(Changes(hosted.database(NAME))),
};

struct Changes(Pool);

impl Runs for Changes {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.make(&call).await })
    }
}

impl Changes {
    async fn make(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let db = &self.0;
        let caller = call.caller.as_ref();
        let caller = caller.ok_or_else(|| Failed("an operator has no account".into()))?;
        let maker = &Maker::new(caller, None, Commits::default());
        let id = || call.id("id", "opp");
        let (status, made) = match call.tool.name {
            CREATE => {
                let terms = terms(&call.arguments)?;
                ("draft", postage_changes::create(db, &terms, maker).await)
            }
            REVISE => {
                let (id, terms) = (id()?, terms(&call.arguments)?);
                let made = postage_changes::revise(db, &id, &terms, maker).await;
                ("revised", made)
            }
            PUT_IN_FORCE => {
                let (id, why) = (id()?, reason(call, "activationReason")?);
                let made = postage_changes::activate(db, &id, &why, maker).await;
                ("active", made)
            }
            END => {
                let (id, why) = (id()?, reason(call, "retirementReason")?);
                let made = postage_changes::retire(db, &id, &why, maker).await;
                ("retired", made)
            }
            COPY => {
                let (id, asked) = (id()?, Value::Object(call.arguments.clone()));
                let made = postage_changes::copy(db, &id, &asked, maker).await;
                ("draft", made)
            }
            _ => return Err(Failed("a tool nobody runs".into()).into()),
        };
        receipt(made, status)
    }
}

/// What is told of a change: the policy, its version then, and what was done. What is not stored because another
/// change came first is refused, and what cannot be stored has failed.
fn receipt(made: Result<Answer, Stop>, status: &str) -> Result<Value, Stopped> {
    let made = match made {
        Ok(made) => made,
        Err(Stop::Overtaken) => return Err(Stopped::told(OVERTAKEN)),
        Err(stop) => stop.answer()?,
    };
    let made = Stopped::of(made)?;
    Ok(json!({
        "id": made["id"],
        "policyId": made["id"],
        "version": made["version"],
        "status": status,
    }))
}

/// `requiredString` of why something is done, as the route is told it.
fn reason(call: &ToolCall, name: &str) -> Result<Value, Stopped> {
    let reason = call.text(name);
    let reason = reason.ok_or_else(|| Stopped::Told(format!("{name} is required.")))?;
    Ok(json!({ name: reason }))
}

/// `policyCommand`, as the route would be sent it: texts without what is around them, and no name that says nothing.
fn terms(arguments: &Map<String, Value>) -> Result<Value, Stopped> {
    let mut terms = arguments.clone();
    for name in ["label", "policyVersion"] {
        trim(&mut terms, name);
    }
    for name in NAMED {
        names(&mut terms, name)?;
    }
    Ok(Value::Object(terms))
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::StatusCode;

    #[test]
    fn terms_are_sent_as_to_the_route() {
        let of = |given: Value| terms(given.as_object().unwrap());
        let given = json!({
            "label": " Winter ", "policyVersion": " ", "maxLetterUnits": 4,
            "parcelRequiredPhysicalFlags": [" metal "], "effectiveUntil": null,
        });
        let sent = json!({
            "label": "Winter", "maxLetterUnits": 4,
            "parcelRequiredPhysicalFlags": ["metal"], "effectiveUntil": null,
        });
        assert_eq!(of(given), Ok(sent));
        let blank = json!({ NAMED[4]: [""], NAMED[2]: ["metal", "\u{feff}"] });
        let words = format!("{} must contain strings.", NAMED[2]);
        assert_eq!(of(blank), Err(Stopped::Told(words)));
    }

    #[test]
    fn only_what_was_refused_on_purpose_is_told() {
        let told = |made| receipt(made, "draft");
        let made = Answer::new(StatusCode::CREATED, json!({ "id": "opp_1", "version": 1 }));
        let receipt =
            json!({ "id": "opp_1", "policyId": "opp_1", "version": 1, "status": "draft" });
        assert_eq!(told(Ok(made)), Ok(receipt));
        assert_eq!(told(Err(Stop::refused("No."))), Err(Stopped::told("No.")));
        assert_eq!(told(Err(Stop::Overtaken)), Err(Stopped::told(OVERTAKEN)));
        for stop in [Stop::threw("No."), Stop::TooLarge("No.".into())] {
            assert!(matches!(told(Err(stop)), Err(Stopped::Failed(_))));
        }
    }
}
