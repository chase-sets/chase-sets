//! Source Observations: what their streams say of them, and the two decisions that
//! only settle a review (`planObservationReview`).
use crate::{Decision, Event, Outcome, Unread, required};
use chase_sets_catalog_api::decisions;
use serde_json::json;

pub const STREAM: &str = "catalog.source-observation-";
/// The kind of a job whose observations are each promoted by itself.
pub const PROMOTE: &str = "promote";
/// The kind of a job whose promoted observations are each brought up to date.
pub const REAPPLY: &str = "reapply";
/// How a job says which version of its profile an observation is brought up to date with.
pub const NOW: &str = "current-active-profile";
pub const ORIGINAL: &str = "original-source-profile";
/// `maxReviewAttempts`: on this attempt and any later one a review fails of an error that might
/// have passed. With the pauses between them that is nine minutes after the first, and the rest of
/// its job waits as long. While the database is away no unit is claimed, so none spends one.
pub const ATTEMPTS: i32 = 15;
pub const NOT_FOUND: &str = "Source observation was not found.";
/// Of a job that asked for units and has none.
pub const LOST: &str = "Source Observation bulk job is missing enumerated work units.";
pub const UNRECORDED: &str = "Source observation must be recorded first.";

/// What the review of an observation that nobody promotes ends in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Review {
    Reject,
    Defer,
}

impl Review {
    pub fn of(kind: &str) -> Option<Self> {
        match kind {
            "reject" => Some(Self::Reject),
            "defer" => Some(Self::Defer),
            _ => None,
        }
    }

    /// The reason of a job that was given none.
    pub const fn reason(self) -> &'static str {
        match self {
            Self::Reject => "Rejected during review.",
            Self::Defer => "Deferred during review.",
        }
    }

    /// What the asker reads of an observation that failed for a reason there are no
    /// other words for.
    pub const fn failed(self) -> &'static str {
        match self {
            Self::Reject => "Rejection failed.",
            Self::Defer => "Deferral failed.",
        }
    }

    fn takes(self, status: &str) -> bool {
        status == "observed" || (self == Self::Defer && status == "changed")
    }

    /// How the unit ends whose row says that there is nothing left to review.
    pub fn settled(self, row: &Row) -> Option<Outcome> {
        if self.takes(&row.status) {
            return None;
        }
        let already = if self == Self::Reject { "already " } else { "" };
        let words = format!("Source observation is {already}{}.", row.status);
        Some(Outcome {
            item: row.item.clone(),
            ..Outcome::told("skipped", words)
        })
    }

    /// `RejectSourceObservation` or `DeferSourceObservation` on what the stream says.
    pub fn decide(self, history: &[Event], row: &Row, reason: &str, now: &str) -> Decision {
        let refused = |words: String| Decision::End(Outcome::failed(words));
        let status = match status(history) {
            Ok(Some(status)) => status,
            Ok(None) => return refused(UNRECORDED.into()),
            Err(Unread(words)) => return refused(words.unwrap_or_else(|| self.failed().into())),
        };
        if !self.takes(&status) {
            return refused(self.refusal().into());
        }
        let reason = match required(reason, self.unreasoned()) {
            Ok(reason) => reason,
            Err(words) => return refused(words),
        };
        match self {
            Self::Reject => Decision::Write(
                "catalog.source-observation.rejected",
                json!({ "reason": reason }),
                Outcome::done("rejected"),
            ),
            Self::Defer => Decision::Write(
                "catalog.source-observation.deferred",
                json!({ "reason": reason, "deferredAt": now, "reviewStatus": status }),
                Outcome {
                    item: row.item.clone(),
                    ..Outcome::done("deferred")
                },
            ),
        }
    }

    /// What the stream's own check says where the row was behind it.
    pub(crate) const fn refusal(self) -> &'static str {
        match self {
            Self::Reject => "Only observed source observations can transition.",
            Self::Defer => "Only observed or changed source observations can be deferred.",
        }
    }

    pub(crate) const fn unreasoned(self) -> &'static str {
        match self {
            Self::Reject => "Rejection requires a reason.",
            Self::Defer => "Deferral requires a reason.",
        }
    }
}

/// What the review reads of an observation's row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub status: String,
    /// The Catalog Item it was promoted to, or its promotion was planned for.
    pub item: Option<String>,
}

/// The status an observation has, or None for a stream that never recorded one.
pub fn status(history: &[Event]) -> Result<Option<String>, Unread> {
    let events = history.iter();
    decisions::status(events.map(|event| (event.kind.as_str(), &event.payload)))
}
