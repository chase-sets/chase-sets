//! A transaction whose every step has 5 seconds, `withConfigurationEpochTransaction`: a step that takes
//! longer settles nothing, and what it was to settle stays as it is.

use crate::{Failure, Step};
use chase_sets_event_store::{DbError, Param, Pool, Row, Session};
use std::{future::Future, time::Duration};

/// `CONFIGURATION_EPOCH_STEP_TIMEOUT_MS`
pub(crate) const LIMIT: Duration = Duration::from_secs(5);
pub(crate) const ISOLATION: &str = "SET TRANSACTION ISOLATION LEVEL READ COMMITTED";
/// `boundStep`, for the rest of the transaction.
pub(crate) const BOUND: &str = "SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '5s'";

/// Opens one. Its caller's own statements have the same limit, from the server.
pub async fn begin(pool: &Pool) -> Result<Session, Failure> {
    let mut session = tokio::time::timeout(LIMIT, pool.session())
        .await
        .map_err(|_| Failure::TimedOut(Step::Connection))??;
    within(session.begin()).await?;
    within(session.batch(&format!("{ISOLATION}; {BOUND}"))).await?;
    Ok(session)
}

/// Commits what was done, or rolls back what was not.
pub async fn finish<T, E: From<Failure>>(mut session: Session, done: Result<T, E>) -> Result<T, E> {
    match done {
        Ok(done) => {
            within(session.commit()).await?;
            Ok(done)
        }
        Err(error) => {
            abandon(session).await;
            Err(error)
        }
    }
}

/// A connection that cannot roll back in time is closed, which does.
pub(crate) async fn abandon(mut session: Session) {
    let _ = tokio::time::timeout(LIMIT, session.rollback()).await;
}

/// Does `work` in one of its own.
pub(crate) async fn run<T>(
    pool: &Pool,
    work: impl AsyncFnOnce(&mut Session) -> Result<T, Failure>,
) -> Result<T, Failure> {
    let mut session = begin(pool).await?;
    let done = work(&mut session).await;
    finish(session, done).await
}

pub(crate) async fn bound(session: &mut Session) -> Result<(), Failure> {
    within(session.batch(BOUND)).await.map(drop)
}

pub(crate) async fn rows(
    session: &mut Session,
    sql: &str,
    params: &[Param<'_>],
) -> Result<Vec<Row>, Failure> {
    within(session.query(sql, params)).await
}

/// The same for rows that `make` reads into something small.
pub(crate) async fn rows_into<T>(
    session: &mut Session,
    sql: &str,
    params: &[Param<'_>],
    make: impl FnOnce(Vec<Row>) -> T,
) -> Result<T, Failure> {
    within(session.query_into(sql, params, make)).await
}

pub(crate) async fn execute(
    session: &mut Session,
    sql: &str,
    params: &[Param<'_>],
) -> Result<u64, Failure> {
    within(session.execute(sql, params)).await
}

/// The server's limit is the same as this one, so either may be first.
async fn within<T>(step: impl Future<Output = Result<T, DbError>>) -> Result<T, Failure> {
    let late = Failure::TimedOut(Step::Query);
    match tokio::time::timeout(LIMIT, step).await {
        Err(_) => Err(late),
        Ok(Err(DbError::Refused(code))) if code == "57014" || code == "55P03" => Err(late),
        Ok(done) => done.map_err(Failure::Db),
    }
}
