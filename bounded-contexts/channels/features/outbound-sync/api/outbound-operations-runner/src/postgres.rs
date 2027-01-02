//! The lane's statements against Channels' database, in the transactions the
//! incumbent opens. Every bind goes in text format, as node-postgres sends it,
//! so the server reads it for the placeholder's type exactly as it reads the
//! incumbent's. Rows are read as node-postgres renders them (`node_row`).
use bytes::BytesMut;
use chase_sets_projection_runner::postgres::{Error, Handler, row::node_row};
use serde_json::{Map, Value};
use std::future::Future;
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub mod bound;
pub mod claims;
pub mod exports;
pub mod held;
pub(crate) mod in_place;
#[cfg(feature = "native-postgres")]
pub mod pass;
#[cfg(feature = "native-postgres")]
pub mod publication;
pub mod recovery;
pub mod reports;
pub mod reserve;
pub mod settles;
pub mod time;
pub mod writers;

/// The context whose tables and streams the lane works on.
pub(crate) const CHANNELS: &str = "channels";

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One value bound in text format, or NULL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bind(Option<String>);

impl Bind {
    pub fn text(text: impl Into<String>) -> Self {
        Self(Some(text.into()))
    }
    pub fn null() -> Self {
        Self(None)
    }
    pub fn of(text: Option<&str>) -> Self {
        Self(text.map(str::to_owned))
    }
    pub fn int(number: i64) -> Self {
        Self(Some(number.to_string()))
    }
    pub fn flag(flag: bool) -> Self {
        Self(Some(flag.to_string()))
    }
    /// A text array as node-postgres writes one (`arrayString`).
    pub fn texts<'a>(items: impl IntoIterator<Item = &'a str>) -> Self {
        let quoted: Vec<String> = items
            .into_iter()
            .map(|item| format!("\"{}\"", item.replace('\\', "\\\\").replace('"', "\\\"")))
            .collect();
        Self(Some(format!("{{{}}}", quoted.join(","))))
    }
}

