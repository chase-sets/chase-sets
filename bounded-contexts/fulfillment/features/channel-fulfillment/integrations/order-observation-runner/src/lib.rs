//! The leased Fulfillment channel order observation pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, readiness or
//! serving change. Channels reports an order a seller sold on another channel;
//! its Channel Fulfillment Record is created with the package that will hold
//! it, and a later status cancels it, flags it or changes nothing. An order too
//! large for one event is reported in parts, which its acceptance completes.
//! See the README for what it does not cover.
use base64::{Engine, engine::general_purpose::STANDARD};
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    package_plan::{self, Line, Measure, Policy, Unplanned},
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "fulfillment.channel-observation-subscription";
pub const PROJECTION: &str = "fulfillment-channel-observation-subscription";
pub const CHECKPOINT: &str = "fulfillment-channel-observation-subscription:channels:v1";
pub const LEASE: &str = "projection-group:fulfillment.fulfillment-channel-observation-subscription";
pub const ACCEPTED: &str = "channels.order-fulfillment-observation.accepted";
pub const ACCEPTED_PART: &str = "channels.order-fulfillment-observation.accepted-part";
pub const STATUS_CHANGED: &str = "channels.order-fulfillment-observation.status-changed";
pub const EVENT_TYPES: [&str; 3] = [ACCEPTED, ACCEPTED_PART, STATUS_CHANGED];
/// The projection owns no table. The facts it appends, and the channel record
/// rows written with them, are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

/// The record's stream before its id.
pub const STREAM: &str = "fulfillment.channel-fulfillment-record-";
pub const CREATED: &str = "fulfillment.channel-fulfillment-record.created";
pub const PART: &str = "fulfillment.channel-fulfillment-record.snapshot-part";
pub const QUARANTINED: &str = "fulfillment.channel-fulfillment-record.quarantined";
pub const CANCELLED: &str = "fulfillment.channel-fulfillment-record.cancelled";
pub const FLAGGED: &str = "fulfillment.channel-fulfillment-record.provider-change-flagged";
const LABELLED: &str = "fulfillment.channel-fulfillment-record.label-attached";
const DISPATCHED: &str = "fulfillment.channel-fulfillment-record.dispatched";
const DELIVERED: &str = "fulfillment.channel-fulfillment-record.delivered";

/// `EVENT_STORE_MAX_PAYLOAD_BYTES`.
const PAYLOAD_LIMIT: usize = 64 * 1024;
/// The snapshot bytes of one part: a KiB is left for its envelope once base64
/// has made four characters of every three bytes.
const PART_BYTES: usize = (PAYLOAD_LIMIT - 1024) / 4 * 3;

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "channels",
    target: "fulfillment",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    // Each new order opens sessions on three other contexts. A page of many
    // could outlast the pass and roll back whole, so each fact commits alone.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "fulfillment channel order observation rejected",
    interrupted: "fulfillment channel order observation transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's dependency wait, or any throw while it plans the
    /// package: its group retries the fact.
    Waiting,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison,
    /// A member this port would have to coerce as JavaScript does. The group
    /// stalls rather than store what the incumbent might not.
    Coercion(&'static str),
}

impl From<Unplanned> for Stop {
    fn from(_: Unplanned) -> Self {
        Self::Waiting
    }
}

/// One stored event with its tenant and account.
pub struct Stored {
    pub fact: Fact,
    pub tenant: String,
    pub account: String,
}

/// The tenant and account of the applied fact.
#[derive(Debug, Clone, Copy)]
pub struct Author<'a> {
    pub tenant: &'a str,
    pub account: &'a str,
}

/// What a fact asks of its record.
#[derive(Debug, PartialEq)]
pub enum Decision {
    Nothing,
    /// The order's first acceptance: the record is planned and created.
    Create,
    Append(&'static str, Value),
}

/// The observation of a stored fact, `None` for another type and for a part,
/// which the acceptance that completes its order reads back.
pub fn observation(row: &Fact) -> Result<Option<&Map<String, Value>>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    Ok((row.kind != ACCEPTED_PART).then_some(data))
}

/// Whether an observation is an acceptance that completes an order's parts.
pub fn in_parts(row: &Fact, data: &Map<String, Value>) -> bool {
    row.kind == ACCEPTED && data.contains_key("partCount")
}

