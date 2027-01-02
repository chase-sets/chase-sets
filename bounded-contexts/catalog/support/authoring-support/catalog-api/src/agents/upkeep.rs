//! What else agents change of the Catalog at `/mcp`, after the `mcp.ts` of each feature: what a shipped item
//! measures, what a product holds, how often a provider is looked at, which set of a provider is which, and the work
//! on many sets or observations that somebody stops. Each ends in what its route does.

use super::{
    NO_BATCH,
    changes::{Changes, SIGNED_OUT, unconfirmed, written},
    listed, refusal, told, unsafe_int,
};
use crate::{
    NAME, Stop, batches, contents, measures, review_jobs, reviews, routes::environment, schedule,
    sent,
};
use chase_sets_api_mounts::{
    Answer, Caller, Commits, Failed, Params,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use http::{Method, StatusCode};
use serde_json::{Map, Value, json};
use std::sync::Arc;

const REPLACE: &str = "catalog.replace-product-contents";

const POST: Method = Method::POST;
const PUT: Method = Method::PUT;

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
        tool(
            "catalog.preview-product-measure-profile",
            POST,
            measures::PREVIEW,
        ),
        tool(
            "catalog.create-product-measure-profile",
            POST,
            measures::ALL,
        ),
        tool("catalog.revise-product-measure-profile", PUT, measures::ONE),
        tool(
            "catalog.archive-product-measure-profile",
            POST,
            measures::ARCHIVE,
        ),
        tool(REPLACE, PUT, contents::CONTAINER),
        tool("catalog.pause-provider-refresh", POST, schedule::PAUSE),
        tool("catalog.resume-provider-refresh", POST, schedule::RESUME),
        tool("catalog.propose-scope-mapping", POST, reviews::PROPOSE),
        tool("catalog.review-scope-mappings", POST, reviews::MAPPINGS),
        tool("catalog.cancel-scope-sync-batch", POST, batches::CANCEL),
        tool("catalog.resume-scope-sync-batch", POST, batches::RESUME),
        tool("catalog.retry-scope-sync-unit", POST, batches::RETRY),
        tool(
            "catalog.cancel-merge-candidate-bulk-job",
            POST,
            review_jobs::CANCEL,
        ),
    ],
    runs: |hosted| {
        let changes = Changes {
            catalog: hosted.database(NAME),
            marketplace: hosted.database("marketplace"),
        };
        Arc::new(Upkeep(changes, environment(hosted)))
    },
};

/// With the environment whose ledger of paid requests a change of a batch takes its turn by.
struct Upkeep(Changes, String);

impl Runs for Upkeep {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.make(call).await })
    }
}

impl Upkeep {
    async fn make(&self, call: ToolCall) -> Result<Value, Stopped> {
        let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
        // The host lets in nobody else.
        if !call.is_admins() {
            return Err(told(SIGNED_OUT));
        }
        let path = call.tool.same_as.1;
        if path.starts_with(measures::ALL) {
            return self.measured(&call, caller).await;
        }
        let db = &self.0.catalog;
        let body = match path {
            contents::CONTAINER => replaced(&call)?,
            _ => Value::Object(call.arguments.clone()),
        };
        holds(&body)?;
        match path {
            contents::CONTAINER | reviews::PROPOSE | reviews::MAPPINGS => {
                let commits = Commits::default();
                let commands = &self.0.commands(caller, &commits);
                let done = if path == contents::CONTAINER {
                    let params = &named(&call, "containerCatalogItemId");
                    let rule = (PUT.as_str(), path);
                    contents::command(commands, rule, params, written(&body)).await
                } else {
                    reviews::command(commands, path, written(&body)).await
                };
                Ok(known(done.map_err(coded)?)?.body)
            }
            schedule::PAUSE | schedule::RESUME => {
                let provider = required(&call, "providerKey")?;
                let body = (path == schedule::PAUSE).then(|| written(&body));
                let done = schedule::set(db, &provider, caller, body).await;
                found(done, "provider_refresh_schedule_not_found")
            }
            review_jobs::CANCEL => {
                let id = required(&call, "jobId")?;
                let trace = None;
                let asked = &review_jobs::Asked { db, caller, trace };
                let job = review_jobs::cancelled(asked, &id).await.map_err(refusal)?;
                let job = job.ok_or_else(|| told("Candidate review job not found."))?;
                match job["status"].as_str() {
                    Some("cancelled") => Ok(job),
                    status => Err(Stopped::Told(format!(
                        "Candidate review job already ended as {}.",
                        status.unwrap_or_default()
                    ))),
                }
            }
            _ => {
                let id = required(&call, "batchId")?;
                let set = match path {
                    batches::RETRY => required(&call, "scopeRecordId")?,
                    _ => String::new(),
                };
                let done = batches::command(db, &self.1, path, (&id, &set), caller).await;
                found(done, NO_BATCH)
            }
        }
    }

    async fn measured(&self, call: &ToolCall, caller: &Caller) -> Result<Value, Stopped> {
        let mut sent = call.arguments.clone();
        if call.tool.same_as.1 != measures::PREVIEW {
            if sent.remove("confirmed") != Some(true.into()) {
                return Err(told("Confirm this exact action."));
            }
            for name in ["idempotencyKey", "confirmationText"] {
                sent.remove(name);
            }
        }
        let sent = Value::Object(sent);
        holds(&sent)?;
        let commits = Commits::default();
        let commands = &self.0.commands(caller, &commits);
        let (method, path) = &call.tool.same_as;
        let rule = (method.as_str(), *path);
        let params = &named(call, "profileId");
        let done = measures::command(commands, rule, params, written(&sent)).await;
        Ok(known(done.map_err(refusal)?)?.body)
    }
}

