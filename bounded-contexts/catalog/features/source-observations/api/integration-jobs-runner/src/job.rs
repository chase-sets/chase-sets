//! What an import job says of itself: its scope, its sets' outcomes, how far it has come and what
//! its readers are told. `source-observation-job-serialization.ts`.
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{list, text};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// The job of an operator who asked for it no longer.
const CANCELLED: &str = "Operator cancelled provider import job.";
pub const RETIRED: &str = "TCGplayer server transport is retired; use the browser handoff.";
pub const UNCLAIMED: &str = "Source Observation integration job is missing claim context.";

/// What a job asks for: `normalizeIntegrationJobScope`, without the members that are blank.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Scope(Map<String, Value>);

impl Scope {
    pub fn read(of: &Value) -> Self {
        let execution = of.get("execution");
        let is_sealed = execution.is_some_and(|execution| execution == "extension-sealed-products");
        let mut scope = Map::new();
        for member in [
            "provider",
            "profileKey",
            "ingestionUnitKey",
            "language",
            "seriesId",
            "setId",
            "productLineId",
            "setName",
            "productId",
            "planningFingerprint",
        ] {
            let said = text(of, member).unwrap_or_default();
            // The browser's own words for a set are kept as they are.
            let is_kept = is_sealed && member == "setName";
            let said = if is_kept { said } else { js::trim(said) };
            if !said.is_empty() {
                scope.insert(member.to_owned(), said.into());
            }
        }
        scope.extend(execution.map(|execution| ("execution".to_owned(), execution.clone())));
        Self(scope)
    }

    pub fn of(&self, member: &str) -> Option<&str> {
        self.0.get(member).and_then(Value::as_str)
    }

    pub fn value(&self) -> Value {
        self.0.clone().into()
    }

    pub fn is_tcgplayer(&self) -> bool {
        let provider = self.of("provider").unwrap_or_default();
        provider.to_lowercase() == "tcgplayer"
    }
}

/// How one set of a job ended: `SourceObservationIntegrationJobOutcome`.
#[derive(Debug, Clone, PartialEq)]
pub struct Outcome {
    pub status: &'static str,
    pub observed: usize,
    pub reason: Option<String>,
}

impl Outcome {
    pub fn failed(reason: impl Into<String>) -> Self {
        Self {
            status: "failed",
            observed: 0,
            reason: Some(reason.into()),
        }
    }

    pub fn value(&self, provider: &str, language: &str, target: &str) -> Value {
        json!({
            "providerKey": provider,
            "languageCode": language,
            "expansionId": target,
            "status": self.status,
            "observed": self.observed,
            "reapplied": 0,
            "reason": self.reason,
            // Of a provider that says what a question costs.
            "providerUsageEvidence": null,
        })
    }
}

/// `latestIntegrationJobOutcomes` of what a job has as its result.
pub fn latest(result: Option<&Value>) -> Vec<Value> {
    let mut latest: Vec<Value> = Vec::new();
    for outcome in result.map_or(&[][..], |result| list(result, "outcomes")) {
        let is_it = |one: &&mut Value| one["expansionId"] == outcome["expansionId"];
        match latest.iter_mut().find(is_it) {
            Some(held) => *held = outcome.clone(),
            None => latest.push(outcome.clone()),
        }
    }
    latest
}

/// `summarizeIntegrationJobOutcomes`
pub fn result(requested: usize, outcomes: &[Value]) -> Value {
    let of = |status: &str| {
        let is_it = |outcome: &&Value| outcome["status"] == *status;
        outcomes.iter().filter(is_it).count()
    };
    let sum = |member: &str| {
        let counts = outcomes
            .iter()
            .filter_map(|outcome| outcome[member].as_u64());
        counts.sum::<u64>()
    };
    json!({
        "requested": requested,
        "imported": of("imported"),
        "observed": sum("observed"),
        "reapplied": sum("reapplied"),
        "skipped": of("skipped"),
        "failed": of("failed"),
        "outcomes": outcomes,
    })
}

/// `bulkProgress`
pub fn progress(
    (completed, total): (usize, usize),
    name: Option<&str>,
    status: Option<&str>,
    phase: &str,
) -> Value {
    json!({
        "phase": phase,
        "completed": completed,
        "total": total,
        "currentName": name,
        "status": status,
    })
}

/// The progress of a job that failed, which keeps how far it had come.
pub fn stopped(progress: &Value) -> Value {
    let mut stopped = progress.clone();
    if let Some(members) = stopped.as_object_mut() {
        members.insert("phase".into(), "failed".into());
    }
    stopped
}

/// A job as its row holds it, as far as its readers are told more than that.
pub struct Told<'a> {
    pub status: &'a str,
    pub progress: &'a Value,
    pub result: Option<&'a Value>,
    pub message: Option<&'a str>,
}

impl Told<'_> {
    /// `integrationJobOperatorStatus` of a job that was just written: one that runs has a live
    /// claim, and one that waits has none.
    fn operator_status(&self) -> &'static str {
        let failed = self.result.and_then(|result| result["failed"].as_u64());
        let ended = if failed.unwrap_or(0) > 0 {
            "partial"
        } else {
            "completed"
        };
        let phase = text(self.progress, "phase").unwrap_or_default();
        match (self.status, phase) {
            ("failed", _) if self.message == Some(CANCELLED) => "cancelled",
            ("failed", _) => "failed",
            ("completed", _) | (_, "completed") => ended,
            (_, "failed") => "failed",
            ("running", _) => "running",
            (_, "queued") => "queued",
            _ => "stale",
        }
    }
}

/// What the readers of a job are told of it beside its row's own columns:
/// `toSourceObservationIntegrationJobEventSnapshot`.
pub fn snapshot(id: &str, payload: &Value, told: &Told<'_>) -> Map<String, Value> {
    let of = |member: &str| payload.get(member).cloned().unwrap_or_default();
    let mode = of("reapplyProfileMode");
    let is_mode = ["current-active-profile", "original-source-profile"];
    let mode = Some(mode).filter(|mode| is_mode.iter().any(|one| mode == one));
    let units = match payload["action"] == "reapply" {
        true => "leased-work-units",
        false => "leased-job-turns",
    };
    let has_ended = ["completed", "failed"].contains(&told.status);
    let Value::Object(snapshot) = json!({
        "jobId": id,
        "syncRunId": of("syncRunId"),
        "action": of("action"),
        "scope": Scope::read(&payload["scope"]).value(),
        "profileSnapshot": of("profileSnapshot"),
        "reapplyProfileMode": mode,
        "status": told.status,
        "operatorStatus": told.operator_status(),
        "consistency": {
            "duplicateSubmissionPolicy": "reuse-active-job",
            "profileSnapshotPolicy": "snapshotted-at-enqueue",
            "retryResumePolicy": "skip-completed-outcomes",
            "partialFailurePolicy": "mixed-outcomes",
            "workUnitClaimPolicy": units,
        },
        "progress": told.progress,
        "result": told.result.filter(|_| has_ended),
        "errorMessage": told.message,
    }) else {
        unreachable!("an object is written")
    };
    snapshot
}