/// `readAcceptedOrder`: the whole order of an acceptance in parts, from its own
/// stream up to it. The incumbent throws over anything but exactly the parts
/// directly before it, because waiting cannot repair a stored stream.
pub fn whole_order(
    data: &Map<String, Value>,
    history: &[Stored],
) -> Result<Map<String, Value>, Stop> {
    let (completed, earlier) = history.split_last().ok_or(Stop::Poison)?;
    let count = data
        .get("partCount")
        .and_then(Value::as_f64)
        .filter(|count| count.fract() == 0.0 && (1.0..=earlier.len() as f64).contains(count))
        .ok_or(Stop::Poison)? as usize;
    let parts = &earlier[earlier.len() - count..];
    let versions = completed.fact.version - count as i64..;
    let mut bytes = Vec::new();
    for ((index, part), version) in parts.iter().enumerate().zip(versions) {
        let (fact, payload) = (&part.fact, &part.fact.payload);
        let own = fact.kind == ACCEPTED_PART
            && fact.stream == completed.fact.stream
            && fact.version == version
            && part.tenant == completed.tenant
            && part.account == completed.account
            && payload["partIndex"].as_f64() == Some(index as f64)
            && payload
                .as_object()
                .is_some_and(|part| same_order(part, data));
        let decoded = payload["bytes"]
            .as_str()
            .and_then(|text| STANDARD.decode(text).ok());
        let (true, Some(decoded)) = (own, decoded) else {
            return Err(Stop::Poison);
        };
        bytes.extend(decoded);
    }
    let digest = data.get("orderSha256").and_then(Value::as_str);
    if digest != Some(&hex(&Sha256::digest(&bytes))) {
        return Err(Stop::Poison);
    }
    let order: Map<String, Value> = serde_json::from_slice(&bytes).map_err(|_| Stop::Poison)?;
    if !same(order.get("status"), data.get("status")) || !same_order(&order, data) {
        return Err(Stop::Poison);
    }
    Ok(order)
}

/// `isDeepStrictEqual` of what two observations name their order by. A missing
/// member equals only another.
fn same_order(left: &Map<String, Value>, right: &Map<String, Value>) -> bool {
    [
        "accountId",
        "connectionId",
        "providerKey",
        "externalOrderReference",
    ]
    .iter()
    .all(|name| match (left.get(*name), right.get(*name)) {
        (Some(left), Some(right)) => equal(left, right),
        (left, right) => left == right,
    })
}

/// `channelFulfillmentRecordId`: a differing seller or tenant collides with
/// the original rather than naming another record.
pub fn record_id(data: &Map<String, Value>) -> String {
    let named = ["connectionId", "providerKey", "externalOrderReference"]
        .map(|name| data.get(name).cloned().unwrap_or(Value::Null));
    let key = js::stringify(&Value::Array(named.into()));
    format!("cfr_{}", hex(&Sha256::digest(key)))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `isDeepStrictEqual` of two stored values, whose numbers are doubles.
fn equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| equal(a, b)))
        }
        _ => left == right,
    }
}

/// `===` between two stored values: an array or object equals only itself.
fn same(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(Value::Array(_) | Value::Object(_)), _) => false,
        (Some(a), Some(b)) => equal(a, b),
        _ => false,
    }
}

fn text<'a>(data: &'a Map<String, Value>, name: &'static str) -> Result<&'a str, Stop> {
    let value = data.get(name).and_then(Value::as_str);
    value.ok_or(Stop::Coercion(name))
}

