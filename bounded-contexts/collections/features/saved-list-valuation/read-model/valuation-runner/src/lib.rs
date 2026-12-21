//! The leased Saved List valuation projection: Collections' Saved List facts
//! keep each list's owner, visibility and lifecycle and each line's product
//! and tracked quantity, and Pricing's published market estimates keep the
//! current estimate of each product, both subscriptions under the group's one
//! lease, with the group's truncating reset and replay and the operator's
//! blocked-stream retry of either member. No bootstrap, wake or readiness.
//! See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

mod money;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
mod time;

pub const SUBSCRIPTION: &str = "collections.saved-list-valuation-projection";
pub const PROJECTION: &str = "collections-saved-list-valuation-projection";
pub const LEASE: &str = "projection-group:collections.collections-saved-list-valuation-projection";
pub const LISTS_KEY: &str = "collections-saved-list-valuation-projection:collections:v1";
pub const ESTIMATES_KEY: &str = "collections-saved-list-valuation-projection:pricing:v1";
pub const CREATED: &str = "collections.saved-list.created";
pub const ARCHIVED: &str = "collections.saved-list.archived";
pub const VISIBILITY_CHANGED: &str = "collections.saved-list.visibility-changed";
pub const LINE_ADDED: &str = "collections.saved-list.line-added";
pub const LINE_CHANGED: &str = "collections.saved-list.line-changed";
pub const LINE_REMOVED: &str = "collections.saved-list.line-removed";
pub const ESTIMATED: &str = "pricing.market-price.estimated";
/// The worker graph's orders, which each member's event page binds.
pub const LISTS_EVENT_TYPES: [&str; 6] = [
    CREATED,
    ARCHIVED,
    VISIBILITY_CHANGED,
    LINE_ADDED,
    LINE_CHANGED,
    LINE_REMOVED,
];
pub const ESTIMATES_EVENT_TYPES: [&str; 1] = [ESTIMATED];
/// The subscriptions' manifest orders.
pub const LISTS_ORDER: u32 = 30;
pub const ESTIMATES_ORDER: u32 = 40;
/// Pricing's `projectionCascadeChunkSize`. Its handler refreshes no cascade,
/// but the setting makes the incumbent escalate a transaction-budget overrun
/// of a batch to quarantine, which the shared runner does for a bounded
/// replay.
pub const ESTIMATES_CASCADE_BUDGET: u32 = 100;
/// The group's `ownedTables`. Its reset truncates them.
pub const OWNED_TABLES: &[&str] = &[
    "collections_saved_list_valuation_lists",
    "collections_saved_list_valuation_lines",
    "collections_saved_list_market_estimates",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE collections_saved_list_valuation_lists, collections_saved_list_valuation_lines, collections_saved_list_market_estimates";

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
    cascades: Cascades,
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "collections",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "saved list valuation mutation rejected",
        interrupted: "saved list valuation transaction interrupted",
    }
}

pub const LISTS: Replay = replay(
    "collections",
    LISTS_KEY,
    &LISTS_EVENT_TYPES,
    Cascades::Disabled,
);
pub const ESTIMATES: Replay = replay(
    "pricing",
    ESTIMATES_KEY,
    &ESTIMATES_EVENT_TYPES,
    Cascades::Bounded {
        budget: NonZeroU32::new(ESTIMATES_CASCADE_BUDGET).unwrap(),
    },
);

// The incumbent's statements, verbatim. `updateList` interpolates its column
// name; each interpolation is its own statement here.
pub const CREATED_SQL: &str = r#"INSERT INTO collections_saved_list_valuation_lists (
           list_id, owner_account_id, visibility, lifecycle, source_version, changed_at
         ) VALUES ($1, $2, $3, 'active', $4, $5)
         ON CONFLICT (list_id) DO UPDATE SET
           owner_account_id = EXCLUDED.owner_account_id,
           visibility = EXCLUDED.visibility,
           lifecycle = EXCLUDED.lifecycle,
           source_version = EXCLUDED.source_version,
           changed_at = EXCLUDED.changed_at
         WHERE collections_saved_list_valuation_lists.source_version < EXCLUDED.source_version"#;
