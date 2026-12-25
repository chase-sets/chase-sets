//! A bounded pool of verified connections to one context's database.
//!
//! Every statement is sent unnamed with its parameter types, in one exchange, so a pooler that
//! gives each transaction another server connection serves it too. A connection goes back only when
//! it holds nothing of its last use: one given up in the middle of a statement or a transaction is
//! closed, which rolls the transaction back.

use chase_sets_managed_postgres::{ManagedClient, connect};
use std::{
    fmt,
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql, Type},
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
    /// The connection failed. Whether the statement had an effect is unknown.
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

/// What a failed statement means, by its SQLSTATE. Class 08 is the connection's failure, whoever
/// reports it, so it says as little about the statement as no code at all.
fn failure(code: Option<&str>) -> DbError {
    match code {
        Some(code) if !code.starts_with("08") => DbError::Refused(code.to_owned()),
        _ => DbError::Lost,
    }
}

/// What the answer to a COMMIT means, and what it leaves on the connection. A server that ends the
/// session (57P01 to 57P03) may have stored the transaction first. Any other refusal ended it.
fn settled(answer: Result<(), DbError>) -> (Result<(), DbError>, State) {
    match answer {
        Err(DbError::Refused(code)) if ["57P01", "57P02", "57P03"].contains(&code.as_str()) => {
            (Err(DbError::Lost), State::Busy)
        }
        Ok(()) | Err(DbError::Refused(_)) => (answer, State::Clear),
        Err(_) => (answer, State::Busy),
    }
}

struct Shared {
    target: String,
    limits: Limits,
    slots: Arc<Semaphore>,
    /// Most recently used last.
    spare: Mutex<Vec<(ManagedClient, Instant)>>,
}

/// Connections are made when first needed, so a pool can exist before its database answers.
#[derive(Clone)]
pub struct Pool(Arc<Shared>);

impl Pool {
    pub fn new(target: impl Into<String>, limits: Limits) -> Self {
        let slots = Arc::new(Semaphore::new(limits.connections.max(1)));
        Self(Arc::new(Shared {
            target: target.into(),
            limits,
            slots,
            spare: Mutex::default(),
        }))
    }

    /// A connection for one use, kept until it is dropped.
    pub async fn session(&self) -> Result<Session, DbError> {
        let shared = &self.0;
        let open = async {
            let slot = shared
                .slots
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| DbError::Unavailable)?;
            let client = match shared.spare() {
                Some(client) => client,
                None => {
                    let (client, driver) = connect(&shared.target)
                        .await
                        .map_err(|_| DbError::Unavailable)?;
                    // It ends with the client, or with the connection.
                    tokio::spawn(driver);
                    client
                }
            };
            Ok(Session {
                client: Some(client),
                shared: shared.clone(),
                state: State::Clear,
                _slot: slot,
            })
        };
        tokio::time::timeout(shared.limits.wait, open)
            .await
            .map_err(|_| DbError::Unavailable)?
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
    fn spare(&self) -> Option<ManagedClient> {
        let mut spare = self.spare.lock().unwrap_or_else(PoisonError::into_inner);
        spare.retain(|(client, since)| {
            !client.client().is_closed() && since.elapsed() < self.limits.idle
        });
        spare.pop().map(|(client, _)| client)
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
    client: Option<ManagedClient>,
    shared: Arc<Shared>,
    state: State,
    _slot: OwnedSemaphorePermit,
}

impl Session {
    fn client(&self) -> &tokio_postgres::Client {
        self.client
            .as_ref()
            .expect("held until the session is dropped")
            .client()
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

    pub async fn query(&mut self, sql: &str, params: &[Param<'_>]) -> Result<Vec<Row>, DbError> {
        let then = self.state;
        self.exchange(async |client| client.query_typed(sql, params).await, then)
            .await
    }

    /// The number of rows the statement wrote.
    pub async fn execute(&mut self, sql: &str, params: &[Param<'_>]) -> Result<u64, DbError> {
        let then = self.state;
        self.exchange(async |client| client.execute_typed(sql, params).await, then)
            .await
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
        let answer = self
            .exchange(
                async |client| client.batch_execute("COMMIT").await,
                State::Clear,
            )
            .await;
        let (committed, state) = settled(answer);
        self.state = state;
        committed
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

    pub(crate) fn in_transaction(&self) -> bool {
        self.state == State::Open
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Some(client) = self.client.take()
            && self.state == State::Clear
            && !client.client().is_closed()
        {
            self.shared
                .spare
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push((client, Instant::now()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refused(code: &str) -> DbError {
        DbError::Refused(code.into())
    }

    #[test]
    fn a_failed_connection_is_lost_whether_or_not_it_has_a_code() {
        assert_eq!(failure(None), DbError::Lost);
        for code in ["08000", "08003", "08006", "08P01"] {
            assert_eq!(failure(Some(code)), DbError::Lost, "{code}");
        }
        for code in ["23505", "40001", "57014", "57P01"] {
            assert_eq!(failure(Some(code)), refused(code));
        }
    }

    #[test]
    fn a_commit_the_server_cut_off_may_have_happened() {
        for code in ["57P01", "57P02", "57P03"] {
            assert_eq!(
                settled(Err(refused(code))),
                (Err(DbError::Lost), State::Busy),
                "{code}"
            );
        }
        assert_eq!(
            settled(Err(DbError::Lost)),
            (Err(DbError::Lost), State::Busy)
        );
    }

    #[test]
    fn a_refused_commit_did_not_happen_and_leaves_the_connection_clear() {
        assert_eq!(settled(Ok(())), (Ok(()), State::Clear));
        for code in ["23505", "40001"] {
            assert_eq!(
                settled(Err(refused(code))),
                (Err(refused(code)), State::Clear)
            );
        }
    }
}
