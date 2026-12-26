//! The leased Channels tracking write-back projection pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each dispatched channel package, or a retry of one of its orders,
//! becomes the queued work of the incumbent
//! `buildTrackingWriteBackProjectionHandlers`: a TCGplayer write-back for the
//! seller's extension, or an eBay shipment for the worker to send. This runner
//! contacts no channel. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;
use url::Url;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "channels.channel-tracking-writeback";
pub const PROJECTION: &str = "channel-tracking-writeback";
pub const CHECKPOINT: &str = "channel-tracking-writeback:fulfillment:v1";
pub const LEASE: &str = "projection-group:channels.channel-tracking-writeback";
pub const DISPATCHED: &str = "fulfillment.channel-package.dispatched";
pub const RETRY_QUEUED: &str = "fulfillment.channel-package.write-back-retry-queued";
/// The manifest subscription's types, which it filters the page to.
pub const EVENT_TYPES: [&str; 2] = [DISPATCHED, RETRY_QUEUED];
/// The group's `ownedTables`. Its reset is replay-only: commands write each
/// row's claim and outcome, which no event carries.
pub const OWNED_TABLES: &[&str] = &[
    "channel_tracking_writeback_operations",
    "channels_ebay_shipments",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "fulfillment",
    target: "channels",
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
    rejected: "channel tracking write-back mutation rejected",
    interrupted: "channel tracking write-back transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// `enqueueTrackingWriteBack`: work already queued keeps its claim and outcome.
pub const WRITE_BACK_SQL: &str = r#"INSERT INTO channel_tracking_writeback_operations
      (operation_id,connection_id,tenant_id,seller_account_id,package_id,record_id,external_order_reference,operation_kind,payload,payload_digest,status,revision,enqueued_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,'pending',1,$11)
     ON CONFLICT (operation_id) DO NOTHING"#;
/// `queueEbayShipment`: a second try keeps what the package held and the day it left.
pub const SHIPMENT_SQL: &str = r#"INSERT INTO channels_ebay_shipments
     (operation_id,tenant_id,account_id,connection_id,package_id,record_id,order_id,label_reference,attempt_key,carrier,
      tracking_number,shipped_at,lines)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
       coalesce((SELECT shipped_at FROM channels_ebay_shipments WHERE package_id=$5 AND record_id=$6
                 ORDER BY queued_at LIMIT 1),$12),
       coalesce((SELECT lines FROM channels_ebay_shipments WHERE package_id=$5 AND record_id=$6
                 ORDER BY queued_at LIMIT 1),$13::jsonb))
     ON CONFLICT(operation_id) DO NOTHING"#;
/// Serializes the decision to message one order's buyer.
pub const MESSAGE_LOCK_SQL: &str = "SELECT pg_advisory_xact_lock(hashtextextended('tracking-writeback-message:' || $1 || ':' || $2, 0))";
/// A message already queued or sent for the order, unless its write-back was refused.
pub const MESSAGE_SENT_SQL: &str = r#"SELECT 1 FROM channel_tracking_writeback_operations
      WHERE connection_id=$1 AND external_order_reference=$2
        AND payload->>'shippedMessage' IS NOT NULL
        AND NOT (status='failed' AND outcome->>'kind'='rejected')
      LIMIT 1"#;
/// The seller's own message, when one was saved.
pub const MESSAGE_SETTING_SQL: &str = "SELECT enabled,template FROM channels_connection_shipped_message_settings WHERE connection_id=$1";

/// `ebayCarriers`, which are also the write-back codec's `trackingCarriers`.
pub const CARRIERS: [&str; 3] = ["USPS", "UPS", "FedEx"];
pub const TRACKING_KIND: &str = "tcgplayer-tracking-writeback";
pub const UNTRACKED_KIND: &str = "tcgplayer-ship-without-tracking";
pub const DEFAULT_TEMPLATE: &str = "Your order has shipped. Track it here: {trackingLink}";
const LINK: &str = "{trackingLink}";
/// The host of EasyPost's public tracking pages.
const TRACKING_HOST: &str = "track.easypost.com";
const EBAY_LINE_IDENTITY: &str = "ebay-order-line/v1";

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// One order of a package whose channel is to be told it shipped.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Told {
    /// The worker sends eBay the shipment.
    Ebay(Shipment),
    /// The seller's extension writes the shipment back to TCGplayer.
    Tcgplayer(WriteBack),
}

/// `queueEbayShipment`'s input. The table's own constraints check its ids.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Shipment {
    operation: String,
    account: Option<String>,
    /// The connection, package, record, order, label and attempt.
    ids: [Option<String>; 6],
    carrier: &'static str,
    tracking: Option<String>,
    shipped_at: Option<String>,
    lines: String,
}

