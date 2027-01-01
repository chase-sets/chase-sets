//! One order as a seller's connector read it from TCGplayer: the closed shape
//! the incumbent admits (`assertFulfillmentObservation`), what its status and
//! shipping type mean here, and the digests that tell two reads apart.
use crate::Stop;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// `fulfillmentObservationKind`.
pub const KIND: &str = "channel-order-fulfillment-observation/v1";
const SIZE_LIMIT: usize = 262_144;
const SHIPPED: [&str; 3] = [
    "Shipped - In Transit",
    "Shipped - Delivered",
    "Completed - Paid",
];
/// `finishedOrderStatuses`: an order with one has nothing left to pack.
pub const FINISHED: [&str; 4] = ["Canceled", SHIPPED[0], SHIPPED[1], SHIPPED[2]];
const COMMON: [&str; 5] = [
    "version",
    "variant",
    "providerKey",
    "externalOrderReference",
    "providerOrderStatus",
];
const FULL: [&str; 7] = [
    "orderedAt",
    "providerShippingType",
    "shipTo",
    "lines",
    "productAmount",
    "shippingAmount",
    "currency",
];

/// `ChannelOrderFulfillmentStatus`, as it is stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Active,
    Cancelled,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Cancelled => "cancelled",
        }
    }
}

/// One line of a full read.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Line<'v> {
    pub product: &'v str,
    pub sku: &'v str,
    pub identity: &'v str,
    pub quantity: &'v Value,
    pub unit_price: &'v str,
}

/// What a full read says beyond the order's status.
#[derive(Debug, Clone, PartialEq)]
pub struct Full<'v> {
    pub ordered_at: &'v str,
    /// `new Date(orderedAt).toISOString()`.
    pub sold_at: String,
    /// `translateOrderShippingType`.
    pub shipping_option: &'static str,
    /// `needsChannelLabel`.
    pub channel_label: bool,
    pub lines: Vec<Line<'v>>,
    pub product_amount: &'v str,
    pub shipping_amount: &'v str,
}

/// An admitted read. `full` is None for a status-only read.
#[derive(Debug, Clone, PartialEq)]
pub struct Observation<'v> {
    pub value: &'v Value,
    pub reference: &'v str,
    pub status: Status,
    /// `orderFinished`.
    pub finished: bool,
    pub provider_status: &'v Value,
    pub full: Option<Full<'v>>,
}

/// The one read an inbound payload carries, if it is one this group
/// interprets: exactly one record, of the closed shape. None is what the
/// incumbent passes over.
pub fn read(payload: &Value) -> Result<Option<Observation<'_>>, Stop> {
    match payload.get("records").and_then(Value::as_array) {
        Some(records) if records.len() == 1 => observation(&records[0]),
        _ => Ok(None),
    }
}

/// `assertFulfillmentObservation`: None is any refusal. Only an instant this
/// port does not evaluate stops the group.
pub fn observation(value: &Value) -> Result<Option<Observation<'_>>, Stop> {
    let Some(checked) = shape(value) else {
        return Ok(None);
    };
    let (mut observation, ordered_at) = checked;
    if let (Some(full), Some(ordered_at)) = (observation.full.as_mut(), ordered_at) {
        let Some(at) = instant(ordered_at)? else {
            return Ok(None);
        };
        full.sold_at = time::iso(at).ok_or(Stop::Shape)?;
        if js::stringify(value).len() > SIZE_LIMIT {
            return Ok(None);
        }
    }
    Ok(Some(observation))
}

