//! The leased Marketplace review projection replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored review fact
//! becomes the writes of the incumbent `buildReviewProjectionHandlers` or
//! `buildReviewScoringProjectionHandlers`: one write of the review or scoring
//! page, then the scored reviews' update and `refreshReviewSummary` where the
//! handler runs them, with the values node-postgres would bind. See the README
//! for what it does not cover.
use chase_sets_marketplace_review_hold_runner as hold;
pub use chase_sets_marketplace_review_hold_runner::{Bind, SUMMARY_SQL, subjects};
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use chase_sets_review_scoring_facts as scoring;
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod sql;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.marketplace-review-projection";
pub const PROJECTION: &str = "marketplace-review-projection";
pub const CHECKPOINT: &str = "marketplace-review-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-review-projection";
pub const SCORED: &str = "marketplace.review-scoring.disposition-projected.v1";
pub const REDACTED: &str = "marketplace.review.feedback-redacted";
pub const REPLIED: &str = "marketplace.review.reply-submitted";
pub const REPLY_WITHDRAWN: &str = "marketplace.review.reply-withdrawn";
pub const REVEALED: &str = "marketplace.review.revealed";
pub const SUBMITTED: &str = "marketplace.review.submitted";
pub const UPDATED: &str = "marketplace.review.updated";
pub const WITHDRAWN: &str = "marketplace.review.withdrawn";
/// The worker graph's order (sorted), which the event page binds.
pub const EVENT_TYPES: [&str; 8] = [
    SCORED,
    REDACTED,
    REPLIED,
    REPLY_WITHDRAWN,
    REVEALED,
    SUBMITTED,
    UPDATED,
    WITHDRAWN,
];
/// The handler set's `streamPrefixes`, which also reads past the hold streams.
pub const STREAM_PREFIXES: &[&str] = &["marketplace.review-"];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "marketplace_review_pages",
    "marketplace_review_scoring_pages",
    "marketplace_review_summary_pages",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE marketplace_review_pages, marketplace_review_scoring_pages, marketplace_review_summary_pages";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "marketplace",
    version: 1,
    revision: 2,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "marketplace review mutation rejected",
    interrupted: "marketplace review transaction interrupted",
};

/// One statement with its binds, in placeholder order.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Bind>,
}

/// What the handler does once its first statement has run.
#[derive(Debug, PartialEq)]
pub enum Then {
    /// The review row alone changes.
    Nothing,
    /// Refresh this subject's summary.
    Refresh { subject: Bind, at: Bind },
    /// Refresh the subject the statement returned; none, or an empty one, ends
    /// the handler.
    RefreshReturned { at: Bind },
    /// Only if the statement returned a row: apply the scoring to the order's
    /// reviews, then refresh each distinct subject they name.
    Score { reviews: Statement, at: Bind },
}

#[derive(Debug, PartialEq)]
pub struct Plan {
    pub first: Statement,
    pub then: Then,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The scoring normalizer throws, which quarantines the stream.
    Poison,
    /// An object bound as text, which this port does not render (see
    /// `hold::Stop::Unrendered`), so the group stalls until an operator hands
    /// it back to the incumbent.
    Unrendered(&'static str),
}

/// The incumbent's handler for a stored fact, or `None` for another type.
/// Every value is planned before any statement runs, so a stall never follows
/// a write.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data: &Map<String, Value> = row.payload.as_object().ok_or(Stop::Data)?;
    let member = |name: &'static str| {
        hold::bind(data.get(name), name).map_err(|_| Stop::Unrendered(name))
    };
    // `String(event.globalPosition)`.
    let position = Some(row.position.to_string());
    let plan = |sql, values, then| Plan {
        first: Statement { sql, values },
        then,
    };
    Ok(Some(match kind {
        SUBMITTED => {
            let scoring = scoring::submitted(data);
            let subject = member("subjectAccountId")?;
            let at = member("submittedAt")?;
            plan(
                sql::SUBMITTED_SQL,
                vec![
                    member("reviewId")?,
                    member("orderId")?,
                    member("authorAccountId")?,
                    subject.clone(),
                    member("authorRole")?,
                    member("rating")?,
                    member("feedback")?,
                    at.clone(),
                    member("reviewWindowExpiresAt")?,
                    Some(scoring.disposition),
                    Some(scoring.reason),
                    Some(scoring.policy_version),
                    Some(js::stringify(&scoring.source_fact_versions)),
                    scoring.operational_signal,
                    position,
                ],
                Then::Refresh { subject, at },
            )
        }
        UPDATED => {
            let at = member("updatedAt")?;
            plan(
                sql::UPDATED_SQL,
                vec![
                    member("reviewId")?,
                    member("rating")?,
                    member("feedback")?,
                    at.clone(),
                    position,
                ],
                Then::RefreshReturned { at },
            )
        }
        WITHDRAWN => {
            let at = member("withdrawnAt")?;
            plan(
                sql::WITHDRAWN_SQL,
                vec![
                    member("reviewId")?,
                    at.clone(),
                    // `data.actorType ?? "author"`.
                    member("actorType")?.or_else(|| Some("author".into())),
                    member("operatorUserId")?,
                    member("reason")?,
                    position,
                ],
                Then::RefreshReturned { at },
            )
        }
        REDACTED => plan(
            sql::REDACTED_SQL,
            vec![
                member("reviewId")?,
                member("redactedAt")?,
                member("operatorUserId")?,
                member("reason")?,
            ],
            Then::Nothing,
        ),
        REPLIED => plan(
            sql::REPLIED_SQL,
            vec![
                member("reviewId")?,
                member("replyId")?,
                member("feedback")?,
                member("submittedAt")?,
            ],
            Then::Nothing,
        ),
        REPLY_WITHDRAWN => plan(
            sql::REPLY_WITHDRAWN_SQL,
            vec![member("reviewId")?, member("withdrawnAt")?],
            Then::Nothing,
        ),
        REVEALED => {
            let at = member("revealedAt")?;
            plan(
                sql::REVEALED_SQL,
                vec![
                    member("reviewId")?,
                    at.clone(),
                    member("reason")?,
                    position,
                ],
                Then::RefreshReturned { at },
            )
        }
        _ => {
            let fact = scoring::fact(&row.payload).ok_or(Stop::Poison)?;
            let (buyer, seller) = (fact.buyer_to_seller, fact.seller_to_buyer);
            let at = Some(fact.projected_at);
            let decided = vec![
                Some(fact.order_id),
                Some(buyer.disposition),
                Some(buyer.reason),
                Some(seller.disposition),
                Some(seller.reason),
                Some(buyer.policy_version),
                Some(js::stringify(&buyer.source_fact_versions)),
                buyer.operational_signal.or(seller.operational_signal),
            ];
            // Both statements bind the decision, then a version and the time:
            // the scoring page's stream version, the reviews' global position.
            let binds = |version: Bind| [decided.clone(), vec![version, at.clone()]].concat();
            plan(
                sql::SCORING_SQL,
                binds(Some(row.version.to_string())),
                Then::Score {
                    reviews: Statement {
                        sql: sql::SCORED_REVIEWS_SQL,
                        values: binds(position),
                    },
                    at: at.clone(),
                },
            )
        }
    }))
}
