//! The leased Pricing inventory input projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored Inventory fact becomes the statements of the
//! incumbent's composed handlers (`buildPricingInventoryInputProjectionHandlers`,
//! `buildPricingOwnSaleObservationProjectionHandlers` and Economics'
//! `composePricingInventoryEconomicsProjectionHandlers`), in their order and
//! with the values node-postgres would bind. See the README for what it does
//! not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.inventory-input-projection";
pub const PROJECTION: &str = "pricing-inventory-input-projection";
pub const CHECKPOINT: &str = "pricing-inventory-input-projection:inventory:v3";
pub const LEASE: &str = "projection-group:pricing.pricing-inventory-input-projection";
pub const CREATED: &str = "inventory.item.created";
pub const ADJUSTED: &str = "inventory.item.adjusted";
pub const EXTERNAL_SALE: &str = "inventory.external-channel-sale.recorded";
pub const OFFLINE_SALE: &str = "inventory.item.offline-sale-recorded";
pub const HOLD_PLACED: &str = "inventory.hold.placed";
pub const HOLD_CONVERTED: &str = "inventory.hold.converted";
pub const HOLD_EXTENDED: &str = "inventory.hold.extended";
pub const HOLD_RELEASED: &str = "inventory.hold.released";
pub const HOLD_EXPIRED: &str = "inventory.hold.expired";
pub const HOLD_CONSUMED: &str = "inventory.hold.consumed";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 10] = [
    CREATED,
    ADJUSTED,
    EXTERNAL_SALE,
    OFFLINE_SALE,
    HOLD_PLACED,
    HOLD_CONVERTED,
    HOLD_EXTENDED,
    HOLD_RELEASED,
    HOLD_EXPIRED,
    HOLD_CONSUMED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "pricing_inventory_item_inputs",
    "pricing_inventory_hold_inputs",
    "pricing_own_sale_observations",
    "pricing_inventory_acquisition_lots",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "inventory",
    target: "pricing",
    version: 3,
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
    rejected: "pricing inventory input mutation rejected",
    interrupted: "pricing inventory input transaction interrupted",
};

/// The incumbent's statements, byte for byte.
pub const ITEM_INSERT: &str = r#"INSERT INTO pricing_inventory_item_inputs (
           item_id,
           seller_account_id,
           catalog_catalog_item_id,
           product_id,
           total_quantity,
           acquisition_cost_amount,
           acquisition_cost_currency_code,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (item_id) DO UPDATE
         SET seller_account_id = EXCLUDED.seller_account_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             total_quantity = EXCLUDED.total_quantity,
             acquisition_cost_amount = EXCLUDED.acquisition_cost_amount,
             acquisition_cost_currency_code = EXCLUDED.acquisition_cost_currency_code,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_inventory_item_inputs.last_stream_version < EXCLUDED.last_stream_version"#;
pub const ITEM_ADJUST: &str = r#"UPDATE pricing_inventory_item_inputs
         SET total_quantity = GREATEST(total_quantity + $2, 0),
             updated_at = $3,
             last_stream_version = $4
         WHERE item_id = $1
           AND last_stream_version < $4"#;
pub const HOLD_INSERT: &str = r#"INSERT INTO pricing_inventory_hold_inputs (
           hold_id,
           item_id,
           seller_account_id,
           quantity,
           status,
           released_at,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, 'active', NULL, $5, $6)
         ON CONFLICT (hold_id) DO UPDATE
         SET item_id = EXCLUDED.item_id,
             seller_account_id = EXCLUDED.seller_account_id,
             quantity = EXCLUDED.quantity,
             status = EXCLUDED.status,
             released_at = EXCLUDED.released_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_inventory_hold_inputs.last_stream_version < EXCLUDED.last_stream_version"#;
/// A converted or extended hold: the same statement in both handlers.
pub const HOLD_TOUCH: &str = r#"UPDATE pricing_inventory_hold_inputs
         SET updated_at = $2,
             last_stream_version = $3
         WHERE hold_id = $1
           AND last_stream_version < $3"#;
