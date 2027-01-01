//! What agents change of single Categories, Blueprints, Reference Records and items at `/mcp`, after the `mcp.ts`
//! of each. A tool ends in the command of its route, which gets the tool's arguments as its body. Before it, a tool
//! refuses in its own order and words. The host keeps the keys.

use super::{listed, refusal, required, told, unsafe_int};
use crate::{
    NAME, Stop, authored, blueprints,
    categories::{self, Category},
    command::Commands,
    items,
    publishing::{self, Wanted},
    references::{ReferenceRecord, records},
    sent, text,
};
use chase_sets_api_mounts::{
    Answer, Body, Caller, Commits, Failed, Params,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_event_store::{Context, Pool};
use http::Method;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const NEW_CATEGORY: &str = "catalog.create-category";
const PUBLISH_RECORD: &str = "catalog.publish-reference-record";
const NEW_ITEM: &str = "catalog.create-item";
const REVISE_ITEM: &str = "catalog.revise-item-metadata";

const POST: Method = Method::POST;
const PUT: Method = Method::PUT;
const DELETE: Method = Method::DELETE;

const fn tool(name: &'static str, method: Method, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (method, path),
        answers_once: false,
        reads_too: &[],
    }
}

/// Not here is the one that takes a promotion's keys from an item, which `catalog-promotions-api` has.
pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(NEW_CATEGORY, POST, categories::ALL),
        tool("catalog.revise-category", PUT, categories::ONE),
        tool("catalog.publish-category", POST, categories::PUBLISH),
        tool("catalog.deprecate-category", POST, categories::DEPRECATE),
        tool("catalog.archive-category", POST, categories::ARCHIVE),
        tool("catalog.create-blueprint", POST, blueprints::ALL),
        tool("catalog.revise-blueprint", PUT, blueprints::ONE),
        tool("catalog.attach-component", POST, blueprints::COMPONENT),
        tool("catalog.detach-component", DELETE, blueprints::COMPONENT),
        tool("catalog.set-blueprint-fields", PUT, blueprints::FIELDS),
        tool(
            "catalog.set-blueprint-dimensions",
            PUT,
            blueprints::DIMENSIONS,
        ),
        tool(
            "catalog.set-blueprint-product-resolution-rules",
            PUT,
            blueprints::ORDER,
        ),
        tool("catalog.publish-blueprint", POST, blueprints::PUBLISH),
        tool("catalog.deprecate-blueprint", POST, blueprints::DEPRECATE),
        tool("catalog.archive-blueprint", POST, blueprints::ARCHIVE),
        tool("catalog.create-reference-record", POST, records::ALL),
        tool(PUBLISH_RECORD, POST, records::PUBLISH),
        tool(NEW_ITEM, POST, items::ALL),
        tool(REVISE_ITEM, PUT, items::METADATA),
        tool("catalog.assign-blueprint", POST, items::BLUEPRINT),
        tool("catalog.assign-category", POST, items::CATEGORY),
        tool("catalog.remove-category", DELETE, items::CATEGORY),
        tool("catalog.set-field-value", PUT, items::FIELD),
        tool("catalog.clear-field-value", DELETE, items::FIELD),
        tool("catalog.set-tags", PUT, items::TAGS),
        tool("catalog.set-image-urls", PUT, items::IMAGE_URLS),
        tool("catalog.set-image-fallback", PUT, items::IMAGE_FALLBACK),
        tool(
            "catalog.clear-image-fallback",
            DELETE,
            items::IMAGE_FALLBACK,
        ),
        tool(
            "catalog.link-external-catalog-item-reference",
            PUT,
            items::ITEM_REFERENCE,
        ),
        tool(
            "catalog.unlink-external-catalog-item-reference",
            DELETE,
            items::ITEM_REFERENCE,
        ),
        tool(
            "catalog.link-external-product-reference",
            PUT,
            items::PRODUCT_REFERENCE,
        ),
        tool(
            "catalog.unlink-external-product-reference",
            DELETE,
            items::PRODUCT_REFERENCE,
        ),
        tool("catalog.publish-item", POST, items::PUBLISH),
        tool("catalog.archive-item", POST, items::ARCHIVE),
        tool("catalog.remove-draft-item", DELETE, items::ONE),
    ],
    runs: |hosted| {
        Arc::new(Changes {
            catalog: hosted.database(NAME),
            marketplace: hosted.database("marketplace"),
        })
    },
};

