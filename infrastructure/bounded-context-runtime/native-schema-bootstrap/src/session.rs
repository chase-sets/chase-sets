//! One verified connection, and what its failures mean.

use chase_sets_managed_postgres::{ConnectionError, ManagedClient, PeerLoss, connect_noticing};
use std::{fmt, time::Duration};
use tokio::{
    task::JoinHandle,
    time::{sleep, timeout},
};
use tokio_postgres::{SimpleQueryMessage, SimpleQueryRow};

/// The session that holds the lock is silent for as long as the schemas take, so a server that vanished has
/// to be noticed by its silence. One that works on a long statement still answers.
const PEER_LOSS: PeerLoss = PeerLoss {
    quiet: Duration::from_secs(30),
    probe_every: Duration::from_secs(10),
    probes: 3,
};
const TRIES: u32 = 30;
const BETWEEN_TRIES: Duration = Duration::from_secs(1);

pub(crate) enum Unopened {
    Connection(ConnectionError),
    Sql(SqlError),
}

/// The one passing condition that a schema can also be in for good, so it is not tried for long.
pub(crate) const MADE_TWICE: &str = "concurrent_creation";

/// Everything is sent as the simple protocol, as the TypeScript bootstrap does, so a text may have several
/// statements, which then stand or fall together.
pub(crate) struct Session {
    client: ManagedClient,
    driver: JoinHandle<()>,
}

/// What the server said about a statement, or that the connection is gone.
#[derive(Debug, Eq, PartialEq)]
pub struct SqlError {
    /// The SQLSTATE. None when no answer came.
    pub code: Option<String>,
    pub message: String,
}

impl SqlError {
    pub(crate) fn new(code: Option<&str>, message: &str) -> Self {
        // Class 22 quotes the value it could not use, and a log can be public.
        let message = match code {
            Some(code) if code.starts_with("22") => "a value is not one its type can have",
            Some(_) => message,
            None => "the connection ended",
        };
        Self {
            code: code.map(str::to_owned),
            message: message.to_owned(),
        }
    }

    /// Whether another try may succeed, and what the TypeScript bootstrap calls the reason.
    pub(crate) fn passing(&self) -> Option<&'static str> {
        match self.code.as_deref() {
            Some("40P01") => Some("deadlock"),
            Some("55P03") => Some("lock_timeout"),
            Some("08P01") if self.message.contains("query_wait_timeout") => {
                Some("query_wait_timeout")
            }
            // Two sessions made the same thing. The API and the worker apply some of this at their start without
            // the bootstrap's lock, and IF NOT EXISTS does not see what another transaction is about to commit.
            Some("42P07" | "42710") => Some(MADE_TWICE),
            Some("23505") if self.message.contains("\"pg_") => Some(MADE_TWICE),
            Some("XX000") if self.message.contains("concurrently updated") => Some(MADE_TWICE),
            _ => None,
        }
    }
}

impl From<tokio_postgres::Error> for SqlError {
    fn from(error: tokio_postgres::Error) -> Self {
        match error.as_db_error() {
            Some(said) => Self::new(Some(said.code().code()), said.message()),
            None => Self::new(None, ""),
        }
    }
}

impl fmt::Display for SqlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.code {
            Some(code) => write!(f, "{} ({code})", self.message),
            None => f.write_str(&self.message),
        }
    }
}

/// A text as SQL has it. Servers read a backslash as itself unless a session says otherwise, and none here does.
pub(crate) fn literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

impl Session {
    /// One try, and nothing it sends can change the database: the server refuses each write.
    pub(crate) async fn read_only(url: &str, patience: Duration) -> Result<Self, Unopened> {
        let (client, driver) = timeout(patience, connect_noticing(url, PEER_LOSS))
            .await
            .unwrap_or(Err(ConnectionError::ConnectionFailed))
            .map_err(Unopened::Connection)?;
        let driver = tokio::spawn(async move {
            let _ = driver.await;
        });
        let session = Self { client, driver };
        // The shorter one says that a lock was in the way, which the other would hide.
        let (lock, patience) = (patience.as_millis() / 2, patience.as_millis());
        let sql = format!(
            "SET default_transaction_read_only TO on;
SET lock_timeout TO '{lock}ms';
SET statement_timeout TO '{patience}ms'"
        );
        session.execute(&sql).await.map_err(Unopened::Sql)?;
        Ok(session)
    }