/// `markPricingInventoryHoldTerminal`, for a released, expired or consumed hold.
pub const HOLD_TERMINAL: &str = r#"UPDATE pricing_inventory_hold_inputs
     SET status = $2,
         released_at = $3,
         updated_at = $4,
         last_stream_version = $5
     WHERE hold_id = $1
       AND last_stream_version < $5"#;
pub const EXTERNAL_SALE_INSERT: &str = r#"INSERT INTO pricing_own_sale_observations (
           sale_event_id,
           seller_account_id,
           inventory_item_id,
           catalog_catalog_item_id,
           product_id,
           source,
           provider_key,
           offline_channel,
           requested_quantity,
           applied_quantity,
           unit_price_amount,
           currency_code,
           shipping_collected_amount,
           channel_fee_amount,
           sold_at,
           recorded_at,
           updated_at
         )
         SELECT $1, $2, $3, item.catalog_catalog_item_id, item.product_id,
                'external-channel', $4, NULL, $5, $6, $7, $8, $9, $10, $11, $12, $12
         FROM (VALUES (1)) AS seed(single_row)
         LEFT JOIN pricing_inventory_item_inputs AS item ON item.item_id = $3
         ON CONFLICT (sale_event_id) DO NOTHING"#;
pub const OFFLINE_SALE_INSERT: &str = r#"INSERT INTO pricing_own_sale_observations (
           sale_event_id,
           seller_account_id,
           inventory_item_id,
           catalog_catalog_item_id,
           product_id,
           source,
           provider_key,
           offline_channel,
           requested_quantity,
           applied_quantity,
           unit_price_amount,
           currency_code,
           shipping_collected_amount,
           channel_fee_amount,
           sold_at,
           recorded_at,
           updated_at
         )
         SELECT $1, $2, $3, item.catalog_catalog_item_id, item.product_id,
                'offline', NULL, $4, NULL, $5, $6, NULL, NULL, NULL, NULL, $7, $7
         FROM (VALUES (1)) AS seed(single_row)
         LEFT JOIN pricing_inventory_item_inputs AS item ON item.item_id = $3
         ON CONFLICT (sale_event_id) DO NOTHING"#;
/// Economics' acquisition lot for a created item, whose account the event names.
pub const LOT_CREATED: &str = r#"WITH persisted AS (
       INSERT INTO pricing_inventory_acquisition_lots (
         account_id,
         inventory_item_id,
         event_stream_version,
         quantity,
         occurrence_kind,
         acquired_at,
         occurrence_source,
         last_source_event_id,
         last_source_event_recorded_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (account_id, inventory_item_id, event_stream_version) DO UPDATE
       SET quantity = pricing_inventory_acquisition_lots.quantity
       WHERE pricing_inventory_acquisition_lots.quantity = EXCLUDED.quantity
         AND pricing_inventory_acquisition_lots.occurrence_kind = EXCLUDED.occurrence_kind
         AND pricing_inventory_acquisition_lots.acquired_at IS NOT DISTINCT FROM EXCLUDED.acquired_at
         AND pricing_inventory_acquisition_lots.occurrence_source IS NOT DISTINCT FROM EXCLUDED.occurrence_source
         AND pricing_inventory_acquisition_lots.last_source_event_id = EXCLUDED.last_source_event_id
         AND pricing_inventory_acquisition_lots.last_source_event_recorded_at = EXCLUDED.last_source_event_recorded_at
       RETURNING 1
     )
     SELECT COUNT(*)::text AS persisted_count
     FROM persisted"#;
