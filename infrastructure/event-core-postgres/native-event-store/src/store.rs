//! Reading one stream, and appending to one or to several.

use crate::{
    create_id,
    pool::{DbError, Param, Session, column},
    room::Weight,
    wakes::announce,
    watch::watched,
};
use chase_sets_projection_runner::{
    event_store::{
        APPEND_LOCK, ENSURE_HEAD, LOCK_HEAD, MOVE_HEAD, SHARE_APPEND, category, context_name,
        is_storable, payload_limit,
    },
    js, time,
};
use serde_json::Value;
use std::{
    collections::HashSet,
    fmt,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio_postgres::types::Type;

/// `EVENT_STORE_READ_PAGE_SIZE_MAX`.
const PAGE: i64 = 500;

/// Positions are assigned in the order of the versions: a default is computed above the sort.
const INSERT: &str = "INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category, event_type, payload, metadata, occurred_at, recorded_at, performed_by_user_id, for_account_id, trace_id, span_id, parent_span_id, trace_state) \
    SELECT new.event_id, $1, $2 + new.place, $3, $4, $5, new.event_type, new.payload::jsonb, new.metadata::jsonb, $17::text::timestamptz, $6::text::timestamptz, $7, $8, $9, $10, $11, $12 \
    FROM unnest($13::text[], $14::text[], $15::text[], $16::text[]) WITH ORDINALITY AS new (event_id, event_type, payload, metadata, place) ORDER BY new.place \
    RETURNING stream_version, global_position";
const READ: &str = "SELECT event_id, stream_version, global_position, event_type, payload, COALESCE(metadata, '{}'::jsonb) AS metadata, performed_by_user_id, for_account_id FROM event_store_events WHERE stream_id = $1 AND stream_version >= $2 ORDER BY stream_version LIMIT $3";
/// [`READ`] with the rest of what an event's row says. The times are as `toISOString` writes them.
const READ_WHOLE: &str = "SELECT event_id, stream_version, global_position, event_type, payload, COALESCE(metadata, '{}'::jsonb) AS metadata, performed_by_user_id, for_account_id, tenant_id, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS occurred_at, to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS recorded_at FROM event_store_events WHERE stream_id = $1 AND stream_version >= $2 ORDER BY stream_version LIMIT $3";
/// A page of what a stream says, without who said it.
const READ_FACTS: &str = "SELECT stream_version, event_type, payload FROM event_store_events WHERE stream_id = $1 AND stream_version > $2 ORDER BY stream_version LIMIT 500";
const HEAD: &str = "SELECT current_version FROM event_store_streams WHERE stream_id = $1";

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

/// An event whose id its caller made with [`create_id`], because something stored beside it names
/// the event.
#[derive(Clone, Debug, PartialEq)]
pub struct Identified {
    pub id: String,
    pub event: NewEvent,
}

/// [`Append`] for events that have their ids.
#[derive(Clone, Copy, Debug)]
pub struct AppendIdentified<'a> {
    pub stream: &'a str,
    pub expected: Expected,
    pub context: &'a Context,
    pub events: &'a [Identified],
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

/// One stored event with all that proves whose it is and when it was stored.
#[derive(Clone, Debug, PartialEq)]
pub struct Recorded {
    pub event: Stored,
    pub tenant_id: String,
    /// `2026-01-02T03:04:05.678Z`, as the next one.
    pub occurred_at: String,
    pub recorded_at: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum StoreError {
    /// `concurrency_conflict`: another writer was first. Nothing was appended, and reading the
    /// stream again can decide anew.
    Conflict,
    /// `payload_too_large`. Nothing was sent.
    PayloadTooLarge,
    /// An event's payload or metadata is no object, or no reader would get back what was stored
    /// ([`is_storable`]). Nothing was sent.
    Unstorable,
    /// One append names a stream or an event id twice. Nothing was sent.
    Repeated,
    /// The stored history has a gap, a row that is not an event or another length than its head
    /// says. No retry helps.
    History,
    /// The stream holds more events than its reader takes.
    TooLong,
    Db(DbError),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict => f.write_str("another writer changed the stream first"),
            Self::PayloadTooLarge => f.write_str("an event payload is over the limit of its type"),
            Self::Unstorable => {
                f.write_str("an event's payload or metadata is not one that can be read back")
            }
            Self::Repeated => f.write_str("an append names a stream or an event id twice"),
            Self::History => f.write_str("the stream's stored history is not valid"),
            Self::TooLong => f.write_str("the stream's stored history is too long"),
            Self::Db(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<DbError> for StoreError {
    /// A conflict is a unique violation, a failed serialization, a deadlock, a lock not granted or
    /// a statement cut off: nothing was appended. A lost connection is none, because the append
    /// may have happened.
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
    pages(session, READ, stream, most, stored, |event| event.version).await
}

/// [`read_stream`] with each event's tenant and times.
pub async fn read_recorded(
    session: &mut Session,
    stream: &str,
    most: usize,
) -> Result<Vec<Recorded>, StoreError> {
    let version = |recorded: &Recorded| recorded.event.version;
    pages(session, READ_WHOLE, stream, most, recorded, version).await
}

/// [`read_recorded`] for a history that has to prove something. It is refused unless it is as long as
/// the stream's head says. Another writer may commit between the two statements, so a history that is
/// shorter than the head is read once more.
///
/// A lock not granted or a statement cut off is a conflict while the events are read, as it is to
/// `readStreamInTransaction`. While the head is read it is [`StoreError::Db`].
pub async fn read_to_head(
    session: &mut Session,
    stream: &str,
    most: usize,
) -> Result<Vec<Recorded>, StoreError> {
    let mut history = read_recorded(session, stream, most).await?;
    let rows = session
        .query(HEAD, &[(&stream, Type::TEXT)])
        .await
        .map_err(StoreError::Db)?;
    let head = match rows.first() {
        Some(row) => row.try_get(0).map_err(|_| StoreError::History)?,
        None => 0,
    };
    if head > history.len() as i64 {
        history = read_recorded(session, stream, most).await?;
        // What was committed since the head was read is there as well.
        return if history.len() as i64 >= head {
            Ok(history)
        } else {
            Err(StoreError::History)
        };
    }
    if head < history.len() as i64 {
        return Err(StoreError::History);
    }
    Ok(history)
}

/// Gives `read` the type and the payload of every event of a stream in order, and answers the version of the
/// last, or 0 for a stream that has never been written. Nothing of a page is kept once it is read, so a history
/// of any length can be folded into something small. What `read` refuses ends it.
pub async fn fold_stream<E>(
    session: &mut Session,
    stream: &str,
    mut read: impl FnMut(&str, &Value) -> Result<(), E>,
) -> Result<Result<i64, E>, DbError> {
    let mut version = 0_i64;
    loop {
        let after = version;
        let params: [Param<'_>; 2] = [(&stream, Type::TEXT), (&after, Type::INT8)];
        let page = |rows: Vec<tokio_postgres::Row>| {
            for row in &rows {
                version = column(row, 0)?;
                let (kind, payload): (&str, Value) = (column(row, 1)?, column(row, 2)?);
                if let Err(refused) = read(kind, &payload) {
                    return Ok(Err(refused));
                }
            }
            Ok(Ok(()))
        };
        let folded: Result<Result<(), E>, DbError> =
            session.query_into(READ_FACTS, &params, page).await?;
        if let Err(refused) = folded? {
            return Ok(Err(refused));
        }
        if version == after {
            return Ok(Ok(version));
        }
    }
}

async fn pages<T>(
    session: &mut Session,
    sql: &str,
    stream: &str,
    most: usize,
    read: impl Fn(&tokio_postgres::Row) -> Option<T>,
    version: impl Fn(&T) -> i64,
) -> Result<Vec<T>, StoreError> {
    let mut history: Vec<T> = Vec::new();
    loop {
        let next = history.last().map_or(1, |event| version(event) + 1);
        let params: [Param<'_>; 3] = [
            (&stream, Type::TEXT),
            (&next, Type::INT8),
            (&PAGE, Type::INT8),
        ];
        let page = session.query_weighing(sql, &params, Weight::EVENT);
        let rows = watched("read_stream", page).await?;
        for (row, expected) in rows.iter().zip(next..) {
            let event = read(row)
                .filter(|event| version(event) == expected)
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

fn recorded(row: &tokio_postgres::Row) -> Option<Recorded> {
    Some(Recorded {
        event: stored(row)?,
        tenant_id: row.try_get(8).ok()?,
        occurred_at: row.try_get(9).ok()?,
        recorded_at: row.try_get(10).ok()?,
    })
}

/// [`append_all`] to one stream, answering what was stored. No events is no append, whatever version
/// is expected.
pub async fn append(session: &mut Session, append: Append<'_>) -> Result<Vec<Stored>, StoreError> {
    if append.events.is_empty() {
        return Ok(Vec::new());
    }
    let stored = append_all(session, &[append]).await?;
    Ok(stored.into_iter().flatten().collect())
}

/// [`append`] of what happened at a time its caller names, as `toISOString` writes one: a payload may
/// say the same time. When it was recorded is still told by the store's own clock.
pub async fn append_at(
    session: &mut Session,
    append: Append<'_>,
    occurred: &str,
) -> Result<Vec<Stored>, StoreError> {
    if append.events.is_empty() {
        return Ok(Vec::new());
    }
    let events = append.events.iter().map(|event| (create_id("evt"), event));
    let append = ready(append.stream, append.expected, append.context, events);
    let stored = store(session, &once([append].into_iter())?, Some(occurred)).await?;
    Ok(stored.into_iter().flatten().collect())
}

/// Appends to several streams, to all of them or to none, and answers what each was given. An
/// append without events holds its stream to the version it expects until the commit.
///
/// On an open transaction the appends are part of it and its caller commits, or rolls back after an
/// error; otherwise they are a transaction of their own.
///
/// The notices leave when the transaction commits. One the server refuses changes nothing after a
/// commit of our own, and ends a caller's transaction as any refused statement does.
pub async fn append_all(
    session: &mut Session,
    appends: &[Append<'_>],
) -> Result<Vec<Vec<Stored>>, StoreError> {
    let appends = appends.iter().map(|append| {
        let events = append.events.iter().map(|event| (create_id("evt"), event));
        ready(append.stream, append.expected, append.context, events)
    });
    store(session, &once(appends)?, None).await
}

/// [`append_all`] with the ids its caller chose. One that is stored already is a conflict, also
/// where the stored event is the same. One given twice is [`StoreError::Repeated`].
pub async fn append_identified(
    session: &mut Session,
    appends: &[AppendIdentified<'_>],
) -> Result<Vec<Vec<Stored>>, StoreError> {
    let ids = || {
        appends
            .iter()
            .flat_map(|append| append.events)
            .map(|given| &given.id)
    };
    if ids().collect::<HashSet<_>>().len() != ids().count() {
        return Err(StoreError::Repeated);
    }
    let appends = appends.iter().map(|append| {
        let events = append.events.iter();
        let events = events.map(|given| (given.id.clone(), &given.event));
        ready(append.stream, append.expected, append.context, events)
    });
    store(session, &once(appends)?, None).await
}

async fn store(
    session: &mut Session,
    appends: &[Ready<'_>],
    occurred: Option<&str>,
) -> Result<Vec<Vec<Stored>>, StoreError> {
    if appends.is_empty() {
        return Ok(Vec::new());
    }
    let name = match (appends.len(), session.in_transaction()) {
        (1, true) => "append_to_stream_in_transaction",
        (_, true) => "append_to_streams_in_transaction",
        (1, false) => "append_to_stream",
        (_, false) => "append_to_streams",
    };
    watched(name, stored_by(session, appends, occurred)).await
}

async fn stored_by(
    session: &mut Session,
    appends: &[Ready<'_>],
    occurred: Option<&str>,
) -> Result<Vec<Vec<Stored>>, StoreError> {
    if session.in_transaction() {
        let stored = write(session, appends, occurred).await?;
        for (append, stored) in appends.iter().zip(&stored) {
            announce(session, append.stream, append.context, stored).await?;
        }
        return Ok(stored);
    }
    session.begin().await?;
    match write(session, appends, occurred).await {
        Ok(stored) => {
            session.commit().await?;
            for (append, stored) in appends.iter().zip(&stored) {
                let _ = announce(session, append.stream, append.context, stored).await;
            }
            Ok(stored)
        }
        Err(error) => {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            Err(error)
        }
    }
}

/// An append as it is sent, whoever chose the ids of its events.
struct Ready<'a> {
    stream: &'a str,
    expected: Expected,
    context: &'a Context,
    events: Vec<Rendered<'a>>,
}

struct Rendered<'a> {
    id: String,
    given: &'a NewEvent,
    payload: String,
    metadata: String,
}

fn ready<'a>(
    stream: &'a str,
    expected: Expected,
    context: &'a Context,
    events: impl Iterator<Item = (String, &'a NewEvent)>,
) -> (&'a str, Result<Ready<'a>, StoreError>) {
    let events: Result<_, _> = events.map(|(id, event)| render(id, event)).collect();
    let ready = events.map(|events| Ready {
        stream,
        expected,
        context,
        events,
    });
    (stream, ready)
}

/// The appends, unless one of them could never be made. That a stream is named twice is said first.
fn once<'a>(
    appends: impl Iterator<Item = (&'a str, Result<Ready<'a>, StoreError>)>,
) -> Result<Vec<Ready<'a>>, StoreError> {
    let (streams, appends): (Vec<_>, Vec<_>) = appends.unzip();
    if streams.iter().collect::<HashSet<_>>().len() != streams.len() {
        return Err(StoreError::Repeated);
    }
    appends.into_iter().collect()
}

fn render(id: String, given: &NewEvent) -> Result<Rendered<'_>, StoreError> {
    // Before it is written as text, which takes a call for each level.
    let has_metadata = !given.metadata.is_null();
    if !is_storable(&given.payload) || (has_metadata && !is_storable(&given.metadata)) {
        return Err(StoreError::Unstorable);
    }
    let payload = js::stringify(&given.payload);
    if payload.len() > payload_limit(given.kind) {
        return Err(StoreError::PayloadTooLarge);
    }
    let metadata = if has_metadata {
        js::stringify(&given.metadata)
    } else {
        "{}".to_owned()
    };
    Ok(Rendered {
        id,
        given,
        payload,
        metadata,
    })
}

async fn write(
    session: &mut Session,
    appends: &[Ready<'_>],
    occurred: Option<&str>,
) -> Result<Vec<Vec<Stored>>, StoreError> {
    let now = now();
    let heads = lock_heads(session, appends, &now).await?;
    if appends.iter().any(|append| !append.events.is_empty()) {
        session
            .query_weighing(SHARE_APPEND, &[(&APPEND_LOCK, Type::INT8)], Weight::NOTHING)
            .await?;
    }
    let mut stored = Vec::with_capacity(appends.len());
    for (append, head) in appends.iter().zip(heads) {
        stored.push(if append.events.is_empty() {
            Vec::new()
        } else {
            insert(session, append, head, &now, occurred.unwrap_or(&now)).await?
        });
    }
    Ok(stored)
}

/// The version of each stream, which nobody else moves before the transaction ends. The streams are
/// locked in the order of their names, so two appends to the same ones take turns instead of
/// deadlocking.
async fn lock_heads(
    session: &mut Session,
    appends: &[Ready<'_>],
    now: &str,
) -> Result<Vec<i64>, StoreError> {
    let mut order: Vec<usize> = (0..appends.len()).collect();
    order.sort_unstable_by_key(|&at| appends[at].stream);
    let mut heads = vec![0; appends.len()];
    for at in order {
        let Ready {
            stream, expected, ..
        } = appends[at];
        // A stream without events gets a row, as there is nothing to lock otherwise.
        session
            .execute(ENSURE_HEAD, &[(&stream, Type::TEXT), (&now, Type::TEXT)])
            .await?;
        let rows = session
            .query_weighing(LOCK_HEAD, &[(&stream, Type::TEXT)], Weight::NOTHING)
            .await?;
        let head = rows
            .first()
            .and_then(|row| row.try_get(0).ok())
            .ok_or(StoreError::History)?;
        if matches!(expected, Expected::Version(version) if version != head) {
            return Err(StoreError::Conflict);
        }
        heads[at] = head;
    }
    Ok(heads)
}

/// Gives a locked stream its events, after the version it has.
async fn insert(
    session: &mut Session,
    append: &Ready<'_>,
    head: i64,
    now: &str,
    occurred: &str,
) -> Result<Vec<Stored>, StoreError> {
    let Ready {
        stream,
        context,
        events,
        ..
    } = append;
    let trace = context.trace.as_ref();
    let (ids, payloads, metadata): (Vec<_>, Vec<_>, Vec<_>) = events
        .iter()
        .map(|event| (&event.id, &event.payload, &event.metadata))
        .collect();
    let kinds: Vec<_> = events.iter().map(|event| event.given.kind).collect();
    let rows = session
        .query_weighing(
            INSERT,
            &[
                (stream, Type::TEXT),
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
                (&occurred, Type::TEXT),
            ],
            Weight::NOTHING,
        )
        .await?;
    let mut stored = Vec::with_capacity(events.len());
    for ((row, event), version) in rows.iter().zip(events).zip(head + 1..) {
        if row.try_get(0).ok() != Some(version) {
            return Err(StoreError::History);
        }
        stored.push(Stored {
            id: event.id.clone(),
            version,
            position: row.try_get(1).map_err(|_| StoreError::History)?,
            kind: event.given.kind.to_owned(),
            payload: event.given.payload.clone(),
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
                (stream, Type::TEXT),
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

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::event_store::{LARGE_PAYLOAD_LIMIT, LEVELS, PAYLOAD_LIMIT};
    use serde_json::json;

    #[test]
    fn a_payload_is_measured_as_the_bytes_it_is_stored_from() {
        let event = |text: String| NewEvent {
            kind: "a.b",
            payload: json!({ "a": text }),
            metadata: Value::Null,
        };
        let room = PAYLOAD_LIMIT - r#"{"a":""}"#.len();
        let refusal = |text: String| render("evt_1".into(), &event(text)).err();
        assert_eq!(refusal("x".repeat(room)), None);
        let large = Some(StoreError::PayloadTooLarge);
        assert_eq!(refusal("x".repeat(room + 1)), large);
        assert_eq!(refusal("\u{e9}".repeat(room / 2 + 1)), large);
        let plain = event(String::new());
        assert!(render("evt_1".into(), &plain).is_ok_and(|event| event.metadata == "{}"));
    }

    #[test]
    fn an_event_that_no_reader_would_take_is_refused() {
        let refusal = |payload: Value, metadata: Value| {
            let event = NewEvent {
                kind: "a.b",
                payload,
                metadata,
            };
            render("evt_1".into(), &event).err()
        };
        let deep = |levels| (1..levels).fold(json!({}), |inner, _| json!({ "a": inner }));
        assert_eq!(refusal(deep(LEVELS), deep(LEVELS)), None);
        for (payload, metadata) in [
            (deep(LEVELS + 1), Value::Null),
            (json!({}), deep(LEVELS + 1)),
            (json!([]), Value::Null),
            (Value::Null, Value::Null),
            (json!({}), json!([])),
            (json!({}), json!("a")),
        ] {
            let refused = refusal(payload.clone(), metadata.clone());
            assert_eq!(
                refused,
                Some(StoreError::Unstorable),
                "{payload} {metadata}"
            );
        }
    }

    #[test]
    fn an_event_that_may_be_large_has_its_own_limit() {
        let refused = |bytes: usize| {
            let event = NewEvent {
                kind: "ordering.order.created",
                payload: json!({ "a": "x".repeat(bytes - r#"{"a":""}"#.len()) }),
                metadata: Value::Null,
            };
            render("evt_1".into(), &event).err()
        };
        assert_eq!(refused(LARGE_PAYLOAD_LIMIT), None);
        let large = Some(StoreError::PayloadTooLarge);
        assert_eq!(refused(LARGE_PAYLOAD_LIMIT + 1), large);
    }

    #[test]
    fn a_stream_is_named_once_whether_or_not_it_is_given_events() {
        let context = Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
            trace: None,
        };
        let event = NewEvent {
            kind: "a.b",
            payload: json!({}),
            metadata: Value::Null,
        };
        let large = NewEvent {
            payload: json!({ "a": "x".repeat(PAYLOAD_LIMIT) }),
            ..event.clone()
        };
        let counts = |appends: &[(&'static str, &[&NewEvent])]| {
            let appends = appends.iter().map(|(stream, events)| {
                let events = events.iter().map(|event| ("evt_1".to_owned(), *event));
                ready(stream, Expected::Any, &context, events)
            });
            once(appends).map(|appends| {
                let counts = appends.iter().map(|append| append.events.len());
                counts.collect::<Vec<_>>()
            })
        };
        assert_eq!(counts(&[("a-1", &[&event]), ("a-2", &[])]), Ok(vec![1, 0]));
        assert_eq!(
            counts(&[("a-1", &[&event]), ("a-2", &[&event]), ("a-1", &[])]),
            Err(StoreError::Repeated)
        );
        // Said before what else is wrong with one of them.
        assert_eq!(
            counts(&[("a-1", &[&large]), ("a-1", &[&event])]),
            Err(StoreError::Repeated)
        );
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