/// `enqueueTrackingWriteBack`'s input, checked by the incumbent's codec.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WriteBack {
    account: Option<String>,
    at: Option<String>,
    pub connection: String,
    package: String,
    record: String,
    pub order: String,
    label: String,
    attempt: String,
    /// `None` for a letter sent without tracking.
    pub tracking: Option<Tracking>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Tracking {
    carrier: &'static str,
    identifier: String,
    /// The carrier's public tracking page, when EasyPost gave one.
    pub url: Option<String>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison,
    /// A member holds an array, object or text where the incumbent would rely
    /// on JavaScript's coercion. The group stalls rather than guess.
    Coercion(&'static str),
}

/// The orders whose channels a stored fact tells, in the incumbent's order.
pub fn plan(row: &Fact) -> Result<Vec<Told>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(Vec::new());
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    if kind == DISPATCHED {
        dispatched(data)
    } else {
        retried(data, &row.payload)
    }
}

/// Every order of a production package that is waiting on a paired channel.
fn dispatched(data: &Map<String, Value>) -> Result<Vec<Told>, Stop> {
    if data.get("providerMode").and_then(Value::as_str) != Some("production") {
        return Ok(Vec::new());
    }
    let members = match data.get("members") {
        Some(Value::Array(members)) => members.as_slice(),
        // A text iterates its characters, none of which is a pending order.
        Some(Value::String(_)) => &[],
        _ => return Err(Stop::Poison),
    };
    let carrier = tracked(data);
    let mut told = Vec::new();
    for member in members {
        if member.is_null() {
            return Err(Stop::Poison);
        }
        if !is(member, "state", "pending") || !truthy(member.get("connectionId")) {
            continue;
        }
        if is(member, "providerKey", "ebay") {
            if is(member, "kind", "tracking")
                && let Some(carrier) = carrier
            {
                let lines = shipped_lines(member)?;
                told.push(Told::Ebay(shipment(data, member, carrier, lines)?));
            }
        } else if is(member, "providerKey", "tcgplayer") {
            if is(member, "kind", "shipped-no-tracking") {
                told.push(Told::Tcgplayer(write_back(data, member, None)?));
            } else if let Some(carrier) = carrier {
                told.push(Told::Tcgplayer(write_back(data, member, Some(carrier))?));
            }
        }
    }
    Ok(told)
}

/// The one order an operator or the seller queued again.
fn retried(data: &Map<String, Value>, order: &Value) -> Result<Vec<Told>, Stop> {
    // As in the incumbent, only TCGplayer takes a shipment without tracking,
    // so this names no channel to check.
    if is(order, "kind", "shipped-no-tracking") {
        return Ok(vec![Told::Tcgplayer(write_back(data, order, None)?)]);
    }
    let Some(carrier) = tracked(data) else {
        return Ok(Vec::new());
    };
    Ok(if is(order, "providerKey", "ebay") {
        // The first try's row holds what the package held.
        vec![Told::Ebay(shipment(data, order, carrier, "[]".into())?)]
    } else if is(order, "providerKey", "tcgplayer") {
        vec![Told::Tcgplayer(write_back(data, order, Some(carrier))?)]
    } else {
        Vec::new()
    })
}

/// The package's carrier, when a channel takes it and there is a tracking number.
fn tracked(data: &Map<String, Value>) -> Option<&'static str> {
    let name = data.get("carrierName")?.as_str()?;
    let carrier = CARRIERS.into_iter().find(|carrier| *carrier == name)?;
    truthy(data.get("trackingIdentifier")).then_some(carrier)
}

fn is(value: &Value, key: &str, text: &str) -> bool {
    value.get(key).and_then(Value::as_str) == Some(text)
}

/// `Boolean(value)`.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(scalar @ (Value::Bool(_) | Value::Number(_))) => Some(js::stringify(scalar)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
    })
}

/// The codec's `text`: 1 to 512 UTF-16 units.
fn text(value: Option<&Value>) -> Result<String, Stop> {
    value
        .and_then(Value::as_str)
        .filter(|text| (1..=512).contains(&js::length(text)))
        .map(str::to_owned)
        .ok_or(Stop::Poison)
}

