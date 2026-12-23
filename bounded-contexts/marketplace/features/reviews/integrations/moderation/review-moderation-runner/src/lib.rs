//! The leased pass of Marketplace's reaction to an operator's moderation of a
//! review, its replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, readiness or serving change. An operator's recorded action on a
//! review becomes the incumbent's command: the review's stream is read, folded
//! and decided as `evolveReview` and `decideReview` do, and the event it
//! decides is appended. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use chase_sets_reported_content_facts::{Unread, action_recorded};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.review-moderation-reaction";
pub const PROJECTION: &str = "marketplace-review-moderation-reaction";
pub const CHECKPOINT: &str = "marketplace-review-moderation-reaction:platform-operations:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-review-moderation-reaction";
pub const ACTION_RECORDED: &str = "platform-operations.reported-content.action-recorded";
pub const EVENT_TYPES: [&str; 1] = [ACTION_RECORDED];
/// The reaction writes no table. Its events are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

pub const WITHDRAWN: &str = "marketplace.review.withdrawn";
pub const REDACTED: &str = "marketplace.review.feedback-redacted";
pub const REPLY_WITHDRAWN: &str = "marketplace.review.reply-withdrawn";

/// `FALLBACK_OPERATOR_USER_ID`.
const FALLBACK_OPERATOR: &str = "unknown-operator";
/// `normalizeModerationReason` and `normalizeFeedback`'s limit, in UTF-16 units.
const TEXT_MAX: usize = 1000;

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "platform-operations",
    target: "marketplace",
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
    rejected: "marketplace review moderation reaction rejected",
    interrupted: "marketplace review moderation reaction transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's reader, handler or command throws, which quarantines the
    /// stream.
    Poison,
    /// The action was recorded before the year 1000, which this port does not
    /// read. The group stalls.
    Time,
}

impl From<Unread> for Stop {
    fn from(unread: Unread) -> Self {
        match unread {
            Unread::Refused => Self::Poison,
            Unread::Time => Self::Time,
        }
    }
}

/// What an operator does to a review.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Moderation {
    WithdrawReview,
    RedactFeedback,
    WithdrawReply,
}

/// The command an action dispatches to the review.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Command {
    /// The review's stream.
    pub stream: String,
    pub moderation: Moderation,
    pub operator: String,
    /// The operator's note, trimmed. The decider checks its length last.
    pub reason: String,
}

/// An event a command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

/// The incumbent handler's command for a stored fact, `None` for another type,
/// another target or an action that needs no review command.
pub fn command(row: &Fact) -> Result<Option<Command>, Stop> {
    if row.kind != ACTION_RECORDED {
        return Ok(None);
    }
    let recorded = action_recorded(row.payload.as_object().ok_or(Stop::Data)?)?;
    if recorded.target_type != "review" {
        return Ok(None);
    }
    let moderation = match recorded.action.as_str() {
        "withdraw-review" => Moderation::WithdrawReview,
        "redact-review-feedback" => Moderation::RedactFeedback,
        "withdraw-review-reply" => Moderation::WithdrawReply,
        _ => return Ok(None),
    };
    Ok(Some(Command {
        stream: format!("marketplace.review-{}", recorded.target_id),
        moderation,
        operator: recorded
            .operator
            .unwrap_or_else(|| FALLBACK_OPERATOR.to_owned()),
        reason: js::trim(recorded.note.as_deref().unwrap_or("")).to_owned(),
    }))
}

/// The parts of `ReviewState` these three commands and the review sweeps read.
pub struct Review {
    /// `state.reviewId` as stored: a JSON null until a review is submitted, and
    /// `None` for one submitted without the member, which the incumbent reads
    /// as undefined and omits from its events.
    pub id: Option<Value>,
    pub withdrawn: bool,
    /// `state.revealedAt !== null`.
    pub revealed: bool,
    feedback: bool,
    replied: bool,
    reply_withdrawn: bool,
}

/// A member the incumbent trims. A value that is not text has no `trim`.
fn trimmed<'a>(data: &'a Value, key: &str) -> Result<&'a str, Stop> {
    let text = data.get(key).and_then(Value::as_str);
    text.map(js::trim).ok_or(Stop::Poison)
}

