//! Leaves the review of many Source Observations, or of a scope's Catalog Merge Candidates, to the
//! workers, and stops the latter: `route-modules/bulk-review-job-routes.ts` and the two bulk job
//! runtimes behind it.

use crate::{
    Refused, Stop,
    bulk::distinct,
    counts::{Served, candidates},
    imports,
    observations::{JOB_NOT_FOUND, family, own, select},
    queue::{Lane, Queued, Units, lane},
    reviews::said,
    sent,
    set_imports::{Chosen, refuse},
};
use catalog_observation_bulk_review_status::{ReadStage, normalized_scope};
use catalog_source_observation_list::{ListInput, reviewable};
use chase_sets_api_mounts::{
    Answer, Body, Caller, Params, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Param, Pool, Session, Trace, Type, room::changes_only_databases};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const DEFER: &str = "/api/catalog/source-observations/bulk-defer/jobs";
pub const REJECT: &str = "/api/catalog/source-observations/bulk-reject";
pub const REJECT_JOBS: &str = "/api/catalog/source-observations/bulk-reject/jobs";
pub const CANDIDATES: &str = "/api/catalog/source-observations/merge-candidate-bulk-jobs";
pub const CANCEL: &str =
    "/api/catalog/source-observations/merge-candidate-bulk-jobs/{jobId}/cancel";

/// Unless this says that it is off, the TypeScript API binds a job to the window in which its workers
/// may ask the providers. A job without a binding then fails unit by unit.
pub const SEND_WINDOW: &str = "CATALOG_PROVIDER_SEND_WINDOW_ENABLED";
/// What queues such a job, so that the host leaves it to the TypeScript API then.
pub const BOUND: [&str; 4] = [DEFER, REJECT, REJECT_JOBS, CANDIDATES];

const REVIEW: Lane = lane!(
    "catalog_source_observation_bulk_review_jobs",
    "catalog_source_observation_bulk_review_job_events",
    "catalog_source_observation_bulk_review_work_units",
    "catalog_source_observation_durable_job_events",
    None,
    own
);

/// A provider's own work on its observations is a job among its imports.
const IMPORTS: Lane = lane!(
    "catalog_source_observation_integration_durable_jobs",
    "catalog_source_observation_integration_job_events",
    "catalog_source_observation_integration_work_units",
    "catalog_source_observation_durable_job_events",
    None,
    imports::queued
);

const SCOPED: &str = "SELECT candidate_id FROM catalog_merge_candidates WHERE scope_record_id = $1 AND status = ANY($2::text[]) ORDER BY candidate_id ASC";
const STOP: &str = "UPDATE catalog_source_observation_bulk_review_jobs SET status = 'failed', progress = $2::jsonb, error_message = $3, claim_owner_id = NULL, claimed_until = NULL, completed_at = now(), updated_at = now() WHERE job_id = $1 AND status = ANY(ARRAY['queued', 'running']) RETURNING job_id, job_kind, status, payload, progress, result, event_context, error_message, created_at, started_at, completed_at, updated_at";
const DONE: &str = "SELECT unit_id, state, result FROM catalog_source_observation_bulk_review_work_units WHERE job_id = $1 ORDER BY created_at ASC, unit_id ASC";
/// A finished unit never opens again, so a higher count is the newer one.
const COUNT: &str = "UPDATE catalog_source_observation_bulk_review_jobs SET progress = $2::jsonb, result = $3::jsonb, updated_at = now() WHERE job_id = $1 AND status = 'failed' AND error_message = $4 AND ((progress->>'completed')::integer < $5::integer OR coalesce(jsonb_array_length(result->'outcomes'), 0) < $5::integer)";
/// How a stored job says that an operator stopped it: there is no status for that.
pub const STOPPED: &str = "Operator cancelled candidate review job.";

fn refused(code: &str, told: &str) -> Stop {
    Stop::Told(Answer::error(StatusCode::BAD_REQUEST, code, told))
}

/// Who asks, and what for.
pub struct Asked<'a> {
    pub db: &'a Pool,
    pub caller: &'a Caller,
    pub trace: Option<&'a Trace>,
}

