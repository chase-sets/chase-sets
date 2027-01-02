//! The leased pass of Marketplace's reaction to a changed Market Price, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness or serving change. Each estimate requests one pass of work over the
//! managed offers on its exact Product: the first event of a stream the fact
//! names, which the incumbent's scheduled runner claims and carries out. See the
//! README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt::Write;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.managed-offer-reaction";
pub const PROJECTION: &str = "marketplace-managed-offer-reaction";
pub const CHECKPOINT: &str = "marketplace-managed-offer-reaction:pricing:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-managed-offer-reaction";
pub const ESTIMATED: &str = "pricing.market-price.estimated";
pub const EVENT_TYPES: [&str; 1] = [ESTIMATED];
/// The reaction writes no table. Its events are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

pub const REQUESTED: &str = "marketplace.offer.work-requested";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "pricing",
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
    rejected: "marketplace managed offer reaction rejected",
    interrupted: "marketplace managed offer reaction transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison,
}

/// Work asked for on a Product's managed offers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub catalog_item: String,
    pub product: String,
    /// The lowercase SHA-256 of the Product and what asked for it, so the same
    /// cause names the same work again.
    pub work: String,
}

impl Request {
    /// Work on a Product, asked for by the fact or recovery run `cause` names.
    pub fn new(catalog_item: String, product: String, cause: &str) -> Self {
        let asked = json!([{ "catalogItemId": catalog_item, "productId": product }, cause]);
        Self {
            work: work(&asked),
            catalog_item,
            product,
        }
    }

    pub fn stream(&self) -> String {
        format!("marketplace.offer-work-{}", self.work)
    }

    /// `marketplace.offer.work-requested` for a changed price.
    pub fn payload(&self, now: &str) -> Value {
        self.payload_of("reaction", now)
    }

    /// `marketplace.offer.work-requested` of a kind, available from `now`.
    pub fn payload_of(&self, kind: &str, now: &str) -> Value {
        json!({
            "catalogItemId": self.catalog_item,
            "productId": self.product,
            "kind": kind,
            "workId": self.work,
            "afterOfferId": "",
            "status": "pending",
            "availableAt": now,
        })
    }
}

/// The incumbent handler's request for a stored fact, `None` for another type.
/// An estimate that does not name an exact Product throws.
pub fn request(row: &Fact) -> Result<Option<Request>, Stop> {
    if row.kind != ESTIMATED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let text = |key: &str| match data.get(key) {
        Some(Value::String(text)) => Ok(text.clone()),
        _ => Err(Stop::Poison),
    };
    let (catalog_item, product) = (text("catalogItemId")?, text("productId")?);
    Ok(Some(Request::new(catalog_item, product, &row.id)))
}

/// The hash that names work. The incumbent writes the Product's members in key order.
fn work(asked: &Value) -> String {
    hex(&Sha256::digest(js::identity(asked).as_bytes()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut text, byte| {
        // Writing to a String cannot fail.
        let _ = write!(text, "{byte:02x}");
        text
    })
}
