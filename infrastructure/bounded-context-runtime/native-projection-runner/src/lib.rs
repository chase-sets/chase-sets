//! One fenced, strict-per-stream replay pass. Projection handlers own their SQL.
use chase_sets_bounded_context_runtime::{ApplicationEvent, SubscriptionEvent};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[derive(Clone)]
pub struct Fact {
    pub id: String,
    pub stream: String,
    pub version: i64,
    pub position: i64,
    pub kind: String,
    pub payload: Value,
    pub recorded_at: String,
    /// `occurredAt` as the incumbent's row mapping renders it.
    pub occurred_at: String,
    /// The stored trace id. The incumbent reads a null or empty one as absent.
    pub trace_id: Option<String>,
}
/// One stored event of an attempt a command stamped, with what identifies it
/// (see `postgres::append::Attempt`).
#[derive(Debug, Clone, PartialEq)]
pub struct Stamped {
    pub kind: String,
    /// `event.forAccountId`
    pub account: String,
    pub metadata: Value,
}
impl SubscriptionEvent for Fact {
    fn application_identity(&self) -> ApplicationEvent<'_> {
        ApplicationEvent {
            id: &self.id,
            stream_id: &self.stream,
            stream_version: self.version,
            global_position: self.position,
            event_type: &self.kind,
        }
    }
}

pub mod event_store;
pub mod js;
#[cfg(feature = "measures")]
pub mod measures;
pub mod notes;
pub mod package_plan;
#[cfg(feature = "native-postgres")]
mod pass;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod recovery;
pub mod signals;
#[cfg(test)]
mod tests;
pub mod time;

#[derive(Clone, Copy)]
pub enum Cascades {
    Disabled,
    Bounded { budget: NonZeroU32 },
}

#[derive(Clone, Copy)]
pub struct Replay {
    pub subscription: &'static str,
    pub projection: &'static str,
    pub source: &'static str,
    pub target: &'static str,
    pub version: i32,
    pub revision: u32,
    pub checkpoint: &'static str,
    pub lease: &'static str,
    pub event_types: &'static [&'static str],
    pub checkpoint_stride: NonZeroUsize,
    pub cascades: Cascades,
    pub statement_seconds: NonZeroU32,
    pub idle_transaction_seconds: NonZeroU32,
    pub transaction_seconds: Option<NonZeroU32>,
    pub pass_timeout: Duration,
    pub rejected: &'static str,
    pub interrupted: &'static str,
}

impl Replay {
    pub fn valid(&self) -> bool {
        let name = |s: &str| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
        };
        name(self.target)
            && name(self.source)
            && name(self.projection)
            && name(self.subscription)
            && self.version > 0
            && self.revision > 0
            && self.checkpoint == format!("{}:{}:v{}", self.projection, self.source, self.version)
            && self.lease == format!("projection-group:{}.{}", self.target, self.projection)
            && !self.event_types.is_empty()
            && !self.pass_timeout.is_zero()
    }

    // These are the only interpolated identifiers. Reject non-canonical names
    // before opening any session; revision and deadlines are typed integers.
    pub fn generation_sql(&self) -> Option<String> {
        self.valid().then(|| format!("SELECT g.active_generation FROM event_projection_group_generations g JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE g.target_context_name='{}' AND g.projection_name='{}' AND r.projection_revision={} AND g.state='active' AND g.rebuilding_generation IS NULL FOR SHARE OF g,r", self.target, self.projection, self.revision))
    }

    /// The generation a leased recovery replays into: this revision's unfinished
    /// rebuild that started at `$1`. Readers keep the rows the replay refills in place.
    pub fn rebuilding_generation_sql(&self) -> Option<String> {
        self.valid().then(|| format!("SELECT g.rebuilding_generation FROM event_projection_group_generations g WHERE g.target_context_name='{}' AND g.projection_name='{}' AND g.state='rebuilding' AND g.target_projection_revision={} AND g.started_at=$1::text::timestamptz FOR SHARE OF g", self.target, self.projection, self.revision))
    }

    pub fn begin_sql(&self) -> String {
        let mut sql = format!(
            "BEGIN; SET LOCAL statement_timeout='{}s'; SET LOCAL idle_in_transaction_session_timeout='{}s'",
            self.statement_seconds, self.idle_transaction_seconds
        );
        if let Some(seconds) = self.transaction_seconds {
            sql.push_str(&format!("; SET LOCAL transaction_timeout='{seconds}s'"));
        }
        sql
    }
}

/// Classifies a statement the server confirmed it rejected (a SQLSTATE reply),
/// using the incumbent worker's retry set: only its enumerated transient codes
/// and connection messages retry; every other rejection quarantines the stream.
/// Transport, binding, lease and commit-acknowledgement failures never reach this.
#[cfg(any(feature = "native-postgres", test))]
pub(crate) fn rejection_kind(
    sqlstate: &str,
    message: &str,
) -> chase_sets_bounded_context_runtime::SubscriptionHandlerFailureKind {
    chase_sets_bounded_context_runtime::SubscriptionHandlerFailureEvidence {
        code: Some(sqlstate),
        diagnostic_message: Some(message),
        ..chase_sets_bounded_context_runtime::SubscriptionHandlerFailureEvidence::new(
            "projection mutation rejected",
        )
    }
    .classify()
    .kind
}
