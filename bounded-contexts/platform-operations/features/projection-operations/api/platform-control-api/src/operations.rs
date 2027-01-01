//! The work an operator starts, and what became of it: the projection operations of
//! `control-plane.ts`. A worker does the work, or hands a natively hosted group to its host.

use chase_sets_api_mounts::{
    Failed,
    job_events::{self, Found, Job},
    rows::Bind,
};
use chase_sets_event_store::{DbError, Param, Pool, Row, Session, Type, column, now};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use serde_json::{Map, Value, json};

pub const COLUMNS: &str = "operation_id, operation_kind, state, context_name, projection_name, \
    projection_key, stream_id, requested_by_user_id, requested_by_account_id, claim_owner_id, \
    claim_fencing_token, claimed_until, attempt_count, next_eligible_at, progress, result, error, \
    requested_at, started_at, updated_at, completed_at";

/// One request at a time for the same work, whichever runtime it reaches.
pub const LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('projection-operation:' || $1::text, 0))";

pub const PENDING: &str = "WHERE state IN ('queued', 'running') AND operation_kind = $1 \
    AND context_name = $2 AND projection_name IS NOT DISTINCT FROM $3::text \
    AND projection_key IS NOT DISTINCT FROM $4::text AND stream_id IS NOT DISTINCT FROM $5::text \
    ORDER BY requested_at, operation_id LIMIT 1";

const INSERT: &str = "INSERT INTO platform_projection_operations (operation_id, operation_kind, state, \
    context_name, projection_name, projection_key, stream_id, requested_by_user_id, \
    requested_by_account_id, progress, requested_at, updated_at) \
    VALUES ($1, $2, 'queued', $3, $4, $5, $6, $7, $8, $9::jsonb, now(), now())";

const CANCEL: &str = "UPDATE platform_projection_operations \
    SET state = CASE WHEN state = 'queued' THEN 'cancelled' WHEN state = 'running' THEN 'cancel_requested' \
        ELSE state END, \
      error = CASE WHEN state = 'queued' THEN $2::jsonb ELSE error END, \
      completed_at = CASE WHEN state = 'queued' THEN now() ELSE completed_at END, updated_at = now() \
    WHERE operation_id = $1 AND state IN ('queued', 'running')";

const SEQUENCE: &str = "UPDATE platform_projection_operations SET event_sequence = event_sequence + 1 \
    WHERE operation_id = $1 RETURNING event_sequence";

const TELL: &str = "INSERT INTO platform_projection_operation_events \
    (operation_id, sequence, event_name, snapshot, created_at) VALUES ($1, $2, 'status', $3::jsonb, now())";

const NOTIFY: &str = "SELECT pg_notify('platform_projection_operation_events', $1)";

/// What became of an operation after an event, and whether it has ended: `listProjectionOperationEvents`.
const EVENTS: &str = "SELECT CASE WHEN operation.state IN ('succeeded', 'failed', 'cancelled') THEN 'completed' \
        ELSE operation.state END AS job_status, event.sequence, event.event_name, event.snapshot \
    FROM (SELECT $1::text AS operation_id) AS asked \
    LEFT JOIN platform_projection_operations AS operation ON operation.operation_id = asked.operation_id \
    LEFT JOIN LATERAL (SELECT sequence, event_name, snapshot FROM platform_projection_operation_events \
        WHERE operation_id = asked.operation_id AND sequence > $2 ORDER BY sequence LIMIT 100) AS event ON true \
    ORDER BY event.sequence";

const COUNTS: &str = "SELECT COUNT(*) FILTER (WHERE state = 'queued') AS queued_count, \
      COUNT(*) FILTER (WHERE state = 'running') AS running_count, \
      COUNT(*) FILTER (WHERE state = 'failed') AS failed_count, \
      COUNT(*) FILTER (WHERE state = 'cancel_requested') AS cancel_requested_count, \
      MIN(requested_at) FILTER (WHERE state = 'queued') AS oldest_queued_at, \
      MIN(started_at) FILTER (WHERE state IN ('running', 'cancel_requested')) AS oldest_running_at, \
      (AVG(EXTRACT(EPOCH FROM (COALESCE(completed_at, now()) - started_at)) * 1000) \
        FILTER (WHERE started_at IS NOT NULL))::float8 AS average_duration_ms \
    FROM platform_projection_operations";

