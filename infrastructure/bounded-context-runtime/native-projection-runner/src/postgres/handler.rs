use super::{
    Error,
    append::Context,
    clock::{self, Clock},
    later::Later,
    lease::together,
    source::{Audit, PROJECTION_APPLIED, Source},
    statements::{self, Question, Statements},
};
use crate::{Cascades, Fact, Replay, rejection_kind};
use chase_sets_bounded_context_runtime::{
    SubscriptionHandlerFailureKind, SubscriptionHandlerProgress,
};
use std::sync::OnceLock;
use tokio_postgres::{
    Client, Row, Statement,
    error::SqlState,
    types::{ToSql, Type},
};

// Same cursor protocol as bounded-context-runtime/subscription-store.ts.
// Runtime ledger completion clears all sites on this same transaction.
const LOAD: &str = "SELECT cursor_id, completed
     FROM event_projection_cascade_progress
     WHERE projection_key = $1 AND event_id = $2 AND cascade_ordinal = $3";
const SAVE: &str = "INSERT INTO event_projection_cascade_progress (projection_key, event_id, cascade_ordinal, cursor_id, completed, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (projection_key, event_id, cascade_ordinal)
     DO UPDATE SET cursor_id = EXCLUDED.cursor_id, completed = EXCLUDED.completed, updated_at = now()";

pub struct Cursor {
    pub id: Option<String>,
    pub completed: bool,
}

#[derive(Clone, Copy, Default)]
struct Progress {
    remaining: u32,
    /// Fan-out items this handler may refresh: the pass's unspent cascade
    /// budget, or zero when an incomplete cascade would roll back a shared page.
    allowance: u32,
    refreshed: u32,
    sites: i32,
    pending: bool,
    incomplete: bool,
}

impl Progress {
    fn visit(&mut self) -> Result<i32, Error> {
        if self.incomplete || self.pending {
            return Err(Error::State);
        }
        let ordinal = self.sites;
        self.sites = ordinal.checked_add(1).ok_or(Error::State)?;
        self.pending = true;
        Ok(ordinal)
    }

    fn record(&mut self, count: u32, complete: bool) -> Result<i32, Error> {
        if !self.pending {
            return Err(Error::State);
        }
        let remaining = self.remaining.checked_sub(count).ok_or(Error::State)?;
        self.allowance = self.allowance.checked_sub(count).ok_or(Error::State)?;
        self.remaining = remaining;
        self.refreshed += count;
        self.pending = false;
        self.incomplete = !complete;
        Ok(self.sites - 1)
    }

    fn result(self) -> (SubscriptionHandlerProgress, bool) {
        let progress = if self.incomplete {
            SubscriptionHandlerProgress::CascadeIncomplete {
                refreshed: self.refreshed.into(),
            }
        } else {
            SubscriptionHandlerProgress::Complete {
                output_global_positions: None,
            }
        };
        (progress, self.sites > 0)
    }
}

enum Store<'a> {
    Postgres(&'a Client),
    #[cfg(test)]
    Recording(&'a mut cursor_tests::Recorder),
}

impl Store<'_> {
    fn client(&self) -> Result<&Client, Error> {
        match self {
            Self::Postgres(client) => Ok(client),
            #[cfg(test)]
            Self::Recording(_) => Err(Error::State),
        }
    }

    async fn load(&self, key: &str, event: &str, ordinal: i32) -> Result<Option<Cursor>, Error> {
        #[cfg(test)]
        if let Self::Recording(store) = self {
            return Ok(store.load(key, event, ordinal));
        }
        self.client()?
            .query_typed(
                LOAD,
                &[
                    (&key, Type::TEXT),
                    (&event, Type::TEXT),
                    (&ordinal, Type::INT4),
                ],
            )
            .await
            .map_err(|_| Error::Database)?
            .first()
            .map(|row| {
                Ok(Cursor {
                    id: row.try_get(0).map_err(|_| Error::State)?,
                    completed: row.try_get(1).map_err(|_| Error::State)?,
                })
            })
            .transpose()
    }

    async fn save(
        &mut self,
        key: &str,
        event: &str,
        ordinal: i32,
        cursor: Cursor,
    ) -> Result<(), Error> {
        #[cfg(test)]
        if let Self::Recording(store) = self {
            return store.save(key, event, ordinal, cursor);
        }
        self.client()?
            .execute_typed(
                SAVE,
                &[
                    (&key, Type::TEXT),
                    (&event, Type::TEXT),
                    (&ordinal, Type::INT4),
                    (&cursor.id, Type::TEXT),
                    (&cursor.completed, Type::BOOL),
                ],
            )
            .await
            .map_err(|_| Error::Database)?;
        Ok(())
    }
}

/// The longest a handler's source projection check may read.
const SOURCE_WAIT_LIMIT: std::time::Duration = std::time::Duration::from_secs(4);

/// `EVENT_STORE_READ_PAGE_SIZE_MAX`, the page `readCompleteStream` asks for.
pub(super) const STREAM_PAGE: i64 = 500;

/// The version after a history read from version 1, or the permanent failure
/// `assertContiguousPage` throws when a version is missing or repeated.
pub(super) fn next_version(history: &[Fact]) -> Result<i64, Error> {
    let mut next = 1;
    for fact in history {
        if fact.version != next {
            return Err(Error::Handler);
        }
        next += 1;
    }
    Ok(next)
}

