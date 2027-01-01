//! What agents start at `/mcp` that asks a provider, after the `mcp.ts` of each feature: a batch of syncs that is
//! looked at and confirmed, a provider that is read now, and sets that are made of proposals. Each ends in what its
//! route does.

use crate::{
    NAME,
    batch::Confirmed,
    batches, confirm, refresh,
    routes::{Asking, CONFIRM, CREATE, PREVIEW, REFRESH, asking},
    sets,
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed,
    agent_tools::{Admitting, Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_catalog_api::requests::Stop;
use chase_sets_projection_runner::js;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const SIGNED_OUT: &str = "Missing required operator permission: catalog.manage.";
const PROVIDER: &str = "providerKey";
const NO_PROVIDER: &str = "providerKey is required.";

const fn tool(name: &'static str, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::POST, path),
        answers_once: false,
        reads_too: &[],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool("catalog.preview-scope-sync-batch", PREVIEW),
        tool("catalog.confirm-scope-sync-batch", CONFIRM),
        tool("catalog.run-provider-refresh", REFRESH),
        tool("catalog.create-scopes-from-proposals", CREATE),
    ],
    runs: |hosted| Arc::new(Agents(asking(hosted))),
};

/// None where the TypeScript API answers.
struct Agents(Option<Arc<Asking>>);

impl Runs for Agents {
    fn makes_too(&self, _tool: &Tool) -> Option<&'static [(Method, &'static str)]> {
        const NO_MORE: &[(Method, &str)] = &[];
        self.0.as_ref().map(|_| NO_MORE)
    }

    fn is_slow(&self) -> bool {
        true
    }

    fn admit<'a>(&'a self, call: &'a ToolCall) -> Admitting<'a> {
        Box::pin(async move {
            let is_told_here = match call.tool.same_as.1 {
                // One without a provider is refused.
                REFRESH => call
                    .text(PROVIDER)
                    .is_none_or(|provider| refresh::free(&provider).is_some()),
                CONFIRM => is_confirmed_here(self.asking()?, &sent(call)).await?,
                // The first changes nothing, and the last is always answered here.
                _ => true,
            };
            is_told_here.then_some(()).ok_or(Stopped::Relayed)
        })
    }

    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.make(&call).await })
    }
}

impl Agents {
    fn asking(&self) -> Result<&Asking, Stopped> {
        self.0.as_deref().ok_or(Stopped::Relayed)
    }

    async fn make(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let asking = self.asking()?;
        // The host lets in nobody else.
        let caller = call.caller.as_ref().filter(|_| call.is_admins());
        let caller = caller.ok_or_else(|| Stopped::told(SIGNED_OUT))?;
        // What an agent changes is stored without the ids of its call's trace, as by the TypeScript API.
        let (trace, commits) = (None, &Commits::default());
        match call.tool.same_as.1 {
            PREVIEW => {
                let answer = batches::preview(asking, &sent(call)).await;
                Stopped::of(told(answer)?)
            }
            CONFIRM => {
                let answer = confirm::confirm(asking, caller, trace, &sent(call)).await;
                confirmed(told(answer)?)
            }
            REFRESH => {
                let provider = call.text(PROVIDER);
                let provider = provider.ok_or_else(|| Stopped::told(NO_PROVIDER))?;
                let provider = refresh::free(&provider).ok_or(Stopped::Relayed)?;
                // A provider that did not answer is told of in the same way as one that did.
                let answer = refresh::run(asking, caller, trace, commits, provider).await?;
                Ok(answer.body)
            }
            CREATE => {
                let sent = json!({ "proposals": call.arguments.get("proposals") });
                let answer = sets::create(asking, caller, trace, commits, &sent).await;
                coded(told(answer)?)
            }
            _ => Err(Failed("a tool has no command".into()).into()),
        }
    }
}

fn sent(call: &ToolCall) -> Value {
    Value::Object(call.arguments.clone())
}

