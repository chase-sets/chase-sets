//! The leased Pricing Forecast Ledger replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored evaluation becomes the one insert of the
//! incumbent `buildForecastLedgerProjectionHandlers`: the entries
//! `pricedLedgerEntries` derives from the payload, bound as the arrays
//! node-postgres would send. The scheduled job that grades those entries'
//! forecasts is here too. See the README for what neither covers.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.pricing-forecast-ledger-projection";
pub const PROJECTION: &str = "pricing-forecast-ledger-projection";
pub const CHECKPOINT: &str = "pricing-forecast-ledger-projection:pricing:v1";
pub const LEASE: &str = "projection-group:pricing.pricing-forecast-ledger-projection";
pub const EVALUATED: &str = "pricing.repricing-policy.evaluated";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [EVALUATED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["pricing."];
/// The group's `ownedTables`. Its reset is replay-only: an entry is written
/// once and a replayed evaluation does nothing over it, so a replay in order
/// converges over the kept rows.
pub const OWNED_TABLES: &[&str] = &["pricing_forecast_ledger_entries"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "pricing",
    target: "pricing",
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
    rejected: "forecast ledger mutation rejected",
    interrupted: "forecast ledger transaction interrupted",
};

/// `insertForecastLedgerEntries`'s statement.
pub const INSERT_SQL: &str = r#"INSERT INTO pricing_forecast_ledger_entries (
       entry_id, global_position, evaluation_id, seller_account_id, catalog_catalog_item_id, product_id,
       listing_id, role, goal_id, goal_version, curve_version, price_amount, quantity, priced_at, forecasts
     )
     SELECT entry.entry_id, $2::bigint, entry.evaluation_id, entry.seller_account_id, entry.catalog_item_id,
       entry.product_id, entry.listing_id, entry.role, entry.goal_id, entry.goal_version, entry.curve_version,
       entry.price_amount, entry.quantity, entry.priced_at, entry.forecasts
     FROM unnest(
       $1::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
       $10::integer[], $11::bigint[], $12::numeric[], $13::integer[], $14::timestamptz[], $15::jsonb[]
     ) AS entry(
       entry_id, evaluation_id, seller_account_id, catalog_item_id, product_id, listing_id, role, goal_id,
       goal_version, curve_version, price_amount, quantity, priced_at, forecasts
     )
     ON CONFLICT (entry_id) DO NOTHING"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// `pricedLedgerEntries` throws (`listings`, a trace's `shadow` that is
    /// present but not an array, or a null trace or shadow entry), which
    /// quarantines the stream.
    Poison(&'static str),
    /// An object or array the incumbent renders into an entry id through
    /// `String` or `Array.prototype.join`. JavaScript gives `[object Object]`,
    /// the joined elements, or a throw for an object with its own `toString`
    /// member; this port does not build those, so the group stalls until an
    /// operator hands it back to the incumbent.
    StringOf(&'static str),
    /// A column element that is an object or array. node-postgres sends an
    /// object as its `JSON.stringify` text in JavaScript's member order and
    /// an array as a nested literal; this port builds neither, so the group
    /// stalls.
    ArrayBind(&'static str),
}

/// The incumbent's write for a stored fact, or `None` for another type or an
/// evaluation without priced entries.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(data, row.position)
}

/// One ledger entry with the payload values it binds; `None` is undefined.
#[derive(Debug)]
struct Entry<'a> {
    entry_id: String,
    listing_id: Option<&'a Value>,
    role: &'static str,
    goal_id: Option<&'a Value>,
    goal_version: Option<&'a Value>,
    curve_version: Option<&'a Value>,
    price_amount: Option<&'a Value>,
    quantity: Option<&'a Value>,
    forecasts: String,
}

