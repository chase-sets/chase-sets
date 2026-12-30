//! What a job says of its units, and what its readers are told of the job.
use crate::{candidate, observation};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// `OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE`.
pub const CANCELLED: &str = "Operator cancelled candidate review job.";
/// The ways an observation's review ends that the result of its job lists.
const SETTLED: &[&str] = &["promoted", "rejected", "deferred", "skipped", "failed"];
/// Those of a job that brings promoted observations up to date.
const REAPPLIED: &[&str] = &["reapplied", "skipped", "failed"];

/// A unit as its job counts it.
#[derive(Debug, Clone, PartialEq)]
pub struct Served {
    pub id: String,
    pub ended: bool,
    pub outcome: Option<Value>,
}

/// What a job says now of its units.
#[derive(Debug, Clone, PartialEq)]
pub struct Told {
    pub progress: Value,
    pub result: Value,
    /// Whether that ends it.
    pub complete: bool,
}

/// What becomes of a job that is open though no unit of it is.
#[derive(Debug, Clone, PartialEq)]
pub enum Settled {
    Completed {
        progress: Value,
        result: Value,
    },
    /// It has fewer units than it was asked for. That fails it, saying this, once they
    /// can no longer be on their way.
    Short {
        progress: Value,
    },
    /// It stays as it is.
    Open,
}

/// `progress` of a job that fails.
fn failed(mut progress: Value) -> Value {
    progress["phase"] = "failed".into();
    progress
}

/// How many of a job's records its row says there are.
fn saved(progress: &Value) -> usize {
    saved_as("total", progress)
}

fn saved_as(member: &str, progress: &Value) -> usize {
    let count = progress.get(member).and_then(Value::as_u64);
    count.map_or(0, |count| usize::try_from(count).unwrap_or(usize::MAX))
}

fn status(outcome: &Value) -> &str {
    outcome.get("status").and_then(Value::as_str).unwrap_or("")
}

/// `bulkProgress`.
fn progress_of(completed: usize, total: usize, last: Option<&str>, complete: bool) -> Value {
    let phase = if complete { "completed" } else { "processing" };
    json!({
        "phase": phase, "completed": completed, "total": total,
        "currentName": null, "status": last,
    })
}

/// How many of the outcomes ended so.
fn count(outcomes: &[Value], ended: &str) -> usize {
    let ended = |outcome: &&Value| status(outcome) == ended;
    outcomes.iter().filter(ended).count()
}

/// `bulkReviewParentUpdateFromWorkUnits` of a job over Source Observations. What its
/// result has of observations that are no units of it comes first.
pub fn observations(
    kind: &str,
    before: &Value,
    result: Option<&Value>,
    units: Vec<Served>,
) -> Told {
    let kept = result.and_then(outcomes_of);
    let ids: HashSet<&str> = units.iter().map(|unit| unit.id.as_str()).collect();
    let is_unit = |outcome: &&Value| {
        let id = outcome.get("observationId").and_then(Value::as_str);
        id.is_some_and(|id| ids.contains(id))
    };
    let kept = kept.into_iter().flatten();
    let mut outcomes: Vec<Value> = kept.filter(|kept| !is_unit(kept)).cloned().collect();
    let (carried, all) = (outcomes.len(), units.iter().all(|unit| unit.ended));
    let of = carried + units.len();
    let ended = units.into_iter().filter(|unit| unit.ended);
    outcomes.extend(ended.filter_map(|unit| unit.outcome));
    let mut total = of.max(outcomes.len());
    if !all {
        total = total.max(saved(before));
    }
    let (completed, complete) = (outcomes.len(), all && outcomes.len() >= total);
    let progress = progress_of(completed, total, outcomes.last().map(status), complete);
    let settled = match kind {
        observation::REAPPLY => REAPPLIED,
        _ => SETTLED,
    };
    outcomes.retain(|outcome| settled.contains(&status(outcome)));
    let mut result = json!({ "requested": total });
    for &ended in settled {
        result[ended] = count(&outcomes, ended).into();
    }
    result["outcomes"] = outcomes.into();
    Told {
        progress,
        result,
        complete,
    }
}

/// `reconcileTerminalBulkReviewJobs` of one job. Its units are written all at once, so
/// one that asked for some and has none was never given them.
pub fn settle_observations(
    kind: &str,
    before: &Value,
    result: Option<&Value>,
    units: Vec<Served>,
) -> Settled {
    let carried = result
        .and_then(outcomes_of)
        .is_some_and(|of| !of.is_empty());
    if units.is_empty() && saved(before) > 0 && !carried {
        let progress = failed(before.clone());
        return Settled::Short { progress };
    }
    let told = observations(kind, before, result, units);
    if !told.complete {
        return Settled::Open;
    }
    let Told {
        progress, result, ..
    } = told;
    Settled::Completed { progress, result }
}

/// `bulkResultOutcomes`.
fn outcomes_of(result: &Value) -> Option<&Vec<Value>> {
    result.get("outcomes")?.as_array()
}

