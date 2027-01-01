//! `inventoryDraftListingMessageSchema`: what Inventory tells Marketplace of a row
//! an import committed, as the contract parses it, and the ship-from address as a
//! listing keeps it. Inventory's imports write the message and Marketplace's
//! consumer reads it, both through this crate.
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde::Deserialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

#[cfg(test)]
mod tests;

pub const VERSION: &str = "inventory-draft-listing/v1";
const ROW: &str = "imr_";
/// The longest text, in the code points zod counts.
const TEXT: usize = 256;
/// The longest id, after its prefix.
const ID: usize = 180;
/// `2_147_483_647`, PostgreSQL's largest integer.
const QUANTITY: f64 = 2_147_483_647.0;

/// How one member is read: `None` refuses the message.
type Read = fn(&Value) -> Option<Value>;
type Member = (&'static str, Read);

/// Whose import the message is.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Authority {
    pub tenant_id: String,
    pub account_id: String,
    pub performed_by_user_id: String,
}

/// The committed row, with each member as the contract leaves it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub import_batch_id: String,
    pub import_row_id: String,
    pub inventory_item_id: String,
    pub catalog_item_id: String,
    pub product_id: String,
    pub selected_options: Vec<Selected>,
    pub storage_location_id: String,
    pub storage_location_name: String,
    pub ship_from_code: String,
    pub ship_from_address: Value,
    pub total_quantity: i64,
    pub acquisition_cost_amount: Option<String>,
    pub price_amount: String,
    pub price_currency_code: String,
    pub quantity_cap: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selected {
    pub dimension_id: String,
    pub option_id: String,
}

#[derive(Clone, Debug)]
pub struct Message {
    pub authority: Authority,
    pub snapshot: Snapshot,
    /// The listing the row's draft always has.
    pub listing: String,
    /// `canonicalInventoryDraftListingIntent`'s hash.
    pub intent: String,
    parsed: Value,
}

impl Message {
    /// The stored message, delivered for `authority`. `None` for one the
    /// contract refuses, or whose authority is another.
    pub fn read(input: &Value, authority: &Authority) -> Option<Self> {
        let parsed = strict(
            input,
            &[
                ("schemaVersion", |v| (v == VERSION).then(|| v.clone())),
                ("messageId", identity),
                ("authority", owner),
                ("snapshot", snapshot),
            ],
            &[],
        )?;
        let owner = Authority::deserialize(&parsed["authority"]).ok()?;
        let snapshot = Snapshot::deserialize(&parsed["snapshot"]).ok()?;
        let bound = parsed["messageId"] == *snapshot.import_row_id
            && snapshot.quantity_cap <= snapshot.total_quantity
            && owner == *authority;
        let listing = format!("lst_{}", snapshot.import_row_id.strip_prefix(ROW)?);
        bound.then(|| Self {
            intent: hash(&js::identity(&parsed)),
            authority: owner,
            snapshot,
            listing,
            parsed,
        })
    }

    /// The message's id, which is its row's.
    pub fn id(&self) -> &str {
        &self.snapshot.import_row_id
    }

    /// The options as the contract leaves them, in their dimensions' order.
    pub fn options(&self) -> &Value {
        &self.parsed["snapshot"]["selectedOptions"]
    }

    /// The whole message as the contract leaves it, which is what is stored.
    pub fn json(&self) -> &Value {
        &self.parsed
    }
}

/// Whether a snapshot says where its item is and where it would be sent from, as the contract asks.
pub fn has_place(snapshot: &Value) -> bool {
    let members: [Member; 4] = [
        ("storageLocationId", identity),
        ("storageLocationName", text),
        ("shipFromCode", text),
        ("shipFromAddress", address),
    ];
    let told = |(name, member): &Member| snapshot.get(*name).and_then(member).is_some();
    members.iter().all(told)
}

