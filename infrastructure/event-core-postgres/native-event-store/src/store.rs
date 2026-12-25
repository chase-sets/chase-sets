//! Reading and appending one stream.

use crate::{
    create_id,
    pool::{DbError, Session},
};
use chase_sets_projection_runner::{js, time};
use serde_json::Value;
use std::{
    fmt,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio_postgres::types::Type;

/// `EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY`. Appenders share it; a catch-up read takes it
/// alone before it captures the horizon, so no checkpoint passes an append still in flight.
const APPEND_LOCK: i64 = -8_041_932_795_057_830_931;
/// `EVENT_STORE_MAX_PAYLOAD_BYTES`.
const PAYLOAD_LIMIT: usize = 64 * 1024;
/// `EVENT_STORE_READ_PAGE_SIZE_MAX`.
const PAGE: i64 = 500;

const ENSURE_HEAD: &str = "INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ($1, 0, $2::text::timestamptz) ON CONFLICT (stream_id) DO NOTHING";
const LOCK_HEAD: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
const SHARE_APPEND: &str = "SELECT pg_advisory_xact_lock_shared($1)";
/// Positions are assigned in the order of the versions: a default is computed above the sort.
const INSERT: &str = "INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category, event_type, payload, metadata, occurred_at, recorded_at, performed_by_user_id, for_account_id, trace_id, span_id, parent_span_id, trace_state) \
    SELECT new.event_id, $1, $2 + new.place, $3, $4, $5, new.event_type, new.payload::jsonb, new.metadata::jsonb, $6::text::timestamptz, $6::text::timestamptz, $7, $8, $9, $10, $11, $12 \
    FROM unnest($13::text[], $14::text[], $15::text[], $16::text[]) WITH ORDINALITY AS new (event_id, event_type, payload, metadata, place) ORDER BY new.place \
    RETURNING stream_version, global_position";
const MOVE_HEAD: &str = "UPDATE event_store_streams SET current_version = $2, updated_at = $3::text::timestamptz WHERE stream_id = $1";
const READ: &str = "SELECT event_id, stream_version, global_position, event_type, payload, COALESCE(metadata, '{}'::jsonb) AS metadata, performed_by_user_id, for_account_id FROM event_store_events WHERE stream_id = $1 AND stream_version >= $2 ORDER BY stream_version LIMIT $3";

/// Who appends, for whom, and the trace of the request that asked.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Context {
    pub tenant_id: String,
    pub performed_by_user_id: String,
    pub for_account_id: String,
    pub trace: Option<Trace>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Trace {
    pub trace_id: String,
    pub span_id: Option<String>,
    pub parent_span_id: Option<String>,
    pub trace_state: Option<String>,
}

/// The stream's version as the command read it. 0 is a stream with no events.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Expected {
    Any,
    Version(i64),
}

#[derive(Clone, Debug, PartialEq)]
pub struct NewEvent {
    pub kind: &'static str,
    /// An object.
    pub payload: Value,
    /// An object, or null for none.
    pub metadata: Value,
}

#[derive(Clone, Copy, Debug)]
pub struct Append<'a> {
    pub stream: &'a str,
    pub expected: Expected,
    pub context: &'a Context,
    pub events: &'a [NewEvent],
}

