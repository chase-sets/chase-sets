//! The leased Pricing group that keeps the TCGplayer sales and asks a seller's
//! own extension read, for that seller alone: Channels' admitted evidence and
//! its withdrawal, and Identity's closed accounts. Its two subscriptions run
//! under the group's one lease, with the group's replay-only recovery and the
//! operator's blocked-stream retry of either member. No bootstrap, wake,
//! readiness or serving change. See the README for what it does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const PROJECTION: &str = "pricing-seller-market-evidence-projection";
pub const LEASE: &str = "projection-group:pricing.pricing-seller-market-evidence-projection";
/// The tables context.json gives the group. It also writes
/// `pricing_seller_market_subject_withdrawals`, which outlives the rows it shadows.
pub const OWNED_TABLES: &[&str] = &[
    "pricing_seller_market_captures",
    "pricing_seller_market_sales",
    "pricing_seller_market_asks",
    "pricing_seller_market_account_erasures",
];

pub const ADMITTED: &str = "channels.seller-market-evidence.admitted";
pub const WITHDRAWN: &str = "channels.seller-market-evidence.withdrawn";
pub const CLOSED: &str = "identity.account.closed";
/// `extractIdFromStreamId(event.streamId, "identity.account-")`.
pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        // The manifest gives both subscriptions one name.
        subscription: "pricing.seller-market-evidence-projection",
        projection: PROJECTION,
        source,
        target: "pricing",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "seller market evidence mutation rejected",
        interrupted: "seller market evidence transaction interrupted",
    }
}

pub const CHANNELS: Replay = replay(
    "channels",
    "pricing-seller-market-evidence-projection:channels:v1",
    &[ADMITTED, WITHDRAWN],
);
pub const CHANNELS_ORDER: u32 = 150;
pub const IDENTITY: Replay = replay(
    "identity",
    "pricing-seller-market-evidence-projection:identity:v1",
    &[CLOSED],
);
pub const IDENTITY_ORDER: u32 = 160;

/// The group's subscriptions in the order it runs them.
pub const REPLAYS: [(Replay, u32); 2] = [(CHANNELS, CHANNELS_ORDER), (IDENTITY, IDENTITY_ORDER)];

/// The context an admission's pseudonym is resolved in, which is also its source.
pub const READS: &[&str] = &["channels"];

/// `sellerMarketEvidenceRetentionSeconds`, in milliseconds.
pub const RETENTION_MS: i64 = 180 * 86_400 * 1000;

/// A withdrawal: the latest one of a subject stands, and its evidence goes.
pub const WITHDRAW: &str = "INSERT INTO pricing_seller_market_subject_withdrawals AS w (subject, withdrawn_through) \
    VALUES ($1, $2::text::timestamptz) ON CONFLICT (subject) \
    DO UPDATE SET withdrawn_through = GREATEST(w.withdrawn_through, EXCLUDED.withdrawn_through)";
pub const FORGET_SUBJECT: &str = "DELETE FROM pricing_seller_market_captures \
    WHERE subject = $1 AND recorded_at <= $2::text::timestamptz";
/// A closed account: the latest closure stands, and all its evidence goes.
pub const ERASE: &str = "INSERT INTO pricing_seller_market_account_erasures AS e (seller_account_id, erased_through) \
    VALUES ($1, $2::text::timestamptz) ON CONFLICT (seller_account_id) \
    DO UPDATE SET erased_through = GREATEST(e.erased_through, EXCLUDED.erased_through)";
pub const FORGET_ACCOUNT: &str =
    "DELETE FROM pricing_seller_market_captures WHERE seller_account_id = $1";

/// Whether an admission's subject was withdrawn when it was recorded or since.
pub const IS_WITHDRAWN: &str = "SELECT 1 FROM pricing_seller_market_subject_withdrawals \
    WHERE subject = $1 AND withdrawn_through >= $2::text::timestamptz";
/// `resolveSellerMarketEvidenceSubject`, read from Channels.
pub const SELLER: &str = "SELECT s.account_id, s.connection_id FROM channel_seller_market_evidence_subjects s \
    WHERE s.subject = $1::text::uuid AND NOT EXISTS (SELECT 1 FROM channel_tcgplayer_seller_binding_accounts a \
    WHERE a.account_id = s.account_id AND a.closed_at IS NOT NULL)";
