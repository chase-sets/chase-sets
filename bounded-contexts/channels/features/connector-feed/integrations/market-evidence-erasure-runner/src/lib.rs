//! The leased pass of Channels' reaction to a closed account, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, readiness or
//! serving change. Each closure runs the statements of the incumbent
//! `eraseAccountSellerMarketEvidence`, in its order and on its binds: the
//! account is marked closed under its seller lock, and its market evidence
//! requests, pseudonyms and TCGplayer seller bindings are removed. It appends
//! no event. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "channels.channel-seller-market-evidence-erasure";
pub const PROJECTION: &str = "channel-seller-market-evidence-erasure";
pub const CHECKPOINT: &str = "channel-seller-market-evidence-erasure:identity:v1";
pub const LEASE: &str = "projection-group:channels.channel-seller-market-evidence-erasure";
pub const CLOSED: &str = "identity.account.closed";
pub const EVENT_TYPES: [&str; 1] = [CLOSED];
/// The group owns no table: the rows it removes belong to the connector feed
/// and the order history import. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[];
/// `extractIdFromStreamId(event.streamId, "identity.account-")`.
pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "channels",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "channel market evidence erasure rejected",
    interrupted: "channel market evidence erasure transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// `lockTcgplayerSellerAccount`: the account's row, then its lock. Every path
/// that issues, binds or settles for the account takes this lock first.
pub const ACCOUNT_SQL: &str = "INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING";
pub const LOCK_SQL: &str = "SELECT (closed_at IS NOT NULL) AS closed FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 FOR UPDATE";
/// `closeTcgplayerSellerAccount`: a second closure keeps the first time.
pub const CLOSE_SQL: &str = "UPDATE channel_tcgplayer_seller_binding_accounts SET closed_at=COALESCE(closed_at,$2) WHERE account_id=$1";
pub const REQUESTS_SQL: &str =
    "DELETE FROM channel_seller_market_evidence_requests WHERE account_id=$1";
pub const SUBJECTS_SQL: &str =
    "DELETE FROM channel_seller_market_evidence_subjects WHERE account_id=$1";
/// `deleteTcgplayerSellerBindings` for the whole account: its second bind, the
/// connection, is NULL.
pub const SCANS_SQL: &str = "UPDATE channel_order_history_scans SET seller=NULL
     WHERE account_id=$1 AND ($2::text IS NULL OR connection_id=$2) AND seller IS NOT NULL";
pub const BINDINGS_SQL: &str = "DELETE FROM channel_tcgplayer_seller_bindings WHERE account_id=$1 AND ($2::text IS NULL OR connection_id=$2)";

/// A statement and its binds: `None` is SQL NULL.
#[derive(Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The handler throws: a stream id without the account prefix. Its
    /// strict-per-stream policy quarantines the stream, and so does this port.
    Poison,
}

/// The incumbent's statements for a stored fact, in order, or `None` for
/// another type. Nothing in the payload is read.
pub fn plan(row: &Fact) -> Result<Option<Vec<Statement>>, Stop> {
    if row.kind != CLOSED {
        return Ok(None);
    }
    if !row.payload.is_object() {
        return Err(Stop::Data);
    }
    let account = row
        .stream
        .strip_prefix(ACCOUNT_STREAM_PREFIX)
        .ok_or(Stop::Poison)?;
    let one = |sql| Statement {
        sql,
        values: vec![Some(account.to_owned())],
    };
    let two = |sql, second| Statement {
        sql,
        values: vec![Some(account.to_owned()), second],
    };
    Ok(Some(vec![
        one(ACCOUNT_SQL),
        one(LOCK_SQL),
        // `new Date(event.timing.recordedAt)`: the fact's time in milliseconds.
        two(CLOSE_SQL, Some(row.recorded_at.clone())),
        one(REQUESTS_SQL),
        one(SUBJECTS_SQL),
        two(SCANS_SQL, None),
        two(BINDINGS_SQL, None),
    ]))
}
