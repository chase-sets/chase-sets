//! The leased Inventory turnaround replay pass over Inventory's own sale,
//! receipt and cost-correction facts, its truncating reset-and-replay recovery
//! and the operator's blocked-stream retry. No bootstrap, wake or readiness.
//! Each stored fact becomes the incumbent
//! `buildInventoryTurnaroundProjectionHandlers` writes with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "inventory.inventory-turnaround-projection";
pub const PROJECTION: &str = "inventory-turnaround-projection";
pub const CHECKPOINT: &str = "inventory-turnaround-projection:inventory:v1";
pub const LEASE: &str = "projection-group:inventory.inventory-turnaround-projection";
pub const SALE_RECORDED: &str = "inventory.external-channel-sale.recorded";
pub const ITEM_ADJUSTED: &str = "inventory.item.adjusted";
pub const ITEM_CREATED: &str = "inventory.item.created";
pub const COST_CORRECTED: &str = "inventory.receipt.cost-corrected";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [SALE_RECORDED, ITEM_ADJUSTED, ITEM_CREATED, COST_CORRECTED];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "inventory_turnaround_items",
    "inventory_turnaround_sales",
    "inventory_turnaround_receipt_entries",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE inventory_turnaround_items, inventory_turnaround_sales, inventory_turnaround_receipt_entries";
/// The incumbent subscription's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["inventory."];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "inventory",
    target: "inventory",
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
    rejected: "turnaround mutation rejected",
    interrupted: "turnaround transaction interrupted",
};

pub const ITEM: &str =
    "INSERT INTO inventory_turnaround_items (item_id, account_id) VALUES ($1, $2)
         ON CONFLICT (item_id) DO NOTHING";

pub const RECEIPT_ENTRY: &str = "INSERT INTO inventory_turnaround_receipt_entries (
       entry_id, receipt_id, corrects_entry_id, item_id, quantity, cost_status, currency_code,
       total_cents, occurred_at, occurrence_source, recorded_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::numeric, $9, $10, $11)
     ON CONFLICT (entry_id) DO NOTHING";

pub const SALE: &str = "INSERT INTO inventory_turnaround_sales (
           event_id, account_id, item_id, currency_code, gross_cents, applied_quantity, refused_quantity,
           fee_cents, sold_at, recorded_at
         ) VALUES ($1, $2, $3, $4, $5::numeric, $6, $7, $8::numeric, $9, $10)
         ON CONFLICT (event_id) DO NOTHING";

/// `MONEY_AMOUNT_MAX_CENTS` in `contracts/primitives/money.ts`.
pub const MONEY_AMOUNT_MAX_CENTS: u64 = 999_999_999_999;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws before it writes: a missing or null
    /// receipt or sale result, a money amount `moneyToCents` refuses, or an
    /// applied quantity `BigInt` refuses. Its stream is quarantined, as the
    /// incumbent's `strict-per-stream` policy quarantines it.
    Throws(&'static str),
    /// A value the incumbent coerces in a way this port does not rebuild
    /// (`BigInt` or a `<=` comparison over a string, array or object), or a
    /// gross amount beyond 128 bits. The group stalls until an operator hands
    /// it back to the incumbent.
    Coercion(&'static str),
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls until
    /// an operator hands it back to the incumbent.
    ObjectBind(&'static str),
}

/// The incumbent's writes for the stored fact, in its order: none for any
/// other type, nor for a stock event without a positive receipt.
pub fn statements(row: &Fact) -> Result<Vec<Statement>, Refusal> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(Vec::new());
    }
    let Value::Object(data) = &row.payload else {
        return Err(Refusal::Data);
    };
    match row.kind.as_str() {
        SALE_RECORDED => sale(row, data).map(|s| vec![s]),
        ITEM_CREATED => {
            // `turnaroundItemFact`, then `turnaroundReceiptEntryFact`. The
            // incumbent writes the item before it reads the receipt, so a
            // receipt throw quarantines the stream even when the item
            // carries a bind this port does not build. Every outcome leaves
            // the event's writes uncommitted, so only that precedence matters.
            let item = [
                bind(data.get("itemId"), "itemId"),
                bind(data.get("accountId"), "accountId"),
            ];
            let receipt = receipt_entry(row, data);
            if let Err(Refusal::Throws(name)) = receipt {
                return Err(Refusal::Throws(name));
            }
            let item = Statement {
                sql: ITEM,
                values: item.into_iter().collect::<Result<_, _>>()?,
            };
            let mut planned = vec![item];
            planned.extend(receipt?);
            Ok(planned)
        }
        ITEM_ADJUSTED => Ok(receipt_entry(row, data)?.into_iter().collect()),
        COST_CORRECTED => correction(row, data).map(|s| vec![s]),
        _ => Ok(Vec::new()),
    }
}

