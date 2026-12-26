//! The leased passes of Pricing's repricing evaluation reaction, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. A competing ask that changed on Marketplace, or a market price
//! that moved, queues one evaluation of its product as a durable job. The daily
//! drift sweep queues the same for every product with an assigned listing. See
//! the README for what neither covers.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.repricing-evaluation-reaction";
pub const PROJECTION: &str = "pricing-repricing-evaluation-reaction";
pub const LEASE: &str = "projection-group:pricing.pricing-repricing-evaluation-reaction";
pub const MARKETPLACE_KEY: &str = "pricing-repricing-evaluation-reaction:marketplace:v1";
pub const PRICING_KEY: &str = "pricing-repricing-evaluation-reaction:pricing:v1";

const CREATED: &str = "marketplace.listing.created";
const PRICE_UPDATED: &str = "marketplace.listing.price-updated";
pub const ASK_EVENT_TYPES: [&str; 8] = [
    CREATED,
    PRICE_UPDATED,
    "marketplace.listing.quantity-cap-updated",
    "marketplace.listing.published",
    "marketplace.listing.paused",
    "marketplace.listing.auto-unlisted",
    "marketplace.listing.operator-unlisted",
    "marketplace.listing.withdrawn",
];
const ESTIMATED: &str = "pricing.market-price.estimated";
pub const PRICE_EVENT_TYPES: [&str; 1] = [ESTIMATED];
/// The subscriptions' manifest orders.
pub const ASK_ORDER: u32 = 31;
pub const PRICE_ORDER: u32 = 32;
/// The reaction owns no table: the jobs and cooldowns are the engine's.
pub const OWNED_TABLES: &[&str] = &[];

const LISTING_STREAM: &str = "marketplace.listing-";
/// The `changeSource` of a price the engine itself set.
const ENGINE: &str = "repricing-engine";
pub const JOB_KIND: &str = "repricing-evaluation";
/// `ownerPredicateKey`'s kind for a product's freeze.
pub const FREEZE_PREDICATE: &str = "repricing-product-freeze";

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "pricing",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        // A reaction applies one event to a transaction.
        checkpoint_stride: NonZeroUsize::new(1).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "repricing signal rejected",
        interrupted: "repricing signal transaction interrupted",
    }
}

pub const ASKS: Replay = replay("marketplace", MARKETPLACE_KEY, &ASK_EVENT_TYPES);
pub const PRICES: Replay = replay("pricing", PRICING_KEY, &PRICE_EVENT_TYPES);

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison,
    /// An estimate whose product is not named by text, which this port does
    /// not bind.
    Shape,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Product {
    pub item: String,
    pub product: String,
}

/// What a signal is about.
#[derive(Debug, PartialEq, Eq)]
pub enum About {
    /// A competing ask, whose product Pricing looks up.
    Listing(String),
    /// A market price that moved.
    Product(Product),
}

/// `RepricingEvaluationTrigger`.
#[derive(Debug, PartialEq)]
pub struct Trigger {
    kind: &'static str,
    pub event_id: String,
    /// As the estimate stores it; undefined stays out of the JSON.
    version: Option<Value>,
    occurred_at: String,
}

#[derive(Debug, PartialEq)]
pub struct Signal {
    pub about: About,
    pub trigger: Trigger,
}

/// What the fact's handler passes to the engine, None for a fact it skips.
pub fn signal(row: &Fact) -> Result<Option<Signal>, Stop> {
    let asks = ASK_EVENT_TYPES.contains(&row.kind.as_str());
    if !asks && row.kind != ESTIMATED {
        return Ok(None);
    }
    let Value::Object(data) = &row.payload else {
        return Err(Stop::Data);
    };
    let (about, kind, version) = if asks {
        if row.kind == PRICE_UPDATED && is(data, "changeSource", ENGINE) {
            return Ok(None);
        }
        let version = json!(row.version.to_string());
        let listing = About::Listing(listing(row, data)?);
        (listing, "competing-ask-changed", Some(version))
    } else {
        if unmoved(data.get("previousAmount"), data.get("amount")) {
            return Ok(None);
        }
        let text = |name: &str| data.get(name).and_then(Value::as_str).ok_or(Stop::Shape);
        let product = About::Product(Product {
            item: text("catalogItemId")?.to_owned(),
            product: text("productId")?.to_owned(),
        });
        let version = data.get("estimateVersion").cloned();
        (product, "market-price-estimated", version)
    };
    Ok(Some(Signal {
        about,
        trigger: Trigger {
            kind,
            event_id: row.id.clone(),
            version,
            occurred_at: row.occurred_at.clone(),
        },
    }))
}

