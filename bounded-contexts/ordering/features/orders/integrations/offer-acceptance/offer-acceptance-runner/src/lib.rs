//! The leased passes of Ordering's two offer acceptance reactions, their
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness or serving change. An accepted offer is recorded in
//! `ordering_offer_acceptance_inputs`, then the offer, or its batch once every
//! row of it has arrived, becomes the orders the incumbent's `CreateOrder`
//! commands decide. A batch is one seller's offers of one size under one id. A
//! sale that ended with part of a batch accepted marks the seller's batches of
//! that id in `ordering_ended_offer_batches` and orders that part. An offer
//! beyond the number its batch is ordered with is ordered alone. See the README
//! for what it does not cover.
use chase_sets_ordering_order_page_runner as order_page;
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    package_plan::Unplanned,
    time::{self, Parsed},
};
use order_page::{Statement, bind};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod address;
pub mod ended;
pub mod money;
pub mod order;
pub mod plan;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod rates;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "ordering.marketplace-offer-acceptance";
pub const PROJECTION: &str = "ordering-marketplace-offer-acceptance";
pub const CHECKPOINT: &str = "ordering-marketplace-offer-acceptance:marketplace:v4";
pub const LEASE: &str = "projection-group:ordering.ordering-marketplace-offer-acceptance";
pub const ACCEPTED: &str = "marketplace.offer.accepted";
pub const EVENT_TYPES: [&str; 1] = [ACCEPTED];
/// The orders' own events are the reaction's other output.
pub const OWNED_TABLES: &[&str] = &["ordering_offer_acceptance_inputs"];
pub const ENDED_SUBSCRIPTION: &str = "ordering.unfinished-offer-batch";
pub const ENDED_PROJECTION: &str = "ordering-unfinished-offer-batch";
pub const ENDED_CHECKPOINT: &str = "ordering-unfinished-offer-batch:checkout:v1";
pub const ENDED_LEASE: &str = "projection-group:ordering.ordering-unfinished-offer-batch";
pub const ENDED_EVENT_TYPES: [&str; 1] = [ended::CONFIRMED];
pub const ENDED_OWNED_TABLES: &[&str] = &["ordering_ended_offer_batches"];
/// The two events each order starts with.
pub const CREATED: &str = order_page::CREATED;
pub const AMOUNTS: &str = "ordering.order.line-item-amounts-published";
/// `sourceType` of every order this reaction creates.
pub const SOURCE_TYPE: &str = "offer-acceptance";
/// `acceptedOfferInputWaitMs`: how long after a fact its supply inputs may
/// still be on their way.
pub const INPUT_WAIT_MS: i64 = 15 * 60 * 1000;
/// `lockAcceptedOfferBatch`: held until the transaction ends by everything
/// that decides whether a batch is ordered, on either host.
pub const BATCH_LOCK_SQL: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
/// The lock's key, followed by the batch id.
pub const BATCH_LOCK_KEY: &str = "ordering.accepted-offer-batch:";
/// `findEndedOfferBatchSize`: how many offers are enough to order the seller's
/// batch since its sale ended early, by `ended_key`. No row while its sale has
/// not ended early. Read under the batch's lock.
pub const ENDED_SQL: &str = "SELECT offer_count
     FROM ordering_ended_offer_batches
     WHERE acceptance_batch_id = $1";
/// `listOrderedAcceptedOffers`: which of these recorded offers the order pages
/// already show an order for. A line names no offer, so the moment its evidence
/// snapshot was made tells the offers of one buyer on one listing apart.
pub const ORDERED_SQL: &str = "SELECT accepted.offer_id
     FROM ordering_offer_acceptance_inputs AS accepted
     WHERE accepted.offer_id = ANY($1::text[])
       AND EXISTS (
         SELECT 1
         FROM ordering_order_pages AS page
         JOIN ordering_order_line_pages AS line
           ON line.order_id = page.order_id
         WHERE page.source_type = 'offer-acceptance'
           AND page.source_reference_id IN (accepted.offer_id, accepted.acceptance_batch_id)
           AND page.seller_account_id = accepted.seller_account_id
           AND page.buyer_account_id = accepted.buyer_account_id
           AND line.listing_id = accepted.listing_id
           AND line.listing_evidence_snapshot->>'createdAt' = accepted.listing_evidence_snapshot->>'createdAt'
       )";
