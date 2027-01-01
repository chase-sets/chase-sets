//! What agents change of many items, Categories or Blueprints at once at `/mcp`, after the `mcp.ts` of each: what
//! that would do, and the job it is once someone confirms it. A tool ends in what its route does, with the tool's
//! arguments as its body.

use super::{
    changes::{SIGNED_OUT, unconfirmed},
    listed, refusal, told,
};
use crate::{
    NAME, Refused, Stop, blueprints,
    bulk::{self, actions, confirmed, selected},
    categories, items, publishing,
    queue::{self, Work},
    sent,
    table::Table,
};
use chase_sets_api_mounts::{
    Caller,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_event_store::Pool;
use http::Method;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const PUBLISHED: &str = "catalog.preview-bulk-publish-catalog-items";
const PUBLISH: &str = "catalog.confirm-bulk-publish-catalog-items";
const ITEMS: &str = "catalog.preview-bulk-catalog-item-lifecycle";
const CHANGE_ITEMS: &str = "catalog.confirm-bulk-catalog-item-lifecycle";
const EDITED: &str = "catalog.preview-bulk-catalog-item-edit";
const EDIT: &str = "catalog.confirm-bulk-catalog-item-edit";
const BLUEPRINTS: &str = "catalog.preview-bulk-blueprint-lifecycle";
const CHANGE_BLUEPRINTS: &str = "catalog.confirm-bulk-blueprint-lifecycle";
const CATEGORIES: &str = "catalog.preview-bulk-category-lifecycle";
const CHANGE_CATEGORIES: &str = "catalog.confirm-bulk-category-lifecycle";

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
        tool(PUBLISHED, items::PUBLISH_PREVIEW),
        tool(PUBLISH, items::PUBLISH_CONFIRM),
        tool(ITEMS, items::PREVIEW),
        tool(CHANGE_ITEMS, items::CONFIRM),
        tool(EDITED, items::EDIT_PREVIEW),
        tool(EDIT, items::EDIT_CONFIRM),
        tool(BLUEPRINTS, blueprints::PREVIEW),
        tool(CHANGE_BLUEPRINTS, blueprints::CONFIRM),
        tool(CATEGORIES, categories::PREVIEW),
        tool(CHANGE_CATEGORIES, categories::CONFIRM),
    ],
    runs: |hosted| {
        Arc::new(Many {
            db: hosted.database(NAME),
        })
    },
};

struct Many {
    db: Pool,
}

impl Runs for Many {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { run(&self.db, call).await })
    }
}

async fn run(db: &Pool, call: ToolCall) -> Result<Value, Stopped> {
    let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
    // The host lets in nobody else.
    if !call.is_admins() {
        return Err(told(SIGNED_OUT));
    }
    let of = Of::tool(call.tool.name);
    let sent = of.sent(call.arguments)?;
    let done = match call.tool.name {
        PUBLISHED => publishing::preview(db, &sent).await,
        PUBLISH => match publishing::confirmed(&sent) {
            Ok(work) => queued(db, caller, &work).await,
            Err(refused) => Err(refused.into()),
        },
        ITEMS => bulk::preview(db, &items::TABLE, &items::ACTIONS, &sent).await,
        CHANGE_ITEMS => match confirmed(db, &items::TABLE, "items", &sent).await {
            Ok(work) => queued(db, caller, &work).await,
            Err(stop) => Err(stop),
        },
        EDITED => items::edit_preview(db, &sent).await,
        EDIT => match items::edit_confirmed(db, &sent).await {
            Ok(work) => queued(db, caller, &work).await,
            Err(stop) => Err(stop),
        },
        BLUEPRINTS => authored(db, &blueprints::TABLE, of, sent).await,
        CATEGORIES => authored(db, &categories::TABLE, of, sent).await,
        CHANGE_BLUEPRINTS => changed(db, caller, &blueprints::TABLE, of, sent).await,
        _ => changed(db, caller, &categories::TABLE, of, sent).await,
    };
    done.map_err(refusal)
}

async fn queued(db: &Pool, caller: &Caller, work: &Work) -> Result<Value, Stop> {
    Ok(queue::add(db, caller, None, work).await?.body)
}

async fn authored(db: &Pool, table: &Table, of: Of, sent: Value) -> Result<Value, Stop> {
    let (mode, sent) = of.held(db, table, sent).await?;
    let mut told = bulk::preview(db, table, &actions(table), &sent).await?;
    told["mode"] = mode.into();
    Ok(told)
}