impl ToSql for Bind {
    fn accepts(ty: &Type) -> bool {
        [
            Type::TEXT,
            Type::VARCHAR,
            Type::TIMESTAMPTZ,
            Type::BOOL,
            Type::INT4,
            Type::INT8,
            Type::FLOAT8,
            Type::JSONB,
            Type::TEXT_ARRAY,
        ]
        .contains(ty)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(match &self.0 {
            None => IsNull::Yes,
            Some(text) => {
                out.extend_from_slice(text.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

async fn prepared(
    handler: &Handler<'_>,
    sql: &'static str,
    binds: &[Bind],
) -> Result<tokio_postgres::Statement, Error> {
    let statement = handler.prepare(sql).await?;
    let fits =
        statement.params().len() == binds.len() && statement.params().iter().all(Bind::accepts);
    fits.then_some(statement).ok_or(Error::State)
}

fn refs(binds: &[Bind]) -> Vec<&(dyn ToSql + Sync)> {
    binds
        .iter()
        .map(|bind| bind as &(dyn ToSql + Sync))
        .collect()
}

/// The rows a statement returns, each as node-postgres renders it.
pub async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    binds: &[Bind],
) -> Result<Vec<Map<String, Value>>, Error> {
    let statement = prepared(handler, sql, binds).await?;
    let found: Vec<Row> = handler.query(&statement, &refs(binds)).await?;
    found.iter().map(node_row).collect()
}

/// The rows a statement touched (`rowCount`).
pub async fn count(handler: &Handler<'_>, sql: &'static str, binds: &[Bind]) -> Result<u64, Error> {
    let statement = prepared(handler, sql, binds).await?;
    handler.execute(&statement, &refs(binds)).await
}

/// A fenced write the incumbent requires to touch one row, or it throws
/// `stale-fence`, which ends its transaction.
pub async fn one(handler: &Handler<'_>, sql: &'static str, binds: &[Bind]) -> Result<(), Error> {
    if count(handler, sql, binds).await? == 1 {
        Ok(())
    } else {
        Err(Error::State)
    }
}

/// A member of a row as text, or None for NULL. Anything else is refused.
pub fn text(row: &Map<String, Value>, name: &str) -> Result<Option<String>, Error> {
    match row.get(name).ok_or(Error::State)? {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text.clone())),
        _ => Err(Error::State),
    }
}

/// A member that is never NULL.
pub fn required(row: &Map<String, Value>, name: &str) -> Result<String, Error> {
    text(row, name)?.ok_or(Error::State)
}

/// `Number(row.x)` of an integer column: int4 arrives as a number, int8 as
/// decimal text. Both are within 2^53 here or refused.
pub fn number(row: &Map<String, Value>, name: &str) -> Result<i64, Error> {
    let value = row.get(name).ok_or(Error::State)?;
    let whole = match value {
        Value::String(text) => text.parse::<i64>().ok(),
        other => crate::safe_integer(other),
    };
    whole
        .filter(|n| n.unsigned_abs() < (1 << 53))
        .ok_or(Error::State)
}

/// One row of `channel_outbound_operations`, as `mapOperation` reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct Operation {
    pub operation_id: String,
    pub connection_id: String,
    pub channel_listing_id: String,
    pub listing_id: String,
    pub operation_kind: String,
    pub listing_revision: i64,
    pub source_desired_state_sequence: i64,
    pub payload: Value,
    pub payload_digest: String,
    pub status: String,
    pub revision: i64,
    pub attempt_id: Option<String>,
    pub claim_generation: i64,
    pub claimant_kind: Option<String>,
    pub claim_owner_id: Option<String>,
    pub reservation_id: Option<String>,
    pub claimed_until: Option<String>,
    pub attempt_count: i64,
    pub next_attempt_at: String,
    pub last_rejection_code: Option<String>,
    pub terminal_reason: Option<String>,
    pub link_write_state: String,
    pub source_event_id: String,
    pub source_stream_id: String,
    pub source_stream_version: i64,
    /// `parseGlobalPosition(String(...))`: int8 text, kept as text.
    pub source_global_position: String,
    pub source_desired_state_hash: String,
    pub source_occurred_at: String,
    pub enqueued_at: String,
    pub first_claimed_at: Option<String>,
    pub terminal_at: Option<String>,
}

impl Operation {
    pub fn read(row: &Map<String, Value>) -> Result<Self, Error> {
        Ok(Self {
            operation_id: required(row, "operation_id")?,
            connection_id: required(row, "connection_id")?,
            channel_listing_id: required(row, "channel_listing_id")?,
            listing_id: required(row, "listing_id")?,
            operation_kind: required(row, "operation_kind")?,
            listing_revision: number(row, "listing_revision")?,
            source_desired_state_sequence: number(row, "source_desired_state_sequence")?,
            payload: row.get("payload").cloned().ok_or(Error::State)?,
            payload_digest: required(row, "payload_digest")?,
            status: required(row, "status")?,
            revision: number(row, "revision")?,
            attempt_id: text(row, "attempt_id")?,
            claim_generation: number(row, "claim_generation")?,
            claimant_kind: text(row, "claimant_kind")?,
            claim_owner_id: text(row, "claim_owner_id")?,
            reservation_id: text(row, "reservation_id")?,
            claimed_until: text(row, "claimed_until")?,
            attempt_count: number(row, "attempt_count")?,
            next_attempt_at: required(row, "next_attempt_at")?,
            last_rejection_code: text(row, "last_rejection_code")?,
            terminal_reason: text(row, "terminal_reason")?,
            link_write_state: required(row, "link_write_state")?,
            source_event_id: required(row, "source_event_id")?,
            source_stream_id: required(row, "source_stream_id")?,
            source_stream_version: number(row, "source_stream_version")?,
            source_global_position: required(row, "source_global_position")?,
            source_desired_state_hash: required(row, "source_desired_state_hash")?,
            source_occurred_at: required(row, "source_occurred_at")?,
            enqueued_at: required(row, "enqueued_at")?,
            first_claimed_at: text(row, "first_claimed_at")?,
            terminal_at: text(row, "terminal_at")?,
        })
    }

    /// `lockOperationAttempts`' comparison of the locked row with the claim:
    /// still in flight on the same revision, attempt and generation.
    pub fn same_attempt(&self, claimed: &Self) -> bool {
        self.operation_id == claimed.operation_id
            && self.status == "in-flight"
            && self.revision == claimed.revision
            && self.attempt_id == claimed.attempt_id
            && self.claim_generation == claimed.claim_generation
    }
}

/// The health part of the hold: `systemPaused` as `readConnectionHealth`
/// reads it in the claim's transaction, which locks the connection's stream and
/// may write what the health policy says. Passed in, since that writer belongs
/// to the connection health runner.
pub trait HealthHold {
    fn paused(
        &mut self,
        handler: &mut Handler<'_>,
        account: &str,
        connection: &str,
        now: &str,
    ) -> impl Future<Output = Result<bool, Error>>;
}