/// PostgreSQL keeps no text with a NUL.
fn holds(sent: &Value) -> Result<(), Stopped> {
    sent::without_nul(sent).map_err(|refused| Stopped::Told(refused.0))
}

/// The record a route has in its path, which reads what kind of id it is.
fn named(call: &ToolCall, name: &str) -> Params {
    let id = call.arguments.get(name).and_then(Value::as_str);
    [("id", id.unwrap_or_default().to_owned())]
        .into_iter()
        .collect()
}

fn known(done: Option<Answer>) -> Result<Answer, Failed> {
    done.ok_or_else(|| Failed("a tool has no command".into()))
}

fn required(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = call.text(name);
    text.ok_or_else(|| Stopped::Told(format!("{name} is required.")))
}

/// What a route told, or `missing` where there is nothing.
fn found(done: Result<Answer, Stop>, missing: &str) -> Result<Value, Stopped> {
    let answer = done.map_err(refusal)?;
    match answer.status {
        StatusCode::NOT_FOUND => Err(told(missing)),
        status if status.is_success() => Ok(answer.body),
        _ => Err(refusal(Stop::Told(answer))),
    }
}

/// A refusal of what was asked about a mapping is told by its code.
fn coded(stop: Stop) -> Stopped {
    if let Stop::Told(Answer { body, .. }) = &stop
        && let Some(code) = body["error"]["code"].as_str()
        && code.starts_with("provider_scope_mapping_")
    {
        return told(code);
    }
    refusal(stop)
}

/// What a product is to hold. An id of another kind is refused first, and then all else that does not fit at once.
fn replaced(call: &ToolCall) -> Result<Value, Stopped> {
    call.id("containerCatalogItemId", "cat")?;
    let sent = &call.arguments;
    let issues: Vec<Value> = no_version(sent).chain(unconfirmed(sent)).collect();
    if !issues.is_empty() {
        return Err(Stopped::Told(listed(&issues)));
    }
    Ok(Value::Object(sent.clone()))
}

/// `z.int().nonnegative()`
fn no_version(sent: &Map<String, Value>) -> impl Iterator<Item = Value> {
    const NAME: &str = "expectedVersion";
    let number = sent.get(NAME).and_then(Value::as_f64).unwrap_or_default();
    let below = (number < 0.0).then(|| {
        json!({
            "origin": "number",
            "code": "too_small",
            "minimum": 0,
            "inclusive": true,
            "path": [NAME],
            "message": "Too small: expected number to be >=0",
        })
    });
    unsafe_int(NAME, number).into_iter().chain(below)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Refused;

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
            address: None,
            trace: None,
        }
    }

    fn words(stopped: Stopped) -> String {
        match stopped {
            Stopped::Told(words) => words,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn what_a_product_is_to_hold_is_looked_at_before_it_is_read() {
        let replaced = |change: Value| {
            let mut sent = json!({
                "containerCatalogItemId": "cat_1", "expectedVersion": 0, "lines": [], "confirmed": true,
            });
            for (name, value) in change.as_object().unwrap() {
                sent[name] = value.clone();
            }
            replaced(&call(REPLACE, sent)).map_err(words)
        };
        assert!(replaced(json!({ "expectedVersion": 9_007_199_254_740_991_i64 })).is_ok());
        let odd = json!({ "containerCatalogItemId": "ref_1", "expectedVersion": -1 });
        let refused = "containerCatalogItemId must start with cat_.";
        assert_eq!(replaced(odd), Err(refused.into()));
        let paths = |change: Value| -> Vec<(Value, Value)> {
            let issues = replaced(change).unwrap_err();
            let issues: Vec<Value> = serde_json::from_str(&issues).unwrap();
            let named = |one: &Value| (one["path"][0].clone(), one["origin"].clone());
            issues.iter().map(named).collect()
        };
        let version = |origin: &str| (json!("expectedVersion"), json!(origin));
        assert_eq!(
            paths(json!({ "expectedVersion": -1, "confirmed": false })),
            [version("number"), (json!("confirmed"), Value::Null)]
        );
        assert_eq!(paths(json!({ "expectedVersion": 1e300 })), [version("int")]);
        assert_eq!(
            paths(json!({ "expectedVersion": -1e300 })),
            [version("int"), version("number")]
        );
    }

    #[test]
    fn only_a_mapping_is_refused_by_a_code() {
        let error = |code: &str| {
            let answer = Answer::error(StatusCode::BAD_REQUEST, code, "Some words.");
            words(coded(Stop::Told(answer)))
        };
        let code = "provider_scope_mapping_no_candidates";
        assert_eq!(error(code), code);
        assert_eq!(error("conflict"), "Some words.");
        let refused = words(coded(Refused(reviews::NO_COORDINATE.into()).into()));
        assert_eq!(refused, reviews::NO_COORDINATE);
    }

    #[test]
    fn what_is_not_there_is_told_in_the_words_of_the_tool() {
        let missing = Answer::error(StatusCode::NOT_FOUND, "not_found", batches::NOT_FOUND);
        assert_eq!(words(found(Ok(missing), NO_BATCH).unwrap_err()), NO_BATCH);
        let batch = json!({ "batchId": "job_1" });
        let there = found(Ok(Answer::ok(batch.clone())), NO_BATCH);
        assert_eq!(there.map_err(words), Ok(batch));
    }
}