/// The decision on a record's complete history.
pub fn decide(
    row: &Fact,
    data: &Map<String, Value>,
    author: Author<'_>,
    history: &[Stored],
) -> Result<Decision, Stop> {
    if history.iter().any(|event| event.fact.kind == QUARANTINED) {
        return Ok(Decision::Nothing);
    }
    let id = record_id(data);
    let created = snapshot(history)?;
    let known = |created: &Map<String, Value>| {
        created
            .get("channelFulfillmentRecordId")
            .and_then(Value::as_str)
            == Some(id.as_str())
            && same(created.get("sellerAccountId"), data.get("accountId"))
            && ["connectionId", "providerKey", "externalOrderReference"]
                .iter()
                .all(|name| same(created.get(*name), data.get(*name)))
            && data.get("lines").is_none_or(|lines| {
                created
                    .get("lines")
                    .is_some_and(|stored| equal(stored, lines))
            })
    };
    let foreign = data.get("accountId").and_then(Value::as_str) != Some(author.account)
        || history.first().is_some_and(|first| {
            first.tenant != author.tenant
                || !created
                    .as_ref()
                    .and_then(Value::as_object)
                    .is_some_and(known)
        })
        || !sold_by_provider(data)?;
    if foreign {
        return Ok(Decision::Append(
            QUARANTINED,
            json!({
                "channelFulfillmentRecordId": id,
                "quarantinedAt": row.recorded_at,
                "reason": "projection-identity-mismatch",
            }),
        ));
    }
    if history.is_empty() {
        return if data.contains_key("lines") {
            Ok(Decision::Create)
        } else {
            Err(Stop::Waiting)
        };
    }
    let status = text(data, "status")?;
    if status == "active" {
        return Ok(Decision::Nothing);
    }
    let began = created.as_ref().and_then(|created| created.get("status"));
    let kind = match state(history, began) {
        State::Cancelled | State::Delivered => return Ok(Decision::Nothing),
        State::AwaitingPacking => CANCELLED,
        State::Shipping => FLAGGED,
    };
    let told = |event: &Stored| {
        event.fact.kind == kind && event.fact.payload["providerStatus"].as_str() == Some(status)
    };
    if history.iter().any(told) {
        return Ok(Decision::Nothing);
    }
    Ok(Decision::Append(
        kind,
        json!({
            "channelFulfillmentRecordId": id,
            "sellerAccountId": data.get("accountId"),
            "providerStatus": status,
            "changedAt": row.recorded_at,
        }),
    ))
}

/// Whether every line of an acceptance was sold through the order's own
/// provider. The incumbent throws over lines it cannot read a sale key from.
fn sold_by_provider(data: &Map<String, Value>) -> Result<bool, Stop> {
    let Some(lines) = data.get("lines") else {
        return Ok(true);
    };
    for line in lines.as_array().ok_or(Stop::Poison)? {
        let sale = match line.get("saleKey") {
            None | Some(Value::Null) => return Err(Stop::Poison),
            Some(sale) => sale,
        };
        if !same(sale.get("providerKey"), data.get("providerKey")) {
            return Ok(false);
        }
    }
    Ok(true)
}

enum State {
    AwaitingPacking,
    /// Labelled or dispatched: too late to cancel.
    Shipping,
    Delivered,
    Cancelled,
}

/// `recordState`.
fn state(history: &[Stored], began: Option<&Value>) -> State {
    if matches!(
        began.and_then(Value::as_str),
        Some("cancelled" | "refunded")
    ) {
        return State::Cancelled;
    }
    let mut state = State::AwaitingPacking;
    for event in history {
        match event.fact.kind.as_str() {
            CANCELLED => return State::Cancelled,
            DELIVERED => return State::Delivered,
            LABELLED | DISPATCHED => state = State::Shipping,
            _ => {}
        }
    }
    state
}

/// `readChannelRecordSnapshot`: the record its stream created, joined from its
/// parts, or `None` for a stream that proves none.
fn snapshot(history: &[Stored]) -> Result<Option<Value>, Stop> {
    let Some(created) = history.iter().find(|event| event.fact.kind == CREATED) else {
        return Ok(None);
    };
    let header = &created.fact.payload;
    let intact = history.iter().zip(1..).all(|(event, version)| {
        let fact = &event.fact;
        fact.version == version
            && fact.stream == created.fact.stream
            && event.tenant == created.tenant
            && header["sellerAccountId"].as_str() == Some(event.account.as_str())
            && !(fact.version > created.fact.version && [PART, CREATED].contains(&&*fact.kind))
    });
    if !intact {
        return Ok(None);
    }
    let Some(count) = header.get("partCount") else {
        return Ok((created.fact.version == 1).then(|| header.clone()));
    };
    let parts = created.fact.version - 1;
    if parts < 1 || count.as_f64() != Some(parts as f64) {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    for (index, part) in history.iter().take(parts as usize).enumerate() {
        let payload = &part.fact.payload;
        let named = part.fact.kind == PART
            && same(
                payload.get("channelFulfillmentRecordId"),
                header.get("channelFulfillmentRecordId"),
            )
            && payload["partIndex"].as_f64() == Some(index as f64);
        let decoded = payload["bytes"]
            .as_str()
            .and_then(|text| STANDARD.decode(text).ok());
        let (true, Some(decoded)) = (named, decoded) else {
            return Ok(None);
        };
        bytes.extend(decoded);
    }
    if header["snapshotSha256"].as_str() != Some(&hex(&Sha256::digest(&bytes))) {
        return Ok(None);
    }
    let snapshot: Value = serde_json::from_slice(&bytes).map_err(|_| Stop::Poison)?;
    let same = ["channelFulfillmentRecordId", "sellerAccountId", "createdAt"]
        .iter()
        .all(|name| same(snapshot.get(*name), header.get(*name)));
    Ok(same.then_some(snapshot))
}

/// The stored rows the package plan is made from.
#[derive(Debug, Default)]
pub struct Reads {
    /// Ordering's active postage policy.
    pub policy: Option<Value>,
    /// Catalog's resolved measure of each product it has.
    pub measures: Vec<(String, Option<Value>)>,
    /// Inventory's ship-from address of each location it has.
    pub origins: Vec<(String, Option<Value>)>,
}

/// Each distinct string the order's lines name, in their order.
pub fn distinct<'a>(
    data: &'a Map<String, Value>,
    name: &'static str,
) -> Result<Vec<&'a str>, Stop> {
    names(data, name, |_| false)
}