pub const LIFECYCLE_SQL: &str = r#"UPDATE collections_saved_list_valuation_lists
     SET lifecycle = $2, source_version = $3, changed_at = $4
     WHERE list_id = $1 AND source_version < $3"#;
pub const VISIBILITY_SQL: &str = r#"UPDATE collections_saved_list_valuation_lists
     SET visibility = $2, source_version = $3, changed_at = $4
     WHERE list_id = $1 AND source_version < $3"#;
pub const LINE_ADDED_SQL: &str = r#"INSERT INTO collections_saved_list_valuation_lines (
       list_id, line_id, catalog_catalog_item_id, product_id, tracked_quantity, active, source_version, changed_at
     ) VALUES ($1, $2, $3, $4, $5, true, $6, $7)
     ON CONFLICT (list_id, line_id) DO UPDATE SET
       catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
       product_id = EXCLUDED.product_id,
       tracked_quantity = EXCLUDED.tracked_quantity,
       active = true,
       source_version = EXCLUDED.source_version,
       changed_at = EXCLUDED.changed_at
     WHERE collections_saved_list_valuation_lines.source_version < EXCLUDED.source_version"#;
pub const LINE_CHANGED_SQL: &str = r#"UPDATE collections_saved_list_valuation_lines
         SET tracked_quantity = $3, source_version = $4, changed_at = $5
         WHERE list_id = $1 AND line_id = $2 AND source_version < $4"#;
pub const LINE_REMOVED_SQL: &str = r#"UPDATE collections_saved_list_valuation_lines
         SET active = false, source_version = $3, changed_at = $4
         WHERE list_id = $1 AND line_id = $2 AND source_version < $3"#;
pub const ESTIMATED_SQL: &str = r#"INSERT INTO collections_saved_list_market_estimates (
           catalog_catalog_item_id, product_id, estimate_version, window_started_at, window_ended_at,
           amount, currency_code, band_low_amount, band_high_amount, confidence, estimated_at,
           fresh_until, disclosure, source_global_position, recorded_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::numeric, $15)
         ON CONFLICT (catalog_catalog_item_id, product_id) DO UPDATE SET
           estimate_version = EXCLUDED.estimate_version,
           window_started_at = EXCLUDED.window_started_at,
           window_ended_at = EXCLUDED.window_ended_at,
           amount = EXCLUDED.amount,
           currency_code = EXCLUDED.currency_code,
           band_low_amount = EXCLUDED.band_low_amount,
           band_high_amount = EXCLUDED.band_high_amount,
           confidence = EXCLUDED.confidence,
           estimated_at = EXCLUDED.estimated_at,
           fresh_until = EXCLUDED.fresh_until,
           disclosure = EXCLUDED.disclosure,
           source_global_position = EXCLUDED.source_global_position,
           recorded_at = EXCLUDED.recorded_at
         WHERE collections_saved_list_market_estimates.source_global_position < EXCLUDED.source_global_position"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream: a line
    /// added without a product, or an estimate Pricing's decoder refuses.
    Poison,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls.
    ObjectBind(&'static str),
    /// An estimate time in a form whose `Date.parse` this port does not
    /// evaluate (see [`time::parse`]), with no other reason to throw; the
    /// group stalls.
    Unparsed(&'static str),
}

/// The incumbent's writes for a stored fact, in order, or `None` for a type
/// the group does not handle.
pub fn plan(row: &Fact) -> Result<Option<Vec<Statement>>, Stop> {
    let kind = row.kind.as_str();
    if !LISTS_EVENT_TYPES.contains(&kind) && kind != ESTIMATED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(kind, row.version, row.position, data, &row.recorded_at).map(Some)
}

/// The writes for a payload object. `version` is `event.streamVersion`,
/// `position` `event.globalPosition` and `recorded_at`
/// `event.timing.recordedAt`.
pub fn plan_data(
    kind: &str,
    version: i64,
    position: i64,
    data: &Map<String, Value>,
    recorded_at: &str,
) -> Result<Vec<Statement>, Stop> {
    if kind == ESTIMATED {
        return estimated(data, position, recorded_at);
    }
    let get = |name: &'static str| Bound::Member(data.get(name), name);
    let ver = Bound::Text(version.to_string());
    let (sql, values) = match kind {
        CREATED => (
            CREATED_SQL,
            vec![
                get("listId"),
                get("ownerAccountId"),
                get("visibility"),
                ver,
                get("createdAt"),
            ],
        ),
        ARCHIVED => (
            LIFECYCLE_SQL,
            vec![
                get("listId"),
                Bound::Text("archived".into()),
                ver,
                get("archivedAt"),
            ],
        ),
        VISIBILITY_CHANGED => (
            VISIBILITY_SQL,
            vec![get("listId"), get("visibility"), ver, get("changedAt")],
        ),
        LINE_ADDED => {
            // `input.product.catalogItemId` throws on a null or missing
            // product before any bind; any other value that is not an object
            // reads both members as undefined.
            let product = match data.get("product") {
                None | Some(Value::Null) => return Err(Stop::Poison),
                Some(Value::Object(product)) => Some(product),
                Some(_) => None,
            };
            let member =
                |name: &'static str| Bound::Member(product.and_then(|p| p.get(name)), name);
            (
                LINE_ADDED_SQL,
                vec![
                    get("listId"),
                    get("lineId"),
                    member("catalogItemId"),
                    member("productId"),
                    get("trackedQuantity"),
                    ver,
                    get("addedAt"),
                ],
            )
        }
        LINE_CHANGED => (
            LINE_CHANGED_SQL,
            vec![
                get("listId"),
                get("lineId"),
                get("trackedQuantity"),
                ver,
                get("changedAt"),
            ],
        ),
        LINE_REMOVED => (
            LINE_REMOVED_SQL,
            vec![get("listId"), get("lineId"), ver, get("changedAt")],
        ),
        _ => return Ok(vec![]),
    };
    Ok(vec![Statement {
        sql,
        values: binds(values)?,
    }])
}

enum Bound<'a> {
    Text(String),
    Member(Option<&'a Value>, &'static str),
}