/// Each of the five. None for a path that is none of them.
pub async fn command(
    of: &Asked<'_>,
    path: &str,
    params: &Params,
    body: Body,
) -> Result<Option<Answer>, Stop> {
    let told = match path {
        DEFER | REJECT | REJECT_JOBS => {
            let sent = sent::any(body).await?;
            let work = if path == DEFER {
                Review::deferral(&sent.unwrap_or_default())?
            } else {
                Review::rejection(sent.as_ref())?
            };
            changes_only_databases();
            review(of, &work).await?
        }
        CANDIDATES => {
            let sent = sent::any(body).await?.unwrap_or_default();
            let work = Scoped::read(&sent)?;
            changes_only_databases();
            scoped(of, &work).await?
        }
        CANCEL => return Ok(Some(ended(cancelled(of, params.get("jobId")).await?))),
        _ => return Ok(None),
    };
    Ok(Some(Answer::new(StatusCode::ACCEPTED, told)))
}

/// What becomes of the observations a caller named, or of all that a filter finds.
#[derive(Debug, PartialEq)]
struct Review {
    action: &'static str,
    /// A promotion has none.
    reason: Option<String>,
    ids: Vec<String>,
    /// Empty beside ids.
    scope: Map<String, Value>,
}

impl Review {
    fn deferral(sent: &Value) -> Result<Self, Stop> {
        let told = "Bulk deferral requires selected observations or an explicit review scope.";
        let (ids, scope) = selected(sent, told)?;
        let reason = Some(said(sent, "reason")?).filter(|reason| !reason.is_empty());
        let reason = reason.unwrap_or_else(|| "Deferred during Source Observation review.".into());
        Ok(Self {
            action: "defer",
            reason: Some(reason),
            ids,
            scope,
        })
    }

    fn rejection(sent: Option<&Value>) -> Result<Self, Stop> {
        let sent = sent::object(sent)?;

        let reason = said(sent, "reason")?;
        if reason.is_empty() {
            let told = "Bulk rejection requires a reason.";
            return Err(refused("reason_required", told));
        }
        let told = "Bulk rejection requires selected observations or an explicit review scope.";
        let (ids, scope) = selected(sent, told)?;
        Ok(Self {
            action: "reject",
            reason: Some(reason),
            ids,
            scope,
        })
    }

    /// The job of it, with a unit for each of `units`.
    fn queued<'a>(&self, units: &'a [String], as_draft: bool) -> Queued<'a> {
        let mode = if self.ids.is_empty() { "filter" } else { "ids" };
        Queued {
            kind: self.action,
            payload: json!({
                "action": self.action,
                "selectionMode": mode,
                "observationIds": self.ids,
                "scope": self.scope,
                "reason": self.reason,
                "profileSnapshot": null,
                "reapplyProfileMode": null,
                "promoteAsDraft": as_draft,
            }),
            total: units.len(),
            units: vec![Units {
                ids: units,
                member: "observationId",
                rest: json!({
                    "profileSnapshot": null,
                    "reapplyProfileMode": null,
                    "promoteAsDraft": as_draft,
                }),
            }],
        }
    }
}

/// `parseObservationIds`: the observations a caller names, each once.
pub fn named(sent: &Value) -> Result<Vec<String>, Stop> {
    let ids = sent["observationIds"].as_array();
    let ids: Option<Vec<String>> = ids.into_iter().flatten().map(coerce::string).collect();
    let ids = ids.ok_or_else(|| Refused("observationIds must be a list of texts.".into()))?;
    Ok(distinct(&ids).into_iter().map(str::to_owned).collect())
}

/// Those, or else a filter that narrows them down. `none` is what a caller reads who gives
/// neither.
fn selected(sent: &Value, none: &str) -> Result<(Vec<String>, Map<String, Value>), Stop> {
    let ids = named(sent)?;
    if !ids.is_empty() {
        return Ok((ids, Map::new()));
    }
    let scope = scope(&sent["scope"])?;
    if scope.is_empty() {
        return Err(refused("selection_required", none));
    }
    Ok((ids, scope))
}

/// `parsePromotionScope` and `normalizeBulkJobScope`: what is no text is as good as missing.
pub fn scope(sent: &Value) -> Result<Map<String, Value>, Stop> {
    let text = |name: &str| sent.get(name).filter(|value| value.is_string());
    let mut scope = Map::new();
    for (name, value) in [
        ("search", text("search")),
        ("status", text("status")),
        ("provider", text("provider").or_else(|| text("source"))),
        ("language", text("language")),
        ("productLineId", text("productLineId")),
        ("seriesId", text("seriesId")),
        ("setId", text("expansionId").or_else(|| text("setId"))),
    ] {
        scope.extend(value.map(|value| (name.to_owned(), value.clone())));
    }
    let scope = normalized_scope(&scope.into());
    Ok(scope.map_err(|_| rows::unread())?)
}