async fn changed(
    db: &Pool,
    caller: &Caller,
    table: &Table,
    of: Of,
    sent: Value,
) -> Result<Value, Stop> {
    let (_, sent) = of.held(db, table, sent).await?;
    let kind = if of == Of::Blueprints {
        "blueprints"
    } else {
        "categories"
    };
    queued(db, caller, &confirmed(db, table, kind, &sent).await?).await
}

/// What a tool changes many of.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Of {
    Items,
    Blueprints,
    Categories,
}

/// How many Blueprints or Categories a filter may match, by the pages the tool reads them in.
const MOST: usize = 10_500;

impl Of {
    fn tool(name: &str) -> Self {
        match name {
            BLUEPRINTS | CHANGE_BLUEPRINTS => Self::Blueprints,
            CATEGORIES | CHANGE_CATEGORIES => Self::Categories,
            _ => Self::Items,
        }
    }

    /// The name of an id, and what it begins with.
    fn id(self) -> (&'static str, &'static str) {
        match self {
            Self::Items => ("catalogItemId", "cat"),
            Self::Blueprints => ("blueprintId", "bpr"),
            Self::Categories => ("categoryId", "ctg"),
        }
    }

    /// `resolveSelection` of Blueprints and Categories: how they were chosen, and which those are by now.
    async fn held(
        self,
        db: &Pool,
        table: &Table,
        mut sent: Value,
    ) -> Result<(&'static str, Value), Stop> {
        let (mode, ids) = selected(db, table, &sent).await?;
        if mode == "filter" && ids.len() > MOST {
            return Err(Refused(self.too_many().into()).into());
        }
        sent["selection"] = json!({ "mode": "ids", "ids": ids });
        Ok((mode, sent))
    }

    fn too_many(self) -> &'static str {
        if self == Self::Categories {
            "Category selection is incomplete or changed while paging; use explicit ids or a narrower filter."
        } else {
            "Blueprint selection is incomplete or changed while paging; use explicit ids or a narrower filter."
        }
    }

    /// The arguments as the route's body. What a tool refuses before that is refused here: first an id of another
    /// kind, and then all else that does not fit at once.
    fn sent(self, mut sent: Map<String, Value>) -> Result<Value, Stopped> {
        let mut issues = Vec::new();
        let (name, kind) = self.id();
        if let Some(selection) = sent.get_mut("selection") {
            let mode = selection["mode"].as_str().unwrap_or_default().to_owned();
            if mode == "ids" {
                self::ids(selection.get_mut("ids"), kind, name)?;
            }
            issues.extend(self.misfits(selection, &mode));
        }
        if let Some(ids) = sent.get_mut("itemIds") {
            self::ids(Some(&mut *ids), kind, name)?;
            issues.extend(none(ids, &["itemIds"]));
        }
        if let Some(operation) = sent.get_mut("operation") {
            for (name, kind) in [("blueprintId", "bpr"), ("categoryId", "ctg")] {
                if let Some(given) = operation.get_mut(name) {
                    id(given, kind, name)?;
                }
            }
        }
        if self == Self::Items && sent.contains_key("confirmationText") {
            issues.extend(unconfirmed(&sent));
        }
        if !issues.is_empty() {
            return Err(Stopped::Told(listed(&issues)));
        }
        let sent = Value::Object(sent);
        let holds = sent::without_nul(&sent);
        holds.map_err(|refused| Stopped::Told(refused.0))?;
        Ok(sent)
    }

    /// The catalog's schema lets a selection of Blueprints or Categories have the members of both kinds, and one
    /// of items name none.
    fn misfits(self, selection: &Value, mode: &str) -> Vec<Value> {
        if self == Self::Items {
            let ids = selection.get("ids").filter(|_| mode == "ids");
            return ids
                .and_then(|ids| none(ids, &["selection", "ids"]))
                .into_iter()
                .collect();
        }
        let (own, expected, other) = if mode == "ids" {
            ("ids", "array", "query")
        } else {
            ("query", "object", "ids")
        };
        let missing = selection.get(own).is_none().then(|| {
            json!({
                "expected": expected,
                "code": "invalid_type",
                "path": ["selection", own],
                "message": format!("Invalid input: expected {expected}, received undefined"),
            })
        });
        let more = selection.get(other).is_some().then(|| {
            json!({
                "code": "unrecognized_keys",
                "keys": [other],
                "path": ["selection"],
                "message": format!("Unrecognized key: \"{other}\""),
            })
        });
        missing.into_iter().chain(more).collect()
    }
}