pub const IS_ERASED: &str =
    "SELECT 1 FROM pricing_seller_market_account_erasures WHERE seller_account_id = $1";

/// One product's capture. A capture that is there already keeps its rows.
pub const CAPTURE: &str = "INSERT INTO pricing_seller_market_captures \
    (request_id, provider_product_id, seller_account_id, connection_id, subject, catalog_item_id, currency_code, \
    captured_at, sales_status, sales_coverage, listings_status, listings_coverage, recorded_at, \
    listings_printing, listings_language) \
    VALUES ($1, $2::text::integer, $3, $4, $5, $6, $7, $8::text::timestamptz, $9, $10, $11, $12, \
    $13::text::timestamptz, $14, $15) \
    ON CONFLICT (request_id, provider_product_id) DO NOTHING";
pub const SALES: &str = "INSERT INTO pricing_seller_market_sales \
    (request_id, provider_product_id, sale_index, seller_account_id, catalog_item_id, provider_condition, \
    provider_variant, provider_language, listing_type, quantity, unit_price_amount, shipping_amount, sold_at) \
    SELECT $1, $2::text::integer, row.ordinality - 1, $3, $4, row.condition, row.variant, row.language, \
    row.listing_type, row.quantity::integer, row.unit_price::numeric, row.shipping::numeric, row.sold_at::timestamptz \
    FROM unnest($5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[]) \
    WITH ORDINALITY AS row(condition, variant, language, listing_type, quantity, unit_price, shipping, sold_at, ordinality)";
pub const ASKS: &str = "INSERT INTO pricing_seller_market_asks \
    (request_id, provider_product_id, ask_index, seller_account_id, catalog_item_id, \
    anonymous_capture_seller_ordinal, provider_condition, provider_variant, provider_language, delivered_amount) \
    SELECT $1, $2::text::integer, row.ordinality - 1, $3, $4, row.ordinal::integer, row.condition, row.printing, \
    row.language, row.delivered::numeric \
    FROM unnest($5::text[], $6::text[], $7::text[], $8::text[], $9::text[]) \
    WITH ORDINALITY AS row(ordinal, condition, printing, language, delivered, ordinality)";
/// A read that `replaces` a card's asks: the ones read more than a day before it go.
pub const OUTDATE: &str = "DELETE FROM pricing_seller_market_asks AS ask USING pricing_seller_market_captures AS older \
    WHERE older.seller_account_id = $1 AND older.catalog_item_id = $2 AND older.currency_code = $3 \
    AND older.captured_at < $4::text::timestamptz - make_interval(secs => 86400) \
    AND ask.request_id = older.request_id AND ask.provider_product_id = older.provider_product_id";

/// The members of a sale and of an ask, in the order their statements take them.
pub const SALE: [&str; 8] = [
    "condition",
    "variant",
    "language",
    "listingType",
    "quantity",
    "unitPriceAmount",
    "shippingAmount",
    "soldAt",
];
pub const ASK: [&str; 5] = [
    "sellerOrdinal",
    "condition",
    "printing",
    "language",
    "deliveredAmount",
];

/// A fact this port does not project.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison(&'static str),
    /// A value the incumbent carries on in a way this port does not evaluate.
    /// The group stalls until an operator hands the fact over.
    Unported(&'static str),
}

fn data(row: &Fact) -> Result<&Map<String, Value>, Stop> {
    row.payload.as_object().ok_or(Stop::Data)
}

/// A value as node-postgres binds it, which PostgreSQL then reads for its
/// column: a text as it stands, a number or a flag as JavaScript writes it.
fn bound(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(Value::Array(_) | Value::Object(_)) => Err(Stop::Unported(name)),
        Some(scalar) => Ok(Some(js::stringify(scalar))),
    }
}

/// The pseudonym an admission or a withdrawal names, without which it throws.
pub fn subject(row: &Fact) -> Result<&str, Stop> {
    let subject = data(row)?.get("subject").and_then(Value::as_str);
    subject
        .filter(|subject| !subject.is_empty())
        .ok_or(Stop::Poison("subject"))
}

/// The account a closure's stream names. Nothing in its payload is read.
pub fn account(row: &Fact) -> Result<&str, Stop> {
    data(row)?;
    row.stream
        .strip_prefix(ACCOUNT_STREAM_PREFIX)
        .ok_or(Stop::Poison("streamId"))
}