/// `normalizeRating`.
fn rating(data: &Value) -> Result<(), Stop> {
    let rating = data.get("rating").filter(|stored| stored.is_number());
    match rating.and_then(Value::as_f64) {
        Some(n) if n.fract() == 0.0 && (1.0..=5.0).contains(&n) => Ok(()),
        _ => Err(Stop::Poison),
    }
}

/// `normalizeFeedback`: whether any is left once trimmed.
fn feedback(data: &Value) -> Result<bool, Stop> {
    if matches!(data.get("feedback"), None | Some(Value::Null)) {
        return Ok(false);
    }
    let text = trimmed(data, "feedback")?;
    if js::length(text) > TEXT_MAX {
        return Err(Stop::Poison);
    }
    Ok(!text.is_empty())
}

/// `evolveReview` over the review's stream, with every check it throws on.
pub fn fold(history: &[Fact]) -> Result<Review, Stop> {
    // The incumbent's stream read throws on a payload that is not an object,
    // whatever its type, before it folds anything.
    if !history.iter().all(|event| event.payload.is_object()) {
        return Err(Stop::Poison);
    }
    let mut review = Review {
        id: Some(Value::Null),
        withdrawn: false,
        revealed: false,
        feedback: false,
        replied: false,
        reply_withdrawn: false,
    };
    for event in history {
        let data = &event.payload;
        match event.kind.as_str() {
            "marketplace.review.submitted" => {
                if !matches!(trimmed(data, "authorRole")?, "buyer" | "seller") {
                    return Err(Stop::Poison);
                }
                rating(data)?;
                // One from before the reveal window counts as revealed when it
                // was submitted.
                let windowed =
                    !matches!(data.get("reviewWindowExpiresAt"), None | Some(Value::Null));
                review = Review {
                    id: data.get("reviewId").cloned(),
                    withdrawn: false,
                    revealed: !windowed && data.get("submittedAt") != Some(&Value::Null),
                    feedback: feedback(data)?,
                    replied: false,
                    reply_withdrawn: false,
                };
            }
            "marketplace.review.updated" => {
                rating(data)?;
                review.feedback = feedback(data)?;
            }
            WITHDRAWN => review.withdrawn = true,
            "marketplace.review.revealed" => {
                let reason = trimmed(data, "reason")?;
                if !matches!(reason, "counterpart-submitted" | "window-expired") {
                    return Err(Stop::Poison);
                }
                review.revealed = data.get("revealedAt") != Some(&Value::Null);
            }
            REDACTED => review.feedback = false,
            "marketplace.review.reply-submitted" => {
                review.replied = data.get("replyId") != Some(&Value::Null);
                review.reply_withdrawn = false;
            }
            REPLY_WITHDRAWN => review.reply_withdrawn = true,
            "marketplace.csat-outcome-fact.v1" => {}
            _ => return Err(Stop::Poison),
        }
    }
    Ok(review)
}

/// The event a command decides over its review's complete history at `now`,
/// `None` for one that changes nothing.
pub fn decide(history: &[Fact], command: &Command, now: &str) -> Result<Option<Decision>, Stop> {
    let review = fold(history)?;
    let submitted = review.id != Some(Value::Null);
    let (allowed, settled, kind, at) = match command.moderation {
        Moderation::WithdrawReview => (submitted, review.withdrawn, WITHDRAWN, "withdrawnAt"),
        Moderation::RedactFeedback => (
            submitted && !review.withdrawn,
            !review.feedback,
            REDACTED,
            "redactedAt",
        ),
        Moderation::WithdrawReply => (
            review.replied,
            review.reply_withdrawn,
            REPLY_WITHDRAWN,
            "withdrawnAt",
        ),
    };
    if !allowed {
        return Err(Stop::Poison);
    }
    if settled {
        return Ok(None);
    }
    if js::length(&command.reason) > TEXT_MAX {
        return Err(Stop::Poison);
    }
    let mut payload = Map::new();
    if let Some(id) = review.id {
        payload.insert("reviewId".to_owned(), id);
    }
    payload.insert(at.to_owned(), json!(now));
    if command.moderation == Moderation::WithdrawReview {
        payload.insert("actorType".to_owned(), json!("operator"));
    }
    payload.insert("operatorUserId".to_owned(), json!(command.operator));
    payload.insert("reason".to_owned(), json!(command.reason));
    Ok(Some(Decision {
        kind,
        payload: Value::Object(payload),
    }))
}
