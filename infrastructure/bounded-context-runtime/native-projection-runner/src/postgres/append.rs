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
    handler::{Asked, Read, STREAM_PAGE, next_version},
    source::{Audit, READ_STREAM, STREAM, fact},
    statements::Question,
};
use crate::{
    Fact, Stamped,
    event_store::{self, APPEND_LOCK, SHARE_APPEND, category, context_name, payload_limit},
    js,
    signals::Operation,
    time,
};
use serde_json::Value;
use std::collections::HashSet;
use std::ops::Range;
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio_postgres::types::ToSql;

/// 122 random bits per id from the server's strong source; an id uses 80.
const RANDOM: &str = "SELECT gen_random_uuid()::text FROM generate_series(1, $1::int4)";
/// Locks the heads of these streams one by one in the order given, and gives a stream without
/// one its row. The incumbent does that with a statement or two for each stream; to do first
/// the one and then the other for all of them would lock them in another order than it does.
/// A row that is there is locked and left as it is. The waits for all of them are one
/// statement's, so they share its time limit; a batch that reaches it is tried again.
const HOLD_HEADS: &str = "INSERT INTO event_store_streams AS head (stream_id, current_version, updated_at)
    SELECT given.stream, 0, $2::text::timestamptz FROM unnest($1::text[]) WITH ORDINALITY AS given (stream, place) ORDER BY given.place
    ON CONFLICT (stream_id) DO UPDATE SET current_version = head.current_version WHERE false";
/// The versions of the heads held. A statement of its own, so that it sees what was committed
/// while the locks were waited for.
const READ_HEADS: &str = "SELECT head.current_version
    FROM unnest($1::text[]) WITH ORDINALITY AS given (stream, place)
    JOIN event_store_streams AS head ON head.stream_id = given.stream
    ORDER BY given.place";
/// Positions are assigned in the order given: a default is computed above the sort.
const INSERT: &str = "INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category, event_type, payload, metadata, occurred_at, recorded_at, performed_by_user_id, for_account_id, trace_id, span_id, parent_span_id, trace_state)
    SELECT new.event_id, new.stream_id, new.stream_version, $1::text, new.context, new.category, new.event_type, new.payload::jsonb, new.metadata::jsonb, COALESCE(new.occurred, $2::text)::timestamptz, $2::text::timestamptz, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text
    FROM unnest($9::text[], $10::text[], $11::bigint[], $12::text[], $13::text[], $14::text[], $15::text[], $16::text[], $17::text[])
        WITH ORDINALITY AS new (event_id, stream_id, stream_version, context, category, event_type, payload, metadata, occurred, place)
    ORDER BY new.place
    RETURNING global_position";
const MOVE_HEADS: &str = "UPDATE event_store_streams AS head SET current_version = given.version, updated_at = $3::text::timestamptz
    FROM unnest($1::text[], $2::bigint[]) AS given (stream, version) WHERE head.stream_id = given.stream
    RETURNING head.stream_id";
/// Sends each `wake`, in the order given.
const NOTIFY_ALL: &str = "SELECT pg_notify('platform_event_store_commits', given.wake)
    FROM unnest($1::text[]) WITH ORDINALITY AS given (wake, place) ORDER BY given.place";
/// What one `INSERT` is given at most, except that a larger event has one of its own.
const PART_EVENTS: usize = 500;
const PART_BYTES: usize = 1024 * 1024;
const STAMPED: &str = "SELECT event_type, for_account_id, metadata FROM event_store_events WHERE stream_id = $1 AND starts_with(event_id, $2) ORDER BY stream_version";
/// Whether the event store's own read of a stream would fail.
const UNREADABLE: &str = "SELECT EXISTS (SELECT FROM event_store_events WHERE stream_id = $1 AND (jsonb_typeof(payload) <> 'object' OR jsonb_typeof(metadata) NOT IN ('object', 'null')))";

static COMMIT_WAKES: OnceLock<Vec<String>> = OnceLock::new();

/// Set once by the host before its first pass: the contexts whose appends
/// notify the wake relay, which the incumbent decides from its registry and
/// environment. Unset, an append notifies nobody and consumers find it on
/// their next poll. Returns false if it was already set.
pub fn commit_wakes(contexts: Vec<String>) -> bool {
    COMMIT_WAKES.set(contexts).is_ok()
}

