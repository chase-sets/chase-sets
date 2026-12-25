//! What the command of a reaction, or of a projection that signals, does through
//! the incumbent's aggregate repository: read one complete stream of the target
//! context, then append the events it decided at the version it read. Both run
//! on the group's own target transaction, as the incumbent's projection-aware
//! pool runs them in a savepoint of it, so the events, the ledger row and the
//! checkpoint commit or roll back together.
//!
//! An append to a listing, to an item's stock, or that moves a Catalog Item in or
//! out of a category, first closes its owner keys, as Marketplace's, Inventory's
//! and Catalog's event stores do (see `predicate`).
//!
//! Not here: the owner predicate of the Pricing event store, configuration grants
//! and request terminals. A command that uses one needs it added before a reaction
//! dispatches that command.
use super::{
    Error, Handler,
    handler::{STREAM_PAGE, next_version},
    source::{Audit, STREAM, fact},
};
use crate::{Fact, Stamped, js, time};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_postgres::types::ToSql;

/// `EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY`. Appenders share it; a
/// catch-up read takes it exclusively before it captures the horizon.
const APPEND_LOCK: i64 = -8_041_932_795_057_830_931;
/// `EVENT_STORE_MAX_PAYLOAD_BYTES`.
const PAYLOAD_LIMIT: usize = 64 * 1024;
/// `EVENT_STORE_WAKE_NOTIFICATION_MAX_PAYLOAD_BYTES`.
const WAKE_LIMIT: usize = 4 * 1024;

const ENSURE_HEAD: &str = "INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ($1, 0, $2::text::timestamptz) ON CONFLICT (stream_id) DO NOTHING";
const LOCK_HEAD: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
const SHARE_APPEND: &str = "SELECT pg_advisory_xact_lock_shared($1::bigint)";
/// 122 random bits per id from the server's strong source; an id uses 80.
const RANDOM: &str = "SELECT gen_random_uuid()::text FROM generate_series(1, $1::int4)";
const INSERT: &str = "INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category, event_type, payload, metadata, occurred_at, recorded_at, performed_by_user_id, for_account_id, trace_id, span_id, parent_span_id, trace_state) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, $17::text::jsonb, COALESCE($16::text, $9::text)::timestamptz, $9::text::timestamptz, $10, $11, $12, $13, $14, $15) RETURNING global_position";
const MOVE_HEAD: &str = "UPDATE event_store_streams SET current_version = $2, updated_at = $3::text::timestamptz WHERE stream_id = $1";
const STAMPED: &str = "SELECT event_type, for_account_id, metadata FROM event_store_events WHERE stream_id = $1 AND starts_with(event_id, $2) ORDER BY stream_version";
/// Whether the event store's own read of a stream would fail.
const UNREADABLE: &str = "SELECT EXISTS (SELECT FROM event_store_events WHERE stream_id = $1 AND (jsonb_typeof(payload) <> 'object' OR jsonb_typeof(metadata) NOT IN ('object', 'null')))";
const NOTIFY: &str = "SELECT pg_notify('platform_event_store_commits', $1)";

static COMMIT_WAKES: OnceLock<Vec<String>> = OnceLock::new();

/// Set once by the host before its first pass: the contexts whose appends
/// notify the wake relay, which the incumbent decides from its registry and
/// environment. Unset, an append notifies nobody and consumers find it on
/// their next poll. Returns false if it was already set.
pub fn commit_wakes(contexts: Vec<String>) -> bool {
    COMMIT_WAKES.set(contexts).is_ok()
}

/// One event a command decided. Its payload is stored as `JSON.stringify`
/// renders it, so a number read from a stored fact is written as the
/// incumbent writes it.
#[derive(Debug, Clone, PartialEq)]
pub struct Decided {
    pub kind: &'static str,
    pub payload: Value,
}

/// What a command stamps on the events of one attempt, so a repeated attempt
/// finds them: each is stored as `<prefix>:<index>` with this metadata.
#[derive(Debug, Clone, PartialEq)]
pub struct Attempt {
    pub prefix: String,
    pub metadata: Value,
}

/// One stream's part of `Handler::append_all`: the events decided from the
/// version the command loaded.
#[derive(Debug, Clone, Copy)]
pub struct Append<'a> {
    pub stream: &'a str,
    pub loaded: i64,
    pub events: &'a [Decided],
}