/// A prepared statement and its values.
pub type Sent<'a> = (&'a Statement, &'a [&'a (dyn ToSql + Sync)]);
/// A read by its text, and its values.
pub type Read<'a> = (&'static str, &'a [&'a (dyn ToSql + Sync)]);

/// A statement that may not be prepared, and its values.
pub(super) type Asked<'a> = (&'a Question, &'a [&'a (dyn ToSql + Sync)]);

/// A write kept past the rollback of the fact whose handler rejected it.
pub(super) struct OnRejection {
    pub event: String,
    pub sql: &'static str,
    pub values: Vec<String>,
}

/// A borrowed handler scope. The session and transaction lifecycle are private.
pub struct Handler<'a> {
    db: Store<'a>,
    /// The pass's source session and the fact this handler applies.
    source: Option<(&'a Source, &'a Fact)>,
    /// Whether this fact may leave work to the next one, and the facts
    /// that have left theirs to this one.
    may_leave: bool,
    left: &'a [Fact],
    /// What the open transaction has prepared. A job's work keeps nothing.
    statements: Option<&'a Statements>,
    /// Whether the transaction's next facts are likely to ask the same (see `question`).
    repeats: bool,
    /// Where a write waits that goes out together with others. None: at once.
    later: Option<&'a Later>,
    active: &'a dyn Fn() -> bool,
    deadline: Option<std::time::Instant>,
    /// The time of the pass that applies the fact. A job's work has none.
    clock: Option<&'a Clock>,
    key: &'static str,
    /// The group's target context, which owns every stream it appends to.
    pub(super) target: &'static str,
    event: &'a str,
    progress: Option<Progress>,
    /// The positions a reaction appended, for its ledger row. None: a
    /// projection, which records null whether or not it signals.
    appended: Option<Vec<i64>>,
    /// Whether a projection's handler may append.
    signals: bool,
    /// Whether this fact has appended, and whether an earlier one of the open transaction has.
    pub(super) has_appended: bool,
    follows_append: bool,
    /// Whether an append wakes the relay, where a request says so itself.
    pub(super) wakes: Option<bool>,
    /// The id and position of each event a request appended.
    told: Option<Vec<(String, i64)>>,
    /// Whether it writes nothing but what it appends (`Projection::ONLY_READS`).
    pub(super) only_reads: bool,
    on_rejection: Option<OnRejection>,
    /// The owner keys a write could not close.
    unsettled: Vec<String>,
    /// Whether it left work for after its rollback.
    pub(super) deferred: bool,
    /// Where it says since when it has the lock every append of the context shares. Only a projection's
    /// transaction asks.
    pub(super) append_locked: Option<&'a OnceLock<std::time::Instant>>,
}

pub(super) fn rejection(error: tokio_postgres::Error) -> Error {
    // Neither a bind error nor a lost acknowledgement is a confirmed rejection.
    match error.as_db_error() {
        Some(db)
            if !outdated(db.code().code(), db.routine())
                && rejection_kind(db.code().code(), db.message())
                    == SubscriptionHandlerFailureKind::Permanent =>
        {
            Error::Handler
        }
        _ => Error::Database,
    }
}

/// Whether PostgreSQL refused a kept statement because the columns it returns have
/// changed since it was prepared. That says nothing about the fact, which passes once a
/// new transaction prepares the statement again.
fn outdated(code: &str, routine: Option<&str>) -> bool {
    code == SqlState::FEATURE_NOT_SUPPORTED.code() && routine == Some("RevalidateCachedQuery")
}

/// Whether a rejection is the one an incumbent handler rethrows through
/// `createTransientProjectionError`: its SQLSTATE and constraint name match.
fn retried(code: &str, constraint: Option<&str>, retry: (&str, &str)) -> bool {
    code == retry.0 && constraint == Some(retry.1)
}

fn has_applied(rows: &[Row]) -> Result<bool, Error> {
    match rows {
        [row] => row
            .try_get::<_, Option<bool>>(0)
            .map(|applied| applied == Some(true))
            .map_err(|_| Error::Database),
        _ => Err(Error::Database),
    }
}

fn typed<'p>(
    params: &[&'p (dyn ToSql + Sync)],
    types: &[Type],
) -> Result<Vec<(&'p (dyn ToSql + Sync), Type)>, Error> {
    if params.len() != types.len() {
        return Err(Error::State);
    }
    Ok(params.iter().copied().zip(types.iter().cloned()).collect())
}

impl<'a> Handler<'a> {
    pub(super) fn new(
        db: &'a Client,
        active: &'a dyn Fn() -> bool,
        deadline: Option<std::time::Instant>,
        event: &'a str,
        replay: &Replay,
        bounded: bool,
    ) -> Self {
        Self::with_store(
            Store::Postgres(db),
            active,
            deadline,
            event,
            replay,
            bounded,
        )
    }

    fn with_store(
        db: Store<'a>,
        active: &'a dyn Fn() -> bool,
        deadline: Option<std::time::Instant>,
        event: &'a str,
        replay: &Replay,
        bounded: bool,
    ) -> Self {
        let progress = match replay.cascades {
            Cascades::Bounded { budget } if bounded => Some(Progress {
                remaining: budget.get(),
                allowance: budget.get(),
                ..Progress::default()
            }),
            _ => None,
        };
        Self {
            db,
            source: None,
            may_leave: false,
            left: &[],
            statements: None,
            repeats: false,
            later: None,
            active,
            deadline,
            clock: None,
            key: replay.checkpoint,
            target: replay.target,
            event,
            progress,
            appended: None,
            signals: false,
            has_appended: false,
            follows_append: false,
            wakes: None,
            told: None,
            only_reads: false,
            on_rejection: None,
            unsettled: Vec::new(),
            deferred: false,
            append_locked: None,
        }
    }