pub(super) const SIGNED_OUT: &str = "Missing required operator permission: catalog.manage.";

/// `z.int32()`
const PLACES: [i64; 2] = [i32::MIN as i64, i32::MAX as i64];

/// What the paths of the routes name besides the record.
const NAMED: [&str; 5] = [
    "componentId",
    "categoryId",
    "fieldId",
    "providerKey",
    "externalKey",
];

pub(super) struct Changes {
    pub catalog: Pool,
    pub marketplace: Pool,
}

impl Runs for Changes {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.make(call).await })
    }
}

impl Changes {
    /// What a caller's commands are carried out with.
    pub fn commands<'a>(&'a self, caller: &Caller, commits: &'a Commits) -> Commands<'a> {
        Commands {
            db: &self.catalog,
            requests: &self.marketplace,
            context: Context {
                tenant_id: caller.tenant_id.clone(),
                performed_by_user_id: caller.user_id.clone(),
                for_account_id: caller.account_id.clone(),
                trace: None,
            },
            commits,
        }
    }

    async fn make(&self, call: ToolCall) -> Result<Value, Stopped> {
        let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
        // The host lets in nobody else.
        if !call.is_admins() {
            return Err(told(SIGNED_OUT));
        }
        let commits = Commits::default();
        let commands = &self.commands(caller, &commits);
        let id = named(&call)?;
        let params = &params(&call, &id);
        let (method, path) = &call.tool.same_as;
        let rule = (method.as_str(), *path);
        let body = body(call.tool.name, call.arguments, id)?;
        let body = written(&body);
        let done = if rule.1 == items::PUBLISH {
            let done = publishing::publish(commands, params, body).await;
            Some(done.map_err(unpublished)?)
        } else if rule.1.starts_with(categories::ALL) {
            let done = authored::command::<Category>(commands, rule, params, body).await;
            done.map_err(refusal)?
        } else if rule.1.starts_with(blueprints::ALL) {
            let done = blueprints::command(commands, rule, params, body).await;
            done.map_err(refusal)?
        } else if rule.1.starts_with(records::ALL) {
            let done = authored::command::<ReferenceRecord>(commands, rule, params, body).await;
            done.map_err(refusal)?
        } else {
            let done = items::command(commands, rule, params, body).await;
            done.map_err(refusal)?
        };
        let done = done.ok_or_else(|| Failed("a tool has no command".into()))?;
        Ok(done.body)
    }
}

/// Arguments as the body of a route. The host has read them once and seen that they are not too large.
pub(super) fn written(sent: &Value) -> Body {
    let sent = sent.to_string();
    Body::new(async move { Ok(sent.into()) })
}

/// Why an item was not published, with what it lacks.
fn unpublished(stop: Stop) -> Stopped {
    let Stop::Told(Answer { body, .. }) = &stop else {
        return refusal(stop);
    };
    let error = &body["error"];
    let missing = |name: &str| {
        let missing = error[name].as_array()?.iter().filter_map(Value::as_str);
        Some(missing.collect::<Vec<_>>().join(", "))
    };
    let missing = missing("missingTokens")
        .map(|tokens| format!("Missing tokens: {tokens}"))
        .or_else(|| missing("missingFieldIds").map(|ids| format!("Missing fields: {ids}")));
    match (missing, error["code"].as_str(), error["message"].as_str()) {
        (Some(missing), Some(code), Some(words)) => {
            Stopped::Told(format!("{code}: {words} {missing}"))
        }
        _ => refusal(stop),
    }
}

