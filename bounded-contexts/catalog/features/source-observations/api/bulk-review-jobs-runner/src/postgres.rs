//! The lane: its statements and transactions.
use crate::{
    Decision, Event, Outcome, UNBOUND,
    candidate::{self, Actor},
    counts::{self, Place},
    job::{self, CANCELLED, Served, Settled, Told},
    observation::{self, Review, Row as Observation},
    promotion::{apply, rollout::Rollout},
};
use brake::Brake;
pub use chase_sets_projection_runner::postgres::lane::Limits as Claims;
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::Done,
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Handler,
        append::{Context, Decided, now},
        lane::{
            self, Claim, DurableJobStatus, Ended, Halt, Held, Jobs, Lane, Limits, Parent,
            Reconciled, Record, Unit, UnitEnd, UnitState, Units, run_lane_fenced,
        },
    },
    signals,
};
use pictures::Studio;
use serde_json::{Value, json};
use std::{
    num::NonZeroU32,
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio_postgres::{Row, types::FromSql};

pub mod brake;
pub mod pictures;
mod promotion;
pub mod shown;
pub mod targets;
pub use chase_sets_catalog_set_keys::BUSY_PROMOTION;
pub use promotion::{Promotes, Provided, keep_aliases, promote, provide};

const WORK_UNITS: &str = "catalog_source_observation_bulk_review_work_units";
/// How many events of a stream are read at a time.
const PAGE: i64 = 500;

const OBSERVATION: &str = "SELECT status, promoted_catalog_item_id
     FROM catalog_source_observations
     WHERE observation_id = $1";
/// What the parts of a large record hold, megabytes for each card of some sets, stays
/// in the database: a review only counts them.
const STREAM: &str = "SELECT stream_version, event_type,
            CASE event_type
                WHEN 'catalog.source-observation.source-payload-chunk-recorded'
                    THEN '{}'::jsonb
                WHEN 'catalog.source-observation.normalized-evidence-chunk-recorded'
                    THEN payload - 'encodedNormalizedEvidence'
                ELSE payload END,
            metadata
     FROM event_store_events
     WHERE stream_id = $1 AND stream_version >= $2
     ORDER BY stream_version
     LIMIT $3";
const UNITS: &str = "SELECT unit_id, state IN ('completed', 'failed', 'skipped'), result
     FROM catalog_source_observation_bulk_review_work_units
     WHERE job_id = $1
     ORDER BY created_at, unit_id";
/// `runProviderSendJob`: whether a job says which provider send window it was asked in,
/// or that there was none.
const BOUND: &str = "SELECT window_id IS NULL OR (phase IS NOT NULL AND pass IS NOT NULL)
     FROM catalog_provider_send_job_bindings
     WHERE job_id = $1";
/// `bulkReviewProgressWhileUnitsAreOpen`: how far a job had come before the unit that ended now,
/// while another is open.
const LEFT: &str = "SELECT progress
     FROM catalog_source_observation_bulk_review_jobs
     WHERE job_id = $1 AND EXISTS (
         SELECT FROM catalog_source_observation_bulk_review_work_units
         WHERE job_id = $1 AND state IN ('queued', 'running'))";
/// Whether a job is too old for its units to be still on their way
/// (`missingWorkUnitGraceMs`).
const SETTLED: &str = "SELECT created_at <= now() - interval '5 minutes'
     FROM catalog_source_observation_bulk_review_jobs
     WHERE job_id = $1";
const CANCELLED_JOB: &str = "SELECT progress
     FROM catalog_source_observation_bulk_review_jobs
     WHERE job_id = $1 AND status = 'failed' AND error_message = $2";
/// A finished unit never opens again, so a higher count is the newer one. A running job has no
/// result, so its count alone may already be right. The job may have ended after this transaction
/// began, so its clock would be behind.
const COUNT_CANCELLED: &str = "UPDATE catalog_source_observation_bulk_review_jobs
     SET progress = $2, result = $3, updated_at = clock_timestamp()
     WHERE job_id = $1
       AND status = 'failed'
       AND error_message = $4
       AND ((progress->>'completed')::integer < ($2::jsonb->>'completed')::integer
         OR COALESCE(jsonb_array_length(result->'outcomes'), 0)
             < ($2::jsonb->>'completed')::integer)";

/// `promotionLeft`: whether a job of `wait::WAITING` is queued or running.
pub const PROMOTION_LEFT: &str = "SELECT 1
     FROM catalog_source_observation_bulk_review_jobs
     WHERE status IN ('queued', 'running')
       AND job_kind IN ('merge-candidate-promote-application-v1', 'merge-candidate-promote')
     LIMIT 1";

/// Where repricing requests end.
const MARKETPLACE: &str = "marketplace";
/// The contexts the lane works on beside Catalog. The host names them.
pub const FURTHER: &[&str] = &[MARKETPLACE];

/// What the worker is set up with.
#[derive(Debug, Clone, Default)]
pub struct Settings {
    /// Whether a provider send window may be armed here
    /// (`CATALOG_PROVIDER_SEND_WINDOW_ENABLED`).
    pub windows: bool,
    /// Which promotions are stopped.
    pub promotions: Rollout,
    /// Which promoted observations are not brought up to date.
    pub reapplies: Rollout,
    /// Without one, a card whose picture has to be made cannot be promoted.
    pub pictures: Option<Arc<Studio>>,
    /// How many units may be claimed at a time by all lanes of both kinds, the incumbent's too
    /// (`SOURCE_OBSERVATION_BULK_JOB_WORKFLOW_MAX_ACTIVE_CLAIMS` and
    /// `SOURCE_OBSERVATION_BULK_JOB_MAX_ACTIVE_CLAIMS_PER_JOB`). One where it is not said.
    pub claims: Option<Claims>,
    /// What lets a set's promotion wait for its readers. Without one it never does.
    pub brake: Option<Arc<Brake>>,
}

static SETTINGS: OnceLock<Settings> = OnceLock::new();

/// Names the settings once, before the first pass. False if they were named already, and where a
/// provider send window may be armed: a promotion asks a provider for its pictures, and these are
/// not counted against a window here.
pub fn keep(settings: Settings) -> bool {
    !settings.windows && SETTINGS.set(settings).is_ok()
}

/// One leased pass of the first lane of `catalog.source-observation-bulk-jobs`, after the host has
/// named the settings.
pub async fn run_bulk_reviews(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    run_named::<1>(interval_ms, target, control, owner).await
}

/// The same of the second lane, which works beside the first.
pub async fn run_second_bulk_reviews(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    run_named::<2>(interval_ms, target, control, owner).await
}

async fn run_named<const LANE: u8>(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let settings = SETTINGS.get().ok_or(Error::Session)?.clone();
    run_served::<LANE>(interval_ms, target, control, owner, settings).await
}

/// The same whatever the windows are, for the parity fixture.
pub async fn run_served<const LANE: u8>(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    settings: Settings,
) -> Result<Done, Error> {
    let lane = BulkReviews::<LANE> { settings };
    run_lane_fenced(&lane, interval_ms, target, control, owner).await
}

/// Lane `LANE` of them, 1 or 2. Each has its lease, its schedule and the claims it keeps between
/// passes under its own name.
pub struct BulkReviews<const LANE: u8 = 1> {
    settings: Settings,
}

const fn named(lane: u8) -> &'static str {
    match lane {
        1 => "job:catalog.source-observation-bulk-jobs.lane-1",
        2 => "job:catalog.source-observation-bulk-jobs.lane-2",
        _ => panic!("there are two lanes"),
    }
}