/// Each distinct product of the order's lines but those not linked to one.
pub fn products(data: &Map<String, Value>) -> Result<Vec<&str>, Stop> {
    names(data, "productId", unlinked)
}

/// Whether a line says it has no product, as one that says nothing does not.
fn unlinked(line: &Value) -> bool {
    line.get("productId").is_some_and(Value::is_null)
}

fn names<'a>(
    data: &'a Map<String, Value>,
    name: &'static str,
    skipped: fn(&Value) -> bool,
) -> Result<Vec<&'a str>, Stop> {
    let mut named: Vec<&str> = Vec::new();
    let lines = data["lines"].as_array().ok_or(Stop::Poison)?;
    for line in lines.iter().filter(|line| !skipped(line)) {
        let value = line[name].as_str().ok_or(Stop::Coercion(name))?;
        if !named.contains(&value) {
            named.push(value);
        }
    }
    Ok(named)
}

/// A line that is not linked to a product. A single card measures as any does;
/// anything else has no known size.
fn unlinked_line(line: &Value, quantity: f64) -> Result<Line, Stop> {
    let product = line["saleKey"]["orderLineIdentity"]
        .as_str()
        .ok_or(Stop::Coercion("orderLineIdentity"))?;
    // The incumbent's plan throws over a line with no listing.
    let listing = line.get("listing").filter(|listing| !listing.is_null());
    let single = listing.ok_or(Stop::Waiting)?.get("singleCard");
    let measure = single.is_some_and(truthy).then(|| {
        Measure::stored(&json!({
            "unitLengthInches": 3.5,
            "unitWidthInches": 2.5,
            "unitHeightInches": 0.012,
            "unitWeightOunces": 0.064,
            "physicalFlags": ["bendable"],
            "stackBehavior": "stackable-thickness",
            "measureVersion": "unlinked-single-card-v1",
        }))
    });
    Ok(Line {
        product: product.to_owned(),
        quantity,
        measure: measure.transpose()?,
    })
}

/// `createChannelRecord`.
pub fn record(data: &Map<String, Value>, reads: &Reads) -> Result<Value, Stop> {
    record_by(data, Policy::stored(given(&reads.policy))?, reads)
}