fn shape(value: &Value) -> Option<(Observation<'_>, Option<&str>)> {
    let full_keys: Vec<&str> = COMMON.iter().chain(&FULL).copied().collect();
    let status_keys: Vec<&str> = COMMON.iter().copied().chain(["revision"]).collect();
    let data = value.as_object()?;
    if data.get("version")?.as_f64()? != 1.0 || data.get("providerKey")?.as_str()? != "tcgplayer" {
        return None;
    }
    let reference = text(data, "externalOrderReference", 128)?;
    let provider_status = data.get("providerOrderStatus")?;
    let (surface, named) = captured(provider_status)?;
    let status = status(surface, named)?;
    let observation = |full| Observation {
        value,
        reference,
        status,
        finished: FINISHED.contains(&named),
        provider_status,
        full,
    };
    match data.get("variant")?.as_str()? {
        "status-only" => {
            closed(data, &status_keys)?;
            text(data, "revision", 512)?;
            Some((observation(None), None))
        }
        "full" => {
            closed(data, &full_keys)?;
            let (full, ordered_at) = full(data)?;
            Some((observation(Some(full)), Some(ordered_at)))
        }
        _ => None,
    }
}

fn full(data: &Map<String, Value>) -> Option<(Full<'_>, &str)> {
    let ordered_at = data.get("orderedAt")?.as_str()?;
    let (surface, service) = captured(data.get("providerShippingType")?)?;
    let shipping_option = shipping_option(surface, service)?;
    let currency = data.get("currency")?.as_object()?;
    closed(currency, &["code", "provenance"])?;
    if currency.get("code")?.as_str()? != "USD"
        || currency.get("provenance")?.as_str()? != "tcgplayer-constant"
    {
        return None;
    }
    let product_amount = amount(data, "productAmount")?;
    let shipping_amount = amount(data, "shippingAmount")?;
    let country = match data.get("shipTo")? {
        Value::Null => None,
        address => Some(ship_to(address)?),
    };
    let stored = data.get("lines")?.as_array()?;
    if stored.is_empty() || stored.len() > 500 {
        return None;
    }
    let mut lines: Vec<Line<'_>> = Vec::with_capacity(stored.len());
    let mut identities = std::collections::HashSet::new();
    for line in stored {
        let line = self::line(line)?;
        if !identities.insert(line.identity) {
            return None;
        }
        lines.push(line);
    }
    let full = Full {
        ordered_at,
        sold_at: String::new(),
        shipping_option,
        channel_label: country != Some("US") || (surface == "detail" && !known_service(service)),
        lines,
        product_amount,
        shipping_amount,
    };
    Some((full, ordered_at))
}

fn line(value: &Value) -> Option<Line<'_>> {
    let line = value.as_object()?;
    closed(
        line,
        &[
            "productId",
            "skuId",
            "providerOrderLineIdentity",
            "quantity",
            "unitPriceAmount",
        ],
    )?;
    let quantity = line.get("quantity")?;
    let count = quantity.as_f64()?;
    if count.fract() != 0.0 || !(1.0..=1_000_000.0).contains(&count) {
        return None;
    }
    Some(Line {
        product: number_id(line, "productId")?,
        sku: number_id(line, "skuId")?,
        identity: text(line, "providerOrderLineIdentity", 1024)?,
        quantity,
        unit_price: amount(line, "unitPriceAmount")?,
    })
}

/// `assertShipTo`, to the address's country.
pub fn ship_to(value: &Value) -> Option<&str> {
    let address = value.as_object()?;
    let required = ["name", "line1", "city", "state", "postalCode", "country"];
    let optional = ["line2", "phone"];
    let keys: Vec<&str> = required.iter().chain(&optional).copied().collect();
    closed(address, &keys)?;
    for key in required {
        text(address, key, 256)?;
    }
    for key in optional {
        if address.contains_key(key) {
            text(address, key, 256)?;
        }
    }
    let country = address.get("country")?.as_str()?;
    (country.len() == 2 && country.bytes().all(|b| b.is_ascii_uppercase())).then_some(country)
}

/// `assertClosedRecord`'s keys. A key that is missing is refused by the check
/// that reads it.
fn closed(record: &Map<String, Value>, allowed: &[&str]) -> Option<()> {
    record
        .keys()
        .all(|key| allowed.contains(&key.as_str()))
        .then_some(())
}

