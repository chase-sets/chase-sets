//! What operators ask of Google Shopping: the changes of `google-shopping-operations/api/route.ts` and
//! the `enqueue` of `createPostgresDurableJobStore`. Each only adds a job. Its worker is what asks Google.

use crate::{
    maker::Maker,
    refusal::members,
    shopping::{NO_TIME, Reads, invalid, now_ms},
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce, rows};
use chase_sets_discovery_google_shopping_feed_rows::maintenance_preview::{
    MaintenanceError, MaintenanceRequest, read_maintenance_preview,
};
use chase_sets_event_store::{DbError, Param, Pool, Session, Type, column, now};
use chase_sets_platform_runtime::durable_job_event_notice;
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The words of `discovery.googleShoppingOperations.sync`.
pub const FULL: &str = "Google Shopping full sync queued.";
pub const MAINTENANCE: &str = "Google Shopping maintenance sync queued.";
pub const DIAGNOSTICS: &str = "Google Shopping diagnostics refresh queued.";

/// As many rows as a job takes at a time, unless it is asked for others.
const USUAL: f64 = 100.0;
const MOST: f64 = 500.0;

const EVERY: &str = "SELECT COUNT(*)::integer AS total FROM discovery_google_shopping_feed_rows";
const SENT: &str = "SELECT COUNT(*)::integer AS total FROM discovery_google_shopping_feed_rows \
    WHERE last_submitted_payload_hash IS NOT NULL AND delete_submitted_at IS NULL";

const ADD: &str = "INSERT INTO discovery_google_shopping_sync_jobs \
        (job_id, job_kind, status, payload, progress, event_context, created_at, updated_at) \
    VALUES ($1, $2, 'queued', $3::jsonb, $4::jsonb, $5::jsonb, now(), now()) \
    RETURNING job_id, job_kind, status, progress, result, error_message, created_at, started_at, \
        completed_at, updated_at";
const SAY: &str = "INSERT INTO discovery_google_shopping_sync_job_events \
        (job_id, sequence, event_name, snapshot, created_at) \
    SELECT $1, coalesce(max(sequence), 0) + 1, 'status', $2::jsonb, now() \
    FROM discovery_google_shopping_sync_job_events WHERE job_id = $1 \
    RETURNING sequence";
const NOTIFY: &str = "SELECT pg_notify('discovery_google_shopping_sync_job_events', $1)";

/// The members of a request. One that is not JSON has none, and one without any to read fails: it is
/// read before the errors of a request are told.
async fn read(body: Body) -> Result<Result<Value, Answer>, Failed> {
    match members(body).await {
        Ok(Value::Null) => Err(Failed("a request has no members to read".into())),
        read => Ok(read),
    }
}

fn mode(body: &Value) -> &'static str {
    match body.get("mode").and_then(Value::as_str) {
        Some("live") => "live",
        _ => "dry-run",
    }
}

/// `Number(value)`, where it is more than nothing.
fn some(body: &Value, name: &str) -> Result<Option<f64>, Failed> {
    let Some(value) = body.get(name) else {
        return Ok(None);
    };
    let number = coerce::number(value);
    let number = number.ok_or_else(|| Failed("a value of a request is no number".into()))?;
    Ok((number.is_finite() && number > 0.0).then_some(number))
}

/// `normalizeBatchSize`
fn batch(asked: Option<f64>) -> u16 {
    asked.unwrap_or(USUAL).floor().clamp(1.0, MOST) as u16
}

/// A sync of every row, or a look at what Google says of those that were sent.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Work {
    Full,
    Diagnostics,
}

