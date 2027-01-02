//! The leased Marketplace collections pause pass, its replay-only recovery and
//! the operator's blocked-stream retry. No bootstrap, readiness or serving
//! change. When Settlement opens collections on a seller's negative balance,
//! the seller's listings pause as the incumbent's
//! `disableSellerListingAvailability` pauses them: the seller's availability
//! stream is read, an attempt already recorded there is honoured, and the fact
//! the aggregate decides is appended under the attempt's own id. See the README
//! for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, Stamped, js};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.settlement-negative-balance-projection";
pub const PROJECTION: &str = "marketplace-settlement-negative-balance-projection";
pub const CHECKPOINT: &str = "marketplace-settlement-negative-balance-projection:settlement:v1";
pub const LEASE: &str =
    "projection-group:marketplace.marketplace-settlement-negative-balance-projection";
const COLLECTIONS_OPENED: &str = "settlement.wallet.negative-balance-collections-opened";
pub const EVENT_TYPES: [&str; 1] = [COLLECTIONS_OPENED];
/// The projection writes no table. The facts it appends are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

pub const DISABLED: &str = "marketplace.seller-listing-availability.disabled";
const ENABLED: &str = "marketplace.seller-listing-availability.enabled";
/// The aggregate's other facts, which leave the listings side as it was.
const ELSEWHERE: [&str; 5] = [
    "marketplace.seller-listing-availability.offers-disabled",
    "marketplace.seller-listing-availability.offers-enabled",
    "marketplace.seller-listing-availability.away-window-scheduled",
    "marketplace.seller-listing-availability.away-window-cancelled",
    "marketplace.seller-listing-availability.commitment-checked",
];
const KIND: &str = "seller.availability";
const REASON: &str = "operations";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "settlement",
    target: "marketplace",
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
    rejected: "marketplace collections pause rejected",
    interrupted: "marketplace collections pause transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
}

/// The incumbent's command for a stored fact: whose listings pause, and the
/// attempt that a repeat of the same fact finds again.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Command {
    pub account: String,
    pub stream: String,
    fingerprint: String,
}

/// The handler's command, `None` for another type.
pub fn command(row: &Fact) -> Result<Option<Command>, Stop> {
    if row.kind != COLLECTIONS_OPENED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let account = data
        .get("accountId")
        .and_then(Value::as_str)
        .filter(|account| identity(account))
        .ok_or(Stop::Poison)?;
    let key = sha256(&json!(["negative-balance", row.id, account]));
    let target = json!({ "id": account, "kind": "seller" });
    Ok(Some(Command {
        account: account.to_owned(),
        stream: format!("marketplace.seller-listing-availability-{account}"),
        fingerprint: sha256(&json!([account, KIND, target, key])),
    }))
}

impl Command {
    /// What the ids of the attempt's events start with, before `:<index>`.
    pub fn prefix(&self) -> String {
        format!("mla_{}", self.fingerprint)
    }

    /// `listingAttemptMetadata`.
    pub fn metadata(&self) -> Value {
        json!({
            "marketplaceAttempt": {
                "schemaVersion": 1,
                "mutationKind": KIND,
                "attemptKeyFingerprint": self.fingerprint,
                "requestHash": request_hash(),
            },
        })
    }

    /// `readListingAttemptReceipt`: whether the stream already holds this
    /// attempt. One recorded for another account or request is a conflict, and
    /// one without the fact that ends it is incomplete; both throw.
    fn recorded(&self, stamped: &[Stamped]) -> Result<bool, Stop> {
        let expected = self.metadata();
        let expected = &expected["marketplaceAttempt"];
        let matches = |event: &Stamped| {
            let attempt = &event.metadata["marketplaceAttempt"];
            event.account == self.account
                && ["mutationKind", "attemptKeyFingerprint", "requestHash"]
                    .iter()
                    .all(|member| attempt[member] == expected[member])
        };
        let ends = |event: &Stamped| [DISABLED, ENABLED].contains(&event.kind.as_str());
        match stamped {
            [] => Ok(false),
            _ if stamped.iter().all(matches) && stamped.iter().any(ends) => Ok(true),
            _ => Err(Stop::Poison),
        }
    }
}

/// The payload of the pause the command decides at `now`, or `None` when this
/// attempt already ran or the listings are already paused just so. `stamped`
/// are the events of the history whose ids start with the attempt's prefix.
pub fn decide(
    history: &[Fact],
    stamped: &[Stamped],
    command: &Command,
    now: &str,
) -> Result<Option<Value>, Stop> {
    if command.recorded(stamped)? {
        return Ok(None);
    }
    if paused(history)?.is_some_and(standing) {
        return Ok(None);
    }
    Ok(Some(json!({
        "accountId": command.account,
        "reasonCategory": REASON,
        "availableAgainOn": null,
        "availableAgainAt": null,
        "disabledAt": now,
        "disabledBy": "seller",
        "preserveOtherSide": true,
    })))
}

/// `evolveSellerListingAvailability` over a complete stream, for the listings
/// side alone: the fact that paused them, unless a later one resumed them. A
/// type the aggregate does not know throws.
fn paused(history: &[Fact]) -> Result<Option<&Map<String, Value>>, Stop> {
    let mut paused = None;
    for event in history {
        match event.kind.as_str() {
            DISABLED => paused = Some(event.payload.as_object().ok_or(Stop::Poison)?),
            ENABLED => paused = None,
            kind if ELSEWHERE.contains(&kind) => {}
            _ => return Err(Stop::Poison),
        }
    }
    Ok(paused)
}

/// Whether a pause is the one this command asks for: for operations, with no
/// planned return. A fact without `availableAgainOn` is not (`undefined` is not
/// `null`), while one without `availableAgainAt` predates it and reads as null.
fn standing(pause: &Map<String, Value>) -> bool {
    pause.get("reasonCategory").and_then(Value::as_str) == Some(REASON)
        && pause.get("availableAgainOn") == Some(&Value::Null)
        && pause.get("availableAgainAt").is_none_or(Value::is_null)
}

/// The recovery contract's `identity`.
fn identity(text: &str) -> bool {
    (1..=1024).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_:.,=|%-".contains(&byte))
}

/// The hash of `marketplaceListingCanonicalRequest` for this one request.
fn request_hash() -> String {
    sha256(&json!({
        "availableAgainAt": null,
        "availableAgainOn": null,
        "reasonCategory": REASON,
        "status": "unavailable",
    }))
}

/// As `canonicalMarketplaceRequest` writes it: each object's members in key order.
fn sha256(value: &Value) -> String {
    Sha256::digest(js::identity(value).as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