fn captured(value: &Value) -> Option<(&str, &str)> {
    let captured = value.as_object()?;
    closed(captured, &["surface", "value"])?;
    let surface = captured.get("surface")?.as_str()?;
    if !matches!(surface, "list" | "detail") {
        return None;
    }
    Some((surface, text(captured, "value", 128)?))
}

fn text<'v>(record: &'v Map<String, Value>, key: &str, max: usize) -> Option<&'v str> {
    let text = record.get(key)?.as_str()?;
    (!js::trim(text).is_empty()
        && js::length(text) <= max
        && !text.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}'))
    .then_some(text)
}

/// `/^(0|[1-9]\d{0,9})\.\d{2}$/`.
fn amount<'v>(record: &'v Map<String, Value>, key: &str) -> Option<&'v str> {
    let text = record.get(key)?.as_str()?;
    let (whole, cents) = text.split_once('.')?;
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    (cents.len() == 2
        && digits(cents)
        && (1..=10).contains(&whole.len())
        && digits(whole)
        && (whole == "0" || !whole.starts_with('0')))
    .then_some(text)
}

/// `/^[1-9]\d{0,19}$/`.
fn number_id<'v>(record: &'v Map<String, Value>, key: &str) -> Option<&'v str> {
    let text = record.get(key)?.as_str()?;
    ((1..=20).contains(&text.len())
        && text.bytes().all(|b| b.is_ascii_digit())
        && !text.starts_with('0'))
    .then_some(text)
}

/// `translateOrderStatus` of a stored `providerOrderStatus`.
pub fn translated(value: &Value) -> Option<Status> {
    let named = |key| value.get(key).and_then(Value::as_str);
    status(named("surface").unwrap_or_default(), named("value")?)
}

/// `translateOrderStatus`; None is an unsupported one.
fn status(surface: &str, value: &str) -> Option<Status> {
    if value == "Canceled" {
        return Some(Status::Cancelled);
    }
    (value == "Ready to Ship"
        || SHIPPED.contains(&value)
        || (surface == "detail" && matches!(value, "Processing" | "Unrecognized")))
    .then_some(Status::Active)
}

/// `translateOrderShippingType`; None is an unsupported one.
fn shipping_option(surface: &str, value: &str) -> Option<&'static str> {
    match (surface, value) {
        ("list", "Standard") => Some("standard"),
        ("list", "Expedited") => Some("expedited"),
        ("detail", value) if value.starts_with("Expedited") => Some("expedited"),
        ("detail", _) => Some("standard"),
        _ => None,
    }
}

/// `/^(?:Standard|Expedited)\b/`.
fn known_service(value: &str) -> bool {
    ["Standard", "Expedited"].iter().any(|service| {
        value.strip_prefix(service).is_some_and(|rest| {
            !rest
                .bytes()
                .next()
                .is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_')
        })
    })
}

/// `assertRfc3339Instant` and the calendar check after it, to milliseconds.
/// None is an instant the incumbent refuses.
pub fn instant(text: &str) -> Result<Option<i64>, Stop> {
    let Some((civil, fraction, zone)) = rfc3339(text) else {
        return Ok(None);
    };
    let [year, month, day, hour, minute, second] = civil;
    let zoned = match zone.as_bytes() {
        [b'Z'] => true,
        _ => zone[1..3] <= *"23" && zone[4..] <= *"59",
    };
    if !(1..=12).contains(&month)
        || !(1..=time::days_in_month(year, month)).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
        || !zoned
    {
        return Ok(None);
    }
    // V8 keeps a fraction's first three digits, however many follow.
    let kept = &fraction[..fraction.len().min(4)];
    match time::parse(&format!("{}{kept}{zone}", &text[..19])) {
        Parsed::Ms(at) => Ok(Some(at)),
        Parsed::NaN => Ok(None),
        Parsed::Unknown => Err(Stop::Shape),
    }
}