/// `turnaroundSaleFact`: every throw comes before any bind.
fn sale(row: &Fact, data: &Map<String, Value>) -> Result<Statement, Refusal> {
    let unit = cents(data.get("unitPriceAmount"), "unitPriceAmount")?;
    let fee = cents(data.get("channelFeeAmount"), "channelFeeAmount")?;
    // `data.result.appliedQuantity` throws only on a missing or null result;
    // any other non-object reads every member as undefined.
    let result = match data.get("result") {
        None | Some(Value::Null) => return Err(Refusal::Throws("result")),
        Some(result) => result,
    };
    let applied = member(result, "appliedQuantity");
    let gross = match unit {
        None => None,
        Some(unit) => Some(gross(unit, applied)?),
    };
    Ok(Statement {
        sql: SALE,
        values: vec![
            Some(row.id.clone()),
            bind(data.get("accountId"), "accountId")?,
            bind(data.get("inventoryItemId"), "inventoryItemId")?,
            bind(data.get("currencyCode"), "currencyCode")?,
            gross,
            bind(applied, "appliedQuantity")?,
            bind(member(result, "refusedQuantity"), "refusedQuantity")?,
            fee.map(|fee| fee.to_string()),
            bind(data.get("soldAt"), "soldAt")?,
            Some(row.recorded_at.clone()),
        ],
    })
}

/// `(unit * BigInt(appliedQuantity)).toString()`.
fn gross(unit: u64, applied: Option<&Value>) -> Result<String, Refusal> {
    let quantity = match applied {
        // `BigInt(undefined)` and `BigInt(null)` throw a TypeError.
        None | Some(Value::Null) => return Err(Refusal::Throws("appliedQuantity")),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(_) => return Err(Refusal::Coercion("appliedQuantity")),
    };
    // `BigInt` of a non-integral number throws a RangeError.
    if !quantity.is_finite() || quantity.fract() != 0.0 {
        return Err(Refusal::Throws("appliedQuantity"));
    }
    // Below 2^86 the integral double converts exactly and the product with a
    // unit of at most 40 bits stays within 127 bits.
    if quantity.abs() >= 2f64.powi(86) {
        return Err(Refusal::Coercion("appliedQuantity"));
    }
    let product = i128::from(unit) * (quantity as i128);
    Ok(product.to_string())
}

/// `cents` over `moneyToCents`: an absent amount is null; anything but a
/// non-negative decimal string at or below the maximum throws (a non-string
/// has no `trim`).
fn cents(amount: Option<&Value>, name: &'static str) -> Result<Option<u64>, Refusal> {
    match amount {
        None => Ok(None),
        Some(Value::String(text)) => money_to_cents(text).map(Some).ok_or(Refusal::Throws(name)),
        Some(_) => Err(Refusal::Throws(name)),
    }
}

/// `tryMoneyToCents`: `/^\d+(?:\.\d{1,2})?$/` after `trim`, at or below
/// `MONEY_AMOUNT_MAX_CENTS`.
pub fn money_to_cents(value: &str) -> Option<u64> {
    let text = js::trim(value);
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (text, None),
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || fraction.is_some_and(|f| !digits(f) || f.len() > 2) {
        return None;
    }
    // Leading zeros are allowed; anything longer than the maximum's twelve
    // significant digits is above it.
    let significant = whole.trim_start_matches('0');
    if significant.len() > 10 {
        return None;
    }
    let whole: u64 = if significant.is_empty() {
        0
    } else {
        significant.parse().ok()?
    };
    let fraction: u64 = match fraction {
        None => 0,
        Some(f) if f.len() == 1 => f.parse::<u64>().ok()? * 10,
        Some(f) => f.parse().ok()?,
    };
    let total = whole * 100 + fraction;
    (total <= MONEY_AMOUNT_MAX_CENTS).then_some(total)
}

