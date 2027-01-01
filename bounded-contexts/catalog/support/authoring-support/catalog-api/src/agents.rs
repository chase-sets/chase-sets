//! What agents read of the Catalog at `/mcp`: the `mcp.ts` of its features. Each tool tells what a route tells,
//! and what that route reads answers it. All are for who operates the platform.

pub mod changes;
pub mod many;
pub mod upkeep;

use crate::{
    NAME, Stop, batches, blueprints, categories, contents, coverage, discoveries, fields, items,
    jobs, mappings, measures, observations, publishing, references::records, schedule, scopes,
};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce,
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js::stringify;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const ITEMS: &str = "catalog.search-items";
const ITEM: &str = "catalog.get-item";
const FIELDS: &str = "catalog.list-fields";
const RECORDS: &str = "catalog.list-reference-records";
const BLUEPRINTS: &str = "catalog.list-blueprints";
const BLUEPRINT: &str = "catalog.get-blueprint";
const CATEGORIES: &str = "catalog.list-categories";
const CATEGORY: &str = "catalog.get-category";
const CONTENT_TYPES: &str = "catalog.list-product-content-types";
const CONTENT_POLICIES: &str = "catalog.list-product-content-inclusion-policies";
const CONTAINER: &str = "catalog.list-product-contents-for-container";
const CONTAINED: &str = "catalog.list-product-containers-for-contained";
const MEASURES: &str = "catalog.list-product-measure-profiles";
const SCHEDULES: &str = "catalog.list-provider-refresh-schedules";
const SCOPES_SEEN: &str = "catalog.list-scope-observations";
const PROPOSALS: &str = "catalog.list-scope-record-proposals";
const INBOX: &str = "catalog.get-scope-mapping-inbox";
const COVERAGE: &str = "catalog.get-scope-coverage";
const SCOPES: &str = "catalog.list-scope-records";
const SCOPE: &str = "catalog.get-scope-record";
const OBSERVATIONS: &str = "catalog.list-source-observations";
const REVIEW_JOBS: &str = "catalog.list-merge-candidate-bulk-jobs";
const JOB: &str = "catalog.get-authoring-job";
const BATCH: &str = "catalog.get-scope-sync-batch";

const SIGNED_OUT: &str = "Missing required operator permission: catalog.view.";
pub(crate) const NO_ITEM: &str = "Catalog Item not found.";
pub(crate) const NO_SCOPE: &str = "Scope Record not found.";
pub(crate) const NO_JOB: &str = "Catalog authoring job not found.";
pub(crate) const NO_BATCH: &str = "Scope Sync Batch not found.";

/// `Number.MAX_SAFE_INTEGER`
const SAFE: i64 = 9_007_199_254_740_991;

const fn tool(name: &'static str, path: &'static str) -> Tool {
    wider(name, path, &[])
}

const fn wider(name: &'static str, path: &'static str, reads_too: &'static [&'static str]) -> Tool {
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
        tool(ITEMS, items::ALL),
        tool(ITEM, items::ONE),
        tool(FIELDS, fields::ALL),
        tool(RECORDS, records::ALL),
        tool(BLUEPRINTS, blueprints::ALL),
        tool(BLUEPRINT, blueprints::ONE),
        tool(CATEGORIES, categories::ALL),
        tool(CATEGORY, categories::ONE),
        tool(CONTENT_TYPES, contents::TYPES),
        tool(CONTENT_POLICIES, contents::POLICIES),
        wider(CONTAINER, contents::CONTAINER, &[contents::AUTHORING]),
        tool(CONTAINED, contents::CONTAINED),
        tool(MEASURES, measures::ALL),
        tool(SCHEDULES, schedule::ALL),
        tool(SCOPES_SEEN, discoveries::OBSERVATIONS),
        tool(PROPOSALS, discoveries::PROPOSALS),
        tool(INBOX, mappings::INBOX),
        tool(COVERAGE, coverage::ONE),
        tool(SCOPES, scopes::ALL),
        tool(SCOPE, scopes::ONE),
        tool(OBSERVATIONS, observations::ALL),
        wider(
            REVIEW_JOBS,
            observations::JOBS,
            &[observations::FAILED_JOBS],
        ),
        tool(JOB, jobs::ONE),
        tool(BATCH, batches::ONE),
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
        Box::pin(async move { read(&self.db, &call).await })
    }
}