/// `RFC_3339_WITH_ZONE`: its numbers, its fraction with the point, its zone.
pub fn rfc3339(text: &str) -> Option<([i64; 6], &str, &str)> {
    let head = text.get(..19)?.as_bytes();
    let mut civil = [0; 6];
    for (slot, (from, len)) in
        civil
            .iter_mut()
            .zip([(0, 4), (5, 2), (8, 2), (11, 2), (14, 2), (17, 2)])
    {
        for digit in &head[from..from + len] {
            if !digit.is_ascii_digit() {
                return None;
            }
            *slot = *slot * 10 + i64::from(digit - b'0');
        }
    }
    if [head[4], head[7], head[10], head[13], head[16]] != *b"--T::" {
        return None;
    }
    let rest = &text[19..];
    let end = match rest.strip_prefix('.') {
        None => 0,
        Some(digits) => match digits.bytes().take_while(u8::is_ascii_digit).count() {
            0 => return None,
            count => count + 1,
        },
    };
    let (fraction, zone) = rest.split_at(end);
    let offset = |z: &[u8]| {
        z.len() == 6
            && matches!(z[0], b'+' | b'-')
            && z[3] == b':'
            && [1, 2, 4, 5].iter().all(|&i| z[i].is_ascii_digit())
    };
    (zone == "Z" || offset(zone.as_bytes())).then_some((civil, fraction, zone))
}

/// `canonicalJson`: keys by Unicode scalar, numbers as JavaScript writes them.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let items: Vec<String> = items.iter().map(canonical).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(record) => {
            // UTF-8 bytes order as their scalars do.
            let mut keys: Vec<&String> = record.keys().collect();
            keys.sort_unstable();
            let members: Vec<String> = keys
                .into_iter()
                .map(|key| format!("{}:{}", quoted(key), canonical(&record[key])))
                .collect();
            format!("{{{}}}", members.join(","))
        }
        scalar => js::stringify(scalar),
    }
}

/// `JSON.stringify` of a string.
pub fn quoted(text: &str) -> String {
    js::stringify(&Value::String(text.to_owned()))
}

pub fn sha256(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `hashChannelDesiredState`, and `fulfillmentObservationDigest` of a read.
pub fn hash(value: &Value) -> String {
    sha256(&canonical(value))
}

/// `composeChannelOrderFulfillmentReference`.
pub fn composed_reference(order: &str, digest: &str) -> String {
    let framed = format!(
        "[\"channel-order-fulfillment/v1\",{},{}]",
        quoted(order),
        quoted(digest)
    );
    format!("tcf.v1:{}", sha256(&framed))
}

/// `fullContentDigest`: what an accepted order must keep saying.
pub fn content_digest(value: &Value) -> String {
    let mut value = value.clone();
    if let Some(record) = value.as_object_mut() {
        record.insert("providerOrderStatus".into(), Value::Null);
        record.insert("shipTo".into(), Value::Null);
    }
    hash(&value)
}

/// The fingerprint of the facts a committed sale was recorded from.
pub fn sale_fingerprint(line: &Line<'_>, sold_at: &str) -> String {
    hash(&json!({
        "productId": line.product,
        "skuId": line.sku,
        "quantity": line.quantity,
        "unitPriceAmount": line.unit_price,
        "soldAt": sold_at,
        "currencyCode": "USD",
    }))
}

/// `tcgplayerSaleKey` of a line whose identity is its own.
pub fn sale_key(account: &str, connection: &str, line: &Line<'_>) -> Value {
    json!({
        "version": "v1",
        "providerKey": "tcgplayer",
        "sellerEnvironmentLineage":
            js::stringify(&json!(["tcgplayer-connector/v1", account, connection])),
        "orderLineIdentity": line.identity,
    })
}

/// `tcgplayerSaleKey`'s `orderLineIdentity`.
pub fn line_identity(order: &str, line: &Line<'_>) -> String {
    format!(
        "[\"tcgplayer-order-line/v1\",{},{},{}]",
        quoted(order),
        quoted(line.product),
        quoted(line.sku)
    )
}