/// Economics' acquisition lot for a positive adjustment, whose account the
/// item's input row binds.
pub const LOT_ADJUSTED: &str = r#"WITH account_binding AS (
       SELECT pricing_inventory_item_inputs.seller_account_id AS account_id
       FROM pricing_inventory_item_inputs
       WHERE pricing_inventory_item_inputs.item_id = $1
     ), persisted AS (
       INSERT INTO pricing_inventory_acquisition_lots (
         account_id,
         inventory_item_id,
         event_stream_version,
         quantity,
         occurrence_kind,
         acquired_at,
         occurrence_source,
         last_source_event_id,
         last_source_event_recorded_at
       )
       SELECT account_binding.account_id, $1, $2, $3, $4, $5, $6, $7, $8
       FROM account_binding
       ON CONFLICT (account_id, inventory_item_id, event_stream_version) DO UPDATE
       SET quantity = pricing_inventory_acquisition_lots.quantity
       WHERE pricing_inventory_acquisition_lots.quantity = EXCLUDED.quantity
         AND pricing_inventory_acquisition_lots.occurrence_kind = EXCLUDED.occurrence_kind
         AND pricing_inventory_acquisition_lots.acquired_at IS NOT DISTINCT FROM EXCLUDED.acquired_at
         AND pricing_inventory_acquisition_lots.occurrence_source IS NOT DISTINCT FROM EXCLUDED.occurrence_source
         AND pricing_inventory_acquisition_lots.last_source_event_id = EXCLUDED.last_source_event_id
         AND pricing_inventory_acquisition_lots.last_source_event_recorded_at = EXCLUDED.last_source_event_recorded_at
       RETURNING 1
     )
     SELECT
       (SELECT COUNT(*)::text FROM account_binding) AS binding_count,
       (SELECT COUNT(*)::text FROM persisted) AS persisted_count"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// One step of the incumbent's handler, in its order. A later step runs only