/// The hexadecimal SHA-256 of a text.
pub fn hash(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `z.strictObject`: a member that may be absent stays absent, and one the
/// contract does not name refuses the message.
fn strict(value: &Value, required: &[Member], optional: &[Member]) -> Option<Value> {
    let given = value.as_object()?;
    let mut read = Map::new();
    for (name, member) in required {
        read.insert((*name).to_owned(), member(given.get(*name)?)?);
    }
    for (name, member) in optional {
        if let Some(value) = given.get(*name) {
            read.insert((*name).to_owned(), member(value)?);
        }
    }
    (read.len() == given.len()).then_some(Value::Object(read))
}

fn nullable(value: &Value, read: Read) -> Option<Value> {
    if value.is_null() {
        return Some(Value::Null);
    }
    read(value)
}

/// A text that says something, trimmed.
pub fn text(value: &Value) -> Option<Value> {
    let text = js::trim(value.as_str()?);
    (1..=TEXT)
        .contains(&js::zod_length(text))
        .then(|| text.into())
}

fn optional_text(value: &Value) -> Option<Value> {
    nullable(value, text)
}

/// What follows an id's prefix.
fn suffix(text: &str) -> bool {
    let allowed = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-');
    (1..=ID).contains(&text.len()) && text.bytes().all(allowed)
}

fn identity(value: &Value) -> Option<Value> {
    let id = value.as_str()?;
    let (kind, rest) = id.split_once('_')?;
    let allowed = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    let named = kind.starts_with(|first: char| first.is_ascii_lowercase());
    (named && kind.bytes().all(allowed) && suffix(rest)).then(|| id.into())
}

fn row(value: &Value) -> Option<Value> {
    let id = value.as_str()?;
    suffix(id.strip_prefix(ROW)?).then(|| id.into())
}

/// `z.iso.datetime({ offset: true })` through `toISOString`, for the times
/// `time::parse` reads.
pub fn instant(value: &Value) -> Option<Value> {
    let text = value.as_str()?;
    if text.as_bytes().get(10) != Some(&b'T') || text.ends_with('z') {
        return None;
    }
    match time::parse(text) {
        Parsed::Ms(ms) => time::iso(ms).map(Value::from),
        Parsed::NaN | Parsed::Unknown => None,
    }
}

fn quantity(value: &Value) -> Option<Value> {
    let number = value.as_f64()?;
    let whole = number.fract() == 0.0 && (1.0..=QUANTITY).contains(&number);
    whole.then(|| (number as i64).into())
}

/// An amount as stored: no leading zeros and two decimals.
fn money(value: &Value) -> Option<Value> {
    let text = value.as_str()?;
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) if matches!(fraction.len(), 1 | 2) => (whole, fraction),
        Some(_) => return None,
        None => (text, ""),
    };
    let digits = |part: &str| part.bytes().all(|byte| byte.is_ascii_digit());
    if !(1..=10).contains(&whole.len()) || !digits(whole) || !digits(fraction) {
        return None;
    }
    let whole: u64 = whole.parse().ok()?;
    Some(format!("{whole}.{fraction:0<2}").into())
}

fn optional_money(value: &Value) -> Option<Value> {
    nullable(value, money)
}

fn price(value: &Value) -> Option<Value> {
    money(value).filter(|amount| amount != "0.00")
}

fn currency(value: &Value) -> Option<Value> {
    let code = js::trim(value.as_str()?).to_uppercase();
    capitals(&code, 3).then(|| code.into())
}

fn country(value: &Value) -> Option<Value> {
    let code = value.as_str()?;
    capitals(code, 2).then(|| code.into())
}

fn capitals(text: &str, count: usize) -> bool {
    text.len() == count && text.bytes().all(|byte| byte.is_ascii_uppercase())
}

fn options(value: &Value) -> Option<Value> {
    let given = value.as_array().filter(|given| given.len() <= 64)?;
    let selected = |option| strict(option, &[("dimensionId", text), ("optionId", text)], &[]);
    let options = given.iter().map(selected).collect::<Option<Vec<_>>>()?;
    in_order(options)
}