/// `data` holds the package's own members and `order` the order's.
fn write_back(
    data: &Map<String, Value>,
    order: &Value,
    carrier: Option<&'static str>,
) -> Result<WriteBack, Stop> {
    let tracking = match carrier {
        None => None,
        Some(carrier) => Some(Tracking {
            carrier,
            identifier: text(data.get("trackingIdentifier"))?,
            url: match data.get("publicTrackingUrl") {
                None | Some(Value::Null) => None,
                Some(Value::String(url)) if public_page(url) => Some(url.clone()),
                Some(_) => return Err(Stop::Poison),
            },
        }),
    };
    Ok(WriteBack {
        connection: text(order.get("connectionId"))?,
        package: text(data.get("packageId"))?,
        record: text(order.get("recordId"))?,
        order: text(order.get("externalOrderReference"))?,
        label: text(data.get("labelReference"))?,
        attempt: text(order.get("attemptKey"))?,
        tracking,
        account: bind(data.get("sellerAccountId"), "sellerAccountId")?,
        at: bind(data.get("occurredAt"), "occurredAt")?,
    })
}

/// `publicTrackingUrl`: an https page on EasyPost's own host.
pub fn public_page(value: &str) -> bool {
    (1..=2048).contains(&js::length(value))
        && Url::parse(value).is_ok_and(|url| {
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none_or(str::is_empty)
                && url.port().is_none()
                && url.host_str() == Some(TRACKING_HOST)
        })
}

impl WriteBack {
    /// The insert, with the message `shipped_message` rendered for a tracked one.
    pub fn statement(&self, tenant: &str, message: Option<&str>) -> Result<Statement, Stop> {
        // The template holds neither, so only the link can bring one in.
        if message.is_some_and(|message| message.contains(['<', '>'])) {
            return Err(Stop::Poison);
        }
        let string = |value: &str| Value::from(value);
        let optional = |value: Option<&str>| value.map_or(Value::Null, Value::from);
        // The payload literal's members, in its order.
        let mut payload = vec![
            (
                "kind",
                string(match self.tracking {
                    Some(_) => "tracking-writeback",
                    None => "ship-without-tracking",
                }),
            ),
            ("version", Value::from(1)),
            ("connectionId", string(&self.connection)),
            ("packageId", string(&self.package)),
            ("recordId", string(&self.record)),
            ("externalOrderReference", string(&self.order)),
            ("providerKey", string("tcgplayer")),
        ];
        if let Some(tracking) = &self.tracking {
            payload.extend([
                ("carrier", string(tracking.carrier)),
                ("trackingIdentifier", string(&tracking.identifier)),
            ]);
        }
        payload.extend([
            ("labelReference", string(&self.label)),
            ("attemptKey", string(&self.attempt)),
        ]);
        if let Some(tracking) = &self.tracking {
            payload.push(("publicUrl", optional(tracking.url.as_deref())));
        }
        payload.push(("shippedMessage", optional(message)));
        let stored = object(&payload);
        // `payloadDigest` hashes the members in code-unit order; they are all ASCII.
        payload.sort_by_key(|(key, _)| *key);
        let kind = match self.tracking {
            Some(_) => TRACKING_KIND,
            None => UNTRACKED_KIND,
        };
        let some = |value: &str| Some(value.to_owned());
        Ok(Statement {
            sql: WRITE_BACK_SQL,
            values: vec![
                Some(operation_id(kind, &self.connection, &self.attempt)),
                some(&self.connection),
                some(tenant),
                self.account.clone(),
                some(&self.package),
                some(&self.record),
                some(&self.order),
                some(kind),
                Some(stored),
                Some(sha256(&object(&payload))),
                self.at.clone(),
            ],
        })
    }
}

/// `JSON.stringify` of an object with these members, in this order.
fn object(members: &[(&str, Value)]) -> String {
    let members: Vec<String> = members
        .iter()
        .map(|(key, value)| format!("\"{key}\":{}", js::stringify(value)))
        .collect();
    format!("{{{}}}", members.join(","))
}

