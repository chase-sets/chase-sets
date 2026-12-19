//! The leased Inventory item ledger replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored fact becomes the incumbent
//! `buildInventoryItemLedgerProjectionHandlers` ledger insert, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "inventory.inventory-item-ledger-projection";
pub const PROJECTION: &str = "inventory-item-ledger-projection";
pub const CHECKPOINT: &str = "inventory-item-ledger-projection:inventory:v1";
pub const LEASE: &str = "projection-group:inventory.inventory-item-ledger-projection";
pub const HOLD_CONSUMED: &str = "inventory.hold.consumed";
pub const HOLD_CONVERTED: &str = "inventory.hold.converted";
pub const HOLD_EXPIRED: &str = "inventory.hold.expired";
pub const HOLD_PLACED: &str = "inventory.hold.placed";
pub const HOLD_RELEASED: &str = "inventory.hold.released";
pub const ITEM_ADJUSTED: &str = "inventory.item.adjusted";
pub const ITEM_CREATED: &str = "inventory.item.created";
pub const OFFLINE_SALE: &str = "inventory.item.offline-sale-recorded";
pub const RESTOCK_DECISION: &str = "inventory.restock-decision.recorded";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 9] = [
    HOLD_CONSUMED,
    HOLD_CONVERTED,
    HOLD_EXPIRED,
    HOLD_PLACED,
    HOLD_RELEASED,
    ITEM_ADJUSTED,
    ITEM_CREATED,
    OFFLINE_SALE,
    RESTOCK_DECISION,
];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["inventory_item_ledger"];
pub const TRUNCATE: &str = "TRUNCATE TABLE inventory_item_ledger";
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
    rejected: "item ledger mutation rejected",
    interrupted: "item ledger transaction interrupted",
};

pub const INSERT: &str = "INSERT INTO inventory_item_ledger (
       ledger_entry_id,
       item_id,
       account_id,
       occurred_at,
       kind,
       quantity_delta,
       hold_quantity,
       purpose,
       reason,
       reason_code,
       note,
       sale_price_amount,
       channel,
       source_ref,
       actor,
       event_type,
       stream_id,
       stream_version,
       recorded_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     ON CONFLICT (ledger_entry_id) DO NOTHING";

/// `findHoldForLifecycleEvent`'s first read: the stream's latest placement.
pub const LEDGER_HOLD: &str =
    "SELECT account_id, item_id, hold_quantity, reason, purpose, source_ref
     FROM inventory_item_ledger
     WHERE stream_id = $1
       AND kind = 'hold-placed'
     ORDER BY stream_version DESC
     LIMIT 1";

/// `findHoldForLifecycleEvent`'s second read: the hold projection's row.
pub const HOLD: &str = "SELECT hold_id, account_id, item_id, quantity, reason, purpose, source_ref
     FROM inventory_holds
     WHERE hold_id = $1
     LIMIT 1";

/// One `INSERT` bind. `Actor` and `Account` come from the stored event's
/// audit, which the shared `Fact` does not carry; the runner reads it only
/// when a plan needs it.
#[derive(Debug, Clone, PartialEq)]
pub enum Bind {
    /// The text node-postgres sends, or `None` for SQL NULL.
    Text(Option<String>),
    /// `actorFromAudit(event.audit)`: `"system"` when `performedByUserId`
    /// contains `_system`, otherwise `"seller"`.
    Actor,
    /// `accountIdFromAudit(event.audit)`: `forAccountId`.
    Account,
}

/// The hold a lifecycle fact names, as `findHoldForLifecycleEvent` returns
/// it: the binds it later sends for the account, item, quantity and purpose,
/// and the parsed source reference.
#[derive(Debug, Clone, PartialEq)]
pub struct Hold {
    pub account_id: Option<String>,
    pub item_id: Option<String>,
    pub quantity: Option<String>,
    pub purpose: Option<String>,
    pub source_ref: Value,
}