/// The record that is changed. Everything a tool refuses before its command is refused here: first an id that is
/// of another kind, in the order the tool reads them, and then all else that does not fit at once.
fn named(call: &ToolCall) -> Result<String, Stopped> {
    let sent = &call.arguments;
    let path = call.tool.same_as.1;
    let of = |name: &str, kind: &str, given: Option<&Value>| {
        let id = given.and_then(Value::as_str);
        let id = id.map(|id| sent::id(Some(id), kind, name));
        id.transpose().map_err(|refused| Stopped::Told(refused.0))
    };
    let all = |name: &str, kind: &str, given: Option<&Value>| {
        let mut ids = members(given);
        ids.try_for_each(|id| of(name, kind, Some(id)).map(drop))
    };
    let mut issues = Vec::new();
    let id = if path.starts_with(categories::ALL) {
        let id = call.id("categoryId", "ctg")?;
        let parent = sent.get("parentCategoryId");
        // A new one that names none with an empty text has none.
        let parent = parent.filter(|parent| call.tool.name != NEW_CATEGORY || *parent != "");
        of("parentCategoryId", "ctg", parent)?;
        issues.extend(no_texts(sent, "name"));
        issues.extend(no_place(sent));
        issues.extend(no_texts(sent, "description"));
        id
    } else if path.starts_with(blueprints::ALL) {
        // What is changed is read after what it is changed to.
        of("componentId", "cmp", sent.get("componentId"))?;
        for rule in members(sent.get("fieldRules")) {
            of("fieldId", "fld", rule.get("fieldId"))?;
        }
        for rule in members(sent.get("dimensionRules")) {
            of("dimensionId", "dim", rule.get("dimensionId"))?;
            all("optionId", "chc", rule.get("allowedOptionIds"))?;
            for clause in members(rule.get("appliesWhen")) {
                of("dimensionId", "dim", clause.get("dimensionId"))?;
                all("optionId", "chc", clause.get("optionIds"))?;
            }
        }
        all("dimensionId", "dim", sent.get("canonicalDimensionOrder"))?;
        issues.extend(no_texts(sent, "name"));
        issues.extend(no_texts(sent, "description"));
        call.id("blueprintId", "bpr")?
    } else if path.starts_with(records::ALL) {
        const ID: &str = "referenceRecordId";
        if call.tool.name == PUBLISH_RECORD {
            required(call, ID)?;
        }
        call.id(ID, "ref")?
    } else {
        let id = call.id("catalogItemId", "cat")?;
        of("blueprintId", "bpr", sent.get("blueprintId"))?;
        of("categoryId", "ctg", sent.get("categoryId"))?;
        of("fieldId", "fld", sent.get("fieldId"))?;
        let wanted = Wanted::sent(sent.get("expectedVersion"));
        wanted.map_err(|refused| Stopped::Told(refused.0))?;
        all("fieldId", "fld", sent.get("requiredFieldIds"))?;
        issues.extend(unconfirmed(sent));
        id
    };
    if !issues.is_empty() {
        return Err(Stopped::Told(listed(&issues)));
    }
    Ok(id)
}

fn members(list: Option<&Value>) -> impl Iterator<Item = &Value> {
    list.and_then(Value::as_array).into_iter().flatten()
}

/// `z.record(z.string(), z.string())`, for the texts of `name`: the catalog's schema lets anything be one.
fn no_texts(sent: &Map<String, Value>, name: &str) -> Vec<Value> {
    let texts = sent.get(name).and_then(|text| text["values"].as_object());
    let texts = texts.into_iter().flatten();
    let issue = |(locale, text): (&String, &Value)| {
        let kind = match text {
            Value::String(_) => return None,
            Value::Null => "null",
            Value::Bool(_) => "boolean",
            Value::Number(_) => "number",
            Value::Array(_) => "array",
            Value::Object(_) => "object",
        };
        Some(json!({
            "expected": "string",
            "code": "invalid_type",
            "path": [name, "values", locale],
            "message": format!("Invalid input: expected string, received {kind}"),
        }))
    };
    texts.filter_map(issue).collect()
}