/// What a command chose for the events of one stream before it decided them: the
/// incumbent's `eventId` and `occurredAt` of events to store. No time is the
/// time they are recorded.
#[derive(Debug, Clone, Copy)]
pub struct Named<'a> {
    /// One for each event, in their order (see `Handler::mint`).
    pub ids: &'a [String],
    pub occurred: Option<&'a str>,
}

/// How `store` records the events of one append.
#[derive(Clone, Copy, Default)]
struct Stamp<'a> {
    /// The events' ids, one for each, when their command made them.
    ids: Option<&'a [String]>,
    occurred: Option<&'a str>,
    /// The attempt that has the events from this index on.
    attempt: Option<(&'a Attempt, usize)>,
    /// The metadata of the events that are no attempt's.
    metadata: Option<&'a Value>,
}

impl<'a> Stamp<'a> {
    /// The attempt the event at `index` is one of, and its index there.
    fn attempted(&self, index: usize) -> Option<(&'a Attempt, usize)> {
        let (attempt, first) = self.attempt?;
        Some((attempt, index.checked_sub(first)?))
    }

    /// The id of the event at `index`, unless the store makes it.
    fn id(&self, index: usize) -> Option<String> {
        match self.attempted(index) {
            Some((attempt, index)) => Some(format!("{}:{index}", attempt.prefix)),
            None => self.ids?.get(index).cloned(),
        }
    }

    fn metadata(&self, index: usize) -> Option<&'a Value> {
        let attempted = self.attempted(index);
        attempted.map_or(self.metadata, |(attempt, _)| Some(&attempt.metadata))
    }
}

/// The `EventStoreContext` a handler gives its command: the applied fact's
/// tenant, audit and trace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Context {
    pub audit: Audit,
    pub trace_id: Option<String>,
    pub span_id: Option<String>,
    pub parent_span_id: Option<String>,
    pub trace_state: Option<String>,
}

