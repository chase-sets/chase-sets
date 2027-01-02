//! What the operator's browser extension is asked for. A request is a job and a row, and one is open
//! at a time. The extension fetches and answers it through the Catalog API; nothing here asks the
//! marketplace. `source-observation-set-name-requests.ts`.
use super::{
    TCGPLAYER,
    start::{at, told},
};
use chase_sets_catalog_integration_jobs_runner::{
    job::{self, Scope, Told},
    postgres::{Writes, counted, texts},
    run,
};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::{Map, Value, json};
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};

pub mod answered;
pub mod current;
pub mod products;

/// Of the requests that wait, one is opened at a time, by whoever has this.
const TURN: &str = "SELECT pg_try_advisory_xact_lock(84518452)";
const OPEN: &str = "SELECT job_id, generation
     FROM catalog_set_name_requests
     WHERE closed_at IS NULL AND deadline IS NOT NULL";
const EXPIRED: &str = "SELECT request_id::text
     FROM catalog_set_name_requests
     WHERE job_id = $1 AND generation = $2 AND closed_at IS NULL
       AND (deadline <= clock_timestamp() OR (attempt_until <= clock_timestamp()
            AND (attempts = 2 OR EXISTS (SELECT FROM catalog_sealed_request_parts
                WHERE request_id = catalog_set_name_requests.request_id))))
     FOR UPDATE SKIP LOCKED";
const NEXT: &str = "SELECT job_id, generation
     FROM catalog_set_name_requests
     WHERE closed_at IS NULL AND deadline IS NULL
     ORDER BY created_at, job_id
     LIMIT 1
     FOR UPDATE SKIP LOCKED";
const BEGIN: &str = "UPDATE catalog_set_name_requests
     SET deadline = clock_timestamp() + interval '15 minutes'
     WHERE job_id = $1 AND generation = $2";
const CLOSE: &str = "UPDATE catalog_set_name_requests SET closed_at = clock_timestamp()
     WHERE job_id = $1 AND generation = $2";
/// `discardSealedRequestPayloads`
const DISCARD: &str = "UPDATE catalog_sealed_request_parts SET post = NULL
     WHERE request_id = $1::text::uuid AND post IS NOT NULL";
const MOVE: &str = "UPDATE catalog_source_observation_integration_durable_jobs
     SET status = $2, progress = $3, result = $4, error_message = $5,
         started_at = coalesce(started_at, now()),
         completed_at = CASE WHEN $2 <> 'running' THEN now() END, updated_at = now()
     WHERE job_id = $1 AND job_kind IN ('extension-set-names', 'extension-sealed-products')
     RETURNING payload,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
         to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
         to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')";
const TELL: &str = "INSERT INTO catalog_source_observation_integration_job_events (
         job_id, sequence, event_name, snapshot, created_at
     ) SELECT $1, coalesce(max(sequence), 0) + 1, 'status', $2::jsonb, now()
     FROM catalog_source_observation_integration_job_events WHERE job_id = $1
     RETURNING sequence";
/// `updateLinkedScopes`
const SCOPES: &str = "UPDATE catalog_scope_sync_state
     SET state = CASE WHEN $2 = 'completed' THEN 'settled' ELSE $2 END,
         last_operator_status = $2, error_message = $3, observed_count = $4,
         changed_count = $5, requested_count = 1, failed_count = $6,
         last_started_at = $7::text::timestamptz, last_completed_at = $8::text::timestamptz,
         updated_at = $9::text::timestamptz
     WHERE last_job_id = $1";

/// A request that was closed without an answer, as an operator is told of it. It names nobody, and holds
/// nothing that a marketplace wrote.
#[derive(Debug)]
pub struct Closed {
    pub job: String,
    pub kind: &'static str,
    pub unit: Option<String>,
    /// What its job says.
    pub code: &'static str,
    /// Which way it was closed.
    pub origin: &'static str,
    pub detail: Detail,
}

/// What the extension says of a page it could not use. Each part is one of a fixed few.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Detail {
    pub endpoint: Option<&'static str>,
    /// Where the page was another than expected.
    pub shape: Option<Value>,
}

/// What a turn did to the requests.
pub(super) enum Advanced {
    Nothing,
    Opened,
    Closed(Closed),
}

