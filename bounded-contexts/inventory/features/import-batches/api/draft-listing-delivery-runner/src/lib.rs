//! Inventory's side of an import's draft listings: one committed row's message
//! handed to Marketplace, and what came of it recorded. It is
//! `processNextInventoryDraftListingDelivery`. See the README for what differs.
use serde_json::{Value, json};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// How often a message is delivered that Marketplace read and will not list.
const ATTEMPTS_WHEN_REJECTED: i32 = 8;
/// How often any other is: for about three days, hourly after the first hour.
const ATTEMPTS_WHEN_UNAVAILABLE: i32 = 84;
/// How often one is whose product has no shipping measure yet: for about three months,
/// daily after the first day.
const ATTEMPTS_WHEN_UNMEASURED: i32 = 100;
const LONGEST_WAIT_MS: i64 = 60 * 60 * 1000;
const LONGEST_UNMEASURED_WAIT_MS: i64 = 24 * LONGEST_WAIT_MS;
const UNMEASURED: &str = "shipping-measure-pending";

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
        Some((_, UNMEASURED)) => ATTEMPTS_WHEN_UNMEASURED,
        _ => ATTEMPTS_WHEN_UNAVAILABLE,
    };
    if attempts >= most {
        Outcome::Failed(refusal.code)
    } else {
        Outcome::Requeued(refusal.code)
    }
}

/// `retryDelayMs`: a second after the first delivery, and twice as long after
/// each other one, up to an hour, or up to a day for a product without a measure.
fn wait_ms(attempts: i32, code: &str) -> i64 {
    let longest = match code.split_once(':') {
        Some((_, UNMEASURED)) => LONGEST_UNMEASURED_WAIT_MS,
        _ => LONGEST_WAIT_MS,
    };
    // Seventeen doublings are past the day.
    let doubled = (attempts - 1).clamp(0, 17);
    (1000_i64 << doubled).min(longest)
}

/// One event of an item's stream: its version, its type and its payload.
type Event = (i64, String, Value);

/// `resolveInventoryItemGradedCard`: what the item's whole stream says of it, under
/// the incumbent's names, with the version it was read at. `None` for an item this
/// account does not have, and for a history that has a gap or cannot be read.
fn recorded(history: &[Event], item: &str, account: &str) -> Option<Value> {
    let mut created: Option<&Value> = None;
    let mut total = 0.0;
    for ((version, kind, data), due) in history.iter().zip(1..) {
        if *version != due {
            return None;
        }
        match kind.as_str() {
            "inventory.item.created" => {
                created = Some(data);
                total = data.get("totalQuantity")?.as_f64()?;
            }
            // Nothing comes before an item's creation.
            _ if created.is_none() => return None,
            "inventory.item.adjusted" => total += data.get("quantityDelta")?.as_f64()?,
            "inventory.item.offline-sale-recorded" | "inventory.item.stock-authority-claimed" => {}
            _ => return None,
        }
    }
    let created = created?;
    let text = |name: &str| created.get(name).and_then(Value::as_str);
    if text("itemId") != Some(item) || text("accountId") != Some(account) {
        return None;
    }
    let known = |name: &str| created.get(name).cloned().unwrap_or_default();
    let whole = total.fract() == 0.0 && total.abs() <= f64::from(i32::MAX);
    Some(json!({
        "gradedCard": known("gradedCard"),
        "catalogItemId": text("catalogItemId")?,
        "productId": text("productId")?,
        "storageLocationId": text("storageLocationId")?,
        "totalQuantity": whole.then_some(total as i64)?,
        "acquisitionCostAmount": known("acquisitionCostAmount"),
        "acquisitionCostCurrencyCode": known("acquisitionCostCurrencyCode"),
        "streamVersion": history.last()?.0,
    }))
}