impl Handler<'_> {
    /// The aggregate repository's load: every event of a target stream from
    /// version 1, on the open transaction. A stream with none is empty. A gap
    /// in its versions, or a row the incumbent's mapping refuses, is the
    /// permanent failure the incumbent throws.
    pub async fn target_stream(&self, stream: &str) -> Result<Vec<Fact>, Error> {
        let statement = self.prepare(STREAM).await?;
        let mut history = Vec::new();
        loop {
            let from = next_version(&history)?;
            let rows = self
                .query(&statement, &[&stream, &from, &STREAM_PAGE])
                .await?;
            let full = rows.len() as i64 == STREAM_PAGE;
            for row in &rows {
                history.push(fact(row).ok_or(Error::Handler)?);
            }
            if !full {
                next_version(&history)?;
                return Ok(history);
            }
        }
    }

    /// `target_stream` for a handler that calls a read that fails transient, so
    /// its group retries the fact, and lets only a gap in the versions
    /// quarantine.
    pub async fn stored_stream(&self, stream: &str) -> Result<Vec<Fact>, Error> {
        let history = self.target_stream(stream).await;
        if !matches!(history, Err(Error::Handler)) {
            return history;
        }
        let unreadable = async {
            let rows = self.rows(UNREADABLE, &[&stream]).await?;
            let row = rows.first().ok_or(Error::State)?;
            row.try_get::<_, bool>(0).map_err(|_| Error::State)
        };
        match unreadable.await {
            Ok(false) => history,
            // Also when the database refused the read, and so this one.
            _ => Err(Error::Source),
        }
    }

    /// The events of a target stream that an attempt stamped: those whose ids
    /// are its prefix and an index. `history` is the whole stream as
    /// `target_stream` read it, so a stream with none is not read again.
    pub async fn stamped(
        &self,
        stream: &str,
        history: &[Fact],
        prefix: &str,
    ) -> Result<Vec<Stamped>, Error> {
        let prefix = format!("{prefix}:");
        if !history.iter().any(|event| event.id.starts_with(&prefix)) {
            return Ok(Vec::new());
        }
        self.rows(STAMPED, &[&stream, &prefix])
            .await?
            .iter()
            .map(|row| {
                Ok(Stamped {
                    kind: row.try_get(0).map_err(|_| Error::State)?,
                    account: row.try_get(1).map_err(|_| Error::State)?,
                    metadata: row.try_get(2).map_err(|_| Error::State)?,
                })
            })
            .collect()
    }

    /// `createId(prefix)`, for an id a command makes for what it decides.
    pub async fn mint(&self, prefix: &str) -> Result<String, Error> {
        let rows = self.rows(RANDOM, &[&1_i32]).await?;
        let [row] = rows.as_slice() else {
            return Err(Error::State);
        };
        let random = row.try_get(0).map_err(|_| Error::State)?;
        id(prefix, clock()?, random).ok_or(Error::State)
    }

    /// The incumbent's `appendToStream` with the version the command loaded
    /// (0 for a stream with no events). Deciding nothing appends nothing.
    ///
    /// A stream that moved since it was loaded is transient here, so the group
    /// reads it again and decides again. The incumbent quarantines the source
    /// stream on that race instead.
    ///
    /// A listing or stock an open repricing request reserved is
    /// `Error::Unsettled`: the group rolls back, settles the reservation and
    /// applies the fact again.
    ///
    /// Only a reaction, whose ledger row records the positions, or a projection
    /// that signals may append.
    pub async fn append(
        &mut self,
        context: &Context,
        stream: &str,
        loaded: i64,
        events: &[Decided],
    ) -> Result<(), Error> {
        let write = Append {
            stream,
            loaded,
            events,
        };
        self.store(context, &[(write, Stamp::default())]).await
    }

    /// The incumbent's `appendToStreams`: `append` to several streams, whose
    /// owner keys close together before the first is written. The streams are
    /// written, and wake the relay, in the order given. Each appears once and
    /// appends something, which the incumbent does not ask.
    pub async fn append_all(
        &mut self,
        context: &Context,
        writes: &[Append<'_>],
    ) -> Result<(), Error> {
        let plain = writes.iter().map(|write| (*write, Stamp::default()));
        self.store_all(context, &plain.collect::<Vec<_>>()).await
    }

    /// `append_all` for a command that made the ids of some of its events before
    /// it decided them, as one whose events refer to each other does.
    pub async fn append_named(
        &mut self,
        context: &Context,
        writes: &[(Append<'_>, Option<Named<'_>>)],
    ) -> Result<(), Error> {
        let mut stamped = Vec::with_capacity(writes.len());
        for (write, named) in writes {
            if named.is_some_and(|named| named.ids.len() != write.events.len()) {
                return Err(Error::State);
            }
            let stamp = Stamp {
                ids: named.map(|named| named.ids),
                occurred: named.and_then(|named| named.occurred),
                ..Stamp::default()
            };
            stamped.push((*write, stamp));
        }
        self.store_all(context, &stamped).await
    }

    /// `append_all` where the events of one stream, from the given one on, are an
    /// attempt's (see `append_attempt`). What goes before them there, and what the
    /// other streams are given, carries none of it.
    pub async fn append_all_attempt(
        &mut self,
        context: &Context,
        attempt: &Attempt,
        (stream, first): (&str, usize),
        writes: &[Append<'_>],
    ) -> Result<(), Error> {
        let holds = |write: &Append<'_>| write.stream == stream && first < write.events.len();
        if !writes.iter().any(holds) {
            return Err(Error::State);
        }
        let mut stamped = Vec::with_capacity(writes.len());
        for write in writes {
            let stamp = Stamp {
                attempt: holds(write).then_some((attempt, first)),
                ..Stamp::default()
            };
            stamped.push((*write, stamp));
        }
        self.store_all(context, &stamped).await
    }

    /// `store` for streams that each appear once and are given something.
    async fn store_all(
        &mut self,
        context: &Context,
        writes: &[(Append<'_>, Stamp<'_>)],
    ) -> Result<(), Error> {
        let streams: HashSet<_> = writes.iter().map(|(write, _)| write.stream).collect();
        let idle = |(write, _): &(Append<'_>, Stamp<'_>)| write.events.is_empty();
        if streams.len() != writes.len() || writes.iter().any(idle) {
            return Err(Error::State);
        }
        self.store(context, writes).await
    }

    /// `append` for events whose record names when they happened: the
    /// incumbent's `occurredAt`, bound as the text it is. None is the time they
    /// are recorded. A text PostgreSQL does not read as a time is transient, as
    /// the incumbent's store makes every append it cannot store.
    pub async fn append_at(
        &mut self,
        context: &Context,
        stream: &str,
        loaded: i64,
        occurred: Option<&str>,
        events: &[Decided],
    ) -> Result<(), Error> {
        let stamp = Stamp {
            occurred,
            ..Stamp::default()
        };
        let write = Append {
            stream,
            loaded,
            events,
        };
        self.store(context, &[(write, stamp)]).await
    }

    /// `append` for events that keep the metadata their command gives them.
    pub async fn append_with(
        &mut self,
        context: &Context,
        stream: &str,
        loaded: i64,
        metadata: &Value,
        events: &[Decided],
    ) -> Result<(), Error> {
        let stamp = Stamp {
            metadata: Some(metadata),
            ..Stamp::default()
        };
        let write = Append {
            stream,
            loaded,
            events,
        };
        self.store(context, &[(write, stamp)]).await
    }

    /// `append` for the events of an attempt, which carry its ids and metadata.
    /// The caller has read that the stream holds none of them.
    pub async fn append_attempt(
        &mut self,
        context: &Context,
        stream: &str,
        loaded: i64,
        attempt: &Attempt,
        events: &[Decided],
    ) -> Result<(), Error> {
        let stamp = Stamp {
            attempt: Some((attempt, 0)),
            ..Stamp::default()
        };
        let write = Append {
            stream,
            loaded,
            events,
        };
        self.store(context, &[(write, stamp)]).await
    }

    async fn store(
        &mut self,
        context: &Context,
        appends: &[(Append<'_>, Stamp<'_>)],
    ) -> Result<(), Error> {
        let writes: Vec<_> = appends.iter().map(|(write, _)| *write).collect();
        if !self.may_append() || writes.iter().any(|write| write.loaded < 0) {
            return Err(Error::State);
        }
        let mut rendered = Vec::with_capacity(writes.len());
        for (write, stamp) in appends.iter().filter(|(write, _)| !write.events.is_empty()) {
            let payloads = write.events.iter().map(|e| js::stringify(&e.payload));
            let payloads: Vec<String> = payloads.collect();
            if payloads.iter().any(|payload| payload.len() > PAYLOAD_LIMIT) {
                return Err(Error::Handler);
            }
            rendered.push((write, *stamp, payloads));
        }
        if rendered.is_empty() {
            return Ok(());
        }
        let keys = self.owner_keys(&writes).await?;
        self.enrol(&keys).await?;
        for (write, stamp, payloads) in &rendered {
            self.write_stream(context, *stamp, write, payloads).await?;
        }
        Ok(())
    }

    /// One stream's events, at the version its command loaded.
    async fn write_stream(
        &mut self,
        context: &Context,
        stamp: Stamp<'_>,
        &Append {
            stream,
            loaded,
            events,
        }: &Append<'_>,
        payloads: &[String],
    ) -> Result<(), Error> {
        let ms = clock()?;
        let now = time::iso(ms).ok_or(Error::State)?;
        self.run(ENSURE_HEAD, &[&stream, &now]).await?;
        let heads = self.rows(LOCK_HEAD, &[&stream]).await?;
        let [head] = heads.as_slice() else {
            return Err(Error::Handler);
        };
        if head.try_get::<_, i64>(0).map_err(|_| Error::State)? != loaded {
            return Err(Error::Database);
        }
        let count = i32::try_from(events.len()).map_err(|_| Error::State)?;
        let randoms = self.rows(RANDOM, &[&count]).await?;
        if randoms.len() != events.len() {
            return Err(Error::State);
        }
        let ids = randoms
            .iter()
            .enumerate()
            .map(|(index, row)| match stamp.id(index) {
                Some(named) => Some(named),
                None => id("evt", ms, row.try_get(0).ok()?),
            })
            .collect::<Option<Vec<_>>>()
            .ok_or(Error::State)?;

        self.rows(SHARE_APPEND, &[&APPEND_LOCK]).await?;
        let insert = self.prepare(INSERT).await?;
        let audit = &context.audit;
        let mut positions = Vec::with_capacity(events.len());
        let mut version = loaded;
        for (index, ((event, payload), id)) in events.iter().zip(payloads).zip(&ids).enumerate() {
            version = version.checked_add(1).ok_or(Error::State)?;
            let metadata = stamp.metadata(index);
            let metadata = metadata.map_or_else(|| "{}".into(), js::stringify);
            let rows = self
                .query(
                    &insert,
                    &[
                        id,
                        &stream,
                        &version,
                        &audit.tenant_id,
                        &context_name(stream),
                        &category(stream),
                        &event.kind,
                        payload,
                        &now,
                        &audit.performed_by_user_id,
                        &audit.for_account_id,
                        &context.trace_id,
                        &context.span_id,
                        &context.parent_span_id,
                        &context.trace_state,
                        &stamp.occurred,
                        &metadata,
                    ],
                )
                .await
                .map_err(|error| match error {
                    Error::Handler if stamp.occurred.is_some() => Error::Database,
                    error => error,
                })?;
            let [row] = rows.as_slice() else {
                return Err(Error::State);
            };
            positions.push(row.try_get::<_, i64>(0).map_err(|_| Error::State)?);
        }
        if self.run(MOVE_HEAD, &[&stream, &version, &now]).await? != 1 {
            return Err(Error::State);
        }
        let waking = COMMIT_WAKES
            .get()
            .is_some_and(|contexts| contexts.iter().any(|c| c == self.target));
        if waking {
            let correlation = context.trace_id.as_deref().unwrap_or(&ids[0]);
            if let Some(wake) = wake(self.target, stream, correlation, &now, events, &positions) {
                // Delivered only if this transaction commits.
                self.rows(NOTIFY, &[&wake]).await?;
            }
        }
        self.record_appended(positions);
        Ok(())
    }

    /// `execute` of a statement prepared for this one use.
    pub async fn run(
        &self,
        sql: &'static str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<u64, Error> {
        let statement = self.prepare(sql).await?;
        self.execute(&statement, params).await
    }

    /// `query` of a statement prepared for this one use.
    pub async fn rows(
        &self,
        sql: &'static str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<tokio_postgres::Row>, Error> {
        let statement = self.prepare(sql).await?;
        self.query(&statement, params).await
    }
}

/// `new Date().toISOString()`, for a time a command stamps on what it decides.
pub fn now() -> Result<String, Error> {
    time::iso(clock()?).ok_or(Error::State)
}

fn clock() -> Result<i64, Error> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .ok_or(Error::State)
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

/// `createId(prefix)`: a ULID of the millisecond and 80 random bits. Those are a version 4 UUID's first 48 and last 32, all of them random.
fn id(prefix: &str, ms: i64, uuid: &str) -> Option<String> {
    const DIGITS: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let hex: String = uuid.chars().filter(|c| *c != '-').collect();
    if hex.len() != 32 || !hex.is_ascii() {
        return None;
    }
    let random = u128::from_str_radix(&format!("{}{}", &hex[..12], &hex[24..]), 16).ok()?;
    let ms = u64::try_from(ms).ok().filter(|ms| *ms < 1 << 48)?;
    let value = (u128::from(ms) << 80) | random;
    let text = (0..26)
        .rev()
        .map(|place| char::from(DIGITS[((value >> (place * 5)) & 31) as usize]))
        .collect::<String>();
    Some(format!("{prefix}_{text}"))
}

/// The commit notification the relay reads, or None where the incumbent drops
/// one that is too long. It carries positions and types, never a payload.
/// `source` is the context that owns the stream. Its name need not start the
/// stream's: Platform Operations owns the `support.` streams, and its commands
/// name it to the incumbent's store for the same reason.
fn wake(
    source: &str,
    stream: &str,
    correlation: &str,
    now: &str,
    events: &[Decided],
    positions: &[i64],
) -> Option<String> {
    let mut kinds: Vec<&str> = Vec::new();
    for event in events {
        if !kinds.contains(&event.kind) {
            kinds.push(event.kind);
        }
    }
    let text = js::stringify(&json!({
        "schemaVersion": 1,
        "payloadVersion": 1,
        "kind": "event-store.commit",
        "source": "event-core-postgres",
        "emittedAt": now,
        "correlationId": correlation,
        "payload": {
            "sourceContextName": source,
            "streamCategory": category(stream),
            "firstGlobalPosition": positions.first()?.to_string(),
            "lastGlobalPosition": positions.last()?.to_string(),
            "eventCount": events.len(),
            "eventTypes": kinds,
        },
    }));
    (text.len() <= WAKE_LIMIT).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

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

    /// The first ten characters are `ulid`'s own encoding of the time.
    #[test]
    fn an_id_is_a_ulid_of_the_time_and_the_random_bits() {
        let id = |ms, uuid: &str| super::id("evt", ms, uuid);
        assert_eq!(
            id(1_469_918_176_385, "00000000-0000-4000-8000-000000000000").as_deref(),
            Some("evt_01ARYZ6S410000000000000000")
        );
        assert_eq!(
            id(1_469_918_176_385, "ffffffff-ffff-4fff-bfff-ffffffffffff").as_deref(),
            Some("evt_01ARYZ6S41ZZZZZZZZZZZZZZZZ")
        );
        assert_eq!(
            super::id("lea", 0, "00000000-0000-4000-8000-000000000001").as_deref(),
            Some("lea_00000000000000000000000001")
        );
        // The version and variant digits, and the bits between the two kept
        // runs, are left out.
        assert_eq!(
            id(0, "00000000-0001-4abc-8def-012300000002"),
            id(0, "00000000-0001-4000-b000-000000000002"),
        );
        assert_ne!(
            id(0, "00000000-0001-4000-8000-000000000002"),
            id(0, "00000000-0000-4000-8000-000000000002"),
        );
        for (ms, uuid) in [
            (-1, "00000000-0000-4000-8000-000000000000"),
            (1 << 48, "00000000-0000-4000-8000-000000000000"),
            (0, "00000000"),
            (0, "zzzzzzzz-0000-4000-8000-000000000000"),
        ] {
            assert_eq!(id(ms, uuid), None);
        }
    }

    #[test]
    fn an_attempt_has_the_events_from_its_first_on_and_the_others_keep_their_own() {
        let attempt = Attempt {
            prefix: "cmd_1".into(),
            metadata: json!({"attempt": 1}),
        };
        let (own, ids) = (json!({"own": true}), ["evt_a", "evt_b", "evt_c"]);
        let ids = ids.map(str::to_owned);
        let stamp = Stamp {
            ids: Some(&ids),
            attempt: Some((&attempt, 1)),
            metadata: Some(&own),
            occurred: None,
        };
        let named = |stamp: Stamp<'_>| [0, 1, 2].map(|index| stamp.id(index));
        let carried = |stamp: Stamp<'_>| [0, 1, 2].map(|index| stamp.metadata(index).cloned());
        let text = |ids: [&str; 3]| ids.map(|id| Some(id.to_owned()));
        assert_eq!(named(stamp), text(["evt_a", "cmd_1:0", "cmd_1:1"]));
        let theirs = Some(attempt.metadata.clone());
        assert_eq!(carried(stamp), [Some(own), theirs.clone(), theirs]);

        // All of a stream's events are the attempt's, or none is and each has
        // the id its command made or gets one.
        let whole = Stamp {
            attempt: Some((&attempt, 0)),
            ..Stamp::default()
        };
        assert_eq!(named(whole), text(["cmd_1:0", "cmd_1:1", "cmd_1:2"]));
        let named_only = Stamp {
            ids: Some(&ids),
            ..Stamp::default()
        };
        assert_eq!(named(named_only), text(["evt_a", "evt_b", "evt_c"]));
        assert_eq!(named(Stamp::default()), [None, None, None]);
        assert_eq!(carried(Stamp::default()), [None, None, None]);
    }

    #[test]
    fn a_wake_names_the_positions_and_each_type_once_and_drops_an_oversized_one() {
        let event = |kind| Decided {
            kind,
            payload: json!({"buyerEmail": "kept out"}),
        };
        let events = [event("a.b"), event("a.c"), event("a.b")];
        let text = wake(
            "owner",
            "a.thing-1",
            "trace",
            "2026-01-01T00:00:00.000Z",
            &events,
            &[7, 8, 9],
        );
        let wake_text = text.unwrap();
        assert!(!wake_text.contains("kept out"));
        assert_eq!(
            serde_json::from_str::<Value>(&wake_text).unwrap(),
            json!({
                "schemaVersion": 1, "payloadVersion": 1, "kind": "event-store.commit",
                "source": "event-core-postgres", "emittedAt": "2026-01-01T00:00:00.000Z",
                "correlationId": "trace",
                "payload": {
                    "sourceContextName": "owner", "streamCategory": "a.thing",
                    "firstGlobalPosition": "7", "lastGlobalPosition": "9",
                    "eventCount": 3, "eventTypes": ["a.b", "a.c"],
                },
            })
        );
        let long = "t".repeat(WAKE_LIMIT);
        assert_eq!(
            wake("a", "a.thing-1", &long, "now", &events, &[7, 8, 9]),
            None
        );
    }
}
