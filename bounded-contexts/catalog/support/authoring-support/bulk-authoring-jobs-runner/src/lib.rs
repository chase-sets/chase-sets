//! Catalog's durable job lane for authoring in bulk: the records an operator
//! activates, publishes, deprecates or archives together, and the Catalog Items
//! they publish, remove or edit together. The README says how.
// Only the PostgreSQL lane uses some of this.
#![cfg_attr(not(feature = "native-postgres"), allow(dead_code))]
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

pub mod edit;
pub mod extension;
pub mod item;
pub mod lifecycle;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod publication;
pub mod selection;
#[cfg(test)]
mod tests;

/// Why a command, or a whole job, is refused, in the words its asker reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal(pub String);

impl From<&str> for Refusal {
    fn from(words: &str) -> Self {
        Self(words.to_owned())
    }
}

/// A stored shape no Catalog command writes, or an event this port does not know.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unread;

/// What a job does with each of its records.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Its command may run.
    Ready,
    /// It asked for nothing that could still be done.
    Skipped,
    Succeeded,
    Failed,
}

impl Outcome {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Skipped => "skipped",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
        }
    }
}

/// A record as its job's result lists it, in the members the incumbent gives that
/// kind of job. Until its command ran it is `ready`. A record its preview blocked
/// is `skipped` from the start, as nothing reads a job's preview.
#[derive(Debug, Clone, PartialEq)]
pub struct Candidate(pub Map<String, Value>);

impl Candidate {
    /// `value` is an object.
    fn new(value: Value, outcome: Outcome, reason: Option<&str>) -> Self {
        let Value::Object(members) = value else {
            unreachable!("a candidate is written as an object");
        };
        let mut candidate = Self(members);
        candidate.end(outcome, reason);
        candidate
    }

    pub fn text(&self, member: &str) -> &str {
        self.0.get(member).and_then(Value::as_str).unwrap_or("")
    }

    /// What the asker calls it: the progress names the last one served.
    pub fn label(&self) -> &str {
        match self.0.get("label") {
            Some(_) => self.text("label"),
            None => self.text("title"),
        }
    }

    pub fn id(&self) -> &str {
        match self.0.get("catalog_item_id") {
            Some(_) => self.text("catalog_item_id"),
            None => self.text("id"),
        }
    }

    pub fn ready(&self) -> bool {
        self.text("outcome") == Outcome::Ready.as_str()
    }

    fn set(&mut self, member: &str, value: impl Into<Value>) {
        self.0.insert(member.to_owned(), value.into());
    }

    fn end(&mut self, outcome: Outcome, reason: Option<&str>) {
        self.set("outcome", outcome.as_str());
        self.set("reason", reason);
    }

    /// Its command was refused, or its stream could not be read.
    pub fn fail(&mut self, words: &str) {
        self.end(Outcome::Failed, Some(words));
    }
}

/// `CatalogAuthoringBulkJobProgress` of a whole job's phase, or of the units of one.
pub fn progress(phase: &str, completed: i64, total: i64) -> Value {
    json!({
        "phase": phase, "completed": completed, "total": total,
        "currentName": null, "status": phase,
    })
}

/// What a job says while it is worked on: how far it has come, and the record it
/// served last.
pub fn come(completed: usize, total: usize, last: &Candidate) -> Value {
    json!({
        "phase": "running", "completed": completed, "total": total,
        "currentName": last.label(), "status": last.text("outcome"),
    })
}

/// How many of the candidates ended so.
fn count(candidates: &[Value], outcome: &str) -> usize {
    let ended = |candidate: &&Value| candidate.get("outcome") == Some(&json!(outcome));
    candidates.iter().filter(ended).count()
}

/// `BulkLifecycleResult`, or `BulkEditCatalogItemResult` with `ids` named as its
/// items'.
pub fn whole_result(action: &str, ids: &str, candidates: Vec<Candidate>) -> Value {
    let asked: Vec<_> = candidates.iter().map(|c| c.id().to_owned()).collect();
    let candidates: Vec<_> = candidates.into_iter().map(|c| c.0.into()).collect();
    let mut result = json!({
        "action": action,
        "total": candidates.len(),
        "succeeded_count": count(&candidates, "succeeded"),
        "skipped_count": count(&candidates, "skipped"),
        "failed_count": count(&candidates, "failed"),
        "candidates": candidates,
    });
    result[ids] = json!(asked);
    result
}

/// `BulkPublishResult` or `BulkRemoveDraftResult`: of one item, for its unit, or of
/// all the units of a job that have ended.
pub fn items_result(removal: bool, items: Vec<String>, candidates: Vec<Value>) -> Value {
    let done = if removal { "succeeded" } else { "published" };
    let mut result = json!({
        "item_ids": items,
        "total": candidates.len(),
        "failed_count": count(&candidates, "failed"),
        "skipped_count": count(&candidates, "skipped"),
    });
    result[format!("{done}_count")] = json!(count(&candidates, done));
    result["candidates"] = candidates.into();
    result
}

/// The texts that are left once trimmed, each once, where it came first.
pub fn unique<'a>(texts: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let trimmed = texts.into_iter().map(js::trim);
    let kept = trimmed.filter(|text| !text.is_empty() && seen.insert(*text));
    kept.map(str::to_owned).collect()
}