/// `listSourceObservationIdsForPromotion`
async fn found(db: &Pool, scope: &Map<String, Value>) -> Result<Vec<String>, Stop> {
    let text = |name: &str| scope.get(name).and_then(Value::as_str);
    let asked = reviewable(ListInput {
        provider: text("provider"),
        language: text("language"),
        product_line_id: text("productLineId"),
        series_id: text("seriesId"),
        set_id: text("setId"),
        status: text("status"),
        search: text("search"),
        ..ListInput::default()
    });
    let Some(asked) = asked else {
        return Ok(Vec::new());
    };
    let rows = select(db, &asked).await?;
    let ids = rows.iter().map(|row| texts(row, "observation_id"));
    ids.collect::<Option<_>>()
        .ok_or_else(|| rows::unread().into())
}

fn texts(row: &Value, column: &str) -> Option<String> {
    row[column].as_str().map(str::to_owned)
}

/// `enqueueBulkReviewJob` of a rejection or a deferral.
async fn review(of: &Asked<'_>, work: &Review) -> Result<Value, Stop> {
    let is_named = !work.ids.is_empty();
    let filtered = if is_named {
        Vec::new()
    } else {
        found(of.db, &work.scope).await?
    };
    let units = if is_named { &work.ids } else { &filtered };
    let queued = work.queued(units, false);
    REVIEW.add(of.db, of.caller, of.trace, &queued).await
}

/// `enqueueBulkReviewJob` of a promotion, in the transaction that `db` has open: of the
/// observations with these ids, or of `found`, which are those the scope finds. Refused while a set
/// with one of them is being imported.
pub async fn promote(
    db: &mut Session,
    (caller, trace): (&Caller, Option<&Trace>),
    (ids, scope): (&[String], &Map<String, Value>),
    found: &[String],
    as_draft: bool,
) -> Result<Value, Stop> {
    let is_named = !ids.is_empty();
    let work = Review {
        action: "promote",
        reason: None,
        ids: ids.to_vec(),
        scope: if is_named { Map::new() } else { scope.clone() },
    };
    let units = if is_named { ids } else { found };
    refuse(db, Chosen::Observations(units)).await?;
    let queued = work.queued(units, as_draft);
    REVIEW.add_in(db, caller, trace, &queued).await
}

/// What was promoted and is promoted once more, by the profile versions in force or by those it was
/// read with.
pub struct Reapplied<'a> {
    /// `reapplyProfileMode`
    pub mode: &'static str,
    /// Empty where it is about all that was promoted.
    pub named: &'a [String],
    /// The profile version of all of them, if there is one.
    pub snapshot: &'a Value,
    /// The profile version and the observations it is for.
    pub units: &'a [(Value, Vec<String>)],
}

impl Reapplied<'_> {
    fn units(&self, rest: impl Fn(&Value) -> Value) -> (usize, Vec<Units<'_>>) {
        let total = self.units.iter().map(|(_, ids)| ids.len()).sum();
        let units = self.units.iter().map(|(snapshot, ids)| Units {
            ids,
            member: "observationId",
            rest: rest(snapshot),
        });
        (total, units.collect())
    }

    fn queued(&self) -> Queued<'_> {
        let mode = if self.named.is_empty() {
            "filter"
        } else {
            "ids"
        };
        let (total, units) = self.units(|snapshot| {
            json!({
                "profileSnapshot": snapshot,
                "reapplyProfileMode": self.mode,
                "promoteAsDraft": false,
            })
        });
        Queued {
            kind: "reapply",
            payload: json!({
                "action": "reapply",
                "selectionMode": mode,
                "observationIds": self.named,
                "scope": {},
                "reason": null,
                "profileSnapshot": self.snapshot,
                "reapplyProfileMode": self.mode,
                "promoteAsDraft": false,
            }),
            total,
            units,
        }
    }

    /// `enqueueBulkReviewJob` of it.
    pub async fn review(&self, of: &Asked<'_>) -> Result<Value, Stop> {
        REVIEW.add(of.db, of.caller, of.trace, &self.queued()).await
    }

    /// `enqueueIntegrationJob` of all that `scope` finds.
    pub async fn import(&self, of: &Asked<'_>, scope: &Value) -> Result<Value, Stop> {
        let (total, units) = self.units(
            |snapshot| json!({ "profileSnapshot": snapshot, "reapplyProfileMode": self.mode }),
        );
        let queued = Queued {
            kind: "reapply",
            payload: json!({
                "action": "reapply",
                "scope": scope,
                "syncRunId": null,
                "profileSnapshot": self.snapshot,
                "reapplyProfileMode": self.mode,
            }),
            total,
            units,
        };
        IMPORTS.add(of.db, of.caller, of.trace, &queued).await
    }
}

