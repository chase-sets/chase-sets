//! A bounded pool of verified connections to one context's database.
//!
//! Every statement is sent unnamed with its parameter types, in one exchange, so a pooler that
//! gives each transaction another server connection serves it too. A connection goes back only when
//! it holds nothing of its last use: one given up in the middle of a statement or a transaction is
//! closed, which rolls the transaction back. The server first works on a statement it was sent to its
//! end, so such a connection counts among the pool's until it has ended.

use crate::room::{self, Counted, Rows, Weight, give_up};
use chase_sets_managed_postgres::{ManagedClient, PeerLoss, connect_noticing};
use futures_core::Stream;
use std::{
    fmt,
    future::poll_fn,
    pin::pin,
    sync::{Arc, Mutex, OnceLock, PoisonError},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_postgres::{
    Row, SimpleQueryMessage, SimpleQueryRow,
    types::{FromSql, ToSql, Type},
};

/// A slot is a large part of a small pool, so a server that vanished, as one does in a failover, is
/// to give its slots back in about a minute.
const PEER_LOSS: PeerLoss = PeerLoss {
    quiet: Duration::from_secs(30),
    probe_every: Duration::from_secs(10),
    probes: 3,
};

/// `DATABASE_POOL_MAX` and its `_TIMEOUT_MS` companions.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Limits {
    pub connections: usize,
    pub idle: Duration,
    /// For a connection to come free or be made.
    pub wait: Duration,
    /// After which the server ends a transaction that asks nothing. None is the server's own.
    pub idle_transaction: Option<Duration>,
}

/// Why a statement failed. Never the server's own text, which may quote a value.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DbError {
    /// No connection came free, or none could be made, in time. Nothing was sent.
    Unavailable,
    /// The server refused the statement, with its SQLSTATE. It had no effect.
    Refused(String),
    /// The connection failed or the server ended it. Whether the statement had an effect is unknown.
    Lost,
    /// A column does not hold what it is read as.
    Column,
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable => f.write_str("no database connection in time"),
            Self::Refused(code) => write!(f, "refused by the database ({code})"),
            Self::Lost => f.write_str("the database connection failed"),
            Self::Column => f.write_str("a column holds another type than it is read as"),
        }
    }
}

impl std::error::Error for DbError {}

impl From<tokio_postgres::Error> for DbError {
    fn from(error: tokio_postgres::Error) -> Self {
        failure(error.code().map(tokio_postgres::error::SqlState::code))
    }
}

/// What a failed statement means, by its SQLSTATE. Class 08 is the connection's failure, and 57P01
/// to 57P03 are a server ending the session, perhaps after it stored what was asked. Both say as
/// little about the statement as no code at all.
fn failure(code: Option<&str>) -> DbError {
    match code {
        None | Some("57P01" | "57P02" | "57P03") => DbError::Lost,
        Some(code) if code.starts_with("08") => DbError::Lost,
        Some(code) => DbError::Refused(code.to_owned()),
    }
}

struct Connection {
    client: ManagedClient,
    /// Also held by the task that drives the connection. A slot put here comes free when the
    /// connection has ended.
    until_ended: Arc<OnceLock<OwnedSemaphorePermit>>,
}

impl Connection {
    async fn open(target: &str) -> Result<Self, DbError> {
        let (client, driver) = connect_noticing(target, PEER_LOSS)
            .await
            .map_err(|_| DbError::Unavailable)?;
        let until_ended = Arc::new(OnceLock::new());
        let held = until_ended.clone();
        // It ends with the client once the last statement is answered, or with the connection.
        tokio::spawn(async move {
            let _ = driver.await;
            drop(held);
        });
        Ok(Self {
            client,
            until_ended,
        })
    }

    fn is_closed(&self) -> bool {
        self.client.client().is_closed()
    }
}

struct Shared {
    target: String,
    limits: Limits,
    slots: Arc<Semaphore>,
    /// Most recently used last.
    spare: Mutex<Vec<(Connection, Instant)>>,
}