/// What a worker is to do, and to what.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Work<'a> {
    pub kind: &'static str,
    pub context: &'a str,
    pub projection: Option<&'a str>,
    pub key: Option<&'a str>,
    pub stream: Option<&'a str>,
}

impl Work<'_> {
    /// `JSON.stringify` of what tells one work from another.
    fn target(&self) -> String {
        js::stringify(&json!([
            self.kind,
            self.context,
            self.projection,
            self.key,
            self.stream
        ]))
    }
}

/// Which operations a list shows. An empty text asks for nothing.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Shown<'a> {
    pub context: Option<&'a str>,
    pub projection: Option<&'a str>,
    pub state: Option<&'a str>,
    pub user: Option<&'a str>,
}

impl<'a> Shown<'a> {
    fn predicates(&self) -> (String, Vec<&'a str>) {
        let named = [
            ("context_name", self.context),
            ("projection_name", self.projection),
            ("state", self.state),
            ("requested_by_user_id", self.user),
        ];
        let mut values = Vec::new();
        let mut predicates = Vec::new();
        for (name, value) in named {
            if let Some(value) = value.filter(|value| !value.is_empty()) {
                values.push(value);
                predicates.push(format!("{name} = ${}", values.len()));
            }
        }
        let all = predicates.join(" AND ");
        (
            if all.is_empty() {
                all
            } else {
                format!(" WHERE {all}")
            },
            values,
        )
    }
}