/// `enqueueIntegrationJob` of an import that no sync asked for. The worker finds out what there is.
pub async fn import(of: &Asked<'_>, scope: &Value, snapshot: &Value) -> Result<Value, Stop> {
    let queued = Queued {
        kind: "import",
        payload: json!({
            "action": "import",
            "scope": scope,
            "syncRunId": null,
            "profileSnapshot": snapshot,
            "reapplyProfileMode": null,
        }),
        total: 0,
        units: vec![],
    };
    IMPORTS.add(of.db, of.caller, of.trace, &queued).await
}

/// What becomes of every candidate of a scope that still needs it.
#[derive(Debug, PartialEq)]
struct Scoped {
    promotes: bool,
    scope: String,
    reason: String,
}

impl Scoped {
    fn read(sent: &Value) -> Result<Self, Stop> {
        let promotes = match sent["kind"].as_str() {
            Some("merge-candidate-promote") => Some(true),
            Some("merge-candidate-defer") => Some(false),
            _ => None,
        };
        let text = |name: &str| js::trim(sent[name].as_str().unwrap_or_default()).to_owned();
        let scope = Some(text("scopeRecordId")).filter(|scope| !scope.is_empty());
        let Some((promotes, scope)) = promotes.zip(scope) else {
            return Err(refused(
                "invalid_bulk_job_request",
                "Submit a JSON object with a supported candidate job kind and a scope record ID.",
            ));
        };
        let reason = Some(text("reason")).filter(|reason| !reason.is_empty());
        let unsaid = if promotes {
            "Promote all ready candidates in the scope."
        } else {
            "Defer the remaining candidates in the scope."
        };
        Ok(Self {
            promotes,
            scope,
            reason: reason.unwrap_or_else(|| unsaid.into()),
        })
    }
}

/// `enqueueCatalogMergeCandidateBulkJob`. Whether a candidate can take it is for its unit to find
/// out. One that was promoted may still have to be applied.
async fn scoped(of: &Asked<'_>, work: &Scoped) -> Result<Value, Stop> {
    if work.promotes {
        let mut db = of.db.session().await?;
        refuse(&mut db, Chosen::Set(&work.scope)).await?;
    }
    let open = ["ready", "has-conflicts", "stale", "deferred", "promoted"];
    let statuses = if work.promotes { &open[..] } else { &open[..4] };
    let binds = [Bind::Text(&work.scope), Bind::Texts(statuses)];
    let rows = rows::all(of.db, SCOPED, &binds).await?;
    let ids = rows.iter().map(|row| row["candidate_id"].as_str());
    let ids: Option<Vec<String>> = ids.map(|id| id.map(str::to_owned)).collect();
    let ids = ids.ok_or_else(rows::unread)?;
    let mut payload = json!({ "scopeRecordId": work.scope, "reason": work.reason });
    let kind = if work.promotes {
        payload["promotionApplicationVersion"] = 1.into();
        "merge-candidate-promote-application-v1"
    } else {
        "merge-candidate-defer"
    };
    let queued = Queued {
        kind,
        payload,
        total: ids.len(),
        units: vec![Units {
            ids: &ids,
            member: "candidateId",
            rest: json!({}),
        }],
    };
    REVIEW.add(of.db, of.caller, of.trace, &queued).await
}

/// What is told of a job somebody wanted to stop, by what it is now.
fn ended(job: Option<Value>) -> Answer {
    match job {
        None => Answer::error(StatusCode::NOT_FOUND, "not_found", JOB_NOT_FOUND),
        Some(job) if job["status"] == "cancelled" => Answer::ok(job),
        Some(_) => {
            let told = "This job already ended, so there was nothing to cancel.";
            Answer::error(StatusCode::CONFLICT, "bulk_job_already_ended", told)
        }
    }
}

/// `cancelCatalogMergeCandidateBulkJob`: the candidate in progress is finished and no other one is
/// begun. The job is told as it is then: one that ended first stays as it ended.
pub async fn cancelled(of: &Asked<'_>, id: &str) -> Result<Option<Value>, Stop> {
    let job = || family(of.db, id, of.caller, &[ReadStage::MergeCandidate]);
    let Some(before) = job().await? else {
        return Ok(None);
    };
    match before["status"].as_str().unwrap_or_default() {
        "completed" | "failed" => return Ok(Some(before)),
        "cancelled" => {}
        _ => stop(of, id, &before["progress"]).await?,
    }
    count(of.db, id, &before["progress"]).await?;
    Ok(job().await?)
}