/// Whether the appends of `context` notify the relay, for a store of its own beside a pass.
pub fn wakes(context: &str) -> bool {
    let contexts = COMMIT_WAKES.get();
    contexts.is_some_and(|contexts| contexts.iter().any(|own| own == context))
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
            let read = Operation::begin(READ_STREAM);
            let rows = self
                .query(&statement, &[&stream, &from, &STREAM_PAGE])
                .await?;
            let full = rows.len() as i64 == STREAM_PAGE;
            for row in &rows {
                history.push(fact(row).ok_or(Error::Handler)?);
            }
            read.done();
            if !full {
                next_version(&history)?;
                return Ok(history);
            }
        }
    }

    /// `target_stream`, and after it the rows that `reads` answer, as `all` asks them: in the
    /// same round trip, unless the stream is longer than a page, and one before it where a text
    /// has to be prepared.
    pub async fn target_stream_then(
        &self,
        stream: &str,
        reads: &[Read<'_>],
    ) -> Result<(Vec<Fact>, Vec<Vec<tokio_postgres::Row>>), Error> {
        let first: [&(dyn ToSql + Sync); 3] = [&stream, &1_i64, &STREAM_PAGE];
        let read = Operation::begin(READ_STREAM);
        let mut answers = self.read_all((STREAM, &first), reads).await?;
        let page = answers.remove(0);
        if page.len() as i64 == STREAM_PAGE {
            read.done();
            let history = self.target_stream(stream).await?;
            let mut answers = Vec::with_capacity(reads.len());
            for (sql, params) in reads {
                answers.push(self.query(&self.prepare(sql).await?, params).await?);
            }
            return Ok((history, answers));
        }
        let history = page.iter().map(|row| fact(row).ok_or(Error::Handler));
        let history = history.collect::<Result<Vec<_>, _>>()?;
        read.done();
        next_version(&history)?;
        Ok((history, answers))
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

    /// `append_all` where each stream's events keep the metadata their command
    /// gives them.
    pub async fn append_all_with(
        &mut self,
        context: &Context,
        writes: &[(Append<'_>, &Value)],
    ) -> Result<(), Error> {
        let stamped = writes.iter().map(|&(write, metadata)| {
            let stamp = Stamp {
                metadata: Some(metadata),
                ..Stamp::default()
            };
            (write, stamp)
        });
        self.store_all(context, &stamped.collect::<Vec<_>>()).await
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
            let mut sized = write.events.iter().zip(&payloads);
            if sized.any(|(event, payload)| payload.len() > payload_limit(event.kind)) {
                return Err(Error::Handler);
            }
            rendered.push((write, *stamp, payloads));
        }
        if rendered.is_empty() {
            return Ok(());
        }
        let append = Operation::begin(match appends {
            [_] => "append_to_stream_in_transaction",
            _ => "append_to_streams_in_transaction",
        });
        // What is written here is the append's.
        let only_reads = std::mem::take(&mut self.only_reads);
        let keys = self.owner_keys(&writes).await?;
        self.enrol(&keys).await?;
        self.insert_batch(context, &rendered).await?;
        append.done();
        self.only_reads = only_reads;
        Ok(())
    }

    /// The events of all these streams, each at the version its command loaded. Every other
    /// append of the context may wait for the end of a transaction that has `APPEND_LOCK`, so
    /// whatever can be done before it is taken is.
    async fn insert_batch(
        &mut self,
        context: &Context,
        writes: &[Rendered<'_>],
    ) -> Result<(), Error> {
        let ms = clock()?;
        let now = time::iso(ms).ok_or(Error::State)?;
        let streams: Vec<_> = writes.iter().map(|(write, ..)| write.stream).collect();
        let count: usize = writes.iter().map(|(write, ..)| write.events.len()).sum();
        let count = i32::try_from(count).map_err(|_| Error::State)?;
        let waking = self.wakes.unwrap_or_else(|| wakes(self.target));
        let texts = [
            HOLD_HEADS,
            READ_HEADS,
            RANDOM,
            SHARE_APPEND,
            INSERT,
            MOVE_HEADS,
            NOTIFY_ALL,
        ];
        let used = if waking { 7 } else { 6 };
        let questions = self.questions(&texts[..used]).await?;
        let [hold, read, random, share, insert, move_heads, notify @ ..] = questions.as_slice()
        else {
            return Err(Error::State);
        };
        let sent: [Asked<'_>; 3] = [
            (hold, &[&streams, &now]),
            (read, &[&streams]),
            (random, &[&count]),
        ];
        let answers = self.ask_all(&sent).await?;
        let [_, heads, randoms] = answers.as_slice() else {
            return Err(Error::State);
        };
        if heads.len() != writes.len() {
            return Err(Error::Handler);
        }
        for (head, (write, ..)) in heads.iter().zip(writes) {
            if head.try_get::<_, i64>(0).map_err(|_| Error::State)? != write.loaded {
                return Err(Error::Database);
            }
        }
        let rows = rows(writes, ms, randoms).ok_or(Error::State)?;
        let versions = writes.iter().map(|(write, ..)| {
            let events = i64::try_from(write.events.len()).ok()?;
            write.loaded.checked_add(events)
        });
        let versions = versions.collect::<Option<Vec<_>>>().ok_or(Error::State)?;
        let mut positions = Vec::with_capacity(rows.len());
        let mut share = Some(share);
        for part in parts(rows.iter().map(|row| (row.size(), row.occurred.is_some()))) {
            let first = share.take();
            self.insert(context, first, insert, &now, &rows[part], &mut positions)
                .await?;
        }
        let mut wakes = Vec::new();
        if waking {
            let mut first = 0;
            for (write, ..) in writes {
                let end = first + write.events.len();
                let correlation = context.trace_id.as_deref().unwrap_or(&rows[first].id);
                let positions = &positions[first..end];
                let wake = wake(
                    self.target,
                    write.stream,
                    correlation,
                    &now,
                    write.events,
                    positions,
                );
                wakes.extend(wake);
                first = end;
            }
        }
        let moves: [&(dyn ToSql + Sync); 3] = [&streams, &versions, &now];
        let told: [&(dyn ToSql + Sync); 1] = [&wakes];
        let mut sent: Vec<Asked<'_>> = vec![(move_heads, &moves)];
        // Delivered only if this transaction commits.
        sent.extend(
            notify
                .iter()
                .filter(|_| !wakes.is_empty())
                .map(|notify| (notify, &told[..])),
        );
        let answers = self.ask_all(&sent).await?;
        if answers
            .first()
            .is_none_or(|moved| moved.len() != writes.len())
        {
            return Err(Error::State);
        }
        let events = rows.into_iter().map(|row| row.id);
        self.note(events.zip(positions.iter().copied()));
        self.record_appended(positions);
        Ok(())
    }

    /// Stores these events and adds the position each was given. `share` takes the append lock
    /// first, which a position is assigned under.
    async fn insert(
        &self,
        context: &Context,
        share: Option<&Question>,
        insert: &Question,
        now: &str,
        rows: &[Row<'_>],
        positions: &mut Vec<i64>,
    ) -> Result<(), Error> {
        let ids: Vec<_> = rows.iter().map(|row| row.id.as_str()).collect();
        let streams: Vec<_> = rows.iter().map(|row| row.stream).collect();
        let versions: Vec<_> = rows.iter().map(|row| row.version).collect();
        let contexts: Vec<_> = streams.iter().map(|stream| context_name(stream)).collect();
        let categories: Vec<_> = streams.iter().map(|stream| category(stream)).collect();
        let kinds: Vec<_> = rows.iter().map(|row| row.kind).collect();
        let payloads: Vec<_> = rows.iter().map(|row| row.payload).collect();
        let metadata: Vec<_> = rows.iter().map(|row| row.metadata.as_str()).collect();
        let occurred: Vec<_> = rows.iter().map(|row| row.occurred).collect();
        let audit = &context.audit;
        let values: [&(dyn ToSql + Sync); 17] = [
            &audit.tenant_id,
            &now,
            &audit.performed_by_user_id,
            &audit.for_account_id,
            &context.trace_id,
            &context.span_id,
            &context.parent_span_id,
            &context.trace_state,
            &ids,
            &streams,
            &versions,
            &contexts,
            &categories,
            &kinds,
            &payloads,
            &metadata,
            &occurred,
        ];
        self.ready().await?;
        let lock = async {
            if let Some(share) = share {
                self.answer((share, &[&APPEND_LOCK])).await?;
                if let Some(since) = self.append_locked {
                    since.get_or_init(Instant::now);
                }
            }
            Ok(())
        };
        // In this order: what is polled first is sent first.
        let (locked, stored) = tokio::join!(biased; lock, self.answer((insert, &values)));
        let stored = locked.and(stored).map_err(|error| match error {
            // `parts` keeps those that name a time apart from those that do not.
            Error::Handler if rows.iter().any(|row| row.occurred.is_some()) => Error::Database,
            error => error,
        })?;
        if stored.len() != rows.len() {
            return Err(Error::State);
        }
        for row in &stored {
            let position = row.try_get(0).map_err(|_| Error::State)?;
            if positions.last().is_some_and(|last| *last >= position) {
                return Err(Error::State);
            }
            positions.push(position);
        }
        Ok(())
    }

    /// `execute` of a statement that is not kept, in one round trip once the process knows it.
    pub async fn run(
        &self,
        sql: &'static str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<u64, Error> {
        let question = self.question(sql).await?;
        self.tell(&question, params).await
    }

    /// `query` of a statement that is not kept, in one round trip once the process knows it.
    pub async fn rows(
        &self,
        sql: &'static str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<tokio_postgres::Row>, Error> {
        let question = self.question(sql).await?;
        self.ask(&question, params).await
    }
}

/// One stream's append with its events' payloads as they are stored.
type Rendered<'a> = (&'a Append<'a>, Stamp<'a>, Vec<String>);

/// One event as it is stored.
struct Row<'a> {
    id: String,
    stream: &'a str,
    version: i64,
    kind: &'static str,
    payload: &'a str,
    metadata: String,
    occurred: Option<&'a str>,
}

impl Row<'_> {
    fn size(&self) -> usize {
        self.payload.len() + self.metadata.len()
    }
}

/// The events of all streams in the order in which they are stored, each with the id its
/// command made or one of the random ones, of which there is one for each. None where one
/// cannot be stored.
fn rows<'a>(
    writes: &'a [Rendered<'a>],
    ms: i64,
    randoms: &[tokio_postgres::Row],
) -> Option<Vec<Row<'a>>> {
    let mut randoms = randoms.iter();
    let mut rows = Vec::with_capacity(randoms.len());
    for (write, stamp, payloads) in writes {
        for (index, (event, payload)) in write.events.iter().zip(payloads).enumerate() {
            let random = randoms.next()?;
            let id = match stamp.id(index) {
                Some(named) => named,
                None => id("evt", ms, random.try_get(0).ok()?)?,
            };
            let next = i64::try_from(index).ok()?.checked_add(1)?;
            let metadata = stamp.metadata(index);
            rows.push(Row {
                id,
                stream: write.stream,
                version: write.loaded.checked_add(next)?,
                kind: event.kind,
                payload,
                metadata: metadata.map_or_else(|| "{}".into(), js::stringify),
                occurred: stamp.occurred,
            });
        }
    }
    randoms.next().is_none().then_some(rows)
}