/// `POST /google-shopping/sync-jobs` and `/google-shopping/diagnostics/refresh-jobs`
pub async fn request(db: &Pool, maker: &Maker, work: Work, body: Body) -> Result<Answer, Failed> {
    let body = match read(body).await? {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let job = start(db, maker, work, mode(&body), some(&body, "batchSize")?).await?;
    Ok(Answer::new(StatusCode::ACCEPTED, job))
}

/// `enqueueFullSyncJob` and `enqueueDiagnosticsRefreshJob`: a job over every row there is for it.
pub async fn start(
    db: &Pool,
    maker: &Maker,
    work: Work,
    mode: &str,
    size: Option<f64>,
) -> Result<Value, Failed> {
    let (kind, count, message) = match work {
        Work::Full => ("full-sync", EVERY, FULL),
        Work::Diagnostics => ("diagnostics-refresh", SENT, DIAGNOSTICS),
    };
    let counted = rows::all(db, count, &[]).await?;
    let total = counted.first().and_then(|row| row.get("total")?.as_i64());
    let payload = json!({
        "mode": mode,
        "batchSize": batch(size),
        "requestedByUserId": maker.user(),
        "requestedForAccountId": maker.account(),
    });
    let total = total.ok_or_else(rows::unread)?;
    add(db, maker, kind, &payload, total, message).await
}

/// `POST /google-shopping/maintenance/sync-jobs`
pub async fn maintain(db: &Pool, maker: &Maker, body: Body) -> Result<Answer, Failed> {
    let body = match read(body).await? {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let request = MaintenanceRequest {
        mode: Some(mode(&body)),
        limit: some(&body, "limit")?,
        refresh_window_days: some(&body, "refreshWindowDays")?,
        now_ms: now_ms(),
    };
    Ok(match keep_up(db, maker, request).await {
        Ok(told) if told["job"].is_null() => Answer::ok(told),
        Ok(told) => Answer::new(StatusCode::ACCEPTED, told),
        Err(MaintenanceError::InvalidTimestamp) => invalid(NO_TIME),
        Err(MaintenanceError::Read(failed)) => return Err(failed),
        Err(MaintenanceError::OverLimit | MaintenanceError::UnexpectedAction) => {
            return Err(rows::unread());
        }
    })
}

/// `enqueueMaintenanceSyncJob`: a job over what its preview shows, and none where that is nothing.
pub async fn keep_up(
    db: &Pool,
    maker: &Maker,
    request: MaintenanceRequest<'_>,
) -> Result<Value, MaintenanceError<Failed>> {
    let summary = read_maintenance_preview(&Reads(db), request).await?;
    if summary["total"] == 0 {
        return Ok(json!({ "summary": summary, "job": null }));
    }
    let (listings, reasons) = due(&summary);
    let total = listings.len();
    let payload = json!({
        "mode": summary["mode"],
        "batchSize": total,
        "listingIds": listings,
        "reasonsByListingId": reasons,
        "requestedByUserId": maker.user(),
        "requestedForAccountId": maker.account(),
    });
    let kind = "incremental-sync";
    let job = add(db, maker, kind, &payload, total as i64, MAINTENANCE).await;
    let job = job.map_err(MaintenanceError::Read)?;
    Ok(json!({ "summary": summary, "job": job }))
}

/// The listings of a preview, each once, and why each is due.
fn due(summary: &Value) -> (Vec<&str>, Map<String, Value>) {
    let (mut listings, mut reasons) = (Vec::new(), Map::new());
    for (part, reason) in [
        ("cleanup", "stale-cleanup"),
        ("refresh", "scheduled-refresh"),
    ] {
        let rows = summary[part].as_array().into_iter().flatten();
        for listing in rows.filter_map(|row| row["listingId"].as_str()) {
            let why = reasons.entry(listing).or_insert_with(|| {
                listings.push(listing);
                json!([])
            });
            let why = why.as_array_mut().expect("a list of reasons");
            if !why.contains(&reason.into()) {
                why.push(reason.into());
            }
        }
    }
    (listings, reasons)
}

/// Adds a job and says so to whoever follows it. It answers the job as its caller sees it.
async fn add(
    db: &Pool,
    maker: &Maker,
    kind: &str,
    payload: &Value,
    total: i64,
    message: &str,
) -> Result<Value, Failed> {
    let progress = json!({
        "phase": "queued",
        "completed": 0,
        "total": total,
        "currentRowId": null,
        "submitted": 0,
        "skipped": 0,
        "deleted": 0,
        "failed": 0,
        "excluded": 0,
        "message": message,
    });
    let texts = [payload, &progress, &maker.json()].map(js::stringify);
    let mut session = db.session().await?;
    session.begin().await?;
    let job = enqueue(&mut session, &format!("job_{}", uuid()), kind, &texts).await?;
    session.commit().await?;
    Ok(job)
}

async fn enqueue(
    session: &mut Session,
    id: &str,
    kind: &str,
    [payload, progress, context]: &[String; 3],
) -> Result<Value, DbError> {
    let of: [Param<'_>; 5] = [
        (&id, Type::TEXT),
        (&kind, Type::TEXT),
        (payload, Type::TEXT),
        (progress, Type::TEXT),
        (context, Type::TEXT),
    ];
    let added = session.query(ADD, &of).await?;
    let job = node_row(added.first().ok_or(DbError::Column)?);
    let told = snapshot(&job.map_err(|_| DbError::Column)?);
    let text = js::stringify(&told);
    let of: [Param<'_>; 2] = [(&id, Type::TEXT), (&text, Type::TEXT)];
    let said = session.query(SAY, &of).await?;
    let sequence: i32 = column(said.first().ok_or(DbError::Column)?, 0)?;
    let notice = durable_job_event_notice("durable-job-store", id, sequence, &now());
    let notice = notice.ok_or(DbError::Column)?;
    let of: [Param<'_>; 1] = [(&notice, Type::TEXT)];
    session.query(NOTIFY, &of).await?;
    Ok(told)
}

/// `toDurableJobPublicSnapshot`
fn snapshot(job: &Map<String, Value>) -> Value {
    json!({
        "jobId": job["job_id"],
        "jobKind": job["job_kind"],
        "status": job["status"],
        "progress": job["progress"],
        "result": job["result"],
        "errorMessage": job["error_message"],
        "createdAt": job["created_at"],
        "startedAt": job["started_at"],
        "completedAt": job["completed_at"],
        "updatedAt": job["updated_at"],
    })
}

/// `randomUUID`
///
/// # Panics
/// When the system has no source of randomness.
fn uuid() -> String {
    let mut bits = [0; 16];
    getrandom::fill(&mut bits).expect("a source of randomness");
    written(bits)
}

/// The text of 16 bytes, which says that they are random.
fn written(mut bits: [u8; 16]) -> String {
    bits[6] = bits[6] & 0x0f | 0x40;
    bits[8] = bits[8] & 0x3f | 0x80;
    let hex = |part: &[u8]| -> String { part.iter().map(|byte| format!("{byte:02x}")).collect() };
    let parts = [
        &bits[..4],
        &bits[4..6],
        &bits[6..8],
        &bits[8..10],
        &bits[10..],
    ];
    parts.map(hex).join("-")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_request_without_members_fails_and_one_that_is_not_json_has_none() {
        let read = async |body: &'static str| read(Body::new(async move { Ok(body.into()) })).await;
        assert!(read("null").await.is_err());
        for none in ["", "{", "{}"] {
            assert_eq!(read(none).await, Ok(Ok(json!({}))), "{none}");
        }
    }

    #[test]
    fn only_live_is_live() {
        for (body, told) in [
            (json!({ "mode": "live" }), "live"),
            (json!({ "mode": "LIVE" }), "dry-run"),
            (json!({ "mode": ["live"] }), "dry-run"),
            (json!({}), "dry-run"),
            (json!([]), "dry-run"),
            (json!("live"), "dry-run"),
        ] {
            assert_eq!(mode(&body), told, "{body}");
        }
    }

    #[test]
    fn a_size_is_whole_and_within_what_a_job_takes() {
        for (value, told) in [
            (json!(null), 100),
            (json!(""), 100),
            (json!(-1), 100),
            (json!("ten"), 100),
            (json!("Infinity"), 100),
            (json!(0.5), 1),
            (json!(2.9), 2),
            (json!(" 0x10 "), 16),
            (json!([7]), 7),
            (json!(true), 1),
            (json!(501), 500),
        ] {
            let size = some(&json!({ "batchSize": value }), "batchSize").unwrap();
            assert_eq!(batch(size), told, "{value}");
        }
        assert_eq!(batch(some(&json!([]), "batchSize").unwrap()), 100);
        let odd = json!({ "batchSize": { "valueOf": 1, "toString": 1 } });
        assert!(some(&odd, "batchSize").is_err());
    }

    #[test]
    fn a_listing_is_due_once_for_every_reason() {
        let row = |id: &str| json!({ "listingId": id });
        let summary = json!({
            "refresh": [row("lst_3"), row("lst_1")],
            "cleanup": [row("lst_2"), row("lst_1"), row("lst_2")],
        });
        let (listings, reasons) = due(&summary);
        assert_eq!(listings, ["lst_2", "lst_1", "lst_3"]);
        let told = json!({
            "lst_2": ["stale-cleanup"],
            "lst_1": ["stale-cleanup", "scheduled-refresh"],
            "lst_3": ["scheduled-refresh"],
        });
        assert_eq!(Value::Object(reasons), told);
    }

    #[test]
    fn a_random_id_says_that_it_is_one() {
        assert_eq!(written([0; 16]), "00000000-0000-4000-8000-000000000000");
        assert_eq!(written([255; 16]), "ffffffff-ffff-4fff-bfff-ffffffffffff");
        assert_ne!(uuid(), uuid());
    }
}