/// `parentUpdateFromWorkUnits` of a job over a scope's candidates. How many there
/// were when it was asked for never shrinks.
pub fn candidates(before: &Value, units: Vec<Served>) -> Told {
    let total = saved(before).max(units.len());
    let all = units.iter().all(|unit| unit.ended);
    let ended = units.into_iter().filter(|unit| unit.ended);
    let outcomes: Vec<Value> = ended.filter_map(|unit| unit.outcome).collect();
    let complete = all && outcomes.len() >= total;
    let last = outcomes.last().map(status).map(candidate::progress_status);
    let progress = progress_of(outcomes.len(), total, last, complete);
    let result = json!({
        "requested": total,
        "promoted": count(&outcomes, "promoted"),
        "deferred": count(&outcomes, "deferred"),
        "skippedNotEligible": count(&outcomes, "skipped-not-eligible"),
        "failed": count(&outcomes, "failed"),
        "outcomes": outcomes,
    });
    Told {
        progress,
        result,
        complete,
    }
}

/// How often the candidates of a job ended in each of these ways, as its progress says while it
/// runs.
const COUNTED: [(&str, &str); 4] = [
    ("promoted", "promoted"),
    ("deferred", "deferred"),
    ("skippedNotEligible", "skipped-not-eligible"),
    ("failed", "failed"),
];

/// `bulkReviewParentUpdateAfterWorkUnit` of a job that still has a unit open: one more than its row
/// says.
pub fn one_further(before: &Value, ended: &str) -> Value {
    let completed = saved_as("completed", before).saturating_add(1);
    let mut progress = progress_of(completed, 0, Some(ended), false);
    progress["total"] = before.get("total").cloned().unwrap_or(Value::Null);
    progress
}

/// `parentUpdateAfterWorkUnit` of a job that still has a unit open: one more than its row says.
/// None where the row has no counts yet, as a worker of an earlier release leaves it.
pub fn one_more(before: &Value, ended: &str) -> Option<Value> {
    let completed = before.get("completed")?.as_u64()?;
    let told = before.get("counts").filter(|_| completed > 0);
    if completed > 0 && !told.is_some_and(Value::is_object) {
        return None;
    }
    let mut counts = Map::new();
    for (member, status) in COUNTED {
        let before = told.and_then(|told| told.get(member)?.as_u64());
        let one = u64::from(status == ended);
        counts.insert(member.into(), (before.unwrap_or(0) + one).into());
    }
    let last = Some(candidate::progress_status(ended));
    let mut progress = progress_of(0, 0, last, false);
    progress["completed"] = (completed + 1).into();
    progress["total"] = before.get("total")?.clone();
    progress["counts"] = counts.into();
    Some(progress)
}

/// What a job says while it runs, counted anew.
pub fn counted(told: Told) -> Value {
    let Told {
        mut progress,
        result,
        ..
    } = told;
    let counts = COUNTED.map(|(member, _)| (member.to_owned(), result[member].clone()));
    progress["counts"] = Value::Object(counts.into_iter().collect());
    progress
}

/// `reconcileTerminalCatalogMergeCandidateBulkJobs` of one job.
pub fn settle_candidates(before: &Value, units: Vec<Served>) -> Settled {
    let Told {
        progress,
        result,
        complete,
    } = candidates(before, units);
    if complete {
        return Settled::Completed { progress, result };
    }
    let progress = failed(progress);
    Settled::Short { progress }
}

/// `toSourceObservationBulkJob` of the members a payload has, without the job's own.
pub fn asked(payload: &Value) -> Map<String, Value> {
    let of = |member: &str| payload.get(member).cloned().unwrap_or(Value::Null);
    let mode = of("reapplyProfileMode");
    let known = [observation::NOW, observation::ORIGINAL];
    let mode = Some(mode).filter(|mode| mode.as_str().is_some_and(|mode| known.contains(&mode)));
    let members = [
        ("action", of("action")),
        ("selectionMode", of("selectionMode")),
        ("observationIds", of("observationIds")),
        ("scope", scope(payload.get("scope"))),
        ("reason", of("reason")),
        ("profileSnapshot", of("profileSnapshot")),
        ("reapplyProfileMode", mode.unwrap_or(Value::Null)),
        ("promoteAsDraft", (of("promoteAsDraft") == true).into()),
    ];
    let members = members.map(|(member, value)| (member.to_owned(), value));
    members.into_iter().collect()
}

/// `normalizeBulkJobScope`.
fn scope(scope: Option<&Value>) -> Value {
    let text = |member: &str| {
        let text = scope.and_then(|scope| scope.get(member)?.as_str());
        text.map(js::trim).filter(|text| !text.is_empty())
    };
    let kept = [
        ("search", text("search")),
        ("status", text("status")),
        ("provider", text("provider")),
        ("language", text("language")),
        ("productLineId", text("productLineId")),
        ("seriesId", text("seriesId")),
        ("setId", text("expansionId").or_else(|| text("setId"))),
    ];
    let kept = kept
        .into_iter()
        .filter_map(|(member, text)| text.map(|text| (member.to_owned(), Value::from(text))));
    Value::Object(kept.collect())
}
