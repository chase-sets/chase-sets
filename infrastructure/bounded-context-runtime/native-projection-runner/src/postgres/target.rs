use super::{
    Error, Handler, Session, Terminals,
    clock::{self, Clock},
    contexts,
    deferred::Deferred,
    handler::OnRejection,
    holds::Held,
    job::{Schedule, commit},
    later::Later,
    lease::together,
    member::Member,
    predicate,
    recovery::may_have_lost_rows,
    source::Source,
    statements::{self, Statements, Typed},
    steps::Steps,
};
use crate::{Cascades, Fact, pass::Transactions, recovery};
use chase_sets_bounded_context_runtime::*;
use std::cell::Cell;
use std::collections::HashSet;
use std::future::Future;
use std::time::{Duration, Instant};
use tokio_postgres::{
    Client, Row, Statement,
    types::{ToSql, Type},
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Idle,
    Open,
    Uncertain,
}
/// A fact that leaves work to the next, or takes it over, has no cascade of its own: the
/// page's other facts would commit or roll back with its cursor. Refused as a transient
/// error, so that each runs alone.
fn plain(
    done: (SubscriptionHandlerProgress, bool),
) -> Result<(SubscriptionHandlerProgress, bool), Error> {
    match done {
        (SubscriptionHandlerProgress::Complete { .. }, false) => Ok(done),
        _ => Err(Error::State),
    }
}