#[derive(Debug, PartialEq)]
pub enum Plan {
    /// The fact writes nothing.
    Skip,
    /// A lifecycle fact for this hold id: look the hold up, then plan again
    /// with it (or skip when no hold is found).
    Lookup(String),
    /// The `INSERT` binds, in order.
    Insert(Vec<Bind>),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly to a text or number parameter, which
    /// node-postgres sends as its `JSON.stringify` text in the member order
    /// JavaScript gives the parsed jsonb. This port does not rebuild that
    /// order; the group stalls until an operator hands it back.
    ObjectBind(&'static str),
}

const LIFECYCLE: [&str; 4] = [HOLD_CONSUMED, HOLD_CONVERTED, HOLD_EXPIRED, HOLD_RELEASED];

/// The incumbent's insert for the stored fact. A lifecycle fact first needs
/// its hold: given `None` it asks for one (or skips without a hold id), and
/// given the hold it plans the insert.
pub fn plan(row: &Fact, hold: Option<&Hold>) -> Result<Plan, Refusal> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(Plan::Skip);
    }
    let Value::Object(data) = &row.payload else {
        return Err(Refusal::Data);
    };
    let member = |name: &'static str| bind(data.get(name), name);
    let text = |s: &str| Bind::Text(Some(s.to_owned()));
    let null = || Bind::Text(None);
    let entry = |item: Bind,
                 account: Bind,
                 kind: &str,
                 [delta, held, purpose, reason, code, note, price, channel]: [Bind; 8],
                 source: Option<&Value>,
                 actor: Bind| {
        vec![
            text(&format!("{}:{}", row.stream, row.version)),
            item,
            account,
            text(&row.occurred_at),
            text(kind),
            delta,
            held,
            purpose,
            reason,
            code,
            note,
            price,
            channel,
            // `input.sourceRef ? JSON.stringify(input.sourceRef) : null`
            Bind::Text(source.filter(|v| truthy(v)).map(js::stringify)),
            actor,
            text(&row.kind),
            text(&row.stream),
            text(&row.version.to_string()),
            text(&row.recorded_at),
        ]
    };
    // `x ?? null`: undefined and null are both null.
    let present = |name: &str| data.get(name).filter(|v| !v.is_null());
    let values = match row.kind.as_str() {
        ITEM_CREATED => entry(
            Bind::Text(member("itemId")?),
            Bind::Text(member("accountId")?),
            "created",
            [
                Bind::Text(member("totalQuantity")?),
                null(),
                null(),
                text("Inventory item created"),
                null(),
                null(),
                null(),
                null(),
            ],
            None,
            Bind::Actor,
        ),
        ITEM_ADJUSTED => entry(
            Bind::Text(member("itemId")?),
            Bind::Account,
            "adjusted",
            [
                Bind::Text(member("quantityDelta")?),
                null(),
                null(),
                Bind::Text(member("reason")?),
                Bind::Text(member("reasonCode")?),
                Bind::Text(member("note")?),
                null(),
                null(),
            ],
            present("sourceRef"),
            Bind::Actor,
        ),
        OFFLINE_SALE => entry(
            Bind::Text(member("itemId")?),
            Bind::Account,
            "offline-sale",
            [
                null(),
                null(),
                null(),
                text("Offline sale"),
                null(),
                null(),
                Bind::Text(member("salePriceAmount")?),
                Bind::Text(member("channel")?),
            ],
            None,
            Bind::Actor,
        ),
        HOLD_PLACED => {
            // `data.purpose ?? "manual"`
            let purpose = match present("purpose") {
                None => Some("manual".to_owned()),
                Some(value) => bind(Some(value), "purpose")?,
            };
            let manual = present("purpose").is_none_or(|p| p.as_str() == Some("manual"));
            entry(
                Bind::Text(member("itemId")?),
                Bind::Text(member("accountId")?),
                "hold-placed",
                [
                    null(),
                    Bind::Text(member("quantity")?),
                    Bind::Text(purpose),
                    Bind::Text(member("reason")?),
                    null(),
                    null(),
                    null(),
                    null(),
                ],
                present("sourceRef"),
                if manual { Bind::Actor } else { text("system") },
            )
        }
        RESTOCK_DECISION => {
            // `data.reason || data.outcome`
            let reason = match data.get("reason") {
                Some(value) if truthy(value) => bind(Some(value), "reason")?,
                _ => member("outcome")?,
            };
            entry(
                Bind::Text(member("itemId")?),
                Bind::Text(member("accountId")?),
                "restock-decision",
                [
                    null(),
                    Bind::Text(member("quantity")?),
                    text("order"),
                    Bind::Text(reason),
                    null(),
                    null(),
                    null(),
                    null(),
                ],
                present("sourceRef"),
                text("seller"),
            )
        }
        _ => {
            debug_assert!(LIFECYCLE.contains(&row.kind.as_str()));
            let Some(hold) = hold else {
                // `typeof data.holdId === "string" ? data.holdId : ""`, and
                // an empty id finds nothing.
                return Ok(match data.get("holdId") {
                    Some(Value::String(id)) if !id.is_empty() => Plan::Lookup(id.clone()),
                    _ => Plan::Skip,
                });
            };
            let (kind, reason) = match row.kind.as_str() {
                HOLD_CONSUMED => ("hold-consumed", "Stock consumed".to_owned()),
                HOLD_CONVERTED => ("hold-converted", reason_from(data, "Hold converted")),
                HOLD_EXPIRED => ("hold-expired", reason_from(data, "Hold expired")),
                _ => ("hold-released", reason_from(data, "Hold released")),
            };
            // `sourceRefFromData(event.data) ?? hold.source_ref`
            let source = match data.get("sourceRef") {
                Some(value) if is_source_ref(value) => value,
                _ => &hold.source_ref,
            };
            let actor = if kind == "hold-released" && hold.purpose.as_deref() == Some("manual") {
                Bind::Actor
            } else {
                text("system")
            };
            entry(
                Bind::Text(hold.item_id.clone()),
                Bind::Text(hold.account_id.clone()),
                kind,
                [
                    null(),
                    Bind::Text(hold.quantity.clone()),
                    Bind::Text(hold.purpose.clone()),
                    text(&reason),
                    null(),
                    null(),
                    null(),
                    null(),
                ],
                Some(source),
                actor,
            )
        }
    };
    Ok(Plan::Insert(values))
}