/// The second one under a name of its own, for the host's registry.
pub type SecondBulkReviews = BulkReviews<2>;

impl<const LANE: u8> Lane for BulkReviews<LANE> {
    const SCHEDULE: Schedule = Schedule {
        name: named(LANE),
        target: "catalog",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        // Room for a picture between the steps of a promotion, within what a host gives a pass.
        pass_timeout: Duration::from_secs(70),
    };
    /// A scope's candidates are looked at once no observation waits, as the incumbent
    /// does.
    const JOBS: Jobs = Jobs {
        channel: "catalog_source_observation_durable_job_events",
        units: Some(Units {
            table: WORK_UNITS,
            kinds: OBSERVATIONS,
            workflow_limit: 1,
            job_limit: 1,
        }),
        later: &[Units {
            table: WORK_UNITS,
            kinds: CANDIDATES,
            workflow_limit: 1,
            job_limit: 1,
        }],
        reconciled: &[
            "reject",
            "defer",
            observation::PROMOTE,
            observation::REAPPLY,
            candidate::RETIRED,
            candidate::KIND,
            candidate::PROMOTION,
        ],
        snapshot,
        ..Jobs::new(
            "catalog_source_observation_bulk_review_jobs",
            "catalog_source_observation_bulk_review_job_events",
            &[],
        )
    };
    const FAILED: &'static str = "Bulk review job failed.";
    /// An Item that joins or leaves a category closes what repricing requests have
    /// reserved of it.
    const TERMINALS: Option<&'static str> = Some(MARKETPLACE);