/// Each value as node-postgres's `prepareValue` sends it, or the first that
/// this port does not build.
fn binds(values: Vec<Bound<'_>>) -> Result<Vec<Option<String>>, Stop> {
    values
        .into_iter()
        .map(|value| match value {
            Bound::Text(text) => Ok(Some(text)),
            Bound::Member(value, name) => bind(value, name),
        })
        .collect()
}

/// node-postgres's `prepareValue` for a payload value: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// Pricing's estimate as `decodeMarketPriceEstimated` returns it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Estimate {
    pub catalog_item_id: String,
    pub product_id: String,
    pub estimate_version: String,
    pub window_started_at: String,
    pub window_ended_at: String,
    pub amount: String,
    pub currency_code: String,
    pub band: Option<(String, String)>,
    pub confidence: String,
    pub estimated_at: String,
    pub fresh_until: String,
    pub disclosure: String,
}

/// `decodeMarketPriceEstimated`. Every refusal there is a throw, so any one
/// of them quarantines the stream whatever the order the decoder checks in;
/// only when none applies does a time this port cannot parse stall instead.
pub fn decode(record: &Map<String, Value>) -> Result<Estimate, Stop> {
    if !matches!(record.get("schemaVersion"), Some(Value::Number(n)) if n.as_f64() == Some(1.0)) {
        return Err(Stop::Poison);
    }
    let window = object(record.get("window"))?;
    let band = match record.get("band") {
        Some(Value::Null) => None,
        other => Some(object(other)?),
    };
    let amount = money(record.get("amount"))?;
    let band = match band {
        None => None,
        Some(band) => Some((
            money(band.get("lowAmount"))?,
            money(band.get("highAmount"))?,
        )),
    };
    if let Some((low, high)) = band
        && (low > amount || amount > high)
    {
        return Err(Stop::Poison);
    }
    let started = timestamp(window.get("startedAt"))?;
    let ended = timestamp(window.get("endedAt"))?;
    let estimated = timestamp(record.get("estimatedAt"))?;
    let fresh = timestamp(record.get("freshUntil"))?;
    let precedes = |later: &(String, Option<i64>), earlier: &(String, Option<i64>)| matches!((later.1, earlier.1), (Some(l), Some(e)) if l < e);
    if precedes(&ended, &started) || precedes(&fresh, &estimated) {
        return Err(Stop::Poison);
    }
    let catalog_item_id = text(record.get("catalogItemId"))?;
    let product_id = text(record.get("productId"))?;
    let estimate_version = text(record.get("estimateVersion"))?;
    let currency_code = text(record.get("currencyCode"))?.to_lowercase();
    if currency_code.len() != 3 || !currency_code.bytes().all(|b| b.is_ascii_lowercase()) {
        return Err(Stop::Poison);
    }
    let confidence = one_of(record.get("confidence"), &["low", "medium", "high"])?;
    let disclosure = one_of(record.get("disclosure"), &["internal", "account", "public"])?;
    for (time, name) in [
        (&started, "window.startedAt"),
        (&ended, "window.endedAt"),
        (&estimated, "estimatedAt"),
        (&fresh, "freshUntil"),
    ] {
        if time.1.is_none() {
            return Err(Stop::Unparsed(name));
        }
    }
    Ok(Estimate {
        catalog_item_id,
        product_id,
        estimate_version,
        window_started_at: started.0,
        window_ended_at: ended.0,
        amount: money::format_cents(amount),
        currency_code,
        band: band.map(|(low, high)| (money::format_cents(low), money::format_cents(high))),
        confidence,
        estimated_at: estimated.0,
        fresh_until: fresh.0,
        disclosure,
    })
}