/// Selected options in their dimensions' order. `None` for one chosen twice.
pub fn in_order(mut options: Vec<Value>) -> Option<Value> {
    let dimension = |option: &Value| {
        let id = option["dimensionId"].as_str().unwrap_or_default();
        id.encode_utf16().collect::<Vec<_>>()
    };
    options.sort_by_cached_key(dimension);
    let twice = |pair: &[Value]| pair[0]["dimensionId"] == pair[1]["dimensionId"];
    (!options.windows(2).any(twice)).then_some(Value::Array(options))
}

fn owner(value: &Value) -> Option<Value> {
    let members: [Member; 3] = [
        ("tenantId", identity),
        ("accountId", identity),
        ("performedByUserId", identity),
    ];
    strict(value, &members, &[])
}

fn snapshot(value: &Value) -> Option<Value> {
    let members: [Member; 16] = [
        ("importBatchId", identity),
        ("importRowId", row),
        ("committedAt", instant),
        ("inventoryItemId", identity),
        ("catalogItemId", identity),
        ("productId", text),
        ("selectedOptions", options),
        ("storageLocationId", identity),
        ("storageLocationName", text),
        ("shipFromCode", text),
        ("shipFromAddress", address),
        ("totalQuantity", quantity),
        ("acquisitionCostAmount", optional_money),
        ("priceAmount", price),
        ("priceCurrencyCode", currency),
        ("quantityCap", quantity),
    ];
    strict(value, &members, &[])
}

const ADDRESS: [Member; 6] = [
    ("name", text),
    ("line1", text),
    ("city", text),
    ("state", text),
    ("postalCode", text),
    ("country", country),
];
const ADDRESS_EXTRAS: [Member; 4] = [
    ("company", optional_text),
    ("line2", optional_text),
    ("phone", optional_text),
    ("email", optional_text),
];

fn address(value: &Value) -> Option<Value> {
    let [company, line2, phone, email] = ADDRESS_EXTRAS;
    let verification: Member = ("verification", |v| nullable(v, verification));
    strict(
        value,
        &ADDRESS,
        &[company, line2, phone, email, verification],
    )
}

fn suggested(value: &Value) -> Option<Value> {
    strict(value, &ADDRESS, &ADDRESS_EXTRAS)
}

fn one_of(value: &Value, known: &[&str]) -> Option<Value> {
    let text = value.as_str()?;
    known.contains(&text).then(|| text.into())
}

fn status(value: &Value) -> Option<Value> {
    one_of(
        value,
        &["verified", "corrected", "unverified", "undeliverable"],
    )
}

fn decision(value: &Value) -> Option<Value> {
    let known = [
        "accepted-suggested",
        "kept-original",
        "provider-unavailable",
    ];
    one_of(value, &known)
}

fn verification(value: &Value) -> Option<Value> {
    strict(
        value,
        &[("status", status), ("source", text), ("checkedAt", instant)],
        &[
            ("buyerDecision", |v| nullable(v, decision)),
            ("suggestedAddress", |v| nullable(v, suggested)),
            ("messages", messages),
        ],
    )
}

fn messages(value: &Value) -> Option<Value> {
    let given = value.as_array().filter(|given| given.len() <= 32)?;
    given.iter().map(text).collect()
}

/// `normalizeAddressSnapshot` of an address the contract parsed: every member
/// is there, and what the verification does not say is left out.
pub fn normalized(address: &Value) -> Value {
    let mut fields = plain(address);
    let mut verification = address["verification"].clone();
    if let Some(said) = verification.as_object_mut() {
        said.retain(|_, member| {
            !member.is_null() && member.as_array().is_none_or(|m| !m.is_empty())
        });
        if let Some(suggested) = said.get_mut("suggestedAddress") {
            *suggested = Value::Object(plain(suggested));
        }
    }
    fields.insert("verification".into(), verification);
    Value::Object(fields)
}

/// An address without its verification.
fn plain(address: &Value) -> Map<String, Value> {
    let members = ADDRESS.iter().chain(&ADDRESS_EXTRAS);
    members
        .map(|(name, _)| ((*name).to_owned(), address[*name].clone()))
        .collect()
}