    fn limits(&self) -> Option<Limits> {
        self.settings.claims
    }

    async fn held_back(&self) -> &'static [&'static str] {
        match &self.settings.brake {
            Some(brake) => brake.held_back().await,
            None => &[],
        }
    }

    /// `processNextBulkReviewJob` of one unit: its decision, what it writes, the unit
    /// and its job are one transaction. A promotion has several.
    async fn unit(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        if let Some(brake) = &self.settings.brake {
            brake.claimed(&claim.job().kind);
        }
        let promoting = [
            candidate::PROMOTION,
            observation::PROMOTE,
            observation::REAPPLY,
        ];
        if promoting.contains(&claim.job().kind.as_str()) {
            // Apart from the others, whose futures would each be as large as its.
            return Box::pin(promote(self, claim)).await;
        }
        let unit = claim.unit().ok_or(Error::State)?;
        let asked = Asked::read(claim.job(), unit)?;
        let candidate = is_candidate(&claim.job().kind);
        let last = unit.attempt
            >= match candidate {
                true => candidate::ATTEMPTS,
                false => observation::ATTEMPTS,
            };
        let serve = async |held: &mut Held<'_, '_>| {
            let outcome = asked.review(held, self.settings.windows).await?;
            let state = match outcome.status {
                "failed" => UnitState::Failed,
                "skipped" | "skipped-not-eligible" => UnitState::Skipped,
                _ => UnitState::Completed,
            };
            let result = outcome.value(asked.member, Some(&asked.id));
            let told = |_: &&str| !candidate || state == UnitState::Failed;
            let end = UnitEnd {
                state,
                result: Some(&result),
                message: outcome.reason.as_deref().filter(told),
            };
            let ended = held.finish(self, end).await?;
            if candidate {
                count_cancelled(held).await?;
            }
            Ok(ended)
        };
        match claim.on(&serve).await {
            Err(Halt::Error(Error::Database)) if last => Err(Error::Handler.into()),
            done => done,
        }
    }

    /// `bulkReviewParentUpdateAfterWorkUnit`, or `parentUpdateAfterWorkUnit` of a job over
    /// candidates: only the unit that leaves none open reads them all, so that each costs the same
    /// however many a job has.
    async fn parent(&self, held: &mut Held<'_, '_>, ended: UnitState) -> Result<Parent, Halt> {
        let left = left(held, &held.job().id).await?;
        let ended = ended_as(&held.job().kind, ended);
        let more = left.as_ref().and_then(|before| {
            if is_candidate(&held.job().kind) {
                job::one_more(before, ended)
            } else {
                Some(job::one_further(before, ended))
            }
        });
        let running = |progress| Parent {
            progress,
            result: None,
            status: DurableJobStatus::Running,
        };
        if let Some(progress) = more {
            return Ok(running(progress));
        }
        let units = units_of(held, &held.job().id).await?;
        let told = told(held.job(), units);
        if left.is_some() {
            return Ok(running(job::counted(told)));
        }
        Ok(Parent {
            progress: told.progress,
            result: Some(told.result),
            status: if told.complete {
                DurableJobStatus::Completed
            } else {
                DurableJobStatus::Running
            },
        })
    }

    /// `reconcileTerminalBulkReviewJobs` and
    /// `reconcileTerminalCatalogMergeCandidateBulkJobs` of one job. One that has not all
    /// its units may still be being given them.
    async fn reconcile(
        &self,
        handler: &mut Handler<'_>,
        job: &Record,
    ) -> Result<Reconciled, Error> {
        let units = units_of(handler, &job.id).await?;
        let (settled, lost) = if is_candidate(&job.kind) {
            let settled = job::settle_candidates(&job.progress, units);
            (settled, candidate::LOST)
        } else {
            let result = job.result.as_ref();
            let settled = job::settle_observations(&job.kind, &job.progress, result, units);
            (settled, observation::LOST)
        };
        Ok(match settled {
            Settled::Completed { progress, result } => Reconciled::Completed {
                progress,
                result: Some(result),
            },
            Settled::Short { progress } if old(handler, &job.id).await? => Reconciled::Failed {
                progress,
                message: lost.into(),
            },
            Settled::Short { .. } | Settled::Open => Reconciled::Left,
        })
    }

    fn unit_failed(&self, unit: &Unit, message: &str) -> Option<Value> {
        let member = member(&unit.kind);
        let id = unit.payload.get(member).and_then(Value::as_str);
        if unit.kind == candidate::PROMOTION {
            return Some(apply::failed(id.unwrap_or_default(), message).value);
        }
        Some(Outcome::failed(message).value(member, id))
    }

    fn unit_stopped(&self, job: &Record) -> &'static str {
        match Review::of(&job.kind) {
            Some(review) => review.failed(),
            None if is_candidate(&job.kind) => candidate::FAILED,
            None => Self::FAILED,
        }
    }

    fn told(&self, job: &Record, outcome: lane::Outcome) {
        signals::count(counts::JOBS, &counts::ended(&job.kind, outcome.as_str()));
        if counts::is_promotion(&job.kind, outcome) {
            let place = Place::of(&job.payload);
            let is_failed = outcome == lane::Outcome::Failed;
            signals::count(counts::CONTROL_PLANE, &place.promoted(is_failed));
        }
    }
}