/// Connections are made when first needed, so a pool can exist before its database answers.
#[derive(Clone)]
pub struct Pool {
    shared: Arc<Shared>,
    wakes: Option<&'static str>,
}

impl Pool {
    pub fn new(target: impl Into<String>, limits: Limits) -> Self {
        let slots = Arc::new(Semaphore::new(limits.connections.max(1)));
        let shared = Shared {
            target: target.into(),
            limits,
            slots,
            spare: Mutex::default(),
        };
        Self {
            shared: Arc::new(shared),
            wakes: None,
        }
    }

    /// The same connections for the context that owns the database, whose appends then wake what
    /// follows them. Without a context an append wakes nothing.
    #[must_use]
    pub fn waking(self, context: &'static str) -> Self {
        Self {
            wakes: Some(context),
            ..self
        }
    }

    /// The context the appends made here are announced for.
    pub fn wakes(&self) -> Option<&'static str> {
        self.wakes
    }

    /// Whether both take from the same connections, as contexts of one database do. Whoever holds one of
    /// them must not wait for another.
    pub fn shares_connections_with(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.shared, &other.shared)
    }

    /// How many connections there can be at once.
    pub fn connections(&self) -> usize {
        self.shared.limits.connections.max(1)
    }

    /// A connection for one use, kept until it is dropped.
    pub async fn session(&self) -> Result<Session, DbError> {
        let shared = &self.shared;
        let mut has_waited = false;
        let open = async {
            let slot = match shared.slots.clone().try_acquire_owned() {
                Ok(slot) => slot,
                Err(_) => {
                    has_waited = true;
                    let slot = shared.slots.clone().acquire_owned().await;
                    slot.map_err(|_| DbError::Unavailable)?
                }
            };
            let connection = match shared.spare() {
                Some(connection) => connection,
                None => Connection::open(&shared.target).await?,
            };
            Ok(Session {
                held: Some((connection, slot)),
                shared: shared.clone(),
                wakes: self.wakes,
                state: State::Clear,
            })
        };
        let opened = tokio::time::timeout(shared.limits.wait, open).await;
        opened.unwrap_or_else(|_| {
            // Others had them all, if perhaps not to the end of the time.
            if has_waited {
                room::finds_no_connection();
            }
            Err(DbError::Unavailable)
        })
    }

    /// Whether the database answers a statement now.
    pub async fn ready(&self) -> bool {
        match self.session().await {
            Ok(mut session) => session.query("SELECT 1", &[]).await.is_ok(),
            Err(_) => false,
        }
    }
}

impl Shared {
    fn spare(&self) -> Option<Connection> {
        let mut spare = self.spare.lock().unwrap_or_else(PoisonError::into_inner);
        spare.retain(|(connection, since)| {
            !connection.is_closed() && since.elapsed() < self.limits.idle
        });
        spare.pop().map(|(connection, _)| connection)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum State {
    /// Nothing of this use is left on the connection.
    Clear,
    /// A transaction is open and every statement in it succeeded.
    Open,
    /// A statement in the open transaction failed, so it can only roll back.
    Failed,
    /// A statement has been sent and its answer not read.
    Busy,
}

/// A parameter and the type its placeholder has.
pub type Param<'a> = (&'a (dyn ToSql + Sync), Type);

/// One column of a row.
pub fn column<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, DbError> {
    row.try_get(at).map_err(|_| DbError::Column)
}

pub struct Session {
    held: Option<(Connection, OwnedSemaphorePermit)>,
    shared: Arc<Shared>,
    pub(crate) wakes: Option<&'static str>,
    state: State,
}

impl Session {
    fn client(&self) -> &tokio_postgres::Client {
        let (connection, _) = self
            .held
            .as_ref()
            .expect("held until the session is dropped");
        connection.client.client()
    }