fn is(data: &Map<String, Value>, name: &str, text: &str) -> bool {
    data.get(name).and_then(Value::as_str) == Some(text)
}

/// The id a creation stores, or the one its stream is named by.
/// `extractIdFromStreamId` throws on another stream.
fn listing(row: &Fact, data: &Map<String, Value>) -> Result<String, Stop> {
    let stored = data.get("listingId").and_then(Value::as_str);
    let named = || row.stream.strip_prefix(LISTING_STREAM);
    let id = match stored.filter(|_| row.kind == CREATED) {
        Some(id) => Some(id),
        None => named(),
    };
    id.map(str::to_owned).ok_or(Stop::Poison)
}

/// `previousAmount === amount`. Two lists or objects of one payload are never
/// one reference.
fn unmoved(before: Option<&Value>, now: Option<&Value>) -> bool {
    match (before, now) {
        (Some(Value::Array(_) | Value::Object(_)), _) => false,
        (Some(Value::Number(before)), Some(Value::Number(now))) => before.as_f64() == now.as_f64(),
        _ => before == now,
    }
}

impl Trigger {
    /// The daily drift sweep's, named by its UTC day and the product, so a day
    /// queues each product once.
    pub fn drift(day: &str, product: &Product, occurred_at: &str) -> Self {
        Self {
            kind: "daily-drift-sweep",
            event_id: format!(
                "daily-drift-sweep:{day}:{}:{}",
                product.item, product.product
            ),
            version: Some(json!(day)),
            occurred_at: occurred_at.into(),
        }
    }

    /// `evaluationJobId`.
    pub fn job(&self) -> String {
        format!("repricing-evaluation:{}", self.event_id)
    }

    /// The job's payload.
    pub fn payload(&self, product: &Product) -> Value {
        let mut trigger = json!({
            "kind": self.kind,
            "eventId": self.event_id,
            "occurredAt": self.occurred_at,
        });
        if let Some(version) = &self.version {
            trigger["signalVersion"] = version.clone();
        }
        json!({
            "catalogItemId": product.item,
            "productId": product.product,
            "trigger": trigger,
        })
    }
}

/// The `EventStoreContext` a job keeps.
pub fn context(tenant: &str, user: &str, account: &str) -> Value {
    json!({
        "tenantId": tenant,
        "audit": { "performedByUserId": user, "forAccountId": account },
    })
}

/// The progress a queued job starts with.
pub fn queued() -> Value {
    json!({ "phase": "queued", "policiesEvaluated": 0, "listingsEvaluated": 0, "listingsChanged": 0 })
}

/// A queued job as its row was stored, with the times as `toISOString` renders
/// them: `toDurableJobPublicSnapshot`.
pub fn snapshot(job: &str, created_at: &str, updated_at: &str) -> Value {
    json!({
        "jobId": job,
        "jobKind": JOB_KIND,
        "status": "queued",
        "progress": queued(),
        "result": null,
        "errorMessage": null,
        "createdAt": created_at,
        "startedAt": null,
        "completedAt": null,
        "updatedAt": updated_at,
    })
}

/// The channel `createPostgresDurableJobStore` notifies by default.
pub const JOB_CHANNEL: &str = "durable_job_events";

/// `emitDurableJobWorkSignal`'s envelope.
pub fn notification(job: &str, sequence: i32, emitted_at: &str) -> Value {
    json!({
        "schemaVersion": 1,
        "payloadVersion": 1,
        "kind": "durable-job.event",
        "source": "durable-job-store",
        "emittedAt": emitted_at,
        "payload": { "jobId": job, "sequence": sequence },
    })
}
