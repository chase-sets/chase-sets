//! What an import job says of itself: its scope, its sets' outcomes, how far it has come and what
//! its readers are told. `source-observation-job-serialization.ts`.
use chase_sets_catalog_bulk_review_jobs_runner::{
    job::Served,
    observation,
    promotion::{list, text},
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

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

/// What an import is planned to ask of a provider that says so: `ProviderUsageEstimate`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Estimate {
    pub strategy: &'static str,
    /// None where nobody has counted it yet.
    pub requests: Option<u64>,
    pub reason: Option<String>,
    pub page_size: Option<u64>,
    pub fields: Vec<&'static str>,
    /// Why records are asked for one by one.
    pub fallback: Option<&'static str>,
    /// What is known of the account: whether it was checked, its credits, and what to mind of them.
    pub check: String,
    pub credits: Option<String>,
    pub degraded: Option<String>,
}

/// The strategy that asks for all of a set together.
pub const BULK: &str = "bulk-first";

impl Estimate {
    /// `providerUsageEvidenceFromImportPlan`, for an import whose records came from so many
    /// addresses.
    pub fn evidence(&self, unit: &str, addresses: usize) -> Value {
        let actual = (addresses > 0).then_some(addresses);
        let is_bulk = self.strategy == BULK;
        json!({
            "unitKey": unit,
            "requestStrategy": self.strategy,
            "estimateState": match self.requests {
                Some(_) => "estimated",
                None => "estimate-unavailable",
            },
            "estimatedRequestCount": self.requests,
            "estimateReason": self.reason,
            "actualRequestCount": actual,
            "pageCount": actual.filter(|_| is_bulk),
            "cacheHitCount": null,
            "cacheMissCount": null,
            "usageCheckState": self.check,
            "creditDiagnostic": self.credits,
            "degradedDiagnostic": self.degraded,
            "bulkFirstConfirmed": actual.map(|_| is_bulk && self.fallback.is_none()),
            "perRecordFallbackReason": self.fallback,
            "selectedFields": self.fields,
            "pageSize": self.page_size,
        })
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

    /// `evidence` is what its provider was asked, if that one says what a question costs.
    pub fn value(&self, [provider, language, target]: [&str; 3], evidence: Option<Value>) -> Value {
        json!({
            "providerKey": provider,
            "languageCode": language,
            "expansionId": target,
            "status": self.status,
            "observed": self.observed,
            "reapplied": 0,
            "reason": self.reason,
            "providerUsageEvidence": evidence,
        })
    }
}

/// How one observation of a job ended that was brought up to date:
/// `integrationReapplyOutcomeFromBulkOutcome`.
pub fn reapplied([provider, language, id]: [&str; 3], status: &str, reason: Option<&str>) -> Value {
    json!({
        "providerKey": provider,
        "languageCode": language,
        "expansionId": id,
        "status": status,
        "observed": 0,
        "reapplied": u8::from(status == "reapplied"),
        "reason": reason,
    })
}

/// What a job says now that a unit of it ended, and whether that ends it:
/// `integrationParentUpdateFromWorkUnits`. What its result has of observations that are no units of
/// it comes first.
pub fn counted(before: &Value, result: Option<&Value>, units: Vec<Served>) -> (Value, Value, bool) {
    let ids: HashSet<&str> = units.iter().map(|unit| unit.id.as_str()).collect();
    let is_unit = |outcome: &&Value| ids.contains(text(outcome, "expansionId").unwrap_or_default());
    let held = result.map_or(&[][..], |result| list(result, "outcomes"));
    let mut outcomes: Vec<Value> = held.iter().filter(|one| !is_unit(one)).cloned().collect();
    let all = units.iter().all(|unit| unit.ended);
    let saved = before["total"]
        .as_u64()
        .and_then(|of| usize::try_from(of).ok());
    let total = saved.unwrap_or(0).max(outcomes.len() + units.len());
    let ended = units.into_iter().filter(|unit| unit.ended);
    outcomes.extend(ended.filter_map(|unit| unit.outcome));
    let is_over = total > 0 && all && outcomes.len() >= total;
    let last = outcomes.last().and_then(|outcome| text(outcome, "status"));
    let phase = if is_over { "completed" } else { "processing" };
    let progress = progress((outcomes.len(), total), None, last, phase);
    (progress, self::result(total, &outcomes), is_over)
}

/// The mode a job or unit says, if it is one.
pub fn mode(payload: &Value) -> Option<&str> {
    let mode = text(payload, "reapplyProfileMode")?;
    [observation::NOW, observation::ORIGINAL]
        .into_iter()
        .find(|one| *one == mode)
}

/// `requireIntegrationJobReapplyProfileMode`
pub fn modeless(job: &str) -> String {
    format!("Source Observation reapply job {job} is missing reapply profile mode.")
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
    /// claim, and one that waits has none. Neither has one whose units are what is claimed.
    fn operator_status(&self, has_units: bool) -> &'static str {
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
            ("running", _) if !has_units => "running",
            ("queued", "queued") => "queued",
            _ => "stale",
        }
    }
}

/// What the readers of a job are told of it beside its row's own columns:
/// `toSourceObservationIntegrationJobEventSnapshot`.
pub fn snapshot(id: &str, payload: &Value, told: &Told<'_>) -> Map<String, Value> {
    let of = |member: &str| payload.get(member).cloned().unwrap_or_default();
    let has_units = payload["action"] == "reapply";
    let units = match has_units {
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
        "reapplyProfileMode": mode(payload),
        "status": told.status,
        "operatorStatus": told.operator_status(has_units),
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