/// `z.int32()`, for a place whose number is whole.
fn no_place(sent: &Map<String, Value>) -> Option<Value> {
    const NAME: &str = "displayOrder";
    let number = sent.get(NAME)?.as_f64()?;
    if let Some(issue) = unsafe_int(NAME, number) {
        return Some(issue);
    }
    let [least, most] = PLACES;
    let (code, bound, last, words) = if number > most as f64 {
        (
            "too_big",
            "maximum",
            most,
            "Too big: expected number to be <=",
        )
    } else if number < least as f64 {
        (
            "too_small",
            "minimum",
            least,
            "Too small: expected number to be >=",
        )
    } else {
        return None;
    };
    Some(json!({
        "origin": "number",
        "code": code,
        bound: last,
        "inclusive": true,
        "path": [NAME],
        "message": format!("{words}{last}"),
    }))
}

/// `z.literal(true)`
pub(super) fn unconfirmed(sent: &Map<String, Value>) -> Option<Value> {
    const NAME: &str = "confirmed";
    let is_confirmed = sent.get(NAME).is_some_and(|given| *given == true);
    (!is_confirmed).then(|| {
        json!({
            "code": "invalid_value",
            "values": [true],
            "path": [NAME],
            "message": "Invalid input: expected true",
        })
    })
}

fn params(call: &ToolCall, id: &str) -> Params {
    let named = NAMED.into_iter().filter_map(|name| {
        let given = call.arguments.get(name)?.as_str()?;
        Some((name, given.to_owned()))
    });
    [("id", id.to_owned())].into_iter().chain(named).collect()
}