fn texts<'a>(values: &'a [&'a str]) -> Vec<Param<'a>> {
    values
        .iter()
        .map(|value| (value as _, Type::TEXT))
        .collect()
}

/// The newest operations, at most 200.
pub async fn list(db: &mut Session, shown: &Shown<'_>, limit: i64) -> Result<Vec<Value>, DbError> {
    let (predicates, values) = shown.predicates();
    let sql = format!(
        "SELECT {COLUMNS} FROM platform_projection_operations{predicates} ORDER BY requested_at DESC LIMIT {}",
        limit.clamp(1, 200)
    );
    let rows = db.query(&sql, &texts(&values)).await?;
    rows.iter().map(told).collect()
}

/// How many operations there are in each state, and how long they take.
pub async fn summary(db: &mut Session, shown: &Shown<'_>) -> Result<Value, DbError> {
    let (predicates, values) = shown.predicates();
    let rows = db
        .query(&format!("{COUNTS}{predicates}"), &texts(&values))
        .await?;
    let row = named(rows.first().ok_or(DbError::Column)?)?;
    let average = row["average_duration_ms"].as_f64();
    Ok(json!({
        "queuedCount": row["queued_count"],
        "runningCount": row["running_count"],
        "failedCount": row["failed_count"],
        "cancelRequestedCount": row["cancel_requested_count"],
        "oldestQueuedAt": row["oldest_queued_at"],
        "oldestRunningAt": row["oldest_running_at"],
        "averageDurationMs": average.map(rounded),
    }))
}

/// `String(Math.round(ms))`
fn rounded(ms: f64) -> String {
    ((ms + 0.5).floor() as i64).to_string()
}

pub async fn find(db: &mut Session, id: &str) -> Result<Option<Value>, DbError> {
    let sql =
        format!("SELECT {COLUMNS} FROM platform_projection_operations WHERE operation_id = $1");
    let rows = db.query(&sql, &[(&id, Type::TEXT)]).await?;
    rows.first().map(told).transpose()
}

/// An operation whose events somebody follows.
pub struct Followed {
    db: Pool,
    id: String,
}

impl Followed {
    /// None where there is no such operation.
    pub async fn of(db: &Pool, id: &str) -> Result<Option<Self>, DbError> {
        let found = find(&mut db.session().await?, id).await?;
        Ok(found.map(|_| Self {
            db: db.clone(),
            id: id.to_owned(),
        }))
    }
}

impl Job for Followed {
    async fn after(&self, sequence: i64) -> Result<Found, Failed> {
        let of = [Bind::Text(&self.id), Bind::Whole(sequence)];
        job_events::events(&self.db, EVENTS, &of).await
    }

    async fn now(&self) -> Result<Option<Value>, Failed> {
        Ok(find(&mut self.db.session().await?, &self.id).await?)
    }

    fn is_last(data: &Value) -> bool {
        ["succeeded", "failed", "cancelled"]
            .iter()
            .any(|state| data["state"] == *state)
    }
}

/// Leaves work to the workers. The same work, asked for while it waits or is done, is not done twice:
/// its caller is told of the operation there is.
pub async fn ask(
    db: &mut Session,
    work: &Work<'_>,
    user: &str,
    account: &str,
    progress: &Value,
) -> Result<Value, DbError> {
    db.begin().await?;
    let target = work.target();
    db.query(LOCK, &[(&target, Type::TEXT)]).await?;
    let pending = format!("SELECT {COLUMNS} FROM platform_projection_operations {PENDING}");
    let of: [Param<'_>; 5] = [
        (&work.kind, Type::TEXT),
        (&work.context, Type::TEXT),
        (&work.projection, Type::TEXT),
        (&work.key, Type::TEXT),
        (&work.stream, Type::TEXT),
    ];
    let rows = db.query(&pending, &of).await?;
    if let Some(row) = rows.first() {
        let operation = told(row)?;
        db.commit().await?;
        return Ok(operation);
    }
    let id = new_id();
    let progress = js::stringify(progress);
    let of: [Param<'_>; 9] = [
        (&id, Type::TEXT),
        (&work.kind, Type::TEXT),
        (&work.context, Type::TEXT),
        (&work.projection, Type::TEXT),
        (&work.key, Type::TEXT),
        (&work.stream, Type::TEXT),
        (&user, Type::TEXT),
        (&account, Type::TEXT),
        (&progress, Type::TEXT),
    ];
    let rows = db
        .query(&format!("{INSERT} RETURNING {COLUMNS}"), &of)
        .await?;
    let operation = told(rows.first().ok_or(DbError::Column)?)?;
    tell(db, &id, &operation).await?;
    db.commit().await?;
    Ok(operation)
}

/// Ends an operation that waits, and asks the worker of one that runs to stop. False for one that is
/// not there or needs no more.
pub async fn cancel(db: &mut Session, id: &str, user: &str) -> Result<bool, DbError> {
    let why = js::stringify(&json!({ "code": "cancel_requested", "requestedByUserId": user }));
    db.begin().await?;
    let of: [Param<'_>; 2] = [(&id, Type::TEXT), (&why, Type::TEXT)];
    let rows = db
        .query(&format!("{CANCEL} RETURNING {COLUMNS}"), &of)
        .await?;
    let cancelled = rows.first();
    if let Some(row) = cancelled {
        tell(db, id, &told(row)?).await?;
    }
    db.commit().await?;
    Ok(cancelled.is_some())
}

/// Says what became of an operation to whoever follows it. The notice names it and no more.
pub(crate) async fn tell(db: &mut Session, id: &str, operation: &Value) -> Result<(), DbError> {
    let rows = db.query(SEQUENCE, &[(&id, Type::TEXT)]).await?;
    let sequence: i32 = column(rows.first().ok_or(DbError::Column)?, 0)?;
    let snapshot = js::stringify(operation);
    let of: [Param<'_>; 3] = [
        (&id, Type::TEXT),
        (&sequence, Type::INT4),
        (&snapshot, Type::TEXT),
    ];
    db.execute(TELL, &of).await?;
    let notice = notice(id, sequence, &now());
    db.query(NOTIFY, &[(&notice, Type::TEXT)]).await.map(drop)
}

fn notice(id: &str, sequence: i32, at: &str) -> String {
    js::stringify(&json!({
        "schemaVersion": 1,
        "payloadVersion": 1,
        "kind": "projection-operation.event",
        "source": "platform-control-plane",
        "emittedAt": at,
        "payload": { "operationId": id, "sequence": sequence },
    }))
}

fn named(row: &Row) -> Result<Map<String, Value>, DbError> {
    node_row(row).map_err(|_| DbError::Column)
}

pub(crate) fn told(row: &Row) -> Result<Value, DbError> {
    Ok(operation(&named(row)?))
}

/// `mapProjectionOperationRow`
fn operation(row: &Map<String, Value>) -> Value {
    json!({
        "operationId": row["operation_id"],
        "operationKind": row["operation_kind"],
        "state": row["state"],
        "contextName": row["context_name"],
        "projectionName": row["projection_name"],
        "projectionKey": row["projection_key"],
        "streamId": row["stream_id"],
        "requestedByUserId": row["requested_by_user_id"],
        "requestedByAccountId": row["requested_by_account_id"],
        "claimOwnerId": row["claim_owner_id"],
        "claimFencingToken": row["claim_fencing_token"],
        "claimedUntil": row["claimed_until"],
        "attemptCount": row["attempt_count"],
        "nextEligibleAt": row["next_eligible_at"],
        "progress": record(&row["progress"]).unwrap_or_else(|| json!({})),
        "result": record(&row["result"]),
        "error": record(&row["error"]),
        "requestedAt": row["requested_at"],
        "startedAt": row["started_at"],
        "updatedAt": row["updated_at"],
        "completedAt": row["completed_at"],
    })
}

/// `readJsonRecord`: an object, or the text of one.
pub fn record(value: &Value) -> Option<Value> {
    match value {
        Value::Object(_) => Some(value.clone()),
        Value::String(text) => serde_json::from_str(text).ok().filter(Value::is_object),
        _ => None,
    }
}

/// `createInternalId("projection-operation")`
///
/// # Panics
/// When the system has no source of randomness.
fn new_id() -> String {
    let mut bits = [0; 16];
    getrandom::fill(&mut bits).expect("a source of randomness");
    format!("projection-operation_{}", uuid(bits))
}

/// The text of 16 bytes, which says that they are random.
fn uuid(mut bits: [u8; 16]) -> String {
    bits[6] = bits[6] & 0x0f | 0x40;
    bits[8] = bits[8] & 0x3f | 0x80;
    let mut text: String = bits.iter().map(|byte| format!("{byte:02x}")).collect();
    for at in [20, 16, 12, 8] {
        text.insert(at, '-');
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_is_told_apart_by_all_that_names_it() {
        let retry = Work {
            kind: "retry-blocked-stream",
            context: "catalog",
            key: Some("items:catalog:v1"),
            stream: Some("a\"b"),
            ..Work::default()
        };
        assert_eq!(
            retry.target(),
            r#"["retry-blocked-stream","catalog",null,"items:catalog:v1","a\"b"]"#
        );
    }

    #[test]
    fn a_list_is_narrowed_by_what_is_named_and_not_by_an_empty_text() {
        let shown = Shown {
            context: Some("catalog"),
            projection: Some(""),
            state: None,
            user: Some("usr_1"),
        };
        assert_eq!(
            shown.predicates(),
            (
                " WHERE context_name = $1 AND requested_by_user_id = $2".to_owned(),
                vec!["catalog", "usr_1"]
            )
        );
        assert_eq!(Shown::default().predicates(), (String::new(), Vec::new()));
    }

    #[test]
    fn a_random_id_says_that_it_is_one() {
        assert_eq!(uuid([0; 16]), "00000000-0000-4000-8000-000000000000");
        assert_eq!(uuid([255; 16]), "ffffffff-ffff-4fff-bfff-ffffffffffff");
        assert_ne!(new_id(), new_id());
    }

    #[test]
    fn half_a_millisecond_is_rounded_up() {
        for (ms, said) in [(0.0, "0"), (0.5, "1"), (1234.4, "1234"), (1234.5, "1235")] {
            assert_eq!(rounded(ms), said);
        }
    }

    #[test]
    fn a_stored_object_may_be_kept_as_its_text() {
        let object = json!({ "message": "Queued." });
        assert_eq!(record(&object), Some(object.clone()));
        assert_eq!(record(&object.to_string().into()), Some(object));
        for none in [
            json!(null),
            json!([]),
            json!(""),
            json!("[1]"),
            json!("{"),
            json!(1),
        ] {
            assert_eq!(record(&none), None, "{none}");
        }
    }

    #[test]
    fn a_notice_names_the_operation_and_nothing_of_it() {
        assert_eq!(
            notice("projection-operation_1", 2, "2026-01-02T03:04:05.006Z"),
            r#"{"schemaVersion":1,"payloadVersion":1,"kind":"projection-operation.event","source":"platform-control-plane","emittedAt":"2026-01-02T03:04:05.006Z","payload":{"operationId":"projection-operation_1","sequence":2}}"#
        );
    }
}
