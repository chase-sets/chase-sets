//! The leased Support evidence cleanup locator projection: a replay pass, its
//! truncating recovery and the operator's blocked-stream retry. No bootstrap,
//! wake, readiness or serving change. Each attachment operation fact re-reads
//! its complete stream and stores the state the incumbent
//! `buildSupportEvidenceCleanupLocatorHandlers` derives from it. The locator
//! finds cleanup candidates; it never authorizes a deletion. See the README
//! for what this does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, time};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod command;
pub mod operation;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use operation::{PUT_ADMITTED, Status, Stop};

pub const SUBSCRIPTION: &str = "platform-operations.support-evidence-cleanup-locator-projection";
pub const PROJECTION: &str = "support-evidence-cleanup-locator-projection";
pub const CHECKPOINT: &str = "support-evidence-cleanup-locator-projection:platform-operations:v1";
pub const LEASE: &str =
    "projection-group:platform-operations.support-evidence-cleanup-locator-projection";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 11] = [
    operation::CLEANUP_CLAIMED,
    operation::CLEANUP_FAILED,
    operation::CLEANUP_REQUIRED,
    operation::DELETED_UNREFERENCED,
    PUT_ADMITTED,
    operation::PUT_SETTLED,
    operation::REFERENCE_CLAIM_RELEASED,
    operation::REFERENCE_CLAIMED,
    operation::REFERENCED,
    operation::STAGED,
    operation::STORED,
];
/// The handler set's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["support.attachment-operation-"];
/// The group's `ownedTables`, which its reset truncates.
pub const OWNED_TABLES: &[&str] = &["support_evidence_cleanup_locators"];
pub const TRUNCATE: &str = "TRUNCATE TABLE support_evidence_cleanup_locators";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "platform-operations",
    target: "platform-operations",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "support evidence cleanup locator mutation rejected",
    interrupted: "support evidence cleanup locator transaction interrupted",
};

/// The incumbent's statement, verbatim.
pub const UPSERT_SQL: &str = r#"INSERT INTO support_evidence_cleanup_locators
         (operation_stream_id, support_request_id, operation_id, state, stream_version, last_activity_at, eligible_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (operation_stream_id) DO UPDATE SET
         state = EXCLUDED.state,
         stream_version = EXCLUDED.stream_version,
         last_activity_at = EXCLUDED.last_activity_at,
         eligible_at = EXCLUDED.eligible_at
       WHERE support_evidence_cleanup_locators.stream_version <= EXCLUDED.stream_version"#;

/// `SUPPORT_EVIDENCE_CLEANUP_PUT_GRACE_MS`
pub const PUT_GRACE_MS: i64 = 30_000 + 5 * 60_000;
/// `SUPPORT_EVIDENCE_ABANDONMENT_MS`
pub const ABANDONMENT_MS: i64 = 24 * 60 * 60 * 1000;

/// `sao_` and a ULID body.
const OPERATION_ID_LENGTH: usize = 30;

/// The Support request and operation ids `streamPattern` captures from an
/// attachment operation's stream id:
/// `/^support\.attachment-operation-(sup_[A-Za-z0-9_-]{1,100})-(sao_[0-9A-HJKMNP-TV-Z]{26})$/`.
/// The operation id has one length, so the split is the pattern's only match.
pub fn stream_ids(stream: &str) -> Option<(&str, &str)> {
    let rest = stream.strip_prefix(STREAM_PREFIXES[0])?;
    let (request, operation) =
        rest.split_at_checked(rest.len().checked_sub(OPERATION_ID_LENGTH)?)?;
    let request = request.strip_suffix('-')?;
    let id = request.strip_prefix("sup_")?;
    let body = operation.strip_prefix("sao_")?;
    (operation::safe_id(id) && operation::ulid_text(body)).then_some((request, operation))
}

/// The columns the incumbent derives from an operation's complete history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Locator {
    pub state: &'static str,
    /// The last event's stream version.
    pub version: i64,
    /// The last event's recorded time.
    pub last_activity_at: String,
    pub eligible_at: Option<String>,
}

/// When the event store recorded a fact, in milliseconds.
pub fn recorded(fact: &Fact) -> Result<i64, Stop> {
    match time::parse(&fact.recorded_at) {
        time::Parsed::Ms(ms) => Ok(ms),
        time::Parsed::NaN | time::Parsed::Unknown => Err(Stop::Time),
    }
}

/// `deriveSupportEvidenceCleanupLocator` over a complete history, or None for
/// an empty one, which the incumbent's handler leaves unwritten. The only stop
/// it returns is `Stop::Time`: a history the replay refuses is a state.
pub fn locate(history: &[Fact]) -> Result<Option<Locator>, Stop> {
    let (Some(first), Some(last)) = (history.first(), history.last()) else {
        return Ok(None);
    };
    let (state, eligible) = match operation::replay(history) {
        Err(Stop::Invalid) => ("invalid-history", None),
        Err(Stop::Time) => return Err(Stop::Time),
        Ok(operation) => {
            let put = match history.iter().rfind(|fact| fact.kind == PUT_ADMITTED) {
                Some(fact) => recorded(fact)? + PUT_GRACE_MS,
                None => 0,
            };
            match operation.status {
                Status::ReferenceClaimed | Status::Referenced => ("reference-held", None),
                Status::DeletedUnreferenced => ("deleted-unreferenced", None),
                _ if operation.manifest.is_none() => ("unstaged", None),
                _ if operation.has_unsettled_put() => ("retained-unsettled", None),
                Status::CleanupRequired | Status::CleanupClaimed => {
                    ("cleanup-pending", Some(put.max(recorded(first)?)))
                }
                _ => ("open", Some(put.max(recorded(last)? + ABANDONMENT_MS))),
            }
        }
    };
    let eligible_at = eligible
        .map(|ms| time::iso(ms).ok_or(Stop::Time))
        .transpose()?;
    Ok(Some(Locator {
        state,
        version: last.version,
        last_activity_at: last.recorded_at.clone(),
        eligible_at,
    }))
}