/// The decoder's `object`: a JSON object, not null or an array.
fn object(value: Option<&Value>) -> Result<&Map<String, Value>, Stop> {
    match value {
        Some(Value::Object(fields)) => Ok(fields),
        _ => Err(Stop::Poison),
    }
}

/// The decoder's `text`: a string that is not blank, trimmed.
fn text(value: Option<&Value>) -> Result<String, Stop> {
    match value {
        Some(Value::String(s)) if !js::trim(s).is_empty() => Ok(js::trim(s).to_owned()),
        _ => Err(Stop::Poison),
    }
}

/// `normalizeMoneyAmount(text(value))`, in cents.
fn money(value: Option<&Value>) -> Result<u64, Stop> {
    money::money_to_cents(&text(value)?).ok_or(Stop::Poison)
}

/// `isoTimestamp`: the trimmed text and its `Date.parse`, `None` where this
/// port does not evaluate it. A NaN throws.
fn timestamp(value: Option<&Value>) -> Result<(String, Option<i64>), Stop> {
    let text = text(value)?;
    let parsed = match time::parse(&text) {
        time::Parsed::Ms(ms) => Some(ms),
        time::Parsed::NaN => return Err(Stop::Poison),
        time::Parsed::Unknown => None,
    };
    Ok((text, parsed))
}

/// `oneOf`: the value itself, untrimmed, when it is one of `values`.
fn one_of(value: Option<&Value>, values: &[&str]) -> Result<String, Stop> {
    match value {
        Some(Value::String(s)) if values.contains(&s.as_str()) => Ok(s.clone()),
        _ => Err(Stop::Poison),
    }
}

/// `pricing.market-price.estimated`: the decoded estimate's upsert, guarded
/// by the fact's global position. Production registers no observer, so the
/// handler runs no count.
fn estimated(
    data: &Map<String, Value>,
    position: i64,
    recorded_at: &str,
) -> Result<Vec<Statement>, Stop> {
    let e = decode(data)?;
    let (low, high) = match e.band {
        Some((low, high)) => (Some(low), Some(high)),
        None => (None, None),
    };
    Ok(vec![Statement {
        sql: ESTIMATED_SQL,
        values: vec![
            Some(e.catalog_item_id),
            Some(e.product_id),
            Some(e.estimate_version),
            Some(e.window_started_at),
            Some(e.window_ended_at),
            Some(e.amount),
            Some(e.currency_code),
            low,
            high,
            Some(e.confidence),
            Some(e.estimated_at),
            Some(e.fresh_until),
            Some(e.disclosure),
            Some(position.to_string()),
            Some(recorded_at.to_owned()),
        ],
    }])
}