    /// The scope of one transaction of a job (see `job`), which applies no
    /// fact: no source session, cascade or cursor. It may append.
    pub(super) fn for_job(
        db: &'a Client,
        active: &'a dyn Fn() -> bool,
        target: &'static str,
    ) -> Self {
        Self {
            db: Store::Postgres(db),
            source: None,
            may_leave: false,
            left: &[],
            statements: None,
            repeats: false,
            later: None,
            active,
            deadline: None,
            clock: None,
            key: "",
            target,
            event: "",
            progress: None,
            appended: None,
            signals: true,
            has_appended: false,
            follows_append: false,
            wakes: None,
            told: None,
            only_reads: false,
            on_rejection: None,
            unsettled: Vec::new(),
            deferred: false,
            append_locked: None,
        }
    }

    /// The scope of a request's open transaction on `target`, whose caller commits it
    /// or rolls it back: a request does there what a job does in one of its own. It may
    /// append, and `wakes` says whether that wakes the relay. `active` is asked before
    /// each statement whether anybody still waits for the answer.
    pub fn for_request(
        db: &'a Client,
        active: &'a dyn Fn() -> bool,
        target: &'static str,
        wakes: bool,
    ) -> Self {
        Self {
            wakes: Some(wakes),
            told: Some(Vec::new()),
            ..Self::for_job(db, active, target)
        }
    }

    /// The id and position of each event a request's work appended, in order. They are
    /// stored once its caller commits.
    pub fn told(&mut self) -> Vec<(String, i64)> {
        self.told.take().unwrap_or_default()
    }

    /// Ends this handler's work with the time `clock` gives its fact.
    pub(super) fn timed(mut self, clock: &'a Clock) -> Self {
        self.clock = Some(clock);
        self
    }

    /// Prepares each statement once in the transaction that owns `statements`. `repeats`:
    /// other facts share it, whatever this one does.
    pub(super) fn reusing(mut self, statements: &'a Statements, repeats: bool) -> Self {
        self.statements = Some(statements);
        self.repeats = repeats;
        self
    }

    /// Lets writes whose answers nobody needs wait for others (see `write`).
    pub(super) fn gathering(mut self, later: Option<&'a Later>) -> Self {
        self.later = later;
        self
    }

    pub(super) fn leaving(mut self, may_leave: bool, left: &'a [Fact]) -> Self {
        self.may_leave = may_leave;
        self.left = left;
        self
    }

    /// Whether `Projection::leaves` let this fact leave work to the next.
    /// That one does it even when this handler did it too.
    pub fn may_leave(&self) -> bool {
        self.may_leave
    }