    /// Waits for a server that does not answer yet, but not for one that refuses the login.
    pub(crate) async fn open(url: &str) -> Result<Self, ConnectionError> {
        let mut tries = 1;
        loop {
            match connect_noticing(url, PEER_LOSS).await {
                Ok((client, driver)) => {
                    let driver = tokio::spawn(async move {
                        let _ = driver.await;
                    });
                    return Ok(Self { client, driver });
                }
                Err(ConnectionError::ConnectionFailed) if tries < TRIES => {
                    tries += 1;
                    sleep(BETWEEN_TRIES).await;
                }
                Err(error) => return Err(error),
            }
        }
    }

    pub(crate) async fn execute(&self, sql: &str) -> Result<(), SqlError> {
        Ok(self.client.client().batch_execute(sql).await?)
    }

    pub(crate) async fn rows(&self, sql: &str) -> Result<Vec<SimpleQueryRow>, SqlError> {
        let messages = self.client.client().simple_query(sql).await?;
        let rows = messages.into_iter().filter_map(|message| match message {
            SimpleQueryMessage::Row(row) => Some(row),
            _ => None,
        });
        Ok(rows.collect())
    }

    /// Whether the one value of the one row is true.
    pub(crate) async fn is(&self, sql: &str) -> Result<bool, SqlError> {
        let rows = self.rows(sql).await?;
        Ok(rows.first().and_then(|row| row.get(0)) == Some("t"))
    }

    /// Returns when the connection has ended. It may not be asked again after that.
    pub(crate) async fn ended(&mut self) {
        let _ = (&mut self.driver).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failure_that_may_pass_is_told_from_one_that_stays() {
        let said = |code, message| SqlError::new(code, message).passing();
        assert_eq!(said(Some("40P01"), "deadlock detected"), Some("deadlock"));
        assert_eq!(said(Some("55P03"), "canceling"), Some("lock_timeout"));
        assert_eq!(
            said(Some("08P01"), "query_wait_timeout"),
            Some("query_wait_timeout")
        );
        for (code, message) in [
            (Some("42P07"), "relation \"cards\" already exists"),
            (Some("42710"), "type \"cards\" already exists"),
            (
                Some("23505"),
                "duplicate key value violates unique constraint \"pg_type_typname_nsp_index\"",
            ),
            (Some("XX000"), "tuple concurrently updated"),
        ] {
            assert_eq!(said(code, message), Some(MADE_TWICE), "{code:?}");
        }
        for (code, message) in [
            (Some("08P01"), "protocol violation"),
            (
                Some("23505"),
                "duplicate key value violates unique constraint \"cards_pkey\"",
            ),
            (
                Some("57014"),
                "canceling statement due to statement timeout",
            ),
            (None, "query_wait_timeout"),
        ] {
            assert_eq!(said(code, message), None, "{code:?}");
        }
    }

    #[test]
    fn a_message_never_quotes_a_stored_value() {
        let value = SqlError::new(Some("22P02"), "invalid input syntax: \"somebody\"");
        assert_eq!(
            value.to_string(),
            "a value is not one its type can have (22P02)"
        );
        let name = SqlError::new(Some("42P07"), "relation \"cards\" already exists");
        assert_eq!(
            name.to_string(),
            "relation \"cards\" already exists (42P07)"
        );
        assert_eq!(SqlError::new(None, "x").to_string(), "the connection ended");
    }

    #[test]
    fn a_quote_ends_no_literal() {
        assert_eq!(literal("a seller's card"), "'a seller''s card'");
        assert_eq!(literal(r"C:\"), r"'C:\'");
    }
}