async fn read(db: &Pool, call: &ToolCall) -> Result<Value, Stopped> {
    let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
    let asked = &asked(call);
    Ok(match call.tool.name {
        ITEMS => items::page(db, held(call, asked)?).await?,
        ITEM => {
            let id = call.id("catalogItemId", "cat")?;
            found(publishing::detail(db, &id).await?, NO_ITEM)?
        }
        FIELDS => fields::TABLE.page(db, held(call, asked)?).await?,
        RECORDS => records::TABLE.page(db, held(call, asked)?).await?,
        BLUEPRINTS => blueprints::TABLE.page(db, asked).await?,
        BLUEPRINT => {
            let id = call.id("blueprintId", "bpr")?;
            let row = blueprints::TABLE.row(db, &id).await?;
            found(row, blueprints::NOT_FOUND)?
        }
        CATEGORIES => {
            let mut page = categories::TABLE.page(db, asked).await?;
            let stored = page["items"].as_array().map_or(&[][..], Vec::as_slice);
            let items = categories::snapshots(db, stored).await?;
            page["items"] = items.into();
            page
        }
        CATEGORY => {
            let id = call.id("categoryId", "ctg")?;
            let row = categories::TABLE.row(db, &id).await?;
            let row = found(row, categories::NOT_FOUND)?;
            let told = categories::snapshots(db, &[row]).await?;
            told.into_iter().next().unwrap_or_default()
        }
        CONTENT_TYPES => contents::listed(db, contents::TYPES, "").await?,
        CONTENT_POLICIES => contents::listed(db, contents::POLICIES, "").await?,
        CONTAINER => {
            let id = call.id("containerCatalogItemId", "cat")?;
            match call.arguments.get("containerSelectedOptions") {
                None => contents::listed(db, contents::CONTAINER, &id).await?,
                given => {
                    let state = contents::authoring(db, &id, given).await;
                    state.map_err(refusal)?
                }
            }
        }
        CONTAINED => {
            let id = call.id("containedCatalogItemId", "cat")?;
            contents::listed(db, contents::CONTAINED, &id).await?
        }
        MEASURES => measures::list(db).await.map_err(refusal)?,
        SCHEDULES => schedule::list(db).await.map_err(refusal)?,
        SCOPES_SEEN => discoveries::observations(db, asked).await?,
        PROPOSALS => {
            counted(call, "offset")?;
            discoveries::proposals(db, asked).await?
        }
        INBOX => {
            counted(call, "limit")?;
            mappings::inbox(db, asked).await?
        }
        COVERAGE => {
            let id = required(call, "scopeRecordId")?;
            found(coverage::one(db, &id).await?, NO_SCOPE)?
        }
        SCOPES => scopes::records(db, asked).await?,
        SCOPE => {
            let id = required(call, "scopeRecordId")?;
            found(scopes::one(db, &id).await?, NO_SCOPE)?
        }
        OBSERVATIONS => {
            let mut page = observations::list(db, asked).await?;
            for item in page["items"].as_array_mut().into_iter().flatten() {
                item["syncRunId"] = item["sync_run_id"].clone();
            }
            page
        }
        REVIEW_JOBS => {
            required(call, "scopeRecordId")?;
            let items = observations::jobs_of(db, asked, caller).await?;
            json!({ "count": items.len(), "items": items })
        }
        JOB => {
            let id = call.text("jobId").ok_or_else(|| told(&blank("jobId")))?;
            found(jobs::one(db.clone(), id, caller.clone()).await?, NO_JOB)?
        }
        _ => {
            let id = required(call, "batchId")?;
            let batch = batches::one(db, &id, caller).await.map_err(refusal)?;
            let is_there = batch.status.is_success();
            found(is_there.then_some(batch.body), NO_BATCH)?
        }
    })
}

fn told(words: &str) -> Stopped {
    Stopped::Told(words.to_owned())
}

fn found(row: Option<impl Into<Value>>, missing: &str) -> Result<Value, Stopped> {
    row.map(Into::into).ok_or_else(|| told(missing))
}

/// A refusal has the words of its route.
pub fn refusal(stop: Stop) -> Stopped {
    match stop {
        Stop::Failed(failed) => failed.into(),
        Stop::Told(answer) if answer.is_unconfirmed() => {
            Failed("nobody knows whether a change was stored".into()).into()
        }
        Stop::Told(Answer { body, .. }) => match body["error"]["message"].as_str() {
            Some(words) => told(words),
            None => Failed("a refusal has no words".into()).into(),
        },
    }
}

fn required(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = call.text(name);
    text.ok_or_else(|| Stopped::Told(format!("{name} is required.")))
}

/// What a list is asked for, as its route is asked: the names are the same, and so is how a text is taken.
fn asked(call: &ToolCall) -> Query {
    let said = call.arguments.iter().filter_map(|(name, value)| {
        let value = match value {
            Value::String(text) => text.clone(),
            Value::Number(_) => stringify(value),
            _ => return None,
        };
        Some(format!("{name}={}", coerce::encode_uri_component(&value)))
    });
    Query::parse(Some(&said.collect::<Vec<_>>().join("&")))
}

/// The database fails at a number it cannot count to, where the tool hands it on as it came.
fn counted(call: &ToolCall, name: &str) -> Result<(), Failed> {
    let number = call.arguments.get(name).and_then(Value::as_f64);
    match number.is_some_and(|number| number >= 2f64.powi(63)) {
        true => Err(Failed(format!("{name} is more than the database counts"))),
        false => Ok(()),
    }
}