fn told(answer: Result<Answer, Stop>) -> Result<Answer, Failed> {
    match answer {
        Ok(answer) | Err(Stop::Told(answer)) => Ok(answer),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// Whether a confirmation can be told here. One that is refused is.
async fn is_confirmed_here(asking: &Asking, sent: &Value) -> Result<bool, Failed> {
    match Confirmed::read(sent) {
        Ok(Some(confirmed)) => {
            let _turn = batches::PLANNING.acquire().await;
            batches::is_planned_here(asking, &confirmed.chosen.selection).await
        }
        Ok(None) => Ok(false),
        Err(_) => Ok(true),
    }
}

/// A batch that was not stored because its plan changed or is held back is told with the plan as it is now.
fn confirmed(answer: Answer) -> Result<Value, Stopped> {
    let Some(preview) = answer.body.get("currentPreview") else {
        return Stopped::of(answer);
    };
    let error = &answer.body["error"];
    let refused = json!({
        "code": error["code"],
        "message": error["message"],
        "currentPreview": preview,
    });
    Err(Stopped::Told(js::stringify(&refused)))
}

/// Why no set was made is told by its code.
fn coded(answer: Answer) -> Result<Value, Stopped> {
    if answer.status.is_client_error()
        && let Some(code) = answer.body["error"]["code"].as_str()
    {
        return Err(Stopped::told(code));
    }
    Stopped::of(answer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::StatusCode;

    fn call(name: &str, arguments: Value) -> ToolCall {
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are named")
        };
        let mut tools = TOOLS.tools.iter();
        ToolCall {
            tool: tools.find(|tool| tool.name == name).unwrap(),
            arguments,
            caller: None,
            acting: None,
            is_operators: true,
            is_repeat: false,
            origin: String::new(),
            trace: None,
        }
    }

    /// A key and a team decide whether a host can ask Scrydex. Nothing is counted or kept for a call without them.
    #[tokio::test]
    async fn without_what_it_takes_to_ask_every_call_is_left() {
        let agents = Arc::new(Agents(None));
        for tool in TOOLS.tools {
            assert_eq!(agents.makes_too(tool), None, "{}", tool.name);
            let ran = agents.clone().run(call(tool.name, json!({}))).await;
            assert_eq!(ran, Err(Stopped::Relayed), "{}", tool.name);
        }
    }

    #[tokio::test]
    async fn a_provider_that_is_not_read_here_is_left_before_its_key_is_used() {
        let agents = Agents(None);
        for (provider, left) in [
            (json!("tcgdex"), false),
            (json!(" ScryFall "), false),
            (json!(" "), false),
            (json!("mtgjson"), true),
            (json!("scrydex"), true),
            (json!("nobody"), true),
        ] {
            let call = call(
                "catalog.run-provider-refresh",
                json!({ "providerKey": provider }),
            );
            let admitted = agents.admit(&call).await;
            assert_eq!(admitted == Err(Stopped::Relayed), left, "{provider}");
        }
    }

    #[test]
    fn a_plan_that_changed_is_told_with_the_refusal() {
        let refused = |more: Value| {
            let mut body = json!({ "error": { "code": "a_code", "message": "Some words." } });
            if let Value::Object(more) = more {
                body.as_object_mut().unwrap().extend(more);
            }
            confirmed(Answer::new(StatusCode::CONFLICT, body))
        };
        let preview = json!({ "currentPreview": { "planFingerprint": "a" } });
        let words =
            r#"{"code":"a_code","message":"Some words.","currentPreview":{"planFingerprint":"a"}}"#;
        assert_eq!(refused(preview), Err(Stopped::told(words)));
        assert_eq!(refused(Value::Null), Err(Stopped::told("Some words.")));
        let batch = json!({ "batchId": "job_1" });
        let stored = Answer::new(StatusCode::ACCEPTED, batch.clone());
        assert_eq!(confirmed(stored), Ok(batch));
        assert_eq!(confirmed(Answer::relayed()), Err(Stopped::Relayed));
    }

    #[test]
    fn why_no_set_is_made_is_told_by_its_code() {
        let busy = Answer::error(StatusCode::CONFLICT, "a_code", "Some words.");
        assert_eq!(coded(busy), Err(Stopped::told("a_code")));
        let made = json!({ "items": [] });
        assert_eq!(coded(Answer::ok(made.clone())), Ok(made));
    }
}