impl<const LANE: u8> Promotes for BulkReviews<LANE> {
    fn settings(&self) -> &Settings {
        &self.settings
    }

    fn context(job: &Record) -> Result<Context, String> {
        context_of(job)
    }

    fn modeless(job: &str) -> String {
        format!("Source Observation bulk reapply job {job} is missing reapply profile mode.")
    }

    async fn result(&self, _held: &mut Held<'_, '_>, told: &apply::Told) -> Result<Value, Halt> {
        Ok(told.value.clone())
    }
}

const OBSERVATIONS: &[&str] = &[
    "reject",
    "defer",
    observation::PROMOTE,
    observation::REAPPLY,
];
const CANDIDATES: &[&str] = &[candidate::RETIRED, candidate::KIND, candidate::PROMOTION];

/// Whether a job of this kind is over a scope's candidates.
fn is_candidate(kind: &str) -> bool {
    CANDIDATES.contains(&kind)
}

/// The status in the outcome of a unit that ended so.
fn ended_as(kind: &str, state: UnitState) -> &'static str {
    match state {
        UnitState::Completed => match kind {
            candidate::PROMOTION | observation::PROMOTE => "promoted",
            observation::REAPPLY => "reapplied",
            "reject" => "rejected",
            _ => "deferred",
        },
        UnitState::Skipped if is_candidate(kind) => candidate::SKIPPED,
        UnitState::Skipped => "skipped",
        UnitState::Failed => "failed",
    }
}

/// The member that names the record of a unit of this kind.
fn member(kind: &str) -> &'static str {
    if is_candidate(kind) {
        "candidateId"
    } else {
        "observationId"
    }
}

/// What the asker reads where a job was stored without the context it was asked in.
fn uncontexted(kind: &str) -> &'static str {
    if is_candidate(kind) {
        "Catalog Merge Candidate bulk job is missing claim context."
    } else {
        "Source Observation bulk job is missing claim context."
    }
}

/// `readCatalogMergeCandidateBulkJobDiscriminator`: the context a job was asked in, or why its
/// units cannot be served whatever their records are.
fn context_of(job: &Record) -> Result<Context, String> {
    let kind = job.kind.as_str();
    let version = job.payload.get(VERSION);
    let is_first = version.and_then(Value::as_f64) == Some(1.0);
    let malformed = match kind {
        candidate::PROMOTION if !is_first => format!("missing {VERSION} 1"),
        candidate::RETIRED | candidate::KIND if version.is_some() => {
            format!("unexpected {VERSION}")
        }
        _ => return job.context().ok_or_else(|| uncontexted(kind).to_owned()),
    };
    let id = &job.id;
    Err(format!(
        "Catalog Merge Candidate bulk job {id} is malformed: {malformed}"
    ))
}

