//! Inventory's side of an import's draft listings: one committed row's message
//! handed to Marketplace, and what came of it recorded. It is
//! `processNextInventoryDraftListingDelivery`. See the README for what differs.
use serde_json::Value;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// How often a message is delivered that Marketplace read and will not list.
const ATTEMPTS_WHEN_REJECTED: i32 = 8;
/// How often any other is: for about three days, hourly after the first hour.
const ATTEMPTS_WHEN_UNAVAILABLE: i32 = 84;
const LONGEST_WAIT_MS: i64 = 60 * 60 * 1000;

/// Why Marketplace did not accept a message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Refusal {
    /// `<error code>:<diagnostic>`, which the outbox keeps and the worker logs.
    pub code: &'static str,
    /// Whether delivering the message again is of no use.
    pub permanent: bool,
}

/// How a delivery ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Accepted,
    /// Another delivery had claimed the message by then.
    Lost,
    /// It is delivered again once its wait is over.
    Requeued(&'static str),
    /// It is not delivered again.
    Failed(&'static str),
}

/// What became of the message a pass claimed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Delivered {
    pub message: String,
    /// How often it was delivered, this time included.
    pub attempts: i32,
    pub outcome: Outcome,
}

/// What the incumbent's worker logs of a delivery, beside the `messageId` and
/// `attempts` that `Delivered` has.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Logged {
    /// Whether it is an error rather than a warning.
    pub error: bool,
    pub text: &'static str,
    pub kind: &'static str,
    pub code: &'static str,
}

impl Delivered {
    /// None for a delivery that was accepted or lost.
    pub fn logged(&self) -> Option<Logged> {
        match self.outcome {
            Outcome::Accepted | Outcome::Lost => None,
            Outcome::Requeued(code) => Some(Logged {
                error: false,
                text: "Inventory draft listing delivery requeued.",
                kind: "inventory.import-draft-listing.delivery.requeued",
                code,
            }),
            Outcome::Failed(code) => Some(Logged {
                error: true,
                text: "Inventory draft listing delivery failed permanently.",
                kind: "inventory.import-draft-listing.delivery.failed",
                code,
            }),
        }
    }
}

/// How a message that was refused at its `attempts`th delivery ends.
fn refused(attempts: i32, refusal: Refusal) -> Outcome {
    let most = match refusal.code.split_once(':') {
        _ if refusal.permanent => 1,
        Some((_, "listing-rejected")) => ATTEMPTS_WHEN_REJECTED,
        _ => ATTEMPTS_WHEN_UNAVAILABLE,
    };
    if attempts >= most {
        Outcome::Failed(refusal.code)
    } else {
        Outcome::Requeued(refusal.code)
    }
}

/// `retryDelayMs`: a second after the first delivery, and twice as long after
/// each other one, up to an hour.
fn wait_ms(attempts: i32) -> i64 {
    // Twelve doublings are past the hour.
    let doubled = (attempts - 1).clamp(0, 12);
    (1000_i64 << doubled).min(LONGEST_WAIT_MS)
}

/// `resolveInventoryItemGradedCard`, from the first event of the item's stream:
/// the card the item was recorded with, null for one without. `None` when that
/// event is not the item's creation in this account.
fn recorded(kind: &str, data: &Value, item: &str, account: &str) -> Option<Value> {
    let is = |name: &str, id: &str| data.get(name).and_then(Value::as_str) == Some(id);
    (kind == "inventory.item.created" && is("itemId", item) && is("accountId", account))
        .then(|| data.get("gradedCard").cloned().unwrap_or_default())
}