/// `explainUnavailableCommittedListing`: why the lookup of a committed listing
/// found nothing to sell.
pub const EXPLAIN_SQL: &str = r#"SELECT
       item.item_id IS NOT NULL AS has_item,
       listing.terms_resolved_at IS NOT NULL AS has_terms,
       listing.price_currency_code IS NOT DISTINCT FROM 'USD' AS in_usd,
       listing.quantity_cap,
       COALESCE(item.total_quantity, 0) - COALESCE((
         SELECT SUM(hold.quantity)
         FROM ordering_inventory_hold_inputs AS hold
         WHERE hold.item_id = item.item_id
           AND hold.status = 'active'
       ), 0)::integer AS unheld_quantity
     FROM ordering_market_listing_inputs AS listing
     LEFT JOIN ordering_inventory_item_inputs AS item
       ON item.item_id = listing.inventory_item_id
     WHERE listing.listing_id = $1"#;
/// What a refusal says of a committed listing, after its id.
pub const NOT_AVAILABLE: &str = "is not available in Ordering";
pub const NOT_ENOUGH: &str = "no longer has enough reservable supply";

/// The reason `EXPLAIN_SQL`'s row gives, the first that holds.
pub fn explain(item: bool, terms: bool, usd: bool, unheld: i32, cap: i32) -> &'static str {
    if !item {
        NOT_AVAILABLE
    } else if !terms {
        "has no fee terms in Ordering"
    } else if !usd {
        "is not priced in US dollars"
    } else if unheld <= 0 {
        "has no stock left"
    } else if cap <= 0 {
        "has no quantity left to sell"
    } else {
        NOT_AVAILABLE
    }
}

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "ordering",
    version: 4,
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
    rejected: "ordering offer acceptance rejected",
    interrupted: "ordering offer acceptance transaction interrupted",
};
pub const ENDED_REPLAY: Replay = Replay {
    subscription: ENDED_SUBSCRIPTION,
    projection: ENDED_PROJECTION,
    source: "checkout",
    version: 1,
    checkpoint: ENDED_CHECKPOINT,
    lease: ENDED_LEASE,
    event_types: &ENDED_EVENT_TYPES,
    rejected: "ordering unfinished offer batch rejected",
    interrupted: "ordering unfinished offer batch transaction interrupted",
    ..REPLAY
};

/// The reaction a pass or command is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    /// An offer was accepted.
    Acceptance,
    /// A sale ended with part of its batch accepted.
    Ended,
}

/// A fact this port does not apply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// A value this port does not read as JavaScript would. The group stalls
    /// rather than create an order the incumbent might not.
    Shape,
}

impl From<order_page::Stop> for Stop {
    fn from(stop: order_page::Stop) -> Self {
        match stop {
            order_page::Stop::Data => Self::Data,
            order_page::Stop::Poison => Self::Poison,
            order_page::Stop::Coercion(_) => Self::Shape,
        }
    }
}

impl From<Unplanned> for Stop {
    fn from(_: Unplanned) -> Self {
        Self::Shape
    }
}