/// The insert for an evaluation's payload; `position` is
/// `event.globalPosition`.
pub fn plan_data<'a>(
    data: &'a Map<String, Value>,
    position: i64,
) -> Result<Option<Statement>, Stop> {
    let entries = priced_ledger_entries(data)?;
    if entries.is_empty() {
        return Ok(None);
    }
    let all =
        |read: fn(&Entry<'a>) -> Option<&'a Value>, name| column(entries.iter().map(read), name);
    let shared = |name: &'static str| column(entries.iter().map(|_| data.get(name)), name);
    let texts = |read: for<'e> fn(&'e Entry<'a>) -> &'e str| {
        let mut out = String::from("{");
        for (i, entry) in entries.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            escape_element(read(entry), &mut out);
        }
        out.push('}');
        out
    };
    Ok(Some(Statement {
        sql: INSERT_SQL,
        values: vec![
            Some(texts(|e| &e.entry_id)),
            Some(position.to_string()),
            Some(shared("evaluationId")?),
            Some(shared("sellerAccountId")?),
            Some(shared("catalogItemId")?),
            Some(shared("productId")?),
            Some(all(|e| e.listing_id, "listingId")?),
            Some(texts(|e| e.role)),
            Some(all(|e| e.goal_id, "goalId")?),
            Some(all(|e| e.goal_version, "goalVersion")?),
            Some(all(|e| e.curve_version, "curveVersion")?),
            Some(all(|e| e.price_amount, "targetPriceAmount")?),
            Some(all(|e| e.quantity, "quantity")?),
            Some(shared("evaluatedAt")?),
            Some(texts(|e| &e.forecasts)),
        ],
    }))
}

/// `pricedLedgerEntries`. A throw anywhere quarantines the stream before any
/// bind, so it wins over a stall found earlier.
fn priced_ledger_entries(data: &Map<String, Value>) -> Result<Vec<Entry<'_>>, Stop> {
    let Some(Value::Array(listings)) = data.get("listings") else {
        return Err(Stop::Poison("listings"));
    };
    let evaluation_id = data.get("evaluationId");
    let mut stalled = None;
    let mut entries = Vec::new();
    for trace in listings {
        if trace.is_null() {
            return Err(Stop::Poison("listing"));
        }
        let listing_id = member(trace, "listingId");
        let quantity = member(trace, "quantity").filter(|v| !v.is_null());
        let goal = member(trace, "anchor")
            .filter(|anchor| !anchor.is_null())
            .and_then(|anchor| member(anchor, "goal"));
        let priced = member(trace, "outcome").and_then(Value::as_str) == Some("changed")
            || member(trace, "skipReason").and_then(Value::as_str) == Some("within-tolerance");
        let target = member(trace, "targetPriceAmount");
        if let Some(goal) = goal
            && truthy(goal)
            && priced
            && !matches!(target, Some(Value::Null))
        {
            let goal_id = member(goal, "goalId");
            let goal_version = member(goal, "goalVersion");
            let id = (|| -> Result<String, Stop> {
                Ok([
                    join_part(evaluation_id, "evaluationId")?,
                    join_part(listing_id, "listingId")?,
                    "incumbent".to_owned(),
                    format!(
                        "{}@{}",
                        template_part(goal_id, "goalId")?,
                        template_part(goal_version, "goalVersion")?
                    ),
                ]
                .join(":"))
            })();
            match id {
                Ok(entry_id) => entries.push(Entry {
                    entry_id,
                    listing_id,
                    role: "incumbent",
                    goal_id,
                    goal_version,
                    curve_version: member(goal, "curveVersion"),
                    price_amount: target,
                    quantity,
                    forecasts: forecasts(member(trace, "forecasts")),
                }),
                Err(stop) => {
                    stalled.get_or_insert(stop);
                }
            }
        }
        let shadows: &[Value] = match member(trace, "shadow") {
            None | Some(Value::Null) => &[],
            Some(Value::Array(shadows)) => shadows,
            Some(_) => return Err(Stop::Poison("shadow")),
        };
        for shadow in shadows {
            if shadow.is_null() {
                return Err(Stop::Poison("shadow"));
            }
            let target = member(shadow, "targetPriceAmount");
            if !matches!(member(shadow, "skipped"), Some(Value::Null))
                || matches!(target, Some(Value::Null))
            {
                continue;
            }
            let goal_id = member(shadow, "goalId");
            let goal_version = member(shadow, "goalVersion");
            let id = (|| -> Result<String, Stop> {
                Ok([
                    join_part(evaluation_id, "evaluationId")?,
                    join_part(listing_id, "listingId")?,
                    "shadow".to_owned(),
                    format!(
                        "{}@{}",
                        template_part(goal_id, "goalId")?,
                        template_part(goal_version, "goalVersion")?
                    ),
                    join_part(member(shadow, "anchorIndex"), "anchorIndex")?,
                ]
                .join(":"))
            })();
            match id {
                Ok(entry_id) => entries.push(Entry {
                    entry_id,
                    listing_id,
                    role: "shadow",
                    goal_id,
                    goal_version,
                    curve_version: member(shadow, "curveVersion"),
                    price_amount: target,
                    quantity,
                    forecasts: forecasts(member(shadow, "forecasts")),
                }),
                Err(stop) => {
                    stalled.get_or_insert(stop);
                }
            }
        }
    }
    match stalled {
        Some(stop) => Err(stop),
        None => Ok(entries),
    }
}