/// The same by this policy, not the one read: a seller's own packing may stand in for some of its rules.
pub fn record_by(data: &Map<String, Value>, policy: Policy, reads: &Reads) -> Result<Value, Stop> {
    let label = data.get("label").filter(|label| truthy(label));
    let tracked = label.is_some_and(|label| label == "tracked");
    let policy = policy.for_record(tracked)?;
    let lines = data["lines"].as_array().ok_or(Stop::Poison)?;
    let lines: Vec<Line> = lines
        .iter()
        .map(|line| {
            let quantity = line["quantity"]
                .as_f64()
                .ok_or(Stop::Coercion("quantity"))?;
            if unlinked(line) {
                return unlinked_line(line, quantity);
            }
            let product = line["productId"]
                .as_str()
                .ok_or(Stop::Coercion("productId"))?;
            let stored = reads.measures.iter().rfind(|(id, _)| id == product);
            let measure = stored.and_then(|(_, measure)| given(measure));
            Ok(Line {
                product: product.to_owned(),
                quantity,
                measure: measure.map(Measure::stored).transpose()?,
            })
        })
        .collect::<Result<_, Stop>>()?;
    let option = data.get("shippingOption").unwrap_or(&Value::Null);
    let subtotal = package_plan::money(text(data, "productAmount")?);
    let mut plan = package_plan::build(option, subtotal, &policy, &lines);
    let missing = lines.iter().any(|line| line.measure.is_none());
    let measured: Vec<Line> = lines
        .into_iter()
        .filter(|line| line.measure.is_some())
        .collect();
    // An incomplete plan has no packages, but a known physical flag can still
    // require a signature.
    if missing && !measured.is_empty() && policy.signs_for_flags()? {
        let known = package_plan::build(option, subtotal, &policy, &measured);
        let known = &known["postagePolicySnapshot"];
        if known["signatureRequired"] == true {
            for name in [
                "signatureRequired",
                "signatureReasons",
                "shippingEvidenceTier",
            ] {
                plan["postagePolicySnapshot"][name] = known[name].clone();
            }
        }
    }
    let origins: Vec<Value> = distinct(data, "storageLocationId")?
        .into_iter()
        .map(|location| {
            let stored = reads.origins.iter().find(|(id, _)| id == location);
            json!({
                "storageLocationId": location,
                "shipFrom": stored.map(|(_, address)| address),
            })
        })
        .collect();
    let mut exceptions = Vec::new();
    if origins.iter().any(|origin| !truthy(&origin["shipFrom"])) {
        exceptions.push("ship-from-unresolved");
    }
    if missing {
        exceptions.push("missing-product-measures");
    }
    // An undefined member is one `JSON.stringify` leaves out.
    let mut record = Map::new();
    let mut put = |name: &str, value: Option<Value>| {
        if let Some(value) = value {
            record.insert(name.to_owned(), value);
        }
    };
    let kept = |name: &str| data.get(name).cloned();
    put("sellerAccountId", kept("accountId"));
    for name in [
        "connectionId",
        "providerKey",
        "externalOrderReference",
        "orderedAt",
        "acceptedAt",
        "status",
        "shippingOption",
        "lines",
    ] {
        put(name, kept(name));
    }
    put("shipTo", data.get("shipTo").map(address).transpose()?);
    put("label", label.cloned());
    for name in ["productAmount", "shippingAmount", "currencyCode"] {
        put(name, kept(name));
    }
    put("channelFulfillmentRecordId", Some(record_id(data).into()));
    put("createdAt", kept("acceptedAt"));
    put("origins", Some(origins.into()));
    put("packagePlan", Some(plan));
    put("exceptions", Some(exceptions.into()));
    Ok(Value::Object(record))
}

/// `recordedAddress` of an address the channel gave, or its null.
fn address(given: &Value) -> Result<Value, Stop> {
    if given.is_null() {
        return Ok(Value::Null);
    }
    let given = given.as_object().ok_or(Stop::Coercion("shipTo"))?;
    let mut address = Map::new();
    for name in [
        "name",
        "line1",
        "line2",
        "city",
        "state",
        "postalCode",
        "country",
        "phone",
    ] {
        let optional = ["line2", "phone"].contains(&name);
        if let Some(value) = given.get(name).filter(|value| !optional || truthy(value)) {
            address.insert(name.to_owned(), value.clone());
        }
    }
    Ok(address.into())
}

/// A stored value, which JavaScript reads as null when it is a JSON null too.
fn given(stored: &Option<Value>) -> Option<&Value> {
    stored.as_ref().filter(|value| !value.is_null())
}

/// `Boolean(value)`.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `creationEvents`: one event, or the snapshot's text in parts and a header
/// that proves them when it is over the event store's limit.
pub fn creation(snapshot: Value) -> Vec<(&'static str, Value)> {
    let text = js::stringify(&snapshot);
    if text.len() <= PAYLOAD_LIMIT {
        return vec![(CREATED, snapshot)];
    }
    let id = &snapshot["channelFulfillmentRecordId"];
    let mut events: Vec<(&'static str, Value)> = text
        .as_bytes()
        .chunks(PART_BYTES)
        .enumerate()
        .map(|(index, bytes)| {
            let part = json!({
                "channelFulfillmentRecordId": id,
                "partIndex": index,
                "bytes": STANDARD.encode(bytes),
            });
            (PART, part)
        })
        .collect();
    let header = json!({
        "channelFulfillmentRecordId": id,
        "sellerAccountId": snapshot["sellerAccountId"],
        "createdAt": snapshot["createdAt"],
        "partCount": events.len(),
        "snapshotSha256": hex(&Sha256::digest(&text)),
    });
    events.push((CREATED, header));
    events
}