/// The accepted offer's row, kept only over an older version of the offer.
pub const UPSERT_SQL: &str = r#"INSERT INTO ordering_offer_acceptance_inputs (
           offer_id,
           buyer_account_id,
           seller_account_id,
           listing_id,
           inventory_item_id,
           listing_version,
           catalog_catalog_item_id,
           product_id,
           item_title,
           item_subtitle,
           selected_options,
           product_summary,
           price_amount,
           price_currency_code,
           offer_stream_version,
           marketplace_sales_fee_percentage_bps,
           marketplace_sales_fee_fixed_amount,
           marketplace_sales_fee_cap_amount,
           marketplace_sales_fee_unit_amount,
           seller_net_unit_amount,
           shipping_allowance_percentage_bps,
           terms_schedule_id,
           terms_agreement_id,
           terms_resolved_at,
           fee_quote_fingerprint,
           listing_evidence_policy_id,
           listing_evidence_policy_version,
           listing_evidence_policy_hash,
           listing_evidence_snapshot,
           quantity_requested,
           shipping_destination_snapshot,
           accepted_at,
           acceptance_batch_id,
           acceptance_batch_size,
           updated_at,
           inventory_item_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36
         )
         ON CONFLICT (offer_id) DO UPDATE
         SET buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             listing_id = EXCLUDED.listing_id,
             inventory_item_id = EXCLUDED.inventory_item_id,
             listing_version = EXCLUDED.listing_version,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             item_title = EXCLUDED.item_title,
             item_subtitle = EXCLUDED.item_subtitle,
             selected_options = EXCLUDED.selected_options,
             product_summary = EXCLUDED.product_summary,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             offer_stream_version = EXCLUDED.offer_stream_version,
             marketplace_sales_fee_percentage_bps = EXCLUDED.marketplace_sales_fee_percentage_bps,
             marketplace_sales_fee_fixed_amount = EXCLUDED.marketplace_sales_fee_fixed_amount,
             marketplace_sales_fee_cap_amount = EXCLUDED.marketplace_sales_fee_cap_amount,
             marketplace_sales_fee_unit_amount = EXCLUDED.marketplace_sales_fee_unit_amount,
             seller_net_unit_amount = EXCLUDED.seller_net_unit_amount,
             shipping_allowance_percentage_bps = EXCLUDED.shipping_allowance_percentage_bps,
             terms_schedule_id = EXCLUDED.terms_schedule_id,
             terms_agreement_id = EXCLUDED.terms_agreement_id,
             terms_resolved_at = EXCLUDED.terms_resolved_at,
             fee_quote_fingerprint = EXCLUDED.fee_quote_fingerprint,
             listing_evidence_policy_id = EXCLUDED.listing_evidence_policy_id,
             listing_evidence_policy_version = EXCLUDED.listing_evidence_policy_version,
             listing_evidence_policy_hash = EXCLUDED.listing_evidence_policy_hash,
             listing_evidence_snapshot = EXCLUDED.listing_evidence_snapshot,
             quantity_requested = EXCLUDED.quantity_requested,
             shipping_destination_snapshot = EXCLUDED.shipping_destination_snapshot,
             accepted_at = EXCLUDED.accepted_at,
             acceptance_batch_id = EXCLUDED.acceptance_batch_id,
             acceptance_batch_size = EXCLUDED.acceptance_batch_size,
             updated_at = EXCLUDED.updated_at,
             inventory_item_version = EXCLUDED.inventory_item_version
         WHERE ordering_offer_acceptance_inputs.offer_stream_version < EXCLUDED.offer_stream_version
         RETURNING offer_id"#;

