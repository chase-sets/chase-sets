//! What a change of many records at once would do, and the work it is once someone confirms it.
//! `bulk-lifecycle.ts`.

use crate::{
    Refused, Stop, must,
    queue::{Done, Work},
    sent,
    table::{Row, Table},
};
use chase_sets_api_mounts::{Failed, coerce, rows};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// An action, the status it starts from, and what a record then is.
pub type Action = (&'static str, &'static str, &'static str);

/// What can be done to many records of most kinds.
pub fn actions(table: &Table) -> [Action; 3] {
    let (begin, begun) = table.begin;
    // Drafts are archived one at a time.
    let archived = if table.drafts_end {
        "archived in bulk"
    } else {
        "archived"
    };
    [
        (begin, "draft", begun),
        ("deprecate", "active", "deprecated"),
        ("archive", "deprecated", archived),
    ]
}

/// What a caller reads who chose no record at all.
const NONE: &str = "Choose at least one record.";

/// The records a caller means: those they name, or all that a list holds.
enum Selection<'a> {
    Named(Vec<String>),
    Listed(Option<&'a Value>),
}

impl<'a> Selection<'a> {
    fn of(sent: &'a Value) -> Self {
        let selection = sent::given(sent, "selection");
        let member = |name| selection.and_then(|selection| selection.get(name));
        if member("mode").and_then(Value::as_str) == Some("filter") {
            return Self::Listed(member("query"));
        }
        let named = member("ids")
            .and_then(Value::as_array)
            .into_iter()
            .flatten();
        Self::Named(named.filter_map(Value::as_str).map(str::to_owned).collect())
    }

    fn mode(&self) -> &'static str {
        match self {
            Self::Named(_) => "ids",
            Self::Listed(_) => "filter",
        }
    }
}

/// The same of at least one record. `none` is what a caller reads who chose none.
pub async fn chosen(
    db: &Pool,
    table: &Table,
    sent: &Value,
    none: &str,
) -> Result<(&'static str, Vec<String>), Stop> {
    let (mode, ids) = selected(db, table, sent).await?;
    must(!ids.is_empty(), none)?;
    Ok((mode, ids))
}

/// How a caller chose the records, and the id of each, once.
pub async fn selected(
    db: &Pool,
    table: &Table,
    sent: &Value,
) -> Result<(&'static str, Vec<String>), Failed> {
    let selection = Selection::of(sent);
    let mode = selection.mode();
    let ids = match selection {
        Selection::Named(ids) => ids,
        Selection::Listed(query) => {
            let asked = |name: &str| {
                let text = query.and_then(|query| query.get(name)?.as_str());
                text.map(|text| js::trim(text).to_owned())
            };
            table.ids(db, asked).await?
        }
    };
    let ids = distinct(&ids).into_iter().map(str::to_owned);
    Ok((mode, ids.collect()))
}

/// `resolveSelection`: the records a change is confirmed for.
pub async fn confirmed_ids(db: &Pool, table: &Table, sent: &Value) -> Result<Vec<String>, Stop> {
    Ok(chosen(db, table, sent, NONE).await?.1)
}

/// A step in the life of many records of one kind. Whether there is such a step, and whether a record
/// can take it, is for the job to find out.
pub async fn confirmed(db: &Pool, table: &Table, kind: &str, sent: &Value) -> Result<Work, Stop> {
    let action = coerce::text(sent.get("action"));
    let action = action.ok_or_else(|| Refused("action must be text.".into()))?;
    Ok(Work {
        kind: format!("catalog.authoring.{kind}.lifecycle"),
        action,
        ids: confirmed_ids(db, table, sent).await?,
        done: Done::Whole,
    })
}

pub async fn preview(
    db: &Pool,
    table: &Table,
    actions: &[Action],
    sent: &Value,
) -> Result<Value, Stop> {
    let action = coerce::text(sent.get("action")).unwrap_or_default();
    let mut actions = actions.iter();
    let (_, from, done) = actions
        .find(|(name, ..)| *name == action)
        .ok_or_else(|| Refused(format!("Unknown bulk action: {action}.")))?;
    let (mode, ids) = chosen(db, table, sent, NONE).await?;
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let rows = table.rows(db, &ids).await?;
    let text = |row: &'_ Row, column: &str| row.get(column)?.as_str().map(str::to_owned);
    let found: Option<HashMap<_, _>> = rows
        .iter()
        .map(|row| {
            let name = text(row, "name").filter(|name| !name.is_empty());
            // An item has a title, and neither a name nor a key.
            let label = name.or_else(|| text(row, "key").or_else(|| text(row, "title")))?;
            Some((text(row, table.id)?, (label, text(row, "status")?)))
        })
        .collect();
    let found = found.ok_or_else(rows::unread)?;
    let mut ready = 0;
    let candidates: Vec<Value> = ids
        .iter()
        .map(|id| {
            let missing = (*id, "missing", Some("Record was not found.".to_owned()));
            let (label, status, reason) = match found.get(*id) {
                None => missing,
                Some((label, status)) => {
                    let blocked = || {
                        let many = table.plural;
                        format!("Only {from} {many} can be {done}. Current status: {status}.")
                    };
                    (
                        label.as_str(),
                        status.as_str(),
                        (status != from).then(blocked),
                    )
                }
            };
            ready += usize::from(reason.is_none());
            json!({
                "id": id,
                "label": label,
                "status": status,
                "outcome": if reason.is_none() { "ready" } else { "blocked" },
                "reason": reason,
            })
        })
        .collect();
    Ok(json!({
        "mode": mode,
        "action": action,
        "ids": ids,
        "total": ids.len(),
        "ready_count": ready,
        "blocked_count": ids.len() - ready,
        "candidates": candidates,
    }))
}

/// `normalizeBulkIds`: each id once, where it was first named.
pub fn distinct(ids: &[String]) -> Vec<&str> {
    let mut seen = HashSet::new();
    let ids = ids.iter().map(|id| js::trim(id));
    ids.filter(|id| !id.is_empty() && seen.insert(*id))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_selection_is_the_records_named_or_a_list() {
        let named = |sent: Value| match Selection::of(&sent) {
            Selection::Named(ids) => ids,
            Selection::Listed(_) => panic!("{sent}"),
        };
        let ids = json!({ "selection": { "mode": "ids", "ids": [" a ", 7, null, "", "a", "b"] } });
        assert_eq!(distinct(&named(ids)), ["a", "b"]);
        for none in [
            json!({}),
            json!(null),
            json!({ "selection": null }),
            json!({ "selection": "filter" }),
            json!({ "selection": { "mode": "all", "ids": "a" } }),
        ] {
            assert!(named(none).is_empty());
        }
        let listed = json!({ "selection": { "mode": "filter", "ids": ["a"], "query": { "status": "draft" } } });
        assert_eq!(Selection::of(&listed).mode(), "filter");
    }
}