/// Closes the open request once it has expired, or opens the next one.
pub(super) async fn advance(handler: &Handler<'_>) -> Result<Advanced, Error> {
    let rows = handler.rows(TURN, &[]).await?;
    if !at::<bool>(rows.first().ok_or(Error::State)?, 0)? {
        return Ok(Advanced::Nothing);
    }
    if let Some(open) = handler.rows(OPEN, &[]).await?.first() {
        let (job, generation): (String, i32) = (at(open, 0)?, at(open, 1)?);
        let expired = handler.rows(EXPIRED, &[&job, &generation]).await?;
        let Some(expired) = expired.first() else {
            return Ok(Advanced::Nothing);
        };
        let request: String = at(expired, 0)?;
        let of = (request.as_str(), job.as_str(), generation);
        let closed = close(handler, of, UNAVAILABLE, "deadline-expired").await?;
        return Ok(Advanced::Closed(closed));
    }
    let waiting = handler.rows(NEXT, &[]).await?;
    let Some(next) = waiting.first() else {
        return Ok(Advanced::Nothing);
    };
    let (job, generation): (String, i32) = (at(next, 0)?, at(next, 1)?);
    handler.run(BEGIN, &[&job, &generation]).await?;
    let progress = job::progress((0, 1), None, None, "waiting-for-extension");
    transition(handler, &job, "running", &progress, None, None).await?;
    Ok(Advanced::Opened)
}

const UNAVAILABLE: &str = "extension-unavailable";

/// `close` of a request, by its id, job and generation, that has no answer. What the extension had sent of
/// it is not kept.
async fn close(
    handler: &Handler<'_>,
    (request, job, generation): (&str, &str, i32),
    code: &'static str,
    origin: &'static str,
) -> Result<Closed, Error> {
    handler.run(DISCARD, &[&request]).await?;
    handler.run(CLOSE, &[&job, &generation]).await?;
    failed(handler, job, code, origin, Detail::default()).await
}

/// What a job that has ended says of the one thing it was for.
fn outcome(status: &str, observed: usize, code: Option<&str>) -> Value {
    json!({
        "providerKey": TCGPLAYER,
        "languageCode": "en",
        "expansionId": null,
        "status": status,
        "observed": observed,
        "reapplied": 0,
        "reason": code,
    })
}

/// Ends the job of a closed request that brought nothing.
async fn failed(
    handler: &Handler<'_>,
    job: &str,
    code: &'static str,
    origin: &'static str,
    detail: Detail,
) -> Result<Closed, Error> {
    let mut outcome = outcome("failed", 0, Some(code));
    let mut failure = json!({ "origin": origin, "endpointCode": detail.endpoint });
    if let Some(shape) = &detail.shape {
        failure["responseShape"] = shape.clone();
    }
    outcome["extensionFailure"] = failure;
    let result = job::result(1, &[outcome]);
    let progress = job::progress((1, 1), None, Some("failed"), "failed");
    let result = Some(&result);
    let payload = transition(handler, job, "failed", &progress, result, Some(code)).await?;
    let scope = Scope::read(&payload["scope"]);
    Ok(Closed {
        job: job.to_owned(),
        kind: Wanted::of(&scope).kind(),
        unit: scope.of("ingestionUnitKey").map(str::to_owned),
        code,
        origin,
        detail,
    })
}

/// `transition`: the job, its event with the notice of it, and the scopes that wait for it. Says what the
/// job was asked for with.
async fn transition(
    handler: &Handler<'_>,
    id: &str,
    status: &str,
    progress: &Value,
    result: Option<&Value>,
    error: Option<&str>,
) -> Result<Value, Error> {
    let moved = handler
        .rows(MOVE, &[&id, &status, progress, &result, &error])
        .await?;
    let moved = moved.first().ok_or(Error::State)?;
    let payload: Value = at(moved, 0)?;
    let said = Told {
        status,
        progress,
        result,
        message: error,
    };
    let mut snapshot = Value::from(job::snapshot(id, &payload, &said));
    let mut times: [Option<String>; 4] = Default::default();
    for (n, time) in times.iter_mut().enumerate() {
        *time = at(moved, n + 1)?;
    }
    for (member, time) in ["createdAt", "startedAt", "completedAt", "updatedAt"]
        .iter()
        .zip(&times)
    {
        snapshot[member] = json!(time);
    }
    let event = handler.rows(TELL, &[&id, &snapshot]).await?;
    let sequence: i32 = at(event.first().ok_or(Error::State)?, 0)?;
    told(handler, id, sequence).await?;
    let [observed, changed, _, failed] = counted(result);
    let [_, started, completed, updated] = &times;
    handler
        .run(
            SCOPES,
            &[
                &id, &status, &error, &observed, &changed, &failed, started, completed, updated,
            ],
        )
        .await?;
    Ok(payload)
}