/// How the incumbent renders one bind of `UPSERT_SQL`.
enum Bind {
    Member(&'static str),
    /// `member ?? fallback`
    Or(&'static str, &'static str),
    /// `member ?? other member`
    OrMember(&'static str, &'static str),
    /// `JSON.stringify(member)`: undefined binds NULL, null the JSON null.
    Json(&'static str),
    /// `JSON.stringify` of the member when it is an array, else of `[]`.
    List(&'static str),
    StreamVersion,
    RecordedAt,
}

const BINDS: [Bind; 36] = [
    Bind::Member("offerId"),
    Bind::Member("buyerAccountId"),
    Bind::Member("sellerAccountId"),
    Bind::Member("listingId"),
    Bind::Member("inventoryItemId"),
    Bind::Member("listingVersion"),
    Bind::Member("catalogItemId"),
    Bind::Member("productId"),
    Bind::Member("itemTitle"),
    Bind::Member("itemSubtitle"),
    Bind::List("selectedOptions"),
    Bind::Member("productSummary"),
    Bind::Member("priceAmount"),
    Bind::Member("priceCurrencyCode"),
    Bind::StreamVersion,
    Bind::Or("marketplaceSalesFeePercentageBps", "0"),
    Bind::OrMember(
        "marketplaceSalesFeeFixedAmount",
        "marketplaceSalesFeeUnitAmount",
    ),
    Bind::Member("marketplaceSalesFeeCapAmount"),
    Bind::Member("marketplaceSalesFeeUnitAmount"),
    Bind::Member("sellerNetUnitAmount"),
    Bind::Or("shippingAllowancePercentageBps", "500"),
    Bind::Member("termsScheduleId"),
    Bind::Member("termsAgreementId"),
    Bind::Member("termsResolvedAt"),
    Bind::Member("feeQuoteFingerprint"),
    Bind::Member("listingEvidencePolicyId"),
    Bind::Member("listingEvidencePolicyVersion"),
    Bind::Member("listingEvidencePolicyHash"),
    Bind::Json("listingEvidenceSnapshot"),
    Bind::Member("quantityRequested"),
    Bind::Json("shippingDestinationSnapshot"),
    Bind::Member("acceptedAt"),
    Bind::Member("acceptanceBatchId"),
    Bind::Member("acceptanceBatchSize"),
    Bind::RecordedAt,
    Bind::Member("inventoryItemVersion"),
];

/// A member that is neither undefined nor null, as `??` reads it.
pub(crate) fn present(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| !value.is_null())
}

impl Bind {
    fn value(&self, row: &Fact, data: &Map<String, Value>) -> Result<Option<String>, Stop> {
        Ok(match *self {
            Self::Member(name) => bind(data.get(name), name)?,
            Self::Or(name, fallback) => match present(data.get(name)) {
                Some(value) => bind(Some(value), name)?,
                None => Some(fallback.to_owned()),
            },
            Self::OrMember(name, other) => {
                bind(present(data.get(name)).or_else(|| data.get(other)), name)?
            }
            Self::Json(name) => data.get(name).map(js::stringify),
            Self::List(name) => Some(match data.get(name) {
                Some(list @ Value::Array(_)) => js::stringify(list),
                _ => "[]".to_owned(),
            }),
            Self::StreamVersion => Some(row.version.to_string()),
            Self::RecordedAt => Some(row.recorded_at.clone()),
        })
    }
}

/// The supply rows an offer cannot be ordered without.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Supply {
    pub listing: String,
    pub item: String,
    /// The item version the seller accepted against, when the fact names one.
    pub version: Option<i64>,
}

/// An offer ordered on its own: its id, which the orders are sourced from,
/// when it was recorded, and the supply it waits for.
#[derive(Clone, Debug, PartialEq)]
pub struct Alone {
    pub id: String,
    pub recorded_ms: i64,
    pub supply: Supply,
}

/// `AcceptedOfferBatch`: offers sold together. An id may be used for more than
/// one sale, so only offers of one seller that also name one size belong
/// together.
#[derive(Clone, Debug, PartialEq)]
pub struct OfferBatch {
    pub id: String,
    pub seller: String,
    pub size: f64,
}

/// `acceptedOfferBatchSize`: an offer that names no size is a batch of its own.
pub fn batch_size<T: From<u8>>(size: Option<T>) -> T {
    size.unwrap_or_else(|| T::from(1))
}

/// `endedOfferBatchKey`: what an ended batch's row is stored under.
pub fn ended_key(seller: &str, batch: &str) -> String {
    format!("{seller}/{batch}")
}

/// What a batch fact does once it holds its batch: `onOfferAccepted`'s rule
/// over the rows of the batch here, the count an early end of its sale
/// recorded, and the batch's size.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Turn {
    /// The batch was ordered without this offer, which is ordered alone.
    Alone,
    /// Fewer offers are here than the batch is ordered with.
    Wait,
    /// The batch's offers without an order are ordered together.
    Order,
}