/// `cancelled` of a job's progress.
fn stopped(mut progress: Value) -> Value {
    progress["phase"] = "cancelled".into();
    progress
}

async fn stop(of: &Asked<'_>, id: &str, progress: &Value) -> Result<(), Stop> {
    let progress = js::stringify(&stopped(progress.clone()));
    let mut db = of.db.session().await?;
    db.begin().await?;
    let binds: [Param<'_>; 3] = [
        (&id, Type::TEXT),
        (&progress, Type::TEXT),
        (&STOPPED, Type::TEXT),
    ];
    let changed = db.query(STOP, &binds).await?;
    REVIEW.announced(&mut db, id, &changed, of.caller).await?;
    db.commit().await?;
    Ok(())
}

/// `countFinishedUnitsOfCancelledJob`
async fn count(db: &Pool, id: &str, before: &Value) -> Result<(), Stop> {
    let units = rows::all(db, DONE, &[Bind::Text(id)]).await?;
    let units = units.into_iter().map(|mut unit| {
        let state = unit["state"].as_str()?;
        Some(Served {
            id: unit["unit_id"].as_str()?.to_owned(),
            ended: ["completed", "failed", "skipped"].contains(&state),
            outcome: unit.remove("result").filter(|result| !result.is_null()),
        })
    });
    let units: Option<Vec<Served>> = units.collect();
    let told = candidates(before, units.ok_or_else(rows::unread)?);
    let completed = told.progress["completed"].as_i64();
    let completed = completed.and_then(|done| i32::try_from(done).ok());
    let completed = completed.ok_or_else(rows::unread)?;
    let progress = js::stringify(&stopped(told.progress));
    let result = js::stringify(&told.result);
    let binds: [Param<'_>; 5] = [
        (&id, Type::TEXT),
        (&progress, Type::TEXT),
        (&result, Type::TEXT),
        (&STOPPED, Type::TEXT),
        (&completed, Type::INT4),
    ];
    db.session().await?.execute(COUNT, &binds).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_review_of_many_is_of_named_observations_or_of_a_filter() {
        let sent = json!({
            "reason": " why ", "observationIds": [" a", "b", "a", ""], "scope": { "status": "observed" },
        });
        let Ok(work) = Review::rejection(Some(&sent)) else {
            panic!("a rejection is refused");
        };
        assert_eq!(
            (work.action, work.reason.as_deref()),
            ("reject", Some("why"))
        );
        assert_eq!(work.ids, ["a", "b"]);
        assert!(work.scope.is_empty());
        let sent = json!({
            "scope": {
                "search": " Pikachu ", "status": "changed", "source": "tcgdex", "language": 1,
                "productLineId": "", "expansionId": "ref_1", "setId": "ref_2", "other": "a",
            },
        });
        let Ok(work) = Review::deferral(&sent) else {
            panic!("a deferral is refused");
        };
        let reason = "Deferred during Source Observation review.";
        assert_eq!(work.reason.as_deref(), Some(reason));
        assert!(work.ids.is_empty());
        let scope = Value::Object(work.scope);
        assert_eq!(scope["search"], "Pikachu");
        assert_eq!(scope["provider"], "tcgdex");
        assert_eq!(scope["setId"], "ref_1");
        assert_eq!(scope.get("language"), None);
        assert_eq!(scope.get("other"), None);
    }

    #[test]
    fn a_review_of_a_scope_says_why_when_its_caller_does_not() {
        let read = |sent: Value| Scoped::read(&sent).ok();
        let sent = json!({ "kind": "merge-candidate-promote", "scopeRecordId": " csr_1 " });
        assert_eq!(
            read(sent),
            Some(Scoped {
                promotes: true,
                scope: "csr_1".into(),
                reason: "Promote all ready candidates in the scope.".into(),
            })
        );
        let sent =
            json!({ "kind": "merge-candidate-defer", "scopeRecordId": "csr_1", "reason": " a " });
        assert_eq!(read(sent).unwrap().reason, "a");
        assert_eq!(read(json!({ "kind": "merge-candidate-defer" })), None);
    }

    #[test]
    fn a_stopped_job_keeps_its_count() {
        let progress = json!({ "phase": "processing", "completed": 3, "total": 9 });
        let told = json!({ "phase": "cancelled", "completed": 3, "total": 9 });
        assert_eq!(stopped(progress), told);
    }
}
