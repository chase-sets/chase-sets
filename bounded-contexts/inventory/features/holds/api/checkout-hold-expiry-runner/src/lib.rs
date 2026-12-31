//! `inventory.checkout-hold-expiry`: ends the checkout holds whose time is up, so the
//! stock of a checkout nobody came back to is for sale again. See the README for what
//! differs.
use chase_sets_projection_runner::{
    Fact,
    time::{self, Parsed},
};
use serde_json::{Value, json};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const EXPIRED: &str = "inventory.hold.expired";

/// A checkout hold whose time is up, as its own stream has it.
#[derive(Debug, PartialEq, Eq)]
pub struct Lapsed {
    id: String,
    /// The seller's.
    pub account: String,
}

impl Lapsed {
    /// `decideInventoryHold` for `ExpireInventoryHold`. The time it is given is not before
    /// the hold's own, or the hold were not lapsed.
    pub fn expired(&self, at: &str) -> Value {
        json!({ "holdId": self.id, "expiredAt": at })
    }
}

/// `lapsedCheckoutHoldOwner`: the hold when there is something to end at `now`, in
/// milliseconds. It folds the history as `evolveInventoryHold` does, which takes any
/// payload of a known event. The code it refuses with is fixed and safe to log.
pub fn lapsed(history: &[Fact], now: i64) -> Result<Option<Lapsed>, &'static str> {
    let nothing = &Value::Null;
    let (mut id, mut account, mut purpose, mut until) = (nothing, nothing, nothing, nothing);
    let mut active = true;
    for event in history {
        let data = &event.payload;
        match event.kind.as_str() {
            "inventory.hold.placed" => {
                (id, account) = (&data["holdId"], &data["accountId"]);
                (purpose, until) = (&data["purpose"], &data["expiresAt"]);
                active = true;
            }
            "inventory.hold.converted" => {
                (purpose, until) = (&data["purpose"], &data["expiresAt"]);
            }
            "inventory.hold.extended" => until = &data["expiresAt"],
            "inventory.hold.released" | "inventory.hold.consumed" | EXPIRED => active = false,
            _ => return Err("event-unknown"),
        }
    }
    if !active || account.is_null() || purpose != "checkout" || until.is_null() {
        return Ok(None);
    }
    match until.as_str().map(time::parse) {
        Some(Parsed::Ms(until)) if until <= now => {}
        Some(Parsed::Ms(_) | Parsed::NaN) => return Ok(None),
        // A time this port does not evaluate is not guessed.
        Some(Parsed::Unknown) | None => return Err("time-unreadable"),
    }
    let text = |value: &Value| {
        let text = value.as_str().filter(|text| !text.is_empty());
        text.map(str::to_owned).ok_or("owner-unreadable")
    };
    Ok(Some(Lapsed {
        id: text(id)?,
        account: text(account)?,
    }))
}
