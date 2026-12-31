//! What a job over a scope's Catalog Merge Candidates says of its units, for the worker that does
//! them and for an operator who stops it: `source-observation-merge-candidate-bulk-job-runtime.ts`.

use serde_json::{Value, json};

/// A unit as its job counts it.
#[derive(Clone, Debug, PartialEq)]
pub struct Served {
    pub id: String,
    pub ended: bool,
    pub outcome: Option<Value>,
}

/// What a job says now of its units.
#[derive(Clone, Debug, PartialEq)]
pub struct Told {
    pub progress: Value,
    pub result: Value,
    /// Whether that ends it.
    pub complete: bool,
}

/// How many of a job's records its row says there are.
pub fn saved_as(member: &str, progress: &Value) -> usize {
    let count = progress.get(member).and_then(Value::as_u64);
    count.map_or(0, |count| usize::try_from(count).unwrap_or(usize::MAX))
}

pub fn status(outcome: &Value) -> &str {
    outcome.get("status").and_then(Value::as_str).unwrap_or("")
}

/// `bulkProgress`.
pub fn progress_of(completed: usize, total: usize, last: Option<&str>, complete: bool) -> Value {
    let phase = if complete { "completed" } else { "processing" };
    json!({
        "phase": phase, "completed": completed, "total": total,
        "currentName": null, "status": last,
    })
}

/// How many of the outcomes ended so.
pub fn count(outcomes: &[Value], ended: &str) -> usize {
    let ended = |outcome: &&Value| status(outcome) == ended;
    outcomes.iter().filter(ended).count()
}

const SKIPPED: &str = "skipped-not-eligible";

/// What a job's progress calls the way its last candidate ended.
pub fn progress_status(status: &str) -> &str {
    if status == SKIPPED { "skipped" } else { status }
}

/// `parentUpdateFromWorkUnits` of a job over a scope's candidates. How many there
/// were when it was asked for never shrinks.
pub fn candidates(before: &Value, units: Vec<Served>) -> Told {
    let total = saved_as("total", before).max(units.len());
    let all = units.iter().all(|unit| unit.ended);
    let ended = units.into_iter().filter(|unit| unit.ended);
    let outcomes: Vec<Value> = ended.filter_map(|unit| unit.outcome).collect();
    let complete = all && outcomes.len() >= total;
    let last = outcomes.last().map(status).map(progress_status);
    let progress = progress_of(outcomes.len(), total, last, complete);
    let result = json!({
        "requested": total,
        "promoted": count(&outcomes, "promoted"),
        "deferred": count(&outcomes, "deferred"),
        "skippedNotEligible": count(&outcomes, SKIPPED),
        "failed": count(&outcomes, "failed"),
        "outcomes": outcomes,
    });
    Told {
        progress,
        result,
        complete,
    }
}