/// The last step of `findHoldForLifecycleEvent`: with neither a placement
/// row nor a hold row, a payload carrying a string account and item and an
/// integer quantity is the hold.
pub fn fallback(row: &Fact) -> Result<Option<Hold>, Refusal> {
    let Value::Object(data) = &row.payload else {
        return Err(Refusal::Data);
    };
    let (Some(Value::String(account)), Some(Value::String(item)), Some(Value::Number(n))) = (
        data.get("accountId"),
        data.get("itemId"),
        data.get("quantity"),
    ) else {
        return Ok(None);
    };
    let Some(quantity) = n.as_f64().filter(|q| q.is_finite() && q.fract() == 0.0) else {
        return Ok(None);
    };
    // `isInventoryHoldPurpose(data.purpose) ? data.purpose : "manual"`, where
    // the check compares `String(value)`.
    let purpose = match data.get("purpose") {
        Some(value) if PURPOSES.contains(&js_string(value).as_str()) => match value {
            Value::String(s) => s.clone(),
            Value::Array(_) => return Err(Refusal::ArrayBind("purpose")),
            _ => return Err(Refusal::ObjectBind("purpose")),
        },
        _ => "manual".to_owned(),
    };
    Ok(Some(Hold {
        account_id: Some(account.clone()),
        item_id: Some(item.clone()),
        quantity: Some(number(quantity)),
        purpose: Some(purpose),
        source_ref: match data.get("sourceRef") {
            Some(value) if is_source_ref(value) => value.clone(),
            _ => Value::Null,
        },
    }))
}

/// `isInventoryHoldPurpose`'s list.
const PURPOSES: [&str; 6] = ["order", "manual", "checkout", "pos", "channel", "transfer"];

/// `reasonFromData`: the first of the reason keys holding a string that is
/// not blank after JavaScript's `trim`, untrimmed, else the fallback.
fn reason_from(data: &Map<String, Value>, fallback: &str) -> String {
    [
        "reason",
        "releaseReason",
        "consumptionReason",
        "expirationReason",
    ]
    .iter()
    .find_map(|key| match data.get(*key) {
        Some(Value::String(s)) if !js::trim(s).is_empty() => Some(s.clone()),
        _ => None,
    })
    .unwrap_or_else(|| fallback.to_owned())
}

/// `isInventoryHoldSourceRef`: an object whose `orderId` and
/// `reservationRequestId` are strings.
fn is_source_ref(value: &Value) -> bool {
    matches!(value, Value::Object(o)
        if matches!(o.get("orderId"), Some(Value::String(_)))
            && matches!(o.get("reservationRequestId"), Some(Value::String(_))))
}

/// `actorFromAudit` for a stored actor.
pub fn actor(performed_by_user_id: &str) -> &'static str {
    if performed_by_user_id.contains("_system") {
        "system"
    } else {
        "seller"
    }
}

/// JavaScript truthiness of a JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// JavaScript's `String(value)` for a JSON value.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        // `Array.prototype.join`: null entries are empty.
        Value::Array(items) => items
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Refusal`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Refusal> {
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
pub fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}