/// `turnaroundReceiptEntryFact` for a stock event.
fn receipt_entry(row: &Fact, data: &Map<String, Value>) -> Result<Option<Statement>, Refusal> {
    // A corrected card was bought once, and the item it was before has that
    // purchase. Its own receipt continues it, where it names the entry it
    // goes on from. Only a missing key is `undefined`.
    let continued = match (
        data.contains_key("correctedFromItemId"),
        data.get("correctedFromReceipt"),
    ) {
        (true, None) => return Ok(None),
        (true, Some(from)) => Some(from),
        (false, _) => None,
    };
    let receipt = match data.get("receipt") {
        None => return Ok(None),
        // `receipt.quantity` on null throws a TypeError.
        Some(Value::Null) => return Err(Refusal::Throws("receipt")),
        Some(receipt) => receipt,
    };
    let quantity = member(receipt, "quantity");
    // `receipt.quantity <= 0`
    let not_positive = match quantity {
        // undefined compares as NaN, which is never `<= 0`.
        None => false,
        // null compares as 0.
        Some(Value::Null) => true,
        Some(Value::Bool(b)) => !b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n <= 0.0),
        Some(_) => return Err(Refusal::Coercion("quantity")),
    };
    if not_positive {
        return Ok(None);
    }
    let (receipt_id, corrects) = match continued {
        None => (Some(row.id.clone()), None),
        // `from.receiptId` on null throws a TypeError.
        Some(Value::Null) => return Err(Refusal::Throws("correctedFromReceipt")),
        Some(from) => (
            bind(member(from, "receiptId"), "receiptId")?,
            bind(member(from, "entryId"), "entryId")?,
        ),
    };
    // `!corrected && acquisitionOccurrence?.kind === "occurred"`
    let occurred = data
        .get("acquisitionOccurrence")
        .filter(|_| continued.is_none())
        .filter(|o| member(o, "kind") == Some(&Value::String("occurred".into())));
    Ok(Some(Statement {
        sql: RECEIPT_ENTRY,
        values: vec![
            Some(row.id.clone()),
            receipt_id,
            corrects,
            bind(data.get("itemId"), "itemId")?,
            bind(quantity, "quantity")?,
            bind(member(receipt, "status"), "status")?,
            bind(member(receipt, "currencyCode"), "currencyCode")?,
            bind(member(receipt, "totalCents"), "totalCents")?,
            bind(occurred.and_then(|o| member(o, "occurredAt")), "occurredAt")?,
            bind(occurred.and_then(|o| member(o, "source")), "source")?,
            Some(row.recorded_at.clone()),
        ],
    }))
}

/// `turnaroundCorrectionFact`: a new entry naming the one it replaces, with
/// no acquisition time.
fn correction(row: &Fact, data: &Map<String, Value>) -> Result<Statement, Refusal> {
    let receipt = match data.get("receipt") {
        None | Some(Value::Null) => return Err(Refusal::Throws("receipt")),
        Some(receipt) => receipt,
    };
    Ok(Statement {
        sql: RECEIPT_ENTRY,
        values: vec![
            Some(row.id.clone()),
            bind(data.get("receiptId"), "receiptId")?,
            bind(data.get("correctsEntryId"), "correctsEntryId")?,
            bind(data.get("itemId"), "itemId")?,
            bind(member(receipt, "quantity"), "quantity")?,
            bind(member(receipt, "status"), "status")?,
            bind(member(receipt, "currencyCode"), "currencyCode")?,
            bind(member(receipt, "totalCents"), "totalCents")?,
            None,
            None,
            Some(row.recorded_at.clone()),
        ],
    })
}

/// A property read on a non-null value: an object's own member, and
/// undefined for an array or primitive (none of these names is an index or
/// a primitive's property).
fn member<'a>(value: &'a Value, name: &str) -> Option<&'a Value> {
    match value {
        Value::Object(map) => map.get(name),
        _ => None,
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Refusal`]).
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(Value::Number(n)) => Some(number(n.as_f64().unwrap_or(f64::NAN))),
        Some(Value::Array(_)) => return Err(Refusal::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Refusal::ObjectBind(name)),
    })
}

/// JavaScript's `String(n)`.
fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}