pub(crate) struct Target<'a> {
    session: Session,
    member: Member<'a>,
    generation_sql: String,
    begin_sql: String,
    deadline: Option<Instant>,
    state: State,
    generation: i64,
    /// The rebuild's start time a recovery target is fenced on, with its generation.
    started_at: Option<String>,
    active: &'a dyn Fn() -> bool,
    /// Fan-out items refreshed so far in this pass, across its transactions.
    pass_refreshed: u32,
    /// The pass's source session, for a handler's source projection check.
    source: Option<&'a Source>,
    /// The write the last rejected fact's handler left for its quarantine.
    on_rejection: Option<OnRejection>,
    /// The owner keys the last fact's write could not close, settled once that
    /// fact has rolled back.
    unsettled: Vec<String>,
    /// Whether the last rollback settled them, or ran what its fact's handler
    /// deferred, so its fact is applied once more.
    settled: bool,
    deferred: Deferred,
    pass_started: Instant,
    clock: &'a Clock,
    /// Whether a read outside any transaction never answered. The session may
    /// still be at it, so nothing else is asked of it.
    abandoned: Cell<bool>,
    /// What the open transaction has prepared.
    statements: Statements,
    /// Whether the last read of this subscription's checkpoint found nothing a crash may
    /// have emptied (`may_have_lost_rows`).
    intact: Cell<bool>,
    /// Whether the open transaction took the checkpoint's lock as it opened.
    locked: bool,
    /// What the shared page's handlers wrote and has not been sent yet.
    later: Later,
    /// Whether the fact that is applied next may leave work to its stream's next one,
    /// and the open transaction's last facts that have (`Projection::leaves`).
    may_leave: bool,
    left: Vec<Fact>,
    /// Whether a fact of the open transaction has appended (`Handler::follows_append`).
    has_appended: bool,
    /// How long the open transaction has held the append lock, for the host's metrics.
    held: Held,
}
impl<'a> Target<'a> {
    pub(super) async fn new(
        session: Session,
        active: &'a dyn Fn() -> bool,
        member: Member<'a>,
        clock: &'a Clock,
    ) -> Result<Self, Error> {
        let generation_sql = member.replay.generation_sql().ok_or(Error::Identity)?;
        Self::open(session, active, member, generation_sql, None, clock).await
    }
    /// A target fenced on this revision's unfinished rebuild, `generation`
    /// started at `started_at`, instead of the active one.
    pub(super) async fn rebuilding(
        session: Session,
        active: &'a dyn Fn() -> bool,
        member: Member<'a>,
        generation: i64,
        started_at: String,
        clock: &'a Clock,
    ) -> Result<Self, Error> {
        let generation_sql = member
            .replay
            .rebuilding_generation_sql()
            .ok_or(Error::Identity)?;
        let target = Self::open(
            session,
            active,
            member,
            generation_sql,
            Some(started_at),
            clock,
        )
        .await?;
        if target.generation != generation {
            return Err(Error::Generation);
        }
        Ok(target)
    }
    async fn open(
        session: Session,
        active: &'a dyn Fn() -> bool,
        member: Member<'a>,
        generation_sql: String,
        started_at: Option<String>,
        clock: &'a Clock,
    ) -> Result<Self, Error> {
        // The incumbent applies a reaction's events one to a transaction, with
        // no cascades: each ledger row holds one event's own positions.
        if member.reaction
            && (member.replay.checkpoint_stride.get() != 1
                || !matches!(member.replay.cascades, Cascades::Disabled))
        {
            return Err(Error::Identity);
        }
        // What it wrote or locked would be held for the events after it.
        if member.only_reads && (!member.reaction || member.transactions() != Transactions::Output)
        {
            return Err(Error::Identity);
        }
        // An incomplete cascade would run its event's command again.
        if member.signals
            && (member.reaction || !matches!(member.replay.cascades, Cascades::Disabled))
        {
            return Err(Error::Identity);
        }
        let generation = Self::generation(&session, &generation_sql, started_at.as_deref());
        let generation = clock.read(generation).await??;
        Ok(Self {
            session,
            member,
            generation_sql,
            begin_sql: format!("{}; {}", member.replay.begin_sql(), statements::PLANS),
            deadline: None,
            state: State::Idle,
            generation,
            started_at,
            active,
            pass_refreshed: 0,
            source: None,
            on_rejection: None,
            unsettled: Vec::new(),
            settled: false,
            deferred: Deferred::default(),
            pass_started: Instant::now(),
            clock,
            abandoned: Cell::new(false),
            statements: Statements::default(),
            intact: Cell::new(false),
            locked: false,
            later: Later::default(),
            may_leave: false,
            left: Vec::new(),
            has_appended: false,
            held: Held::new(member.replay, member.reaction),
        })
    }
    /// Lets this target's handlers ask whether a source projection has applied
    /// the fact they apply, on the pass's source session.
    pub(super) fn with_source(mut self, source: &'a Source) -> Self {
        self.source = Some(source);
        self
    }
    async fn generation(s: &Session, sql: &str, started_at: Option<&str>) -> Result<i64, Error> {
        let fence: &[Typed<'_>] = match &started_at {
            Some(at) => &[(at, Type::TEXT)],
            None => &[],
        };
        s.db.client()
            .query_typed(sql, fence)
            .await
            .map_err(|_| Error::Generation)?
            .first()
            .and_then(|r| r.try_get(0).ok())
            .filter(|g| *g > 0)
            .ok_or(Error::Generation)
    }
    pub(crate) fn member(&self) -> Member<'a> {
        self.member
    }
    /// Gives the pass that starts now a whole cascade budget, and each fact's
    /// deferred work its one run: a recovery step runs its passes back to back on
    /// one target.
    pub(crate) fn begin_pass(&mut self) {
        self.clock.begin_pass();
        self.pass_refreshed = 0;
        self.deferred = Deferred::default();
        self.pass_started = Instant::now();
    }
    pub(crate) fn clock(&self) -> &'a Clock {
        self.clock
    }
    /// What ended the pass: its time, unless the lease went first.
    pub(crate) fn ended(&self, error: Error) -> Error {
        if (self.active)() {
            self.clock.fault(error)
        } else {
            error
        }
    }
    pub fn drained(&self) -> bool {
        self.state == State::Idle
    }
    /// The group's next member reuses this session once the pass has drained.
    pub(super) fn into_session(self) -> Result<Session, Error> {
        match self.state {
            State::Idle if self.abandoned.get() => Err(Error::Overrun),
            State::Idle => Ok(self.session),
            _ => Err(Error::Drain),
        }
    }
    /// Blocked and retrying streams of this subscription after its pass, the
    /// count the incumbent's group runner stops its later orders on.
    pub(super) async fn blocked(&self) -> Result<i64, Error> {
        if self.state != State::Idle {
            return Err(Error::State);
        }
        self.count_blocked(self.member.replay.checkpoint).await
    }
    async fn count_blocked(&self, key: &str) -> Result<i64, Error> {
        let key: [Typed<'_>; 1] = [(&key, Type::TEXT)];
        let blocked = self
            .session
            .db
            .client()
            .query_typed(recovery::BLOCKED, &key);
        let rows = self.read(blocked, Error::Database).await?;
        let blocked = rows.first().ok_or(Error::Database)?.try_get(0);
        blocked.map_err(|_| Error::Database)
    }
    fn guard(&self) -> Result<(), Error> {
        if !(self.active)() {
            Err(Error::Lease)
        } else if self.state == State::Uncertain {
            Err(Error::Drain)
        } else if self.abandoned.get() {
            Err(Error::Overrun)
        } else {
            Ok(())
        }
    }
    /// `limited` ahead of a statement that runs after every write that still waits.
    async fn ready(&self) -> Result<(), Error> {
        self.limited().await?;
        if !self.later.is_empty() {
            self.later.send(self.session.db.client()).await?;
        }
        Ok(())
    }
    /// `guard` ahead of a statement of the open transaction, which gets no more
    /// than the time left.
    async fn limited(&self) -> Result<(), Error> {
        self.guard()?;
        if self.state != State::Open {
            return Err(Error::State);
        }
        self.clock.check()?;
        self.shorten().await
    }
    async fn shorten(&self) -> Result<(), Error> {
        if let Some(timeout) = self.clock.shorten() {
            let shortened = clock::statement(timeout);
            let set = self.session.db.client().batch_execute(&shortened).await;
            set.map_err(|_| Error::Database)?;
        }
        Ok(())
    }
    /// What one read returns, in the open transaction or outside any.
    async fn read<T>(
        &self,
        work: impl Future<Output = Result<T, tokio_postgres::Error>>,
        failed: Error,
    ) -> Result<T, Error> {
        if self.state == State::Open {
            self.ready().await?;
            return work.await.map_err(|_| failed);
        }
        self.guard()?;
        let answer = self.clock.read(work).await;
        self.abandoned.set(answer.is_err());
        answer?.map_err(|_| failed)
    }
    /// What a statement of the open transaction is run with.
    async fn prepared(&self, s: &'static str) -> Result<(&Client, Statement), Error> {
        self.ready().await?;
        let client = self.session.db.client();
        let statement = self.statements.prepare(client, s).await;
        Ok((client, statement.map_err(|_| Error::Database)?))
    }
    /// `exec` of a statement whose types are known here: one round trip.
    async fn exec_typed(&self, s: &str, p: &[Typed<'_>]) -> Result<u64, Error> {
        self.ready().await?;
        let done = self.session.db.client().execute_typed(s, p).await;
        done.map_err(|_| Error::Database)
    }
    async fn exec(&self, s: &'static str, p: &[&(dyn ToSql + Sync)]) -> Result<u64, Error> {
        let (client, statement) = self.prepared(s).await?;
        let done = client.execute(&statement, p).await;
        done.map_err(|_| Error::Database)
    }
    /// The subscription's checkpoint and marker, refused when a crash emptied
    /// rows it applied before its checkpoint first moved. A pass reads this
    /// before its first event and every transaction as it opens, so the zero
    /// marker is always written before an event is applied.
    pub async fn recovery(&self, s: &str, k: &str) -> Result<Option<CheckpointRecoveryRow>, Error> {
        let key: [Typed<'_>; 1] = [(&k, Type::TEXT)];
        let asked = self.session.db.client().query_typed(s, &key);
        let row = checkpoint_row(&self.read(asked, Error::Recovery).await?)?;
        self.refuse_lost_rows(k, row).await?;
        Ok(row)
    }
    /// The second half of `recovery`, for the row that its first half read.
    async fn refuse_lost_rows(
        &self,
        k: &str,
        row: Option<CheckpointRecoveryRow>,
    ) -> Result<(), Error> {
        let intact = !may_have_lost_rows(row);
        if k == self.member.replay.checkpoint {
            self.intact.set(intact);
        }
        if intact {
            return Ok(());
        }
        let key: [Typed<'_>; 1] = [(&k, Type::TEXT)];
        let client = self.session.db.client();
        let lost = client.query_typed(recovery::ZERO_CHECKPOINT_LOST, &key);
        let rows = self.read(lost, Error::Recovery).await?;
        let lost = rows.first().ok_or(Error::Recovery)?.try_get(0);
        match lost.map_err(|_| Error::Recovery)? {
            true => Err(Error::Recovery),
            false => Ok(()),
        }
    }
    async fn start(&mut self) -> Result<(), Error> {
        self.start_with(None).await
    }
    /// Opens a transaction and reads what every one of them is fenced on: the group's
    /// generation and this subscription's checkpoint. `BEGIN`, the two reads and then
    /// `lock`, where the caller's next statement is the checkpoint's lock, are sent together
    /// and run in this order. None of them writes, so nothing is written before the answers
    /// are looked at here, not even if `BEGIN` itself was refused.
    async fn start_with(&mut self, lock: Option<&'static str>) -> Result<(), Error> {
        self.guard()?;
        if self.state != State::Idle {
            return Err(Error::State);
        }
        self.state = State::Uncertain;
        self.may_leave = false;
        self.left.clear();
        self.has_appended = false;
        self.locked = false;
        self.deadline = self
            .member
            .replay
            .transaction_seconds
            .map(|seconds| Instant::now() + Duration::from_secs(seconds.get().into()));
        // The last of two settings holds, so a pass near its end sends no more
        // than any other.
        let configured = self.member.replay.statement_seconds.get().into();
        let begin = match self.clock.opening(Duration::from_secs(configured)) {
            Some(timeout) => format!("{}; {}", self.begin_sql, clock::statement(timeout)),
            None => self.begin_sql.clone(),
        };
        let client = self.session.db.client();
        let key = self.member.replay.checkpoint;
        let row = Cell::new(None);
        let reading = load_checkpoint_recovery_state(key, async |s, k| {
            let rows = client.query_typed(s, &[(&k, Type::TEXT)]).await;
            row.set(checkpoint_row(&rows.map_err(|_| Error::Recovery)?)?);
            Ok::<_, Error>(row.get())
        });
        let locking = async {
            match lock {
                Some(lock) => client
                    .query_typed(lock, &[(&key, Type::TEXT)])
                    .await
                    .map(drop),
                None => Ok(()),
            }
        };
        let started_at = self.started_at.as_deref();
        // In this order: what is polled first is sent first.
        let (begun, generation, checkpoint, locked) = tokio::join!(
            biased;
            client.batch_execute(&begin),
            Self::generation(&self.session, &self.generation_sql, started_at),
            reading,
            locking,
        );
        begun.map_err(|_| Error::Drain)?;
        self.state = State::Open;
        if generation? != self.generation {
            return Err(Error::Generation);
        }
        let checkpoint = checkpoint.map_err(|_| Error::Recovery)?;
        self.refuse_lost_rows(key, row.get())
            .await
            .map_err(|_| Error::Recovery)?;
        if checkpoint.recovery_required {
            return Err(Error::Recovery);
        }
        locked.map_err(|_| Error::Database)?;
        self.locked = lock.is_some();
        self.guard()
    }
    async fn finish(&mut self) -> Result<(), Error> {
        self.guard()?;
        // The ledger's last statement has sent what waited.
        if self.state != State::Open || !self.later.is_empty() {
            return Err(Error::State);
        }
        // What is done is kept, however late. A transaction that a failed statement
        // aborted refuses the timeout, and `commit` finds that out.
        self.clock.closed();
        let _ = self.shorten().await;
        self.statements.close();
        self.state = State::Uncertain;
        let committed = commit(self.session.db.client()).await;
        self.held.ended(match committed {
            Ok(()) => "committed",
            Err(Error::Drain) => "released",
            Err(_) => "rolled_back",
        });
        // Any end that is confirmed leaves nothing to roll back.
        if committed != Err(Error::Drain) {
            self.state = State::Idle;
        }
        committed
    }
    async fn undo(&mut self) -> Result<(), Error> {
        match self.state {
            State::Idle => Ok(()),
            State::Uncertain => Err(Error::Drain),
            State::Open => {
                self.state = State::Uncertain;
                self.later.clear();
                self.statements.close();
                self.session
                    .db
                    .client()
                    .batch_execute("ROLLBACK")
                    .await
                    .map_err(|_| Error::Drain)?;
                self.held.ended("rolled_back");
                self.clock.closed();
                let unsettled = std::mem::take(&mut self.unsettled);
                if self.clock.over() {
                    // The fact is applied again by a later pass, which settles what
                    // still holds it then.
                    self.deferred.take();
                    self.state = State::Idle;
                    return Ok(());
                }
                let mut settled = self.settle_keys(&unsettled).await;
                self.settled = !unsettled.is_empty() && settled.is_ok();
                if let (Ok(()), Some(fact)) = (settled, self.deferred.take()) {
                    settled = self.run_deferred(fact).await;
                    self.settled = settled.is_ok();
                }
                // Both confirm the end of each of their transactions, unless
                // they report a drain.
                if settled != Err(Error::Drain) {
                    self.state = State::Idle;
                }
                settled
            }
        }
    }
    /// Runs what a fact's handler deferred, now that the fact has rolled back.
    async fn run_deferred(&mut self, fact: Fact) -> Result<(), Error> {
        if !(self.active)() {
            return Err(Error::Lease);
        }
        let schedule = Schedule::of_group(&self.member.replay, self.clock.rest());
        let member = self.member;
        let (active, clock) = (self.active, self.clock);
        let active = || active() && !clock.over();
        let mut steps = Steps::of_pass(&schedule, &mut self.session, &active, self.pass_started);
        let result = member.after_rollback(&mut steps, &fact).await;
        drop(steps);
        let result = result.map_err(|error| self.interrupted(error));
        self.deferred.settle(fact, result)
    }
    /// Why work between two transactions ended that may start none once the pass's
    /// time is over: a lease still held was not what stopped it.
    fn interrupted(&self, error: Error) -> Error {
        match error {
            Error::Lease if (self.active)() => Error::Overrun,
            _ => self.clock.fault(error),
        }
    }
    /// Settles the owner keys of a write that has rolled back, with the
    /// terminals on the database that holds them (`Projection::TERMINALS`).
    async fn settle_keys(&self, keys: &[String]) -> Result<(), Error> {
        if keys.is_empty() {
            return Ok(());
        }
        let owner = self.session.db.client();
        let opened;
        let terminals = match self.member.terminals {
            Terminals::Target => owner,
            Terminals::Source => self.source.ok_or(Error::Source)?.0.db.client(),
            Terminals::Context(context) => {
                opened = contexts::open(context).await?;
                opened.db.client()
            }
        };
        let active = || (self.active)() && !self.clock.over();
        for key in keys {
            let settled = predicate::settle(owner, terminals, &active, key).await;
            settled.map_err(|error| self.interrupted(error))?;
        }
        Ok(())
    }
    /// Completes the rebuild this target is fenced on, in one transaction that
    /// first rechecks the generation and the recovery marker of each of the
    /// group's subscriptions (`checkpoints`, this target's among them): refused
    /// while any of their streams is blocked, as the incumbent's rebuild is.
    pub(super) async fn settle_rebuild(&mut self, checkpoints: &[&str]) -> Result<(), Error> {
        let config = self.member.replay;
        let revision = i32::try_from(config.revision).map_err(|_| Error::Identity)?;
        let started_at = self.started_at.clone().ok_or(Error::State)?;
        let complete = self.member.reset.ok_or(Error::Identity)?.complete_sql();
        if !checkpoints.contains(&config.checkpoint) {
            return Err(Error::Identity);
        }
        let r = async {
            self.start().await?;
            for key in checkpoints {
                self.guard()?;
                // `start` rechecked this target's own marker.
                if *key != config.checkpoint
                    && load_checkpoint_recovery_state(key, async |s, k| self.recovery(s, k).await)
                        .await
                        .map_err(|_| Error::Recovery)?
                        .recovery_required
                {
                    return Err(Error::Recovery);
                }
                if self.count_blocked(key).await? != 0 {
                    return Err(Error::State);
                }
            }
            self.guard()?;
            let settled = self
                .exec(
                    complete,
                    &[
                        &config.target,
                        &config.projection,
                        &self.generation,
                        &revision,
                        &started_at,
                    ],
                )
                .await?;
            if settled != 1 {
                return Err(Error::Generation);
            }
            self.exec(
                recovery::SAVE_REVISION,
                &[&config.target, &config.projection, &revision],
            )
            .await?;
            self.finish().await
        }
        .await;
        if r.is_err() {
            self.undo().await?
        }
        r
    }
    async fn write(&mut self, s: &'static str, p: &[&(dyn ToSql + Sync)]) -> Result<(), Error> {
        self.write_all(&[(s, p)]).await
    }
    /// The statements in the open transaction, or in one of their own.
    async fn write_all(
        &mut self,
        statements: &[(&'static str, &[&(dyn ToSql + Sync)])],
    ) -> Result<(), Error> {
        if self.state == State::Open {
            for (s, p) in statements {
                self.exec(s, p).await?;
            }
            return Ok(());
        }
        let r = async {
            self.start().await?;
            for (s, p) in statements {
                self.exec(s, p).await?;
            }
            self.finish().await
        }
        .await;
        if r.is_err() {
            self.undo().await?
        }
        r
    }

    /// One pass refreshes at most one cascade budget of fan-out items, so a
    /// page that mixes events with a full cascade stays inside the pass
    /// deadline. A shared page refreshes none: its incomplete cascade would
    /// roll back with the page and be refreshed again on the individual path.
    async fn project(
        &mut self,
        row: &Fact,
        bounded: bool,
        shared_page: bool,
    ) -> Result<(SubscriptionHandlerProgress, bool), Error> {
        self.limited().await?;
        if let Some(failure) = self.deferred.failure(row) {
            return Err(failure);
        }
        let allowance = match self.member.replay.cascades {
            _ if shared_page => 0,
            Cascades::Bounded { budget } => budget.get().saturating_sub(self.pass_refreshed),
            _ => 0,
        };
        let mut handler = Handler::new(
            self.session.db.client(),
            self.active,
            self.deadline,
            &row.id,
            &self.member.replay,
            bounded,
        )
        .timed(self.clock)
        .reusing(&self.statements, shared_page && !self.member.reaction)
        .gathering(
            (shared_page && !self.member.reaction && !self.member.signals).then_some(&self.later),
        )
        .leaving(self.may_leave, &self.left)
        .with_allowance(allowance)
        .with_source(self.source.map(|s| (s, row)))
        .reacting(self.member.reaction)
        .only_reading(self.member.only_reads)
        .signalling(self.member.signals)
        .following(self.has_appended)
        .telling(self.held.since());
        let applied = self.member.apply(&mut handler, row).await;
        let applied = applied.map_err(|error| self.clock.fault(error));
        let refreshed = handler.refreshed();
        self.has_appended |= handler.has_appended;
        self.unsettled = handler.take_unsettled();
        // A fact that applies clears nothing: the facts before a page's first
        // rejection are applied again, alone, before that rejection is
        // quarantined without calling its handler a second time.
        if matches!(applied, Err(Error::Handler)) {
            self.on_rejection = handler.take_on_rejection();
        }
        if applied.is_err_and(|error| error != Error::Overrun) && handler.deferred {
            self.deferred.ask(row);
        }
        let result = applied.and_then(|()| handler.finish());
        let run = self.may_leave || !self.left.is_empty();
        let result = result.and_then(|done| if run { plain(done) } else { Ok(done) });
        if std::mem::take(&mut self.may_leave) {
            self.left.push(row.clone());
        } else {
            self.left.clear();
        }
        self.pass_refreshed = self.pass_refreshed.saturating_add(refreshed);
        result
    }
}
impl SubscriptionApplicationTransaction<Fact> for Target<'_> {
    type Error = Error;
    async fn begin(&mut self) -> Result<(), Error> {
        self.clock.applying()?;
        let begun = self.start().await;
        begun.map_err(|error| self.clock.fault(error))
    }
    async fn commit(&mut self) -> Result<(), Error> {
        self.finish().await
    }
    async fn rollback(&mut self) -> Result<(), Error> {
        self.undo().await
    }
    fn cleared(&mut self) -> bool {
        std::mem::take(&mut self.settled)
    }
    async fn apply(&mut self, e: &Fact) -> Result<SubscriptionHandlerProgress, Error> {
        self.project(e, true, false)
            .await
            .map(|(progress, _)| progress)
    }
    async fn ledger(&mut self, op: ApplicationOperation<'_>) -> Result<ApplicationReply, Error> {
        let replied = self.record(op).await;
        replied.map_err(|error| self.clock.fault(error))
    }
    async fn ledger_all(
        &mut self,
        ops: &[ApplicationOperation<'_>],
    ) -> Result<Vec<ApplicationReply>, Error> {
        let replied = self.record_all(ops).await;
        replied.map_err(|error| self.clock.fault(error))
    }
}
impl Target<'_> {
    async fn record(&self, op: ApplicationOperation<'_>) -> Result<ApplicationReply, Error> {
        self.ready().await?;
        send(self.session.db.client(), None, op).await
    }
    /// Sends the operations one behind the other, `TOGETHER` at a time without waiting for the
    /// answers in between. Each such group shares the time that is left when it is sent. After
    /// one that fails PostgreSQL refuses the rest, so the first that failed says why.
    async fn record_all(
        &self,
        ops: &[ApplicationOperation<'_>],
    ) -> Result<Vec<ApplicationReply>, Error> {
        let mut replies = Vec::with_capacity(ops.len());
        for ops in ops.chunks(TOGETHER) {
            let statement = if ops.len() > FEW {
                if ops.iter().any(|op| op.statement() != ops[0].statement()) {
                    return Err(Error::State);
                }
                Some(self.prepared(ops[0].statement()).await?.1)
            } else {
                self.ready().await?;
                None
            };
            let client = self.session.db.client();
            let sent = ops.iter().map(|op| send(client, statement.as_ref(), *op));
            for reply in together(sent).await {
                replies.push(reply?);
            }
        }
        Ok(replies)
    }
}
/// How many of the ledger's statements go out at once: few enough that they usually
/// end soon after the time they were given.
const TOGETHER: usize = 50;
/// Up to how many of them each bring their text along, unnamed. For more of one kind it
/// costs less to prepare the text first, a round trip, than to have it read every time.
const FEW: usize = 8;
/// The one row a checkpoint and its marker are read as.
fn checkpoint_row(rows: &[Row]) -> Result<Option<CheckpointRecoveryRow>, Error> {
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(CheckpointRecoveryRow {
        last_global_position: row.try_get(0).map_err(|_| Error::Recovery)?,
        recovery_global_position: row.try_get(1).map_err(|_| Error::Recovery)?,
    }))
}
fn values<'a>(params: &[Typed<'a>]) -> Vec<&'a (dyn ToSql + Sync)> {
    params.iter().map(|(value, _)| *value).collect()
}
/// Runs the operation, by its statement if that is prepared.
async fn send(
    client: &Client,
    statement: Option<&Statement>,
    op: ApplicationOperation<'_>,
) -> Result<ApplicationReply, Error> {
    use ApplicationOperation::*;
    let status = async |p: &[Typed<'_>]| {
        let rows = match statement {
            Some(statement) => client.query(statement, &values(p)).await,
            None => client.query_typed(op.statement(), p).await,
        };
        let status = rows.and_then(|rows| rows.first().map(|row| row.try_get(0)).transpose());
        status
            .map(ApplicationReply::Status)
            .map_err(|_| Error::Database)
    };
    let affected = async |p: &[Typed<'_>]| {
        let rows = match statement {
            Some(statement) => client.execute(statement, &values(p)).await,
            None => client.execute_typed(op.statement(), p).await,
        };
        rows.map(ApplicationReply::Affected)
            .map_err(|_| Error::Database)
    };
    match op {
        Insert {
            key,
            event: e,
            lease: l,
        } => {
            status(&[
                (&key, Type::TEXT),
                (&e.id, Type::TEXT),
                (&e.stream_id, Type::TEXT),
                (&e.stream_version, Type::INT8),
                (&e.global_position, Type::INT8),
                (&e.event_type, Type::TEXT),
                (&l.owner_id, Type::TEXT),
                (&l.fencing_token, Type::INT8),
            ])
            .await
        }
        Lock { key, event_id } => status(&[(&key, Type::TEXT), (&event_id, Type::TEXT)]).await,
        Reclaim {
            key,
            event_id,
            lease: l,
        } => {
            affected(&[
                (&key, Type::TEXT),
                (&event_id, Type::TEXT),
                (&l.owner_id, Type::TEXT),
                (&l.fencing_token, Type::INT8),
            ])
            .await
        }
        Complete {
            key,
            event_id,
            token,
            completion: c,
        } => {
            affected(&[
                (&key, Type::TEXT),
                (&event_id, Type::TEXT),
                (&c.status(), Type::TEXT),
                (&c.error_message(), Type::TEXT),
                (&token, Type::INT8),
                (&c.output_positions(), Type::INT8_ARRAY),
            ])
            .await
        }
        ClearCascade { key, event_id } => {
            affected(&[(&key, Type::TEXT), (&event_id, Type::TEXT)]).await
        }
    }
}
impl SubscriptionStreamTarget<Fact> for Target<'_> {
    async fn read_blocked_stream(
        &mut self,
        s: &'static str,
        key: &str,
        id: &str,
    ) -> Result<Option<BlockedStreamRow>, Error> {
        let params: [Typed<'_>; 2] = [(&key, Type::TEXT), (&id, Type::TEXT)];
        let asked = self.session.db.client().query_typed(s, &params);
        let read = self.read(asked, Error::Database).await;
        read.map_err(|error| self.clock.fault(error))?
            .first()
            .map(|r| {
                Ok(BlockedStreamRow {
                    projection_key: r.try_get(0)?,
                    stream_id: r.try_get(1)?,
                    first_blocked_global_position: r.try_get(2)?,
                    first_blocked_stream_version: r.try_get(3)?,
                    last_seen_global_position: r.try_get(4)?,
                    deferred_event_count: i64::from(r.try_get::<_, i32>(5)?),
                    state: r.try_get(6)?,
                })
            })
            .transpose()
            .map_err(|_: tokio_postgres::Error| Error::Database)
    }
    async fn record_deferred(
        &mut self,
        s: &'static str,
        k: &str,
        id: &str,
        pos: i64,
        version: i64,
    ) -> Result<(), Error> {
        let deferred = self.write(s, &[&k, &id, &pos, &version]).await;
        deferred.map_err(|error| self.clock.fault(error))
    }
}
impl SubscriptionStreamRetryTarget<Fact> for Target<'_> {
    async fn applied_events(
        &mut self,
        s: &'static str,
        k: &str,
        ids: &[&str],
    ) -> Result<Vec<String>, Error> {
        if self.state != State::Idle {
            return Err(Error::State);
        }
        let params: [&(dyn ToSql + Sync); 2] = [&k, &ids];
        let client = self.session.db.client();
        self.read(client.query(s, &params), Error::Database)
            .await?
            .iter()
            .map(|r| r.try_get(0))
            .collect::<Result<_, tokio_postgres::Error>>()
            .map_err(|_| Error::Database)
    }
    async fn write_stream_state(
        &mut self,
        statements: [&'static str; 2],
        k: &str,
        id: &str,
    ) -> Result<(), Error> {
        if self.state != State::Idle {
            return Err(Error::State);
        }
        let r = async {
            self.start().await?;
            for s in statements {
                self.exec(s, &[&k, &id]).await?;
            }
            self.finish().await
        }
        .await;
        if r.is_err() {
            self.undo().await?
        }
        r
    }
}
impl SubscriptionBatchTarget<Fact> for Target<'_> {
    async fn blocked_streams(
        &mut self,
        s: &'static str,
        k: &str,
        ids: &[&str],
    ) -> Result<HashSet<String>, Error> {
        let ids = ids
            .iter()
            .copied()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let params: [Typed<'_>; 2] = [(&k, Type::TEXT), (&ids, Type::TEXT_ARRAY)];
        let asked = self.session.db.client().query_typed(s, &params);
        let read = self.read(asked, Error::Database);
        read.await
            .map_err(|error| self.clock.fault(error))?
            .iter()
            .map(|r| r.try_get(0).map_err(|_| Error::Database))
            .collect()
    }
    async fn unclaim(
        &mut self,
        s: &'static str,
        key: &str,
        events: &[&str],
        fencing_token: i64,
    ) -> Result<u64, Error> {
        let params: [Typed<'_>; 3] = [
            (&key, Type::TEXT),
            (&events, Type::TEXT_ARRAY),
            (&fencing_token, Type::INT8),
        ];
        let deleted = self.exec_typed(s, &params).await;
        deleted.map_err(|error| self.clock.fault(error))
    }
    async fn defer(
        &mut self,
        s: &'static str,
        k: &str,
        e: ApplicationEvent<'_>,
    ) -> Result<(), Error> {
        self.record_deferred(s, k, e.stream_id, e.global_position, e.stream_version)
            .await
    }
    fn leaves_across_streams(&self) -> bool {
        self.member.across_streams
    }
    /// Past the page's time to start events, a fact does its own work, so that the
    /// page can end with it.
    fn leave_to_next(&mut self, event: &Fact, next: &Fact) {
        self.may_leave = self.member.leaves(event, next) && self.clock.may_start(true);
    }
    fn owes_next(&self) -> bool {
        !self.left.is_empty()
    }
    fn must_part(&mut self) -> bool {
        self.later.failed()
    }
    async fn apply_in_page(
        &mut self,
        e: &Fact,
        bounded: bool,
        shared_page: bool,
    ) -> Result<(SubscriptionHandlerProgress, bool), Error> {
        self.project(e, bounded, shared_page).await
    }
}
impl SubscriptionPoisonTarget<Fact> for Target<'_> {
    async fn upsert_poison_event(
        &mut self,
        s: &'static str,
        p: SubscriptionPoison<'_>,
        e: ApplicationEvent<'_>,
    ) -> Result<(), Error> {
        let poison: &[&(dyn ToSql + Sync)] = &[
            &p.projection_key,
            &e.id,
            &p.projection_name,
            &p.target_context_name,
            &p.source_context_name,
            &p.subscription_version,
            &e.stream_id,
            &e.stream_version,
            &e.event_type,
            &e.global_position,
            &p.message,
            &p.stack,
        ];
        let kept = self.on_rejection.take_if(|kept| kept.event == e.id);
        let Some(kept) = kept else {
            return self.write(s, poison).await;
        };
        let values: Vec<&(dyn ToSql + Sync)> = kept.values.iter().map(|v| v as _).collect();
        self.write_all(&[(s, poison), (kept.sql, &values)]).await
    }
    async fn upsert_poison_blocked_stream(
        &mut self,
        s: &'static str,
        k: &str,
        id: &str,
        pos: i64,
        ver: i64,
    ) -> Result<(), Error> {
        self.write(s, &[&k, &id, &pos, &ver]).await
    }
}
impl SubscriptionPageTarget<Fact> for Target<'_> {
    fn may_start(&mut self, shared_page: bool) -> bool {
        self.clock.may_start(shared_page)
    }
    async fn write_checkpoint(&mut self, op: CheckpointOperation<'_>) -> Result<u64, Error> {
        let s = op.statement();
        match op {
            // The lock is the next statement in any case, unless the checkpoint is still to
            // be looked at (`refuse_lost_rows`), which comes before it.
            CheckpointOperation::Begin => {
                let lock = CheckpointOperation::Lock(self.member.replay.checkpoint).statement();
                let lock = self.intact.get().then_some(lock);
                self.start_with(lock).await.map(|_| 0)
            }
            CheckpointOperation::Commit => self.finish().await.map(|_| 0),
            CheckpointOperation::Rollback => self.undo().await.map(|_| 0),
            CheckpointOperation::Lock(k) if self.locked && k == self.member.replay.checkpoint => {
                self.guard().map(|()| 1)
            }
            CheckpointOperation::Lock(k) => self.exec_typed(s, &[(&k, Type::TEXT)]).await,
            CheckpointOperation::Save(b) => {
                self.exec_typed(
                    s,
                    &[
                        (&b.key, Type::TEXT),
                        (&b.projection, Type::TEXT),
                        (&b.source_context, Type::TEXT),
                        (&b.subscription_version, Type::INT4),
                        (&b.global_position, Type::INT8),
                        (&b.owner, Type::TEXT),
                        (&b.fencing_token, Type::INT8),
                    ],
                )
                .await
            }
        }
    }
    async fn read_application_age_ms(
        &mut self,
        sql: &'static str,
        key: &str,
        event: &str,
    ) -> Result<Option<f64>, Error> {
        if matches!(self.member.replay.cascades, Cascades::Disabled)
            && self.member.replay.checkpoint_stride.get() != 1
        {
            return Err(Error::State);
        }
        // EXTRACT returns numeric; use the runtime's statement with a float8 projection.
        let query = format!("SELECT age_ms::float8 FROM ({sql}) AS elapsed");
        let params: [Typed<'_>; 2] = [(&key, Type::TEXT), (&event, Type::TEXT)];
        let asked = self.session.db.client().query_typed(&query, &params);
        self.read(asked, Error::Database)
            .await?
            .first()
            .map(|row| row.try_get(0).map_err(|_| Error::Database))
            .transpose()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fact_with_a_cascade_shares_no_work_with_its_neighbours() {
        let complete = || SubscriptionHandlerProgress::Complete {
            output_global_positions: None,
        };
        let cut = SubscriptionHandlerProgress::CascadeIncomplete { refreshed: 0 };
        assert!(plain((complete(), false)).is_ok());
        assert!(matches!(plain((complete(), true)), Err(Error::State)));
        assert!(matches!(plain((cut, true)), Err(Error::State)));
    }
}