/// when every earlier one succeeded.
#[derive(Debug, PartialEq)]
pub enum Step {
    Run(Statement),
    /// An acquisition lot write. Its one returned row holds counts the
    /// incumbent throws on unless each is `"1"`: the item's account binding
    /// (adjustments only) and the persisted lot, which a conflicting earlier
    /// lot for the same stream version withholds.
    Lot(Statement),
    /// The handler throws here (a member read of null or undefined, or a
    /// contract check). Its strict-per-stream policy quarantines the stream,
    /// and so does this port.
    Throw(&'static str),
    /// A value node-postgres binds as an array literal, or an object it binds
    /// as `JSON.stringify` text in the key order its jsonb payload parsed to,
    /// or a time `Date.parse` normalizes (see `instant`). This port renders
    /// none of them, so the group stalls here rather than diverge.
    Stall(&'static str),
}

/// `event.data` is not a JSON object. The incumbent's page read refuses such
/// a row before any handler runs, so its group stalls on it.
#[derive(Debug, PartialEq, Eq)]
pub struct NotAnObject;

/// The incumbent's steps for a stored fact, or `None` for another type.
/// `audit_account` is the stored `event.audit.forAccountId`, which only an
/// offline sale reads; without it that fact stalls.
pub fn plan(row: &Fact, audit_account: Option<&str>) -> Result<Option<Vec<Step>>, NotAnObject> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(NotAnObject)?;
    let recorded = Some(row.recorded_at.clone());
    let version = Some(row.version.to_string());
    let mut steps = Vec::new();
    match kind {
        CREATED | ADJUSTED => {
            let (sql, keys): (_, &[&'static str]) = if kind == CREATED {
                (
                    ITEM_INSERT,
                    &[
                        "itemId",
                        "accountId",
                        "catalogItemId",
                        "productId",
                        "totalQuantity",
                        "acquisitionCostAmount",
                        "acquisitionCostCurrencyCode",
                    ],
                )
            } else {
                (ITEM_ADJUST, &["itemId", "quantityDelta"])
            };
            let Some(mut values) = binds(data, keys, &mut steps) else {
                return Ok(Some(steps));
            };
            values.extend([recorded, version]);
            steps.push(Step::Run(Statement { sql, values }));
            // Economics runs after the input row, so an adjustment's lot can
            // read the account the row binds.
            if let Some(step) = lot(row, data, kind == CREATED) {
                steps.push(step);
            }
        }
        HOLD_PLACED => {
            if let Some(mut values) = binds(
                data,
                &["holdId", "itemId", "accountId", "quantity"],
                &mut steps,
            ) {
                values.extend([recorded, version]);
                steps.push(Step::Run(Statement {
                    sql: HOLD_INSERT,
                    values,
                }));
            }
        }
        HOLD_CONVERTED | HOLD_EXTENDED => {
            if let Some(mut values) = binds(data, &["holdId"], &mut steps) {
                values.extend([recorded, version]);
                steps.push(Step::Run(Statement {
                    sql: HOLD_TOUCH,
                    values,
                }));
            }
        }
        HOLD_RELEASED | HOLD_EXPIRED | HOLD_CONSUMED => {
            let (status, at) = match kind {
                HOLD_RELEASED => ("released", "releasedAt"),
                HOLD_EXPIRED => ("expired", "expiredAt"),
                _ => ("consumed", "consumedAt"),
            };
            if let Some(mut values) = binds(data, &["holdId", at], &mut steps) {
                // The literal status binds between the hold and its time.
                values.insert(1, Some(status.to_owned()));
                values.extend([recorded, version]);
                steps.push(Step::Run(Statement {
                    sql: HOLD_TERMINAL,
                    values,
                }));
            }
        }
        EXTERNAL_SALE => {
            let account = match data.get("accountId") {
                Some(Value::String(account)) if !js::trim(account).is_empty() => account.clone(),
                _ => {
                    steps.push(Step::Throw("accountId"));
                    return Ok(Some(steps));
                }
            };
            // The bind array reads `data.saleKey.providerKey` and
            // `data.result.appliedQuantity` before node-postgres renders any
            // value, so a null or missing parent throws first.
            let (Ok(provider), Ok(applied)) = (
                member(data, "saleKey", "providerKey"),
                member(data, "result", "appliedQuantity"),
            ) else {
                steps.push(Step::Throw("member of null"));
                return Ok(Some(steps));
            };
            let read = [
                ("inventoryItemId", data.get("inventoryItemId")),
                ("providerKey", provider),
                ("requestedQuantity", data.get("requestedQuantity")),
                ("appliedQuantity", applied),
                ("unitPriceAmount", data.get("unitPriceAmount")),
                ("currencyCode", data.get("currencyCode")),
                (
                    "shippingCollectedAmount",
                    data.get("shippingCollectedAmount"),
                ),
                ("channelFeeAmount", data.get("channelFeeAmount")),
                ("soldAt", data.get("soldAt")),
            ];
            let mut values = vec![Some(row.id.clone()), Some(account)];
            for (key, value) in read {
                match render(value) {
                    Ok(value) => values.push(value),
                    Err(()) => {
                        steps.push(Step::Stall(key));
                        return Ok(Some(steps));
                    }
                }
            }
            values.push(recorded);
            steps.push(Step::Run(Statement {
                sql: EXTERNAL_SALE_INSERT,
                values,
            }));
        }
        _ => {
            let Some(account) = audit_account else {
                steps.push(Step::Stall("audit"));
                return Ok(Some(steps));
            };
            if js::trim(account).is_empty() {
                steps.push(Step::Throw("forAccountId"));
                return Ok(Some(steps));
            }
            if let Some(read) = binds(
                data,
                &["itemId", "channel", "quantity", "salePriceAmount"],
                &mut steps,
            ) {
                let mut values = vec![Some(row.id.clone()), Some(account.to_owned())];
                values.extend(read);
                values.push(recorded);
                steps.push(Step::Run(Statement {
                    sql: OFFLINE_SALE_INSERT,
                    values,
                }));
            }
        }
    }
    Ok(Some(steps))
}

/// Economics' `projectInventoryAcquisitionLot` after the input row: its
/// checks in their order, then the lot write. `None` when an adjustment is
/// not positive, which records no lot.
fn lot(row: &Fact, data: &Map<String, Value>, created: bool) -> Option<Step> {
    let throw = |reason| Some(Step::Throw(reason));
    // `Number.isSafeInteger(streamVersion) && streamVersion >= 1`.
    if row.version < 1 || row.version > MAX_SAFE_INTEGER {
        return throw("streamVersion");
    }
    if !identity(Some(&Value::String(row.id.clone()))) {
        return throw("event id");
    }
    if let Err(step) = instant(Some(&Value::String(row.recorded_at.clone()))) {
        return Some(step);
    }
    let item = data.get("itemId");
    if !identity(item) {
        return throw("itemId");
    }
    let quantity = if created {
        match safe_integer(data.get("totalQuantity")) {
            Some(quantity) if quantity >= 1 => quantity,
            _ => return throw("totalQuantity"),
        }
    } else {
        match safe_integer(data.get("quantityDelta")) {
            Some(delta) if delta > 0 => delta,
            Some(_) => return None,
            None => return throw("quantityDelta"),
        }
    };
    let occurrence = match occurrence(data.get("acquisitionOccurrence"), &row.occurred_at) {
        Ok(occurrence) => occurrence,
        Err(step) => return Some(step),
    };
    let (kind, at, source) = match occurrence {
        None => ("unknown", None, None),
        Some((at, source)) => ("occurred", Some(at), Some(source.to_owned())),
    };
    let text = |value: Option<&Value>| value.and_then(Value::as_str).map(str::to_owned);
    let mut values = Vec::with_capacity(9);
    if created {
        let account = data.get("accountId");
        if !identity(account) {
            return throw("accountId");
        }
        values.push(text(account));
    }
    values.extend([
        text(item),
        Some(row.version.to_string()),
        Some(quantity.to_string()),
        Some(kind.to_owned()),
        at,
        source,
        Some(row.id.clone()),
        Some(row.recorded_at.clone()),
    ]);
    Some(Step::Lot(Statement {
        sql: if created { LOT_CREATED } else { LOT_ADJUSTED },
        values,
    }))
}

/// `parseAcquisitionOccurrence`: `None` for an unknown occurrence (including
/// one an older event never recorded), or the occurred time and its source.
fn occurrence(
    raw: Option<&Value>,
    command_occurred_at: &str,
) -> Result<Option<(String, &'static str)>, Step> {
    let throw = |reason| Err(Step::Throw(reason));
    let occurrence = match raw {
        None => return Ok(None),
        Some(Value::Object(occurrence)) => occurrence,
        Some(_) => return throw("acquisitionOccurrence"),
    };
    let keys = |expected: &[&str]| {
        occurrence.len() == expected.len() && expected.iter().all(|k| occurrence.contains_key(*k))
    };
    match occurrence.get("kind") {
        Some(Value::String(kind)) if kind == "unknown" => {
            return if keys(&["kind"]) {
                Ok(None)
            } else {
                throw("acquisitionOccurrence keys")
            };
        }
        Some(Value::String(kind)) if kind == "occurred" => {}
        _ => return throw("acquisitionOccurrence kind"),
    }
    if !keys(&["kind", "occurredAt", "source"]) {
        return throw("acquisitionOccurrence keys");
    }
    let occurred = instant(occurrence.get("occurredAt"))?;
    let command = instant(Some(&Value::String(command_occurred_at.to_owned())))?;
    if occurred > command {
        return throw("acquisitionOccurrence later than the command");
    }
    let source = match occurrence.get("source") {
        Some(Value::String(s)) if s == "seller-supplied" => "seller-supplied",
        Some(Value::String(s)) if s == "import-supplied" => "import-supplied",
        _ => return throw("acquisitionOccurrence source"),
    };
    let Some(Value::String(at)) = occurrence.get("occurredAt") else {
        unreachable!("instant accepted only a string")
    };
    Ok(Some((at.clone(), source)))
}

/// Economics' `requireRfc3339Instant`, returning `Date.parse`'s milliseconds.
/// The text must be a timezone-bearing RFC 3339 instant; V8 then refuses an
/// out-of-range field, which throws. It normalizes a day past the month's end
/// and exactly `24:00:00` (every fraction digit zero) into the next day or
/// month; this port does not reproduce that and stalls instead. Any other hour
/// 24 is NaN in V8 and throws here too.
fn instant(value: Option<&Value>) -> Result<i64, Step> {
    let throw = Err(Step::Throw("instant"));
    let Some(Value::String(text)) = value else {
        return throw;
    };
    let b = text.as_bytes();
    let digits = |range: std::ops::Range<usize>| -> Option<i64> {
        let part = b.get(range)?;
        part.iter()
            .all(u8::is_ascii_digit)
            .then(|| part.iter().fold(0i64, |n, d| n * 10 + i64::from(d - b'0')))
    };
    // ^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) = (
        digits(0..4),
        digits(5..7),
        digits(8..10),
        digits(11..13),
        digits(14..16),
        digits(17..19),
    ) else {
        return throw;
    };
    if b.get(4) != Some(&b'-')
        || b.get(7) != Some(&b'-')
        || b.get(10) != Some(&b'T')
        || b.get(13) != Some(&b':')
        || b.get(16) != Some(&b':')
    {
        return throw;
    }
    let mut at = 19;
    let mut millis = 0;
    let mut fraction_zero = true;
    if b.get(at) == Some(&b'.') {
        let count = b[at + 1..]
            .iter()
            .take_while(|c| c.is_ascii_digit())
            .count();
        if !(1..=9).contains(&count) {
            return throw;
        }
        fraction_zero = b[at + 1..at + 1 + count].iter().all(|d| *d == b'0');
        // V8 keeps the first three digits.
        for i in 0..3 {
            millis = millis * 10
                + b.get(at + 1 + i)
                    .filter(|_| i < count)
                    .map_or(0, |d| i64::from(d - b'0'));
        }
        at += 1 + count;
    }
    let offset = match b.get(at..) {
        Some(b"Z") => 0,
        Some([sign @ (b'+' | b'-'), _, _, b':', _, _]) => {
            let (Some(h), Some(m)) = (digits(at + 1..at + 3), digits(at + 4..at + 6)) else {
                return throw;
            };
            if h > 23 || m > 59 {
                return throw;
            }
            let minutes = h * 60 + m;
            if *sign == b'+' { minutes } else { -minutes }
        }
        _ => return throw,
    };
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 24
        || minute > 59
        || second > 59
    {
        return throw;
    }
    if hour == 24 && (minute != 0 || second != 0 || !fraction_zero) {
        return throw;
    }
    if hour == 24 || day > days_in_month(year, month) {
        return Err(Step::Stall("normalized instant"));
    }
    let days = days_from_civil(year, month, day);
    Ok(((days * 24 + hour) * 60 + minute - offset) * 60_000 + second * 1000 + millis)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Days since 1970-01-01 of a proleptic Gregorian date.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `Number.isSafeInteger` of a JSON number, as `JSON.parse` reads it.
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

fn safe_integer(value: Option<&Value>) -> Option<i64> {
    let n = value?.as_number()?.as_f64()?;
    (n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0).then_some(n as i64)
}

/// Economics' `identity`: a non-empty string that `trim` leaves unchanged.
fn identity(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::String(s)) if !s.is_empty() && js::trim(s) == s)
}

/// `data[parent][key]`: reading a member of null or undefined throws, and a
/// primitive or array parent has no such member.
fn member<'a>(
    data: &'a Map<String, Value>,
    parent: &str,
    key: &str,
) -> Result<Option<&'a Value>, ()> {
    match data.get(parent) {
        None | Some(Value::Null) => Err(()),
        Some(Value::Object(object)) => Ok(object.get(key)),
        Some(_) => Ok(None),
    }
}

/// The members in bind order, or a stall step at the first this port does
/// not render.
fn binds(
    data: &Map<String, Value>,
    keys: &[&'static str],
    steps: &mut Vec<Step>,
) -> Option<Vec<Option<String>>> {
    let mut values = Vec::with_capacity(keys.len() + 2);
    for key in keys {
        match render(data.get(*key)) {
            Ok(value) => values.push(value),
            Err(()) => {
                steps.push(Step::Stall(key));
                return None;
            }
        }
    }
    Some(values)
}

/// A value as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn render(value: Option<&Value>) -> Result<Option<String>, ()> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(()),
        Some(value) => Some(js::stringify(value)),
    })
}