/// A property read on a non-null JSON value: an object's own member, and
/// `undefined` on a string, number, boolean or array, none of which has the
/// member names read here.
fn member<'a>(value: &'a Value, name: &str) -> Option<&'a Value> {
    value.as_object().and_then(|fields| fields.get(name))
}

/// JavaScript truthiness of a parsed JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `JSON.stringify(forecasts ?? {})` for the jsonb column, whose member order
/// and number spelling PostgreSQL normalizes.
fn forecasts(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "{}".to_owned(),
        Some(value) => js::stringify(value),
    }
}

/// `String` of a primitive.
fn primitive(value: &Value, name: &'static str) -> Result<String, Stop> {
    match value {
        Value::Null => Ok("null".to_owned()),
        Value::Bool(b) => Ok(b.to_string()),
        Value::Number(_) => Ok(js::stringify(value)),
        Value::String(s) => Ok(s.clone()),
        Value::Array(_) | Value::Object(_) => Err(Stop::StringOf(name)),
    }
}

/// An element of `Array.prototype.join`: undefined and null are empty.
fn join_part(value: Option<&Value>, name: &'static str) -> Result<String, Stop> {
    match value {
        None | Some(Value::Null) => Ok(String::new()),
        Some(value) => primitive(value, name),
    }
}

/// A template literal's substitution: undefined is `undefined`.
fn template_part(value: Option<&Value>, name: &'static str) -> Result<String, Stop> {
    match value {
        None => Ok("undefined".to_owned()),
        Some(value) => primitive(value, name),
    }
}

/// node-postgres's `arrayString` over one column: NULL for undefined and
/// null, and any other element its `prepareValue` text, quoted with
/// backslash escapes. Objects and nested arrays stall (see [`Stop`]).
fn column<'a>(
    items: impl Iterator<Item = Option<&'a Value>>,
    name: &'static str,
) -> Result<String, Stop> {
    let mut out = String::from("{");
    for (i, item) in items.enumerate() {
        if i > 0 {
            out.push(',');
        }
        match item {
            None | Some(Value::Null) => out.push_str("NULL"),
            Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::ArrayBind(name)),
            Some(value) => escape_element(&primitive(value, name)?, &mut out),
        }
    }
    out.push('}');
    Ok(out)
}

/// node-postgres's `escapeElement`.
fn escape_element(text: &str, out: &mut String) {
    out.push('"');
    out.push_str(&text.replace('\\', "\\\\").replace('"', "\\\""));
    out.push('"');
}