/// Whether evidence was captured longer before `now` than it is kept. A time
/// that is missing or no date is not longer ago; the capture then refuses it.
pub fn expired(row: &Fact, now: i64) -> Result<bool, Stop> {
    let captured = match data(row)?.get("capturedAt") {
        None | Some(Value::Null) => Parsed::NaN,
        Some(Value::String(text)) => time::parse(text),
        Some(_) => Parsed::Unknown,
    };
    match captured {
        Parsed::Ms(at) => Ok(at < now - RETENTION_MS),
        Parsed::NaN => Ok(false),
        Parsed::Unknown => Err(Stop::Unported("capturedAt")),
    }
}

/// Whether Channels could have given out this pseudonym: a lower-case UUID.
/// It resolves no other.
pub fn resolvable(subject: &str) -> bool {
    let digit = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    subject.len() == 36
        && subject.bytes().enumerate().all(|(at, b)| match at {
            8 | 13 | 18 | 23 => b == b'-',
            _ => digit(b),
        })
}

/// The products `for...of` walks: a list's, or none of a blank text.
pub fn products(row: &Fact) -> Result<&[Value], Stop> {
    match data(row)?.get("products") {
        Some(Value::Array(products)) => Ok(products),
        Some(Value::String(text)) if text.is_empty() => Ok(&[]),
        _ => Err(Stop::Poison("products")),
    }
}

/// The seller a pseudonym stands for.
#[derive(Debug, PartialEq, Eq)]
pub struct Seller {
    pub account: String,
    pub connection: String,
}

/// `product.sales` or `product.listings`, whose members cannot be read of nothing.
fn answer<'a>(product: &'a Value, name: &'static str) -> Result<&'a Value, Stop> {
    product
        .get(name)
        .filter(|answer| !answer.is_null())
        .ok_or(Stop::Poison(name))
}

/// `CAPTURE`'s values for one product.
pub fn capture(row: &Fact, seller: &Seller, product: &Value) -> Result<[Option<String>; 15], Stop> {
    let data = data(row)?;
    let (sales, listings) = (answer(product, "sales")?, answer(product, "listings")?);
    // Empty where the asks are of every one. An older worker leaves none, and such asks set no price.
    let only =
        |name, member| Ok(bound(listings.get(name), member)?.or_else(|| Some(String::new())));
    Ok([
        bound(data.get("requestId"), "requestId")?,
        bound(product.get("providerProductId"), "providerProductId")?,
        Some(seller.account.clone()),
        Some(seller.connection.clone()),
        bound(data.get("subject"), "subject")?,
        bound(product.get("catalogItemId"), "catalogItemId")?,
        bound(data.get("currencyCode"), "currencyCode")?,
        bound(data.get("capturedAt"), "capturedAt")?,
        bound(sales.get("status"), "sales.status")?,
        bound(sales.get("coverage"), "sales.coverage")?,
        bound(listings.get("status"), "listings.status")?,
        bound(listings.get("coverage"), "listings.coverage")?,
        Some(row.recorded_at.clone()),
        only("printing", "listings.printing")?,
        only("language", "listings.language")?,
    ])
}

/// Whether a read of a card's asks replaces the older ones, by its listings'
/// status and coverage: it observed them, and they neither failed part way nor
/// contradict themselves. A coverage that is missing is the capture's to refuse.
pub fn replaces(status: Option<&str>, coverage: Option<&str>) -> bool {
    status == Some("observed") && !matches!(coverage, Some("unknown" | "inconsistent"))
}

/// The rows of one of a product's answers, a list per member of `names`. Read
/// only for a capture that is new.
pub fn columns<const N: usize>(
    product: &Value,
    name: &'static str,
    names: &[&'static str; N],
) -> Result<Option<[Vec<Option<String>>; N]>, Stop> {
    let rows = match answer(product, name)?.get("rows") {
        Some(Value::Array(rows)) => rows,
        None | Some(Value::Null) => return Err(Stop::Poison(name)),
        Some(_) => return Err(Stop::Unported(name)),
    };
    if rows.iter().any(Value::is_null) {
        return Err(Stop::Poison(name));
    }
    let mut columns = [const { Vec::new() }; N];
    for (column, name) in columns.iter_mut().zip(names) {
        for row in rows {
            column.push(bound(row.get(name), name)?);
        }
    }
    Ok((!rows.is_empty()).then_some(columns))
}