/// How events of these sizes are divided among `INSERT`s, in their order. Those that name when
/// they happened, which is said beside each size, share none with those that do not, because
/// a refusal means something else for them.
fn parts(events: impl Iterator<Item = (usize, bool)>) -> Vec<Range<usize>> {
    let mut parts: Vec<Range<usize>> = Vec::new();
    let mut last = (0, false);
    for (at, (size, timed)) in events.enumerate() {
        match parts.last_mut() {
            Some(part)
                if timed == last.1 && part.len() < PART_EVENTS && last.0 + size <= PART_BYTES =>
            {
                part.end += 1;
                last.0 += size;
            }
            _ => {
                parts.push(at..at + 1);
                last = (size, timed);
            }
        }
    }
    parts
}

/// `new Date().toISOString()`, for a time a command stamps on what it decides.
pub fn now() -> Result<String, Error> {
    time::iso(clock()?).ok_or(Error::State)
}

/// `Date.now()`
pub fn clock() -> Result<i64, Error> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .ok_or(Error::State)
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

/// The commit notification of the events a command decided (see
/// `event_store::wake`).
fn wake(
    source: &str,
    stream: &str,
    correlation: &str,
    now: &str,
    events: &[Decided],
    positions: &[i64],
) -> Option<String> {
    let kinds = events.iter().map(|event| event.kind);
    let stored: Vec<_> = kinds.zip(positions.iter().copied()).collect();
    event_store::wake(source, stream, correlation, now, &stored)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event_store::PAYLOAD_LIMIT;
    use serde_json::json;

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
    fn a_large_batch_is_stored_in_parts_and_each_event_in_one_of_them() {
        let parts = |events: &[(usize, bool)]| super::parts(events.iter().copied());
        assert!(parts(&[]).is_empty());
        let whole = Range { start: 0, end: 3 };
        assert_eq!(parts(&[(9, false); 3]), [whole]);
        let many = parts(&[(1, false); 2 * PART_EVENTS + 1]);
        assert_eq!(many, [0..500, 500..1_000, 1_000..1_001]);
        // Of the largest payloads sixteen fit. One that is larger than a part has one alone.
        let large = parts(&[(PAYLOAD_LIMIT, false); 17]);
        assert_eq!(large, [0..16, 16..17]);
        let alone = [(1, false), (PART_BYTES + 1, false), (1, false)];
        assert_eq!(parts(&alone), [0..1, 1..2, 2..3]);
        let timed = [(1, false), (1, true), (1, true), (1, false)];
        assert_eq!(parts(&timed), [0..1, 1..3, 3..4]);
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
        let long = "t".repeat(4 * 1024);
        assert_eq!(
            wake("a", "a.thing-1", &long, "now", &events, &[7, 8, 9]),
            None
        );
    }
}