/// `lockExecution`
const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
/// A request that waits for its answer, by what it asks for.
const ASKED: &str = "SELECT job_id FROM catalog_set_name_requests
     WHERE execution_key = $1 AND closed_at IS NULL";
/// The oldest is opened first, so each has a time of its own.
const ASK: &str = "INSERT INTO catalog_set_name_requests
         (job_id, generation, execution_key, request_id, product_line_id, created_at)
     VALUES ($1, 1, $2, gen_random_uuid(), $3, clock_timestamp())";

/// What a run may ask the extension for. Each has links of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Wanted {
    SetNames,
    /// The products of one set: sealed ones or cards.
    Products,
}

impl Wanted {
    pub(super) fn of(scope: &Scope) -> Self {
        match scope.of("execution") {
            Some("extension-sealed-products") => Self::Products,
            _ => Self::SetNames,
        }
    }

    pub(super) fn kind(self) -> &'static str {
        match self {
            Self::SetNames => "extension-set-names",
            Self::Products => "extension-sealed-products",
        }
    }

    fn linked(self) -> &'static str {
        match self {
            Self::SetNames => {
                "SELECT link.child_job_id FROM catalog_set_name_request_run_links link
                   JOIN catalog_source_observation_integration_durable_jobs job ON job.job_id = link.child_job_id
                  WHERE link.sync_run_id = $1 AND job.payload->'scope'->>'ingestionUnitKey' = $2"
            }
            Self::Products => {
                "SELECT link.child_job_id FROM catalog_sealed_request_run_links link
                   JOIN catalog_source_observation_integration_durable_jobs job ON job.job_id = link.child_job_id
                  WHERE link.sync_run_id = $1 AND job.payload->'scope'->>'ingestionUnitKey' = $2"
            }
        }
    }

    fn link(self) -> &'static str {
        match self {
            Self::SetNames => {
                "INSERT INTO catalog_set_name_request_run_links (sync_run_id, child_job_id)
                 VALUES ($1, $2)"
            }
            Self::Products => {
                "INSERT INTO catalog_sealed_request_run_links (sync_run_id, child_job_id)
                 VALUES ($1, $2)"
            }
        }
    }
}

/// What two requests have in common that ask for the same.
pub(super) fn key(scope: &Scope, profile: &Value, context: &Value) -> String {
    let mut all = Map::new();
    all.insert("scope".to_owned(), scope.value());
    all.insert("profile".to_owned(), profile.clone());
    for (member, at) in [
        ("tenant", "/tenantId"),
        ("user", "/audit/performedByUserId"),
        ("account", "/audit/forAccountId"),
    ] {
        if let Some(who) = context.pointer(at) {
            all.insert(member.to_owned(), who.clone());
        }
    }
    run::digest(&all.into())
}

/// Keeps others from asking for the same until this transaction ends.
pub(super) async fn hold(db: &impl Writes, key: &str) -> Result<(), Error> {
    let key = format!("catalog-set-names:{key}");
    db.read(LOCK, &texts([&key])).await.map(drop)
}

/// The request that a run has already for this unit. It may ask for several units of one set.
pub(super) async fn linked(
    db: &impl Writes,
    wanted: Wanted,
    run: &str,
    unit: &str,
) -> Result<Option<String>, Error> {
    one(&db.read(wanted.linked(), &texts([&run, &unit])).await?)
}

/// The request for the same that waits for its answer.
pub(super) async fn asked(db: &impl Writes, key: &str) -> Result<Option<String>, Error> {
    one(&db.read(ASKED, &texts([&key])).await?)
}

fn one(rows: &[Row]) -> Result<Option<String>, Error> {
    rows.first().map(|row| at(row, 0)).transpose()
}

pub(super) async fn ask(db: &impl Writes, job: &str, key: &str, line: i32) -> Result<(), Error> {
    let binds: [(&(dyn ToSql + Sync), Type); 3] =
        [(&job, Type::TEXT), (&key, Type::TEXT), (&line, Type::INT4)];
    db.change(ASK, &binds).await.map(drop)
}

pub(super) async fn link(
    db: &impl Writes,
    wanted: Wanted,
    run: &str,
    job: &str,
) -> Result<(), Error> {
    db.change(wanted.link(), &texts([&run, &job]))
        .await
        .map(drop)
}