/// The arguments as the route's body. An item's texts are read there in a way that asks more of them, so they
/// are brought into that shape first.
fn body(tool: &str, sent: Map<String, Value>, id: String) -> Result<Value, Stopped> {
    let mut body = sent;
    if [NEW_ITEM, REVISE_ITEM].contains(&tool) {
        for name in ["title", "subtitle", "description"] {
            if let Some(given) = body.get_mut(name).filter(|given| !given.is_null()) {
                let text = text::localized(Some(given));
                *given = text.map_err(|refused| Stopped::Told(refused.0))?;
            }
        }
        body.insert("itemId".into(), id.into());
    }
    let body = Value::Object(body);
    // Many a route reads no body.
    let holds = sent::without_nul(&body);
    holds.map_err(|refused| Stopped::Told(refused.0))?;
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Refused;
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
            address: None,
            trace: None,
        }
    }

    fn refused(name: &str, arguments: Value) -> String {
        match named(&call(name, arguments)) {
            Err(Stopped::Told(words)) => words,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn an_id_of_another_kind_is_refused_before_all_else() {
        let map = json!({ "defaultLocale": "en", "values": { "en": 1 } });
        let mut category =
            json!({ "categoryId": "ctg_1", "name": map, "parentCategoryId": "cat_1" });
        for name in [NEW_CATEGORY, "catalog.revise-category"] {
            let words = "parentCategoryId must start with ctg_.";
            assert_eq!(refused(name, category.clone()), words);
        }
        category["parentCategoryId"] = "".into();
        let words = "parentCategoryId must start with ctg_.";
        assert_eq!(refused("catalog.revise-category", category.clone()), words);
        assert!(refused(NEW_CATEGORY, category).starts_with('['));
        // That a Reference Record is named is asked only where one is published.
        let unnamed = json!({ "referenceRecordId": " " });
        let words = "referenceRecordId must start with ref_.";
        let create = "catalog.create-reference-record";
        assert_eq!(refused(create, unnamed.clone()), words);
        let words = "referenceRecordId is required.";
        assert_eq!(refused(PUBLISH_RECORD, unnamed), words);
        // Of a Blueprint, what it is changed to is read first.
        let both = json!({ "blueprintId": "x", "componentId": "y" });
        let words = "componentId must start with cmp_.";
        assert_eq!(refused("catalog.attach-component", both), words);
        let clause = json!({ "dimensionId": "dim_2", "optionIds": ["chc_1", "dim_1"] });
        let rule =
            json!({ "dimensionId": "dim_1", "allowedOptionIds": [], "appliesWhen": [clause] });
        let rules = json!({ "blueprintId": "x", "dimensionRules": [rule] });
        let words = "optionId must start with chc_.";
        assert_eq!(refused("catalog.set-blueprint-dimensions", rules), words);
        // And of an item last.
        let version = json!({
            "catalogItemId": " cat_1 ", "expectedVersion": -1, "requiredFieldIds": ["x"], "confirmed": false,
        });
        let words = "expectedVersion must be a non-negative integer, any, or no_stream.";
        assert_eq!(refused("catalog.publish-item", version), words);
    }

    #[test]
    fn what_else_does_not_fit_is_told_at_once() {
        let text = |values: Value| json!({ "defaultLocale": "en", "values": values });
        let sent = json!({
            "categoryId": "ctg_1",
            "name": text(json!({ "en": 1, "de": "a", "fr": null })),
            "displayOrder": 2_147_483_648_i64,
            "description": text(json!({ "en": [] })),
        });
        let issues: Value = serde_json::from_str(&refused(NEW_CATEGORY, sent)).unwrap();
        let told = |at: usize| issues[at]["message"].as_str().unwrap();
        assert_eq!(told(0), "Invalid input: expected string, received number");
        assert_eq!(told(1), "Invalid input: expected string, received null");
        assert_eq!(told(2), "Too big: expected number to be <=2147483647");
        assert_eq!(told(3), "Invalid input: expected string, received array");
        assert_eq!(issues.as_array().unwrap().len(), 4);
        let unconfirmed = json!({ "catalogItemId": "cat_1", "confirmed": false });
        let words = refused("catalog.archive-item", unconfirmed);
        assert!(words.contains("\"message\": \"Invalid input: expected true\""));
    }

    #[test]
    fn a_route_gets_what_its_path_and_its_body_say() {
        let sent = json!({
            "catalogItemId": " cat_1", "providerKey": "a/b", "externalKey": " %41", "confirmed": true,
        });
        let call_of = call("catalog.unlink-external-product-reference", sent);
        let id = named(&call_of).unwrap();
        let params = params(&call_of, &id);
        let get = ["id", "providerKey", "externalKey", "fieldId"].map(|name| params.get(name));
        assert_eq!(get, ["cat_1", "a/b", " %41", ""]);
        let text = json!({ "defaultLocale": "ja", "values": { "EN": " a ", "no such": " " } });
        let sent = json!({ "title": text, "subtitle": null });
        let sent = sent.as_object().unwrap().clone();
        let body_of = |tool| body(tool, sent.clone(), "cat_1".into()).unwrap();
        let normal = json!({ "defaultLocale": "en", "values": { "en": "a" } });
        let expected = json!({ "title": normal, "subtitle": null, "itemId": "cat_1" });
        assert_eq!(body_of(REVISE_ITEM), expected);
        assert_eq!(body_of(NEW_CATEGORY), Value::Object(sent.clone()));
        let nul = json!({ "a": "\0" }).as_object().unwrap().clone();
        let words = "Text cannot hold the character NUL.";
        assert_eq!(body(NEW_ITEM, nul, String::new()), Err(told(words)));
    }

    #[test]
    fn an_item_that_stays_a_draft_says_what_it_lacks() {
        let stop = |error: Value| {
            let body = json!({ "error": error });
            Stop::Told(Answer::new(StatusCode::CONFLICT, body))
        };
        let tokens = json!({ "code": "a", "message": "No.", "missingTokens": ["b", "c"] });
        let fields = json!({ "code": "a", "message": "No.", "missingFieldIds": [] });
        assert_eq!(
            unpublished(stop(tokens)),
            told("a: No. Missing tokens: b, c")
        );
        assert_eq!(unpublished(stop(fields)), told("a: No. Missing fields: "));
        assert_eq!(unpublished(Refused("No.".into()).into()), told("No."));
    }
}