enum Of {
    Observation(Review),
    Candidate,
    /// Whatever its record is, it ends in these words.
    Refused(&'static str),
}

/// What a unit asks for.
struct Asked {
    of: Of,
    job: String,
    member: &'static str,
    id: String,
    reason: String,
    /// The context it was asked in, or why it cannot be served whatever its record is.
    context: Result<Context, String>,
}

impl Asked {
    fn read(job: &Record, unit: &Unit) -> Result<Self, Error> {
        let kind = job.kind.as_str();
        let text = |of: &Value, member: &str| Some(of.get(member)?.as_str()?.to_owned());
        let member = member(kind);
        let mut id = text(&unit.payload, member).ok_or(Error::State)?;
        let reason = text(&job.payload, "reason");
        let context = context_of(job);
        let (of, reason) = if is_candidate(kind) {
            let of = match kind {
                candidate::RETIRED => Of::Refused(candidate::RESUBMIT),
                _ => Of::Candidate,
            };
            (of, reason.ok_or(Error::State)?)
        } else {
            let review = Review::of(kind).ok_or(Error::State)?;
            let trimmed = js::trim(&id);
            let of = if trimmed.is_empty() {
                Of::Refused("No outcome.")
            } else {
                id = trimmed.to_owned();
                Of::Observation(review)
            };
            (of, reason.unwrap_or_else(|| review.reason().into()))
        };
        Ok(Self {
            of,
            job: job.id.clone(),
            member,
            id,
            reason,
            context,
        })
    }