/// `z.int()`: a page is refused whose numbers are past those that are counted one by one, in the library's words.
fn held<'a>(call: &ToolCall, asked: &'a Query) -> Result<&'a Query, Stopped> {
    let issues = ["limit", "offset"].into_iter();
    let issues = issues.filter_map(|name| unsafe_int(name, call.arguments.get(name)?.as_f64()?));
    let issues: Vec<Value> = issues.collect();
    if issues.is_empty() {
        return Ok(asked);
    }
    Err(Stopped::Told(listed(&issues)))
}

/// What is wrong with a whole number that is not counted one by one.
fn unsafe_int(name: &str, number: f64) -> Option<Value> {
    let (code, bound, last, words) = if number > SAFE as f64 {
        ("too_big", "maximum", SAFE, "Too big: expected int to be <=")
    } else if number < -SAFE as f64 {
        (
            "too_small",
            "minimum",
            -SAFE,
            "Too small: expected int to be >=",
        )
    } else {
        return None;
    };
    Some(json!({
        "code": code,
        bound: last,
        "note": "Integers must be within the safe integer range.",
        "origin": "int",
        "inclusive": true,
        "path": [name],
        "message": format!("{words}{last}"),
    }))
}

/// `z.string().trim().min(1)`
fn blank(name: &str) -> String {
    listed(&[json!({
        "origin": "string",
        "code": "too_small",
        "minimum": 1,
        "inclusive": true,
        "path": [name],
        "message": "Too small: expected string to have >=1 characters",
    })])
}

/// The message of a `ZodError`.
pub fn listed(issues: &[Value]) -> String {
    serde_json::to_string_pretty(issues).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Refused;
    use chase_sets_owner_writes::{Failure, Step};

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

    #[test]
    fn a_list_is_asked_as_its_route_is() {
        let asked = asked(&call(
            FIELDS,
            json!({ "search": " 50% + a&b=\u{e9} ", "status": "", "limit": 1e300, "offset": 0.0 }),
        ));
        assert_eq!(asked.decoded("search"), Some(" 50% + a&b=\u{e9} "));
        assert_eq!(asked.decoded("status"), Some(""));
        assert_eq!(asked.decoded("limit"), Some("1e+300"));
        assert_eq!(asked.decoded("offset"), Some("0"));
        for (number, is_counted) in [
            (9.2e18, true),
            (9_223_372_036_854_775_808.0, false),
            (1e300, false),
        ] {
            let call = call(INBOX, json!({ "limit": number }));
            assert_eq!(counted(&call, "limit").is_ok(), is_counted, "{number}");
        }
        assert!(counted(&call(INBOX, json!({})), "limit").is_ok());
        assert_eq!(asked.decoded("valueType"), None);
    }

    #[test]
    fn a_page_whose_numbers_are_not_counted_one_by_one_is_refused() {
        let words = |given| {
            let call = call(FIELDS, given);
            match held(&call, &asked(&call)) {
                Err(Stopped::Told(words)) => words,
                _ => String::new(),
            }
        };
        assert_eq!(words(json!({ "limit": SAFE, "offset": -SAFE })), "");
        let refused = words(json!({ "limit": 1e300, "offset": -SAFE - 1 }));
        let expected = r#"[
  {
    "code": "too_big",
    "maximum": 9007199254740991,
    "note": "Integers must be within the safe integer range.",
    "origin": "int",
    "inclusive": true,
    "path": [
      "limit"
    ],
    "message": "Too big: expected int to be <=9007199254740991"
  },
  {
    "code": "too_small",
    "minimum": -9007199254740991,
    "note": "Integers must be within the safe integer range.",
    "origin": "int",
    "inclusive": true,
    "path": [
      "offset"
    ],
    "message": "Too small: expected int to be >=-9007199254740991"
  }
]"#;
        assert_eq!(refused, expected);
    }

    #[test]
    fn a_refusal_has_the_words_of_its_route() {
        assert_eq!(found(Some(1), "None."), Ok(json!(1)));
        assert_eq!(found(None::<Value>, "None."), Err(told("None.")));
        assert_eq!(refusal(Refused("No.".into()).into()), told("No."));
        let unanswered = Failure::TimedOut(Step::Commit);
        for stop in [Failed("away".into()).into(), unanswered.into()] {
            assert!(matches!(refusal(stop), Stopped::Failed(_)));
        }
        let overtaken = Stop::from(Failure::TimedOut(Step::Query));
        assert!(matches!(refusal(overtaken), Stopped::Told(_)));
        let named = call(SCOPE, json!({ "scopeRecordId": " \u{feff}" }));
        let refused = required(&named, "scopeRecordId");
        assert_eq!(refused, Err(told("scopeRecordId is required.")));
    }
}