/// One stored event.
#[derive(Clone, Debug, PartialEq)]
pub struct Stored {
    pub id: String,
    pub version: i64,
    /// `globalPosition`
    pub position: i64,
    pub kind: String,
    pub payload: Value,
    pub metadata: Value,
    pub performed_by_user_id: String,
    pub for_account_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum StoreError {
    /// `concurrency_conflict`: another writer was first. Nothing was appended, and reading the
    /// stream again can decide anew.
    Conflict,
    /// `payload_too_large`. Nothing was sent.
    PayloadTooLarge,
    /// The stored history has a gap or a row that is not an event. No retry helps.
    History,
    /// The stream holds more events than its reader takes.
    TooLong,
    Db(DbError),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict => f.write_str("another writer changed the stream first"),
            Self::PayloadTooLarge => write!(f, "an event payload is over {PAYLOAD_LIMIT} bytes"),
            Self::History => f.write_str("the stream's stored history is not valid"),
            Self::TooLong => f.write_str("the stream's stored history is too long"),
            Self::Db(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<DbError> for StoreError {
    /// The codes `normalizeEventStoreError` calls a conflict: a unique violation, a failed
    /// serialization, a deadlock, a lock not granted and a statement cut off. A lost connection
    /// stays apart, because the append may have happened.
    fn from(error: DbError) -> Self {
        match error {
            DbError::Refused(code)
                if ["23505", "40001", "40P01", "55P03", "57014"].contains(&code.as_str()) =>
            {
                Self::Conflict
            }
            error => Self::Db(error),
        }
    }
}

/// `new Date().toISOString()`.
///
/// # Panics
/// When the system's clock is not between 1970 and the year 9999.
pub fn now() -> String {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("a clock past 1970");
    i64::try_from(since.as_millis())
        .ok()
        .and_then(time::iso)
        .expect("a clock before the year 10000")
}

/// Every event of a stream in order, or none for a stream that has never been written. A stream of
/// more than `most` events is refused rather than read in part.
pub async fn read_stream(
    session: &mut Session,
    stream: &str,
    most: usize,
) -> Result<Vec<Stored>, StoreError> {
    let mut history: Vec<Stored> = Vec::new();
    loop {
        let next = history.last().map_or(1, |event| event.version + 1);
        let rows = session
            .query(
                READ,
                &[
                    (&stream, Type::TEXT),
                    (&next, Type::INT8),
                    (&PAGE, Type::INT8),
                ],
            )
            .await?;
        for (row, version) in rows.iter().zip(next..) {
            let event = stored(row)
                .filter(|event| event.version == version)
                .ok_or(StoreError::History)?;
            history.push(event);
        }
        if history.len() > most {
            return Err(StoreError::TooLong);
        }
        if (rows.len() as i64) < PAGE {
            return Ok(history);
        }
    }
}

fn stored(row: &tokio_postgres::Row) -> Option<Stored> {
    let event = Stored {
        id: row.try_get(0).ok()?,
        version: row.try_get(1).ok()?,
        position: row.try_get(2).ok()?,
        kind: row.try_get(3).ok()?,
        payload: row.try_get(4).ok()?,
        metadata: row.try_get(5).ok()?,
        performed_by_user_id: row.try_get(6).ok()?,
        for_account_id: row.try_get(7).ok()?,
    };
    (event.payload.is_object() && event.metadata.is_object()).then_some(event)
}

/// Appends to one stream and answers what was stored. On an open transaction the append is part of
/// it and its caller commits; otherwise it is a transaction of its own. No events is no append.
pub async fn append(session: &mut Session, append: Append<'_>) -> Result<Vec<Stored>, StoreError> {
    if append.events.is_empty() {
        return Ok(Vec::new());
    }
    let events = append
        .events
        .iter()
        .map(rendered)
        .collect::<Result<Vec<_>, _>>()?;
    if session.in_transaction() {
        return write(session, append, events).await;
    }
    session.begin().await?;
    match write(session, append, events).await {
        Ok(stored) => {
            session.commit().await?;
            Ok(stored)
        }
        Err(error) => {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            Err(error)
        }
    }
}

struct Rendered {
    id: String,
    payload: String,
    metadata: String,
}

fn rendered(event: &NewEvent) -> Result<Rendered, StoreError> {
    let payload = js::stringify(&event.payload);
    if payload.len() > PAYLOAD_LIMIT {
        return Err(StoreError::PayloadTooLarge);
    }
    let metadata = if event.metadata.is_null() {
        "{}".to_owned()
    } else {
        js::stringify(&event.metadata)
    };
    Ok(Rendered {
        id: create_id("evt"),
        payload,
        metadata,
    })
}

async fn write(
    session: &mut Session,
    append: Append<'_>,
    events: Vec<Rendered>,
) -> Result<Vec<Stored>, StoreError> {
    let Append {
        stream,
        expected,
        context,
        events: given,
    } = append;
    let now = now();
    session
        .execute(ENSURE_HEAD, &[(&stream, Type::TEXT), (&now, Type::TEXT)])
        .await?;
    let heads = session.query(LOCK_HEAD, &[(&stream, Type::TEXT)]).await?;
    let head: i64 = heads
        .first()
        .and_then(|row| row.try_get(0).ok())
        .ok_or(StoreError::History)?;
    if matches!(expected, Expected::Version(version) if version != head) {
        return Err(StoreError::Conflict);
    }
    session
        .query(SHARE_APPEND, &[(&APPEND_LOCK, Type::INT8)])
        .await?;
    let trace = context.trace.as_ref();
    let (ids, payloads, metadata): (Vec<_>, Vec<_>, Vec<_>) = events
        .iter()
        .map(|event| (&event.id, &event.payload, &event.metadata))
        .collect();
    let kinds: Vec<_> = given.iter().map(|event| event.kind).collect();
    let rows = session
        .query(
            INSERT,
            &[
                (&stream, Type::TEXT),
                (&head, Type::INT8),
                (&context.tenant_id, Type::TEXT),
                (&context_name(stream), Type::TEXT),
                (&category(stream), Type::TEXT),
                (&now, Type::TEXT),
                (&context.performed_by_user_id, Type::TEXT),
                (&context.for_account_id, Type::TEXT),
                (&trace.map(|trace| &trace.trace_id), Type::TEXT),
                (&trace.and_then(|trace| trace.span_id.as_ref()), Type::TEXT),
                (
                    &trace.and_then(|trace| trace.parent_span_id.as_ref()),
                    Type::TEXT,
                ),
                (
                    &trace.and_then(|trace| trace.trace_state.as_ref()),
                    Type::TEXT,
                ),
                (&ids, Type::TEXT_ARRAY),
                (&kinds, Type::TEXT_ARRAY),
                (&payloads, Type::TEXT_ARRAY),
                (&metadata, Type::TEXT_ARRAY),
            ],
        )
        .await?;
    let mut stored = Vec::with_capacity(events.len());
    for (((row, event), given), version) in rows.iter().zip(&events).zip(given).zip(head + 1..) {
        if row.try_get(0).ok() != Some(version) {
            return Err(StoreError::History);
        }
        stored.push(Stored {
            id: event.id.clone(),
            version,
            position: row.try_get(1).map_err(|_| StoreError::History)?,
            kind: given.kind.to_owned(),
            payload: given.payload.clone(),
            metadata: serde_json::from_str(&event.metadata).map_err(|_| StoreError::History)?,
            performed_by_user_id: context.performed_by_user_id.clone(),
            for_account_id: context.for_account_id.clone(),
        });
    }
    let last = head + events.len() as i64;
    let moved = session
        .execute(
            MOVE_HEAD,
            &[
                (&stream, Type::TEXT),
                (&last, Type::INT8),
                (&now, Type::TEXT),
            ],
        )
        .await?;
    if stored.len() != events.len() || moved != 1 {
        return Err(StoreError::History);
    }
    Ok(stored)
}

/// `streamContextName`: the text before the first dot, unless that is empty.
fn context_name(stream: &str) -> &str {
    match stream.split_once('.') {
        Some((name, _)) if !name.is_empty() => name,
        _ => stream,
    }
}

/// `streamCategory`: the text before the last dash, unless that is empty.
fn category(stream: &str) -> &str {
    match stream.rsplit_once('-') {
        Some((name, _)) if !name.is_empty() => name,
        _ => stream,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn names_a_stream_as_the_event_store_does() {
        for (stream, context, group) in [
            ("ordering.order-ord_1", "ordering", "ordering.order"),
            ("ordering.order-ord-1", "ordering", "ordering.order-ord"),
            ("a.b.c", "a", "a.b.c"),
            (".order", ".order", ".order"),
            ("-1", "-1", "-1"),
            ("plain", "plain", "plain"),
        ] {
            assert_eq!((context_name(stream), category(stream)), (context, group));
        }
    }

    #[test]
    fn a_payload_is_measured_as_the_bytes_it_is_stored_from() {
        let event = |text: String| NewEvent {
            kind: "a.b",
            payload: json!({ "a": text }),
            metadata: Value::Null,
        };
        let room = PAYLOAD_LIMIT - r#"{"a":""}"#.len();
        assert!(rendered(&event("x".repeat(room))).is_ok_and(|event| event.metadata == "{}"));
        assert!(matches!(
            rendered(&event("x".repeat(room + 1))),
            Err(StoreError::PayloadTooLarge)
        ));
        assert!(matches!(
            rendered(&event("\u{e9}".repeat(room / 2 + 1))),
            Err(StoreError::PayloadTooLarge)
        ));
    }

    #[test]
    fn only_a_refusal_that_another_attempt_can_settle_is_a_conflict() {
        let of = |code: &str| StoreError::from(DbError::Refused(code.into()));
        for code in ["23505", "40001", "40P01", "55P03", "57014"] {
            assert_eq!(of(code), StoreError::Conflict, "{code}");
        }
        assert_eq!(
            of("22P05"),
            StoreError::Db(DbError::Refused("22P05".into()))
        );
        assert_eq!(
            StoreError::from(DbError::Lost),
            StoreError::Db(DbError::Lost)
        );
    }
}