fn sha256(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `deriveTrackingWriteBackOperationId`.
fn operation_id(kind: &str, connection: &str, attempt: &str) -> String {
    let digest = sha256(&format!("{kind}\0{connection}\0{attempt}"));
    format!("ctw_{}", &digest[..40])
}

/// `renderShippedMessage`, `None` also where it throws, which the incumbent
/// catches: a broken template sends no message rather than no tracking.
pub fn shipped_message(enabled: bool, template: &str, url: Option<&str>) -> Option<String> {
    let normalized = js::trim(template);
    let (before, after) = normalized.split_once(LINK)?;
    if js::length(normalized) > 400
        || normalized.contains(['<', '>'])
        || [before, after].iter().any(|text| text.contains(['{', '}']))
        || !enabled
    {
        return None;
    }
    let url = url.filter(|url| !url.is_empty())?;
    let message = with_link(template, url);
    (message.contains(url) && js::length(&message) <= 512).then_some(message)
}

/// `template.replace("{trackingLink}", url)`. JavaScript reads `$` patterns in
/// the replacement, so a link holding one changes, and is then not sent.
fn with_link(template: &str, url: &str) -> String {
    let Some((before, after)) = template.split_once(LINK) else {
        return template.to_owned();
    };
    let mut message = before.to_owned();
    let mut rest = url;
    while let Some((plain, tail)) = rest.split_once('$') {
        message.push_str(plain);
        let (text, used) = match tail.as_bytes().first() {
            Some(b'$') => ("$", 1),
            Some(b'&') => (LINK, 1),
            Some(b'`') => (before, 1),
            Some(b'\'') => (after, 1),
            _ => ("$", 0),
        };
        message.push_str(text);
        rest = &tail[used..];
    }
    message.push_str(rest);
    message.push_str(after);
    message
}

fn shipment(
    data: &Map<String, Value>,
    order: &Value,
    carrier: &'static str,
    lines: String,
) -> Result<Shipment, Stop> {
    let connection = bind(order.get("connectionId"), "connectionId")?;
    let attempt = bind(order.get("attemptKey"), "attemptKey")?;
    // The table refuses a missing part, whatever its text here would be.
    let part = |value: &Option<String>| value.clone().unwrap_or_default();
    Ok(Shipment {
        operation: operation_id(TRACKING_KIND, &part(&connection), &part(&attempt)),
        account: bind(data.get("sellerAccountId"), "sellerAccountId")?,
        ids: [
            connection,
            bind(data.get("packageId"), "packageId")?,
            bind(order.get("recordId"), "recordId")?,
            bind(
                order.get("externalOrderReference"),
                "externalOrderReference",
            )?,
            bind(data.get("labelReference"), "labelReference")?,
            attempt,
        ],
        carrier,
        tracking: bind(data.get("trackingIdentifier"), "trackingIdentifier")?,
        shipped_at: bind(data.get("occurredAt"), "occurredAt")?,
        lines,
    })
}

impl Shipment {
    pub fn statement(&self, tenant: &str) -> Statement {
        let mut values = vec![
            Some(self.operation.clone()),
            Some(tenant.to_owned()),
            self.account.clone(),
        ];
        values.extend(self.ids.iter().cloned());
        values.extend([
            Some(self.carrier.to_owned()),
            self.tracking.clone(),
            self.shipped_at.clone(),
            Some(self.lines.clone()),
        ]);
        Statement {
            sql: SHIPMENT_SQL,
            values,
        }
    }
}

/// `JSON.stringify(ebayShippedLines(...))`: what the package held of the
/// order as eBay names its lines, or nothing when any of it cannot be named.
fn shipped_lines(member: &Value) -> Result<String, Stop> {
    let packed = member
        .get("lines")
        .and_then(Value::as_array)
        .ok_or(Stop::Poison)?;
    let order = member.get("externalOrderReference");
    let mut lines = Vec::with_capacity(packed.len());
    let mut named = true;
    for line in packed {
        if line.is_null() {
            return Err(Stop::Poison);
        }
        let quantity = match line.get("packedQuantity") {
            None | Some(Value::Null) => continue,
            Some(quantity @ (Value::Bool(_) | Value::Number(_))) => quantity,
            Some(_) => return Err(Stop::Coercion("packedQuantity")),
        };
        if quantity == &Value::Bool(false) || quantity.as_f64().is_some_and(|n| n <= 0.0) {
            continue;
        }
        match line_item(order, line.get("lineId"))? {
            Some(item) => lines.push(object(&[
                ("lineItemId", Value::from(item)),
                ("quantity", quantity.clone()),
            ])),
            None => named = false,
        }
    }
    Ok(if named {
        format!("[{}]", lines.join(","))
    } else {
        "[]".to_owned()
    })
}

/// `ebayLineItemOf`: the eBay line item behind an order line's identity.
fn line_item(order: Option<&Value>, identity: Option<&Value>) -> Result<Option<String>, Stop> {
    let identity = match identity {
        Some(Value::String(identity)) => identity,
        Some(Value::Array(_)) => return Err(Stop::Coercion("lineId")),
        // `JSON.parse` of anything else is no array to read.
        _ => return Ok(None),
    };
    let Ok(Value::Array(parts)) = serde_json::from_str::<Value>(identity) else {
        return Ok(None);
    };
    let named = parts.first().and_then(Value::as_str) == Some(EBAY_LINE_IDENTITY)
        && order.is_some_and(Value::is_string)
        && parts.get(1) == order;
    Ok(parts
        .get(2)
        .filter(|_| named)
        .and_then(Value::as_str)
        .map(str::to_owned))
}