    /// Decides on the record as it is now and writes what that asks for.
    async fn review(&self, handler: &mut Handler<'_>, windows: bool) -> Result<Outcome, Error> {
        let context = match &self.context {
            Ok(context) => context,
            Err(words) => return Ok(Outcome::failed(words)),
        };
        if windows && !bound(handler, &self.job).await? {
            return Ok(Outcome::failed(UNBOUND));
        }
        let now = now()?;
        let (stream, loaded, failed, decision) = match self.of {
            Of::Refused(words) => return Ok(Outcome::failed(words)),
            Of::Observation(review) => {
                let Some(row) = row_of(handler, &self.id).await? else {
                    return Ok(Outcome::failed(observation::NOT_FOUND));
                };
                if let Some(settled) = review.settled(&row) {
                    return Ok(settled);
                }
                let stream = format!("{}{}", observation::STREAM, self.id);
                let Some(history) = stream_of(handler, &stream).await? else {
                    return Ok(Outcome::failed(review.failed()));
                };
                let decision = review.decide(&history, &row, &self.reason, &now);
                (stream, history.len(), review.failed(), decision)
            }
            Of::Candidate => {
                let stream = format!("{}{}", candidate::STREAM, self.id);
                let Some(history) = stream_of(handler, &stream).await? else {
                    return Ok(Outcome::failed(candidate::FAILED));
                };
                let actor = Actor {
                    user: &context.audit.performed_by_user_id,
                    account: &context.audit.for_account_id,
                };
                let decision = candidate::defer(&history, &self.job, &self.reason, actor, &now);
                (stream, history.len(), candidate::FAILED, decision)
            }
        };
        let (kind, payload, outcome) = match decision {
            Decision::End(outcome) => return Ok(outcome),
            Decision::Write(kind, payload, outcome) => (kind, payload, outcome),
        };
        let loaded = i64::try_from(loaded).map_err(|_| Error::State)?;
        let event = [Decided { kind, payload }];
        match handler.append(context, &stream, loaded, &event).await {
            Ok(()) => Ok(outcome),
            // Too large to store. A statement PostgreSQL refused for good is the same
            // error, but no other can follow it in its transaction.
            Err(Error::Handler) if handler.prepare("SELECT 1").await.is_ok() => {
                Ok(Outcome::failed(failed))
            }
            Err(error) => Err(error),
        }
    }
}

const VERSION: &str = "promotionApplicationVersion";

async fn row_of(handler: &Handler<'_>, id: &str) -> Result<Option<Observation>, Error> {
    let statement = handler.prepare(OBSERVATION).await?;
    let rows = handler.query(&statement, &[&id]).await?;
    let read = |row| {
        Ok(Observation {
            status: get(row, 0)?,
            item: get(row, 1)?,
        })
    };
    rows.first().map(read).transpose()
}

/// A whole stream, or None for one the incumbent's store does not read: a version is
/// missing, or what an event holds is no object.
async fn stream_of(handler: &Handler<'_>, stream: &str) -> Result<Option<Vec<Event>>, Error> {
    let statement = handler.prepare(STREAM).await?;
    let mut history = Vec::new();
    loop {
        let from = i64::try_from(history.len()).map_err(|_| Error::State)? + 1;
        let rows = handler.query(&statement, &[&stream, &from, &PAGE]).await?;
        for (version, row) in (from..).zip(&rows) {
            let (payload, metadata): (Value, Value) = (get(row, 2)?, get(row, 3)?);
            let readable = payload.is_object() && (metadata.is_object() || metadata.is_null());
            if get::<i64>(row, 0)? != version || !readable {
                return Ok(None);
            }
            history.push(Event {
                kind: get(row, 1)?,
                payload,
            });
        }
        if (rows.len() as i64) < PAGE {
            return Ok(Some(history));
        }
    }
}

async fn units_of(handler: &Handler<'_>, job: &str) -> Result<Vec<Served>, Error> {
    let statement = handler.prepare(UNITS).await?;
    let rows = handler.query(&statement, &[&job]).await?;
    let read = |row| {
        Ok(Served {
            id: get(row, 0)?,
            ended: get(row, 1)?,
            outcome: get(row, 2)?,
        })
    };
    rows.iter().map(read).collect()
}

/// What a job says that still has a unit open.
async fn left(handler: &Handler<'_>, job: &str) -> Result<Option<Value>, Error> {
    let statement = handler.prepare(LEFT).await?;
    let rows = handler.query(&statement, &[&job]).await?;
    rows.first().map(|row| get(row, 0)).transpose()
}

async fn old(handler: &Handler<'_>, job: &str) -> Result<bool, Error> {
    let statement = handler.prepare(SETTLED).await?;
    let rows = handler.query(&statement, &[&job]).await?;
    get(rows.first().ok_or(Error::Database)?, 0)
}

async fn bound(handler: &Handler<'_>, job: &str) -> Result<bool, Error> {
    let statement = handler.prepare(BOUND).await?;
    let rows = handler.query(&statement, &[&job]).await?;
    rows.first().map_or(Ok(false), |row| get(row, 0))
}

fn told(job: &Record, units: Vec<Served>) -> Told {
    if is_candidate(&job.kind) {
        job::candidates(&job.progress, units)
    } else {
        job::observations(&job.kind, &job.progress, job.result.as_ref(), units)
    }
}

/// `countFinishedUnitsOfCancelledJob`: a candidate that was worked on while an
/// operator cancelled its job still counts as done.
async fn count_cancelled(held: &mut Held<'_, '_>) -> Result<(), Halt> {
    let id = held.job().id.clone();
    let statement = held.prepare(CANCELLED_JOB).await?;
    let rows = held.query(&statement, &[&id, &CANCELLED]).await?;
    let Some(row) = rows.first() else {
        return Ok(());
    };
    let units = units_of(held, &id).await?;
    let mut told = job::candidates(&get(row, 0)?, units);
    told.progress["phase"] = "cancelled".into();
    let statement = held.prepare(COUNT_CANCELLED).await?;
    let (progress, result) = (&told.progress, &told.result);
    held.execute(&statement, &[&id, progress, result, &CANCELLED])
        .await?;
    Ok(())
}

/// `toSourceObservationBulkJobEventSnapshot`, or
/// `toCatalogMergeCandidateBulkJobEventSnapshot`: a job's result is told once it ended, and while
/// it runs, neither are the observations it was asked for.
fn snapshot(job: &Record) -> Value {
    let ended = matches!(
        job.status,
        DurableJobStatus::Completed | DurableJobStatus::Failed
    );
    let mut told = json!({
        "jobId": job.id,
        "status": job.status.as_str(),
        "progress": job.progress,
        "result": job.result.as_ref().filter(|_| ended),
        "errorMessage": job.error_message,
        "createdAt": job.created_at,
        "startedAt": job.started_at,
        "completedAt": job.completed_at,
        "updatedAt": job.updated_at,
    });
    if is_candidate(&job.kind) {
        let is_promotion = job.kind == candidate::PROMOTION;
        let kind = if is_promotion {
            candidate::RETIRED
        } else {
            &job.kind
        };
        told["kind"] = kind.into();
        told[VERSION] = is_promotion.then_some(apply::VERSION).into();
        for member in ["scopeRecordId", "reason"] {
            told[member] = job.payload.get(member).cloned().unwrap_or(Value::Null);
        }
    } else if let Value::Object(members) = &mut told {
        members.extend(job::asked(&job.payload));
        if job.status == DurableJobStatus::Running {
            members.insert("observationIds".into(), json!([]));
        }
    }
    told
}

/// Fails a unit whose row holds what this port cannot read. Trying again would not
/// change that, and a unit is tried until it ends.
fn get<'a, T: FromSql<'a>>(row: &'a Row, column: usize) -> Result<T, Error> {
    row.try_get(column).map_err(|_| Error::Handler)
}