    /// Notes a statement that is stored as soon as it has run. One that only reads stores nothing here,
    /// and one in a transaction only with its commit.
    fn sends(&self, sql: &str) {
        if self.state == State::Clear && !only_reads(sql) {
            room::sends();
        }
    }

    /// Runs one exchange, leaving the session `Busy` if its caller gives up before the answer.
    async fn exchange<T>(
        &mut self,
        ask: impl AsyncFnOnce(&tokio_postgres::Client) -> Result<T, tokio_postgres::Error>,
        then: State,
    ) -> Result<T, DbError> {
        let before = std::mem::replace(&mut self.state, State::Busy);
        let answer = ask(self.client()).await.map_err(DbError::from);
        self.state = match (&answer, before) {
            (Ok(_), _) => then,
            (Err(DbError::Refused(_)), State::Clear) => State::Clear,
            (Err(DbError::Refused(_)), _) => State::Failed,
            // A lost connection is not spare, whatever it was doing.
            (Err(_), _) => State::Busy,
        };
        answer
    }

    /// The rows count towards what the host's requests may hold, where it says how much that is. A
    /// write for whose rows there is no room is told that the statement is [`DbError::Lost`].
    pub async fn query(&mut self, sql: &str, params: &[Param<'_>]) -> Result<Vec<Row>, DbError> {
        self.query_weighing(sql, params, Weight::ANSWER).await
    }

    /// The same for the events of whole histories, which are folded into something smaller.
    pub async fn query_history(
        &mut self,
        sql: &str,
        params: &[Param<'_>],
    ) -> Result<Vec<Row>, DbError> {
        self.query_weighing(sql, params, Weight::HISTORY).await
    }

    /// The same for rows that are read once into something small. `make` drops them, and they count
    /// until it has.
    pub async fn query_into<T>(
        &mut self,
        sql: &str,
        params: &[Param<'_>],
        make: impl FnOnce(Vec<Row>) -> T,
    ) -> Result<T, DbError> {
        let (rows, cost) = self.query_costing(sql, params, Weight::PASSING).await?;
        let made = make(rows);
        room::gives_back(cost);
        Ok(made)
    }

    pub(crate) async fn query_weighing(
        &mut self,
        sql: &str,
        params: &[Param<'_>],
        weight: Weight,
    ) -> Result<Vec<Row>, DbError> {
        let (rows, _) = self.query_costing(sql, params, weight).await?;
        Ok(rows)
    }

    /// The rows, and what they are counted for.
    async fn query_costing(
        &mut self,
        sql: &str,
        params: &[Param<'_>],
        weight: Weight,
    ) -> Result<(Vec<Row>, usize), DbError> {
        self.sends(sql);
        let then = self.state;
        let ask = async |client: &tokio_postgres::Client| {
            let given = params.iter().map(|(value, ty)| (*value, ty.clone()));
            let mut rows = pin!(client.query_typed_raw(sql, given).await?);
            let mut counted = Counted::new(sql, params, weight);
            while let Some(row) = poll_fn(|cx| rows.as_mut().poll_next(cx)).await {
                if !counted.push(row?).await {
                    return Ok(Rows::Refused);
                }
            }
            Ok(counted.end().await)
        };
        match self.exchange(ask, then).await? {
            Rows::All(rows, cost) => Ok((rows, cost)),
            Rows::Short => match give_up().await {},
            Rows::Refused => {
                self.state = State::Busy;
                tracing::warn!(
                    r#type = "event-store.no-room",
                    mib = room::counted(),
                    "A write was ended for the size of what it reads."
                );
                Err(DbError::Lost)
            }
        }
    }

    /// The number of rows the statement wrote.
    pub async fn execute(&mut self, sql: &str, params: &[Param<'_>]) -> Result<u64, DbError> {
        self.sends(sql);
        let then = self.state;
        self.exchange(async |client| client.execute_typed(sql, params).await, then)
            .await
    }

    /// Sends several statements as one message, which is one transaction unless one is open, and
    /// returns their rows as text. A `SET LOCAL` in it ends with it. It takes no parameters, so
    /// `sql` may hold constants and numbers and never a text from a request or a row, and nothing that
    /// ends a transaction that is open.
    pub async fn batch(&mut self, sql: &str) -> Result<Vec<SimpleQueryRow>, DbError> {
        // It may hold several, of any kind. In a transaction they are stored with its commit.
        if self.state == State::Clear {
            room::sends();
        }
        let then = self.state;
        let answers = self
            .exchange(async |client| client.simple_query(sql).await, then)
            .await?;
        let rows = answers.into_iter().filter_map(|answer| match answer {
            SimpleQueryMessage::Row(row) => Some(row),
            _ => None,
        });
        Ok(rows.collect())
    }

    /// Opens a transaction. Dropping the session before [`Session::commit`] rolls it back.
    pub async fn begin(&mut self) -> Result<(), DbError> {
        if self.state != State::Clear {
            return Err(DbError::Refused("25001".into()));
        }
        let mut begin = String::from("BEGIN");
        if let Some(limit) = self.shared.limits.idle_transaction {
            begin.push_str(&format!(
                "; SET LOCAL idle_in_transaction_session_timeout = {}",
                limit.as_millis().max(1)
            ));
        }
        let begun = self
            .exchange(
                async |client| client.batch_execute(&begin).await,
                State::Open,
            )
            .await;
        if matches!(begun, Err(DbError::Refused(_))) {
            // BEGIN may have been taken and only the setting refused.
            self.state = State::Failed;
        }
        begun
    }

    /// `Refused` is a transaction that did not happen. `Lost` is one that may have.
    pub async fn commit(&mut self) -> Result<(), DbError> {
        if self.state != State::Open {
            // PostgreSQL answers a COMMIT of a failed transaction by rolling back without an error.
            return Err(DbError::Refused("25P02".into()));
        }
        room::sends();
        let answer = self
            .exchange(
                async |client| client.batch_execute("COMMIT").await,
                State::Clear,
            )
            .await;
        if matches!(answer, Err(DbError::Refused(_))) {
            // A refused COMMIT ended the transaction.
            self.state = State::Clear;
        }
        answer
    }

    pub async fn rollback(&mut self) -> Result<(), DbError> {
        if self.state == State::Clear {
            return Ok(());
        }
        self.exchange(
            async |client| client.batch_execute("ROLLBACK").await,
            State::Clear,
        )
        .await
    }

    /// Lends the connection of the open transaction to work that asks a client of the driver's own,
    /// as what the worker's runners do in a transaction. The session comes back with what the work
    /// said, still to be committed; after an error it can only roll back.
    ///
    /// The work has a thread of its own, since a runner's work stays on one. Its second argument says
    /// whether anybody still waits for it, which it asks before each statement. Once nobody does, the
    /// connection is closed when the work has ended.
    ///
    /// The transaction's commit is not the work's. What the work reads does not count towards what the
    /// host's requests may hold, and no statement it prepares may outlive it. Nor may it say it went well
    /// after a statement of its own failed: the transaction is lost then, though its commit is no error.
    pub async fn lend<T, E, F>(mut self, work: F) -> Result<(Self, Result<T, E>), DbError>
    where
        T: Send + 'static,
        E: Send + 'static,
        F: AsyncFnOnce(&tokio_postgres::Client, &dyn Fn() -> bool) -> Result<T, E> + Send + 'static,
    {
        let (gone, awaited) = tokio::sync::oneshot::channel::<()>();
        let runtime = tokio::runtime::Handle::current();
        let lent = tokio::task::spawn_blocking(move || {
            let is_awaited = || !gone.is_closed();
            let done = runtime.block_on(self.lend_here(&is_awaited, work));
            done.map(|done| (self, done))
        });
        let lent = lent.await.unwrap_or(Err(DbError::Lost));
        drop(awaited);
        lent
    }

    /// [`Session::lend`] to work that stays on this thread, for a caller that has one of its own and
    /// whose work borrows.
    pub async fn lend_here<T, E>(
        &mut self,
        is_awaited: &dyn Fn() -> bool,
        work: impl AsyncFnOnce(&tokio_postgres::Client, &dyn Fn() -> bool) -> Result<T, E>,
    ) -> Result<Result<T, E>, DbError> {
        if self.state != State::Open {
            return Err(DbError::Refused("25P01".into()));
        }
        // A panic in the work leaves it so, and the connection is closed.
        self.state = State::Busy;
        let done = work(self.client(), is_awaited).await;
        self.state = match &done {
            Ok(_) => State::Open,
            Err(_) => State::Failed,
        };
        Ok(done)
    }

    pub(crate) fn in_transaction(&self) -> bool {
        self.state == State::Open
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let Some((connection, slot)) = self.held.take() else {
            return;
        };
        if self.state == State::Clear && !connection.is_closed() {
            self.shared
                .spare
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push((connection, Instant::now()));
        } else {
            // Nothing else puts one here, and a connection that is given up is never used again.
            let _ = connection.until_ended.set(slot);
        }
    }
}

/// Whether a statement begins with `SELECT`, or with `WITH` and nowhere has a word that changes rows. Such a word
/// counts wherever it stands, so a read that locks its rows is taken for a change. A function that stores something
/// is not seen: a statement that calls one has to run in a transaction.
fn only_reads(sql: &str) -> bool {
    let sql = sql.trim_start();
    let mut words = sql.split(|next: char| !next.is_ascii_alphanumeric() && next != '_');
    let changes = |word: &str| {
        let changes = ["INSERT", "UPDATE", "DELETE", "MERGE"];
        changes
            .iter()
            .any(|change| word.eq_ignore_ascii_case(change))
    };
    sql.starts_with("SELECT") || words.next() == Some("WITH") && !words.any(changes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_or_ended_connection_is_lost_whether_or_not_it_has_a_code() {
        assert_eq!(failure(None), DbError::Lost);
        for code in [
            "08000", "08003", "08006", "08P01", "57P01", "57P02", "57P03",
        ] {
            assert_eq!(failure(Some(code)), DbError::Lost, "{code}");
        }
        for code in ["23505", "40001", "57014"] {
            assert_eq!(failure(Some(code)), DbError::Refused(code.into()));
        }
    }

    #[test]
    fn a_statement_only_reads_if_nothing_in_it_changes_rows() {
        for sql in [
            "SELECT 1",
            "\n  SELECT updated_at FROM pages",
            "WITH a AS (SELECT 1) SELECT * FROM a",
            "\n WITH a AS (\n SELECT deleted, last_update FROM pages) SELECT inserted FROM a",
        ] {
            assert!(only_reads(sql), "{sql}");
        }
        for sql in [
            "",
            "INSERT INTO pages VALUES (1)",
            "UPDATE pages SET a = 1",
            "WITHIN",
            "WITH a AS (DELETE FROM pages RETURNING *) SELECT * FROM a",
            "WITH a AS (SELECT 1)\ninsert into pages SELECT * FROM a",
            "WITH a AS (SELECT 1) UPDATE pages SET a = 1",
            "WITH a AS (SELECT 1) MERGE INTO pages USING a ON true WHEN MATCHED THEN DO NOTHING",
            "WITH a AS (SELECT 1 FROM pages FOR UPDATE) SELECT * FROM a",
            "CALL something()",
        ] {
            assert!(!only_reads(sql), "{sql}");
        }
    }

    #[test]
    fn a_context_s_name_is_put_on_the_connections_it_shares() {
        let limits = Limits {
            connections: 1,
            idle: Duration::from_secs(1),
            wait: Duration::from_secs(1),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let waking = pool.clone().waking("catalog");
        assert_eq!((pool.wakes(), waking.wakes()), (None, Some("catalog")));
        assert!(Arc::ptr_eq(&pool.shared, &waking.shared));
    }
}