/// `parseTypedIdBoundary`
fn id(given: &mut Value, kind: &str, name: &str) -> Result<(), Stopped> {
    let id = sent::id(given.as_str(), kind, name);
    *given = id.map_err(|refused| Stopped::Told(refused.0))?.into();
    Ok(())
}

fn ids(given: Option<&mut Value>, kind: &str, name: &str) -> Result<(), Stopped> {
    let mut given = given.and_then(Value::as_array_mut).into_iter().flatten();
    given.try_for_each(|given| id(given, kind, name))
}

/// `z.array(..).min(1)`
fn none(ids: &Value, path: &[&str]) -> Option<Value> {
    let is_none = ids.as_array().is_some_and(Vec::is_empty);
    is_none.then(|| {
        json!({
            "origin": "array",
            "code": "too_small",
            "minimum": 1,
            "inclusive": true,
            "path": path,
            "message": "Too small: expected array to have >=1 items",
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sent(name: &str, arguments: Value) -> Result<Value, String> {
        let arguments = arguments.as_object().unwrap().clone();
        Of::tool(name)
            .sent(arguments)
            .map_err(|stopped| match stopped {
                Stopped::Told(words) => words,
                other => panic!("{other:?}"),
            })
    }

    #[test]
    fn an_id_of_another_kind_is_refused_before_all_else() {
        let named = |ids: Value| json!({ "selection": { "mode": "ids", "ids": ids, "query": {} } });
        for (name, words) in [
            (ITEMS, "catalogItemId must start with cat_."),
            (BLUEPRINTS, "blueprintId must start with bpr_."),
            (CHANGE_CATEGORIES, "categoryId must start with ctg_."),
        ] {
            assert_eq!(sent(name, named(json!(["x"]))), Err(words.into()));
        }
        let edit = json!({
            "selection": { "mode": "ids", "ids": [] },
            "operation": { "action": "assignBlueprint", "blueprintId": "ctg_1" },
        });
        let words = "blueprintId must start with bpr_.";
        assert_eq!(sent(EDIT, edit), Err(words.into()));
        // The ids of a filter are not read.
        let both = json!({ "selection": { "mode": "filter", "ids": ["x"], "query": {} } });
        let issues: Value = serde_json::from_str(&sent(BLUEPRINTS, both).unwrap_err()).unwrap();
        assert_eq!(issues[0]["message"], "Unrecognized key: \"ids\"");
        assert_eq!(issues.as_array().unwrap().len(), 1);
    }

    #[test]
    fn what_else_does_not_fit_is_told_at_once() {
        let issues = |name, arguments| -> Vec<Value> {
            serde_json::from_str(&sent(name, arguments).unwrap_err()).unwrap()
        };
        let paths = |issues: &[Value]| -> Vec<String> {
            issues
                .iter()
                .map(|issue| issue["path"].to_string())
                .collect()
        };
        let mixed = json!({ "selection": { "mode": "ids", "query": {} } });
        let told = issues(CATEGORIES, mixed);
        assert_eq!(paths(&told), [r#"["selection","ids"]"#, r#"["selection"]"#]);
        let words = "Invalid input: expected array, received undefined";
        assert_eq!(told[0]["message"], words);
        let nobody = json!({
            "selection": { "mode": "ids", "ids": [] }, "action": "archive",
            "confirmed": false, "confirmationText": "a",
        });
        let told = issues(CHANGE_ITEMS, nobody);
        assert_eq!(paths(&told), [r#"["selection","ids"]"#, r#"["confirmed"]"#]);
        let nobody = json!({ "itemIds": [], "confirmed": true, "confirmationText": "a" });
        assert_eq!(paths(&issues(PUBLISH, nobody)), [r#"["itemIds"]"#]);
        // Of the others, nobody is refused later, and a filter may match nobody.
        let nobody = json!({ "selection": { "mode": "ids", "ids": [] }, "confirmationText": "a" });
        assert_eq!(sent(CHANGE_BLUEPRINTS, nobody.clone()), Ok(nobody));
    }

    #[test]
    fn ids_go_on_without_the_spaces_around_them() {
        let given = json!({
            "selection": { "mode": "ids", "ids": [" cat_1 "] },
            "operation": { "action": "assignCategory", "categoryId": " ctg_1" },
        });
        let told = json!({
            "selection": { "mode": "ids", "ids": ["cat_1"] },
            "operation": { "action": "assignCategory", "categoryId": "ctg_1" },
        });
        assert_eq!(sent(EDITED, given), Ok(told));
    }
}
