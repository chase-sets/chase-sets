//! Marketplace's two review sweeps as leased scheduled jobs: the window sweep
//! reveals reviews both parties have written, or whose window has passed, and
//! the reminder sweep asks a party who has not written one again. See the README
//! for what differs from the incumbent.
use chase_sets_marketplace_review_moderation_runner::{Stop, fold};
use chase_sets_marketplace_review_source_runner::notify::Role;
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Map, Value};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

const REVEALED: &str = "marketplace.review.revealed";

/// The most rows each of a sweep's reads returns, as the worker asks
/// (`limit: 100`).
pub const LIMIT: i64 = 100;

/// `ReviewRevealReason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    CounterpartSubmitted,
    WindowExpired,
}

impl Reason {
    fn name(self) -> &'static str {
        match self {
            Self::CounterpartSubmitted => "counterpart-submitted",
            Self::WindowExpired => "window-expired",
        }
    }
}

pub fn review_stream(review: &str) -> String {
    format!("marketplace.review-{review}")
}

pub fn hold_stream(order: &str) -> String {
    format!("marketplace.review-hold-{order}")
}

/// `RevealReview` over a review's whole stream: nothing for one its author or
/// an operator has withdrawn, or that is visible already.
pub fn reveal(
    history: &[Fact],
    reason: Reason,
    at: &str,
) -> Result<Vec<(&'static str, Value)>, Stop> {
    let review = fold(history)?;
    if review.id == Some(Value::Null) {
        return Err(Stop::Poison);
    }
    if review.withdrawn || review.revealed {
        return Ok(Vec::new());
    }
    let mut payload = Map::new();
    if let Some(id) = review.id {
        payload.insert("reviewId".into(), id);
    }
    payload.insert("revealedAt".into(), at.into());
    payload.insert("reason".into(), reason.name().into());
    Ok(vec![(REVEALED, Value::Object(payload))])
}

/// The direction a stored role writes in. As `inferAuthorRoleFromEligibility`,
/// any role but the seller's is the buyer's.
pub fn direction(role: &str) -> &'static str {
    match role {
        "seller" => "seller-to-buyer",
        _ => "buyer-to-seller",
    }
}

/// `normalizeReviewRole`, which throws on any other role.
pub fn role(stored: &str) -> Option<Role> {
    match js::trim(stored) {
        "buyer" => Some(Role::Buyer),
        "seller" => Some(Role::Seller),
        _ => None,
    }
}