pub fn turn(rows: usize, ended: Option<i32>, size: f64) -> Turn {
    let count = rows as f64;
    let ordered_with = ended.map_or(size, f64::from).min(size);
    if count < ordered_with {
        Turn::Wait
    } else if count == ordered_with {
        Turn::Order
    } else {
        Turn::Alone
    }
}

/// What follows a row that was written.
#[derive(Clone, Debug, PartialEq)]
pub enum Next {
    /// An offer in another currency is only recorded.
    Kept,
    /// The offer is ordered alone.
    Offer(Alone),
    /// The offer is ordered with its batch, once enough rows of it are here.
    /// One beyond those is ordered `alone` instead, so a fact that cannot be
    /// read that way stalls only then.
    Batch {
        batch: OfferBatch,
        alone: Result<Alone, Stop>,
    },
}

/// The incumbent's upsert of a stored fact and what it then does, `None` for
/// another type.
pub fn accept(row: &Fact) -> Result<Option<(Statement, Next)>, Stop> {
    if row.kind != ACCEPTED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let version = data.get("inventoryItemVersion").map(version).transpose()?;
    let values = BINDS
        .iter()
        .map(|bind| bind.value(row, data))
        .collect::<Result<_, _>>()?;
    let upsert = Statement {
        sql: UPSERT_SQL,
        values,
    };
    Ok(Some((upsert, next(row, data, version)?)))
}

fn next(row: &Fact, data: &Map<String, Value>, version: Option<i64>) -> Result<Next, Stop> {
    if data.get("priceCurrencyCode").and_then(Value::as_str) != Some("USD") {
        return Ok(Next::Kept);
    }
    let batch = match present(data.get("acceptanceBatchId")) {
        None => "",
        Some(id) => id.as_str().ok_or(Stop::Shape)?,
    };
    if !batch.is_empty() {
        let size = present(data.get("acceptanceBatchSize"))
            .map(|size| size.as_f64().ok_or(Stop::Shape))
            .transpose()?;
        return Ok(Next::Batch {
            batch: OfferBatch {
                id: batch.to_owned(),
                seller: text(data, "sellerAccountId")?,
                size: batch_size(size),
            },
            alone: alone(row, data, version),
        });
    }
    alone(row, data, version).map(Next::Offer)
}

fn alone(row: &Fact, data: &Map<String, Value>, version: Option<i64>) -> Result<Alone, Stop> {
    let recorded_ms = match time::parse(&row.recorded_at) {
        Parsed::Ms(ms) => ms,
        Parsed::NaN | Parsed::Unknown => return Err(Stop::Shape),
    };
    Ok(Alone {
        id: text(data, "offerId")?,
        recorded_ms,
        supply: Supply {
            listing: text(data, "listingId")?,
            item: text(data, "inventoryItemId")?,
            version,
        },
    })
}

/// `Number.isSafeInteger(value) && value >= 1`.
fn version(value: &Value) -> Result<i64, Stop> {
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    value
        .as_f64()
        .filter(|version| version.fract() == 0.0 && (1.0..=MAX_SAFE).contains(version))
        .map(|version| version as i64)
        .ok_or(Stop::Poison)
}

/// An id the incumbent carries as it is stored.
pub(crate) fn text(data: &Map<String, Value>, name: &str) -> Result<String, Stop> {
    let value = data.get(name).and_then(Value::as_str);
    value.map(str::to_owned).ok_or(Stop::Shape)
}