    /// The facts right before this one, in order, that this transaction has applied without
    /// the work they left to it: of its stream alone, unless `LEAVES_ACROSS_STREAMS`.
    pub fn left(&self) -> &'a [Fact] {
        self.left
    }

    /// Lets this handler append, as a reaction's command does.
    pub(super) fn reacting(mut self, reaction: bool) -> Self {
        self.appended = reaction.then(Vec::new);
        self
    }

    /// Lets a projection's handler append without recording the positions.
    pub(super) fn signalling(mut self, signals: bool) -> Self {
        self.signals = signals;
        self
    }

    pub(super) fn following(mut self, append: bool) -> Self {
        self.follows_append = append;
        self
    }

    /// Whether an earlier fact of the page has appended in this transaction, whose append
    /// lock other appends may wait for. A handler that now wants to read elsewhere and would
    /// go on without an answer ends with `Error::Source` instead: the page rolls back, and
    /// each of its facts is applied in a transaction of its own in the same pass.
    pub fn follows_append(&self) -> bool {
        self.follows_append
    }

    pub(super) fn telling(mut self, append_locked: &'a OnceLock<std::time::Instant>) -> Self {
        self.append_locked = Some(append_locked);
        self
    }

    pub(super) fn only_reading(mut self, only_reads: bool) -> Self {
        self.only_reads = only_reads;
        self
    }

    /// Whether the handler may write rows of its own.
    fn writes(&self) -> Result<(), Error> {
        if self.only_reads {
            return Err(Error::State);
        }
        Ok(())
    }

    pub(super) fn may_append(&self) -> bool {
        self.appended.is_some() || self.signals
    }

    pub(super) fn record_appended(&mut self, positions: Vec<i64>) {
        self.has_appended = true;
        if let Some(appended) = self.appended.as_mut() {
            appended.extend(positions);
        }
    }

    pub(super) fn note(&mut self, events: impl Iterator<Item = (String, i64)>) {
        if let Some(told) = self.told.as_mut() {
            told.extend(events);
        }
    }

    pub(super) fn guard(&self) -> Result<(), Error> {
        if !(self.active)() {
            return Err(Error::Lease);
        }
        self.clock.map_or(Ok(()), Clock::check)?;
        if self
            .deadline
            .is_some_and(|end| std::time::Instant::now() >= end)
        {
            return Err(Error::TransactionBudget);
        }
        Ok(())
    }

    /// `limited` ahead of a statement that runs after every write that still waits.
    pub(super) async fn ready(&self) -> Result<(), Error> {
        self.limited().await?;
        match self.later {
            Some(later) if !later.is_empty() => later.send(self.db.client()?).await,
            _ => Ok(()),
        }
    }

    /// `guard` ahead of a statement, which gets no more than the time left.
    async fn limited(&self) -> Result<(), Error> {
        self.guard()?;
        if let Some(timeout) = self.clock.and_then(Clock::shorten) {
            let shortened = clock::statement(timeout);
            let set = self.db.client()?.batch_execute(&shortened).await;
            set.map_err(|_| Error::Database)?;
        }
        Ok(())
    }

    /// The connection, for writes that the caller sends without waiting for each answer.
    /// They share the time that is left now.
    pub(super) async fn sending(&self) -> Result<&Client, Error> {
        self.writes()?;
        self.ready().await?;
        self.db.client()
    }

    /// The open transaction's statements now have `timeout` by a statement of the
    /// handler's own.
    pub(super) fn bounded(&self, timeout: std::time::Duration) {
        if let Some(clock) = self.clock {
            clock.bounded(timeout);
        }
    }

    /// How long a read on another session than the target's may take.
    pub(super) fn wait(&self, most: std::time::Duration) -> std::time::Duration {
        self.clock.map_or(most, |clock| clock.rest().min(most))
    }

    /// Refuses work outside the database that can take `needed` when less than that is
    /// left of the pass. The fact then rolls back, and the next pass begins with it.
    pub fn time_for(&self, needed: std::time::Duration) -> Result<(), Error> {
        self.clock.map_or(Ok(()), |clock| clock.time_for(needed))
    }

    pub async fn prepare(&self, sql: &'static str) -> Result<Statement, Error> {
        // No write that waits changes what a statement means.
        self.limited().await?;
        let client = self.db.client()?;
        match self.statements {
            Some(statements) => statements.prepare(client, sql).await,
            None => client.prepare(sql).await,
        }
        .map_err(|_| Error::Database)
    }

    pub async fn execute(
        &self,
        stmt: &Statement,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<u64, Error> {
        self.writes()?;
        let client = self.db.client()?;
        self.behind(client.execute(stmt, params)).await
    }

    /// `execute` for a write whose answer the handler does not need. Where a page's facts share
    /// a transaction it is sent with the next statement that needs an answer, this fact's or a
    /// later one's, or with the page's last ones, so that it takes no round trip of its own.
    /// PostgreSQL runs it in its place, and everything after it finds what it wrote. When one
    /// fails that was sent later, the page rolls back, each of its facts runs alone, and there
    /// every write goes out at once: it fails for its own fact, as it would have with `execute`.
    pub async fn write(
        &self,
        stmt: &Statement,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<(), Error> {
        let Some(later) = self.later else {
            return self.execute(stmt, params).await.map(drop);
        };
        self.writes()?;
        self.guard()?;
        if later.add(stmt, params)? {
            self.ready().await?;
        }
        Ok(())
    }

    /// `execute`, except that a rejection with SQLSTATE `retry.0` naming
    /// constraint `retry.1` is transient (`Error::Database`), as the
    /// incumbent handler makes it by rethrowing it through
    /// `createTransientProjectionError`: the group retries the fact rather
    /// than quarantining its stream. Every other rejection is `execute`'s.
    pub async fn execute_or_retry(
        &self,
        stmt: &Statement,
        params: &[&(dyn ToSql + Sync)],
        retry: (&str, &str),
    ) -> Result<u64, Error> {
        self.writes()?;
        self.ready().await?;
        self.db
            .client()?
            .execute(stmt, params)
            .await
            .map_err(|error| match error.as_db_error() {
                Some(db) if retried(db.code().code(), db.constraint(), retry) => Error::Database,
                _ => rejection(error),
            })
    }

    pub async fn query(
        &self,
        stmt: &Statement,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error> {
        let client = self.db.client()?;
        self.behind(client.query(stmt, params)).await
    }

    /// Runs a statement after every write that still waits, in the same round trip.
    async fn behind<T>(
        &self,
        statement: impl Future<Output = Result<T, tokio_postgres::Error>>,
    ) -> Result<T, Error> {
        self.limited().await?;
        let Some(later) = self.later.filter(|later| !later.is_empty()) else {
            return statement.await.map_err(rejection);
        };
        // In this order: what is polled first is sent first.
        let (written, answer) = tokio::join!(biased; later.send(self.db.client()?), statement);
        written?;
        answer.map_err(rejection)
    }

    /// `prepare` of each, in one round trip for those not prepared yet.
    pub async fn prepare_all(&self, texts: &[&'static str]) -> Result<Vec<Statement>, Error> {
        let prepared = together(texts.iter().map(|sql| self.prepare(sql))).await;
        prepared.into_iter().collect()
    }

    /// The rows each statement answers, and none for a write without RETURNING. All are sent
    /// at once and run in this order, and share the time that is left now. So none may need
    /// another's answer. After one that fails PostgreSQL refuses the rest, and the first
    /// that failed is the failure.
    pub async fn all(&self, sent: &[Sent<'_>]) -> Result<Vec<Vec<Row>>, Error> {
        if sent.is_empty() {
            return Ok(Vec::new());
        }
        let client = self.db.client()?;
        let answers = sent
            .iter()
            .map(|(stmt, params)| client.query(*stmt, params));
        let answers = self.behind(async { Ok(together(answers).await) }).await?;
        let answers = answers.into_iter();
        answers.map(|rows| rows.map_err(rejection)).collect()
    }

    /// Makes a statement ready to be sent. Within a transaction that several facts share, this is
    /// `prepare`. Anyone else prepares it once in the process, to learn the types of its
    /// parameters, and from then on asks nothing here. A reaction is among them, since what it
    /// appends ends its transaction.
    pub(super) async fn question(&self, sql: &'static str) -> Result<Question, Error> {
        if self.repeats {
            return self.prepare(sql).await.map(Question::Prepared);
        }
        let of = (self.target, sql);
        if let Some(types) = statements::types(of) {
            return Ok(Question::Typed(sql, types));
        }
        let statement = self.prepare(sql).await?;
        statements::learn(of, &statement);
        Ok(Question::Prepared(statement))
    }

    /// `question` of each, in one round trip for those that have to be prepared.
    pub(super) async fn questions(&self, texts: &[&'static str]) -> Result<Vec<Question>, Error> {
        let asked = together(texts.iter().map(|sql| self.question(sql))).await;
        asked.into_iter().collect()
    }

    /// `query` of it.
    pub(super) async fn ask(
        &self,
        question: &Question,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error> {
        let (sql, types) = match question {
            Question::Prepared(statement) => return self.query(statement, params).await,
            Question::Typed(sql, types) => (*sql, types),
        };
        self.ready().await?;
        let params = typed(params, types)?;
        let asked = self.db.client()?.query_typed(sql, &params).await;
        asked.map_err(|error| self.reread(sql, error))
    }

    /// `ask` of each, all sent at once and run in this order, as `all` does with statements that
    /// are prepared.
    pub(super) async fn ask_all(&self, asked: &[Asked<'_>]) -> Result<Vec<Vec<Row>>, Error> {
        self.ready().await?;
        let answers = asked.iter().map(|asked| self.answer(*asked));
        together(answers).await.into_iter().collect()
    }

    /// `ask` behind the `ready` of the caller, for statements it sends at once.
    pub(super) async fn answer(&self, (question, params): Asked<'_>) -> Result<Vec<Row>, Error> {
        let client = self.db.client()?;
        match question {
            Question::Prepared(statement) => {
                let rows = client.query(statement, params).await;
                rows.map_err(rejection)
            }
            Question::Typed(sql, types) => {
                let params = typed(params, types)?;
                let rows = client.query_typed(sql, &params).await;
                rows.map_err(|error| self.reread(sql, error))
            }
        }
    }

    /// `execute` of it.
    pub(super) async fn tell(
        &self,
        question: &Question,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<u64, Error> {
        let (sql, types) = match question {
            Question::Prepared(statement) => return self.execute(statement, params).await,
            Question::Typed(sql, types) => (*sql, types),
        };
        self.writes()?;
        self.ready().await?;
        let params = typed(params, types)?;
        let told = self.db.client()?.execute_typed(sql, &params).await;
        told.map_err(|error| self.reread(sql, error))
    }

    /// A statement that cannot be read any more is prepared again the next time, as it would have
    /// been this time. That fails no fact for good.
    fn reread(&self, sql: &'static str, error: tokio_postgres::Error) -> Error {
        if statements::unread(&error) {
            statements::forget((self.target, sql));
            return Error::Database;
        }
        rejection(error)
    }

    /// `query` under REPEATABLE READ, for a read that locks rows: None when one
    /// of them changed after the transaction's snapshot (SQLSTATE 40001). That
    /// aborts the transaction, so the caller must return without another
    /// statement, and its end then writes nothing.
    pub async fn query_unless_moved(
        &self,
        stmt: &Statement,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Option<Vec<Row>>, Error> {
        self.ready().await?;
        match self.db.client()?.query(stmt, params).await {
            Ok(rows) => Ok(Some(rows)),
            Err(error) if error.code() == Some(&SqlState::T_R_SERIALIZATION_FAILURE) => Ok(None),
            Err(error) => Err(rejection(error)),
        }
    }

    /// `query` for SQL put together from constants, each parameter with the type
    /// it is sent as: a text the statement casts itself goes as text, as the
    /// incumbent's driver sends it.
    pub(super) async fn query_typed(
        &self,
        sql: &str,
        params: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<Vec<Row>, Error> {
        self.ready().await?;
        self.db
            .client()?
            .query_typed(sql, params)
            .await
            .map_err(rejection)
    }

    /// `query_typed` for how many rows the statement changed.
    pub(super) async fn execute_typed(
        &self,
        sql: &str,
        params: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<u64, Error> {
        self.ready().await?;
        self.db
            .client()?
            .execute_typed(sql, params)
            .await
            .map_err(rejection)
    }

    /// A text-bound write an incumbent handler makes outside its transaction
    /// just before it throws, so that it outlives the rollback. It runs only if
    /// this handler returns `Error::Handler` and the rejection quarantines the
    /// fact, in the transaction that records the quarantine: the two commit
    /// together, under the pass's lease and generation. The last one set wins.
    pub fn on_rejection(&mut self, sql: &'static str, values: Vec<String>) {
        self.on_rejection = Some(OnRejection {
            event: self.event.to_owned(),
            sql,
            values,
        });
    }

    pub(super) fn take_on_rejection(&mut self) -> Option<OnRejection> {
        self.on_rejection.take()
    }

    /// Keeps the owner keys the group must settle once this fact rolls back.
    pub(super) fn leave_unsettled(&mut self, keys: Vec<String>) {
        self.unsettled = keys;
    }

    /// The owner keys work that ended with `Error::Unsettled` met, which are to be settled
    /// after its rollback.
    pub fn take_unsettled(&mut self) -> Vec<String> {
        std::mem::take(&mut self.unsettled)
    }

    pub fn remaining(&self) -> Option<u32> {
        self.progress.as_ref().map(|p| p.remaining)
    }

    pub(super) fn with_source(mut self, source: Option<(&'a Source, &'a Fact)>) -> Self {
        self.source = source;
        self
    }

    /// The incumbent's `hasSourceProjectionApplied`, bound to the fact this
    /// handler applies: whether the source context's projection `key` has
    /// applied it and still holds what it wrote. It reads on the pass's source
    /// session outside the target transaction, under READ COMMITTED. Any
    /// failure, or a handler with no source session, is transient, so the
    /// group retries the fact rather than quarantining its stream.
    pub async fn source_projection_applied(&self, key: &str) -> Result<bool, Error> {
        self.guard()?;
        let (source, fact) = self.source.ok_or(Error::State)?;
        // The source session has no statement timeout of its own, and the
        // target transaction waits idle meanwhile: bound the read well inside
        // the target's idle-transaction limit.
        let applied = tokio::time::timeout(
            self.wait(SOURCE_WAIT_LIMIT),
            source.projection_applied(key, fact),
        )
        .await
        .map_err(|_| Error::Source)??;
        self.guard()?;
        Ok(applied)
    }

    /// The incumbent's `hasProjectionAppliedEvent` asked on the target
    /// transaction, bound to the fact this handler applies: what a handler
    /// whose source projection writes to the same database asks, as
    /// Catalog's admin projections do through `resolveProjectionDb(context,
    /// db)` and as the worker does whenever the source shares the target's
    /// pool. It reads inside the open transaction under READ COMMITTED, so it
    /// sees the source projection's latest commit; a rejection is the
    /// statement's own, as in the incumbent's transaction. A handler with no
    /// fact bound is a state error.
    pub async fn target_projection_applied(&self, key: &str) -> Result<bool, Error> {
        let (_, fact) = self.source.ok_or(Error::State)?;
        self.target_projection_applied_event(key, &fact.id, &fact.stream, fact.position)
            .await
    }

    /// `target_projection_applied`, and after it the rows that `reads` answer, as `all` asks
    /// them: in the same round trip, and one before it where a text has to be prepared.
    pub async fn target_projection_applied_then(
        &self,
        key: &str,
        reads: &[Read<'_>],
    ) -> Result<(bool, Vec<Vec<Row>>), Error> {
        let (_, fact) = self.source.ok_or(Error::State)?;
        let values: [&(dyn ToSql + Sync); 4] = [&key, &fact.id, &fact.stream, &fact.position];
        let texts = reads.iter().map(|(sql, _)| *sql);
        let texts: Vec<_> = [PROJECTION_APPLIED].into_iter().chain(texts).collect();
        self.prepare_all(&texts).await?;
        self.projection_applied().await?;
        let mut answers = self.read_all((PROJECTION_APPLIED, &values), reads).await?;
        let applied = has_applied(&answers.remove(0))?;
        Ok((applied, answers))
    }

    /// `all` of these texts, each prepared first if it is not yet.
    pub(super) async fn read_all(
        &self,
        first: Read<'_>,
        reads: &[Read<'_>],
    ) -> Result<Vec<Vec<Row>>, Error> {
        let reads: Vec<_> = std::iter::once(&first).chain(reads).collect();
        let texts: Vec<_> = reads.iter().map(|(sql, _)| *sql).collect();
        let prepared = self.prepare_all(&texts).await?;
        let sent = prepared.iter().zip(reads);
        let sent: Vec<Sent<'_>> = sent.map(|(stmt, (_, params))| (stmt, *params)).collect();
        self.all(&sent).await
    }

    async fn projection_applied(&self) -> Result<Statement, Error> {
        let statement = self.prepare(PROJECTION_APPLIED).await?;
        if *statement.params() != [Type::TEXT, Type::TEXT, Type::TEXT, Type::INT8] {
            return Err(Error::State);
        }
        Ok(statement)
    }

    /// The same asked of another event, which the applied fact names: its id,
    /// its stream and its global position.
    pub async fn target_projection_applied_event(
        &self,
        key: &str,
        event: &str,
        stream: &str,
        position: i64,
    ) -> Result<bool, Error> {
        let statement = self.projection_applied().await?;
        let rows = self
            .query(&statement, &[&key, &event, &stream, &position])
            .await?;
        has_applied(&rows)
    }

    /// The stored audit and tenant of the fact this handler applies (the
    /// incumbent's `event.audit` and `event.tenantId`), read on the pass's source session outside the target
    /// transaction. Any failure, or a handler with no source session, is
    /// transient, so the group retries the fact.
    pub async fn source_audit(&self) -> Result<Audit, Error> {
        self.guard()?;
        let (source, fact) = self.source.ok_or(Error::State)?;
        let audit = tokio::time::timeout(self.wait(SOURCE_WAIT_LIMIT), source.audit(fact))
            .await
            .map_err(|_| Error::Source)??;
        self.guard()?;
        Ok(audit)
    }

    /// The `EventStoreContext` a reaction passes on from the fact it applies:
    /// its stored tenant, audit and trace, read as `source_audit` reads.
    pub async fn source_context(&self) -> Result<Context, Error> {
        self.guard()?;
        let (source, fact) = self.source.ok_or(Error::State)?;
        let context = tokio::time::timeout(self.wait(SOURCE_WAIT_LIMIT), source.context(fact))
            .await
            .map_err(|_| Error::Source)??;
        self.guard()?;
        Ok(context)
    }

    /// The incumbent's `readCompleteStream` of the stream the applied fact is
    /// on: every event from version 1, read in full pages on the pass's source
    /// session outside the target transaction. As there, the reads share no
    /// snapshot, so an event appended meanwhile may be included. A history
    /// whose versions are not contiguous is a permanent handler failure, as
    /// the incumbent's throw is. Any failed read, or a handler with no source
    /// session, is transient, so the group retries the fact.
    pub async fn source_stream(&self) -> Result<Vec<Fact>, Error> {
        let (_, fact) = self.source.ok_or(Error::State)?;
        self.source_history(&fact.stream).await
    }

    /// `source_stream` of another stream of the source context.
    pub async fn source_history(&self, stream: &str) -> Result<Vec<Fact>, Error> {
        self.guard()?;
        let (source, _) = self.source.ok_or(Error::State)?;
        let read = async {
            let mut history = Vec::new();
            loop {
                let from = next_version(&history)?;
                let page = source.stream(stream, from, STREAM_PAGE).await?;
                let full = page.len() as i64 == STREAM_PAGE;
                history.extend(page);
                if !full {
                    next_version(&history)?;
                    // The measures feature adds a conversion that would leave this open.
                    return Ok::<_, Error>(history);
                }
            }
        };
        let history = tokio::time::timeout(self.wait(SOURCE_WAIT_LIMIT), read)
            .await
            .map_err(|_| Error::Source)??;
        self.guard()?;
        Ok(history)
    }

    /// What a statement reads of the source context's own tables, on the pass's source session
    /// outside the target transaction: `read_context` for the one context that
    /// `Projection::READS` never names. Any failure, or a handler with no source session, is
    /// transient, so the group retries the fact.
    pub async fn source_rows(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error> {
        self.guard()?;
        let (source, _) = self.source.ok_or(Error::State)?;
        let read = source.0.db.client().query(sql, params);
        let rows = tokio::time::timeout(self.wait(SOURCE_WAIT_LIMIT), read).await;
        self.still_alive().await?;
        rows.map_err(|_| Error::Source)?.map_err(|_| Error::Source)
    }

    /// The incumbent's `readSourceStreamHistory` before it leaves out the types
    /// the group does not subscribe to: every event of the applied fact's stream
    /// up to the fact, read as `source_stream` reads. An event of another
    /// tenant, one stored after the fact, a missing version or a last event that
    /// is not the fact is a permanent handler failure, as the incumbent's throw
    /// is.
    pub async fn source_prefix(&self) -> Result<Vec<Fact>, Error> {
        self.guard()?;
        let (source, fact) = self.source.ok_or(Error::State)?;
        let read = async {
            let mut history: Vec<Fact> = Vec::new();
            loop {
                let from = next_version(&history)?;
                if from > fact.version {
                    break;
                }
                let limit = STREAM_PAGE.min(fact.version - from + 1);
                let page = source.stream(&fact.stream, from, limit).await?;
                if page.is_empty() {
                    return Err(Error::Handler);
                }
                history.extend(page);
            }
            let last = history.last().ok_or(Error::Handler)?;
            if (&last.id, last.position) != (&fact.id, fact.position)
                || history.iter().any(|event| event.position > fact.position)
                || source.foreign_before(fact).await?
            {
                return Err(Error::Handler);
            }
            Ok(history)
        };
        let history = tokio::time::timeout(self.wait(SOURCE_WAIT_LIMIT), read)
            .await
            .map_err(|_| Error::Source)??;
        self.guard()?;
        Ok(history)
    }

    /// The stored audit and tenant of each event `source_prefix` returns, in
    /// its order, read as `source_audit` reads. The two share no snapshot, so a
    /// caller that pairs them must check that it has as many of each.
    pub async fn source_audits(&self) -> Result<Vec<Audit>, Error> {
        self.guard()?;
        let (source, fact) = self.source.ok_or(Error::State)?;
        let audits = tokio::time::timeout(self.wait(SOURCE_WAIT_LIMIT), source.audits(fact))
            .await
            .map_err(|_| Error::Source)??;
        self.guard()?;
        Ok(audits)
    }

    /// Caps the fan-out items this handler may refresh, never above its budget.
    pub(super) fn with_allowance(mut self, allowance: u32) -> Self {
        if let Some(progress) = self.progress.as_mut() {
            progress.allowance = progress.allowance.min(allowance);
        }
        self
    }

    /// How many fan-out items this handler may refresh before it must leave
    /// the site for a later transaction. A projection checks a chunk against
    /// it before refreshing, then records the chunk unrefreshed if it does not
    /// fit, so the event stays pending without spending the pass deadline.
    pub fn allowance(&self) -> Option<u32> {
        self.progress.as_ref().map(|p| p.allowance)
    }

    pub(super) fn refreshed(&self) -> u32 {
        self.progress.as_ref().map_or(0, |p| p.refreshed)
    }

    pub async fn next_cursor(&mut self) -> Result<Cursor, Error> {
        Ok(self.next_site().await?.unwrap_or(Cursor {
            id: None,
            completed: false,
        }))
    }

    /// `next_cursor`, but None where no transaction of this event has saved the
    /// site. Its row outlives a quarantine: only the event's completion or the
    /// group's reset deletes it.
    pub async fn next_site(&mut self) -> Result<Option<Cursor>, Error> {
        self.ready().await?;
        let ordinal = self.progress.as_mut().ok_or(Error::State)?.visit()?;
        let cursor = self.db.load(self.key, self.event, ordinal).await?;
        if cursor.as_ref().is_some_and(|cursor| cursor.completed) {
            self.progress
                .as_mut()
                .ok_or(Error::State)?
                .record(0, true)?;
        }
        Ok(cursor)
    }

    pub async fn save_cursor(&mut self, cursor: Cursor, refreshed: u32) -> Result<(), Error> {
        self.ready().await?;
        // Keep the site pending until its write succeeds on the handler transaction.
        let mut progress = self.progress.ok_or(Error::State)?;
        let ordinal = progress.record(refreshed, cursor.completed)?;
        self.db.save(self.key, self.event, ordinal, cursor).await?;
        self.progress = Some(progress);
        Ok(())
    }

    pub(super) fn finish(self) -> Result<(SubscriptionHandlerProgress, bool), Error> {
        self.guard()?;
        if self.progress.as_ref().is_some_and(|p| p.pending) {
            return Err(Error::State);
        }
        let (mut progress, visited) = self.progress.unwrap_or_default().result();
        if let SubscriptionHandlerProgress::Complete {
            output_global_positions,
        } = &mut progress
        {
            *output_global_positions = self.appended;
        }
        Ok((progress, visited))
    }
}

#[cfg(test)]
#[path = "cursor_tests.rs"]
mod cursor_tests;

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn one_that_only_reads_sends_no_statement_that_writes() {
        // Its lease is over, which only a statement that is let through finds out.
        let replay = crate::tests::fixture();
        let known = Question::Typed("DELETE FROM kept", [].into());
        for (only_reads, told) in [(true, Error::State), (false, Error::Lease)] {
            let mut store = cursor_tests::Recorder::default();
            let store = Store::Recording(&mut store);
            let handler = Handler::with_store(store, &|| false, None, "event", &replay, false)
                .only_reading(only_reads);
            assert_eq!(handler.tell(&known, &[]).await, Err(told));
            assert_eq!(handler.ask(&known, &[]).await.err(), Some(Error::Lease));
        }
    }
    #[test]
    fn a_complete_stream_runs_from_version_one_without_a_gap() {
        let history = |versions: &[i64]| -> Vec<Fact> {
            versions
                .iter()
                .map(|version| Fact {
                    id: format!("evt_{version}"),
                    stream: "context.thing-1".to_owned(),
                    version: *version,
                    position: *version,
                    kind: "context.thing.changed".to_owned(),
                    payload: serde_json::json!({}),
                    recorded_at: "2026-01-01T00:00:00.000Z".to_owned(),
                    occurred_at: "2026-01-01T00:00:00.000Z".to_owned(),
                    trace_id: None,
                })
                .collect()
        };
        assert_eq!(next_version(&[]), Ok(1));
        assert_eq!(next_version(&history(&[1, 2, 3])), Ok(4));
        for versions in [&[2][..], &[1, 3], &[1, 1], &[0, 1], &[1, 2, 2]] {
            assert_eq!(next_version(&history(versions)), Err(Error::Handler));
        }
    }
    #[test]
    fn a_statement_prepared_before_its_columns_changed_is_no_verdict_on_the_fact() {
        assert!(outdated("0A000", Some("RevalidateCachedQuery")));
        assert!(!outdated("0A000", Some("transformInsertStmt")));
        assert!(!outdated("0A000", None));
        assert!(!outdated("22P02", Some("RevalidateCachedQuery")));
    }
    #[test]
    fn retries_only_the_named_constraint_under_its_code() {
        let retry = ("23503", "inventory_holds_item_id_fkey");
        assert!(retried(
            "23503",
            Some("inventory_holds_item_id_fkey"),
            retry
        ));
        assert!(!retried("23503", Some("inventory_holds_other_fkey"), retry));
        assert!(!retried("23503", None, retry));
        assert!(!retried(
            "23505",
            Some("inventory_holds_item_id_fkey"),
            retry
        ));
    }
    #[test]
    fn tracks_sites_and_pins_an_incomplete_chunk_without_overrunning_the_budget() {
        let mut p = Progress {
            remaining: 500,
            allowance: 500,
            ..Progress::default()
        };
        assert_eq!(p.record(1, true), Err(Error::State));
        assert_eq!(p.visit(), Ok(0));
        assert_eq!(p.visit(), Err(Error::State));
        assert_eq!(p.record(100, true), Ok(0));
        assert_eq!(p.record(100, true), Err(Error::State));
        assert_eq!(p.visit(), Ok(1));
        assert_eq!(p.record(401, false), Err(Error::State));
        assert_eq!(p.record(400, false), Ok(1));
        assert_eq!(p.visit(), Err(Error::State));
        assert_eq!(
            p.result(),
            (
                SubscriptionHandlerProgress::CascadeIncomplete { refreshed: 500 },
                true
            )
        );
        let mut short = Progress {
            remaining: 500,
            allowance: 10,
            ..Progress::default()
        };
        assert_eq!(short.visit(), Ok(0));
        assert_eq!(short.record(11, true), Err(Error::State));
        assert_eq!(
            (short.remaining, short.allowance, short.refreshed),
            (500, 10, 0)
        );
        assert_eq!(short.record(10, true), Ok(0));
        assert_eq!((short.remaining, short.allowance), (490, 0));
        assert_eq!(
            Progress::default().result(),
            (
                SubscriptionHandlerProgress::Complete {
                    output_global_positions: None
                },
                false
            )
        );
    }
}
