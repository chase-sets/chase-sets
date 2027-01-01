//! One Live export as a seller's connector sent it: the closed shape the
//! incumbent admits, the SKUs it lists and its rows as they are stored.
use chase_sets_channels_observation_retry_runner::observation::{instant, sha256};
use chase_sets_inventory_channel_sku_read_port::{Listed, is_sku};
use chase_sets_inventory_live_export_checker::Listing;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

/// `tcgplayerLiveExportHeader`.
pub const HEADER: [&str; 16] = [
    "TCGplayer Id",
    "Product Line",
    "Set Name",
    "Product Name",
    "Title",
    "Number",
    "Rarity",
    "Condition",
    "TCG Market Price",
    "TCG Direct Low",
    "TCG Low Price With Shipping",
    "TCG Low Price",
    "Total Quantity",
    "Add to Quantity",
    "TCG Marketplace Price",
    "Photo URL",
];
/// What a SKU's evidence is made of, in the order `Listed` takes it.
const EVIDENCE: [&str; 5] = [
    "Product Line",
    "Set Name",
    "Product Name",
    "Number",
    "Condition",
];
/// The longest of it that is not left out, in UTF-16 units.
const FIELD: usize = 256;
const SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const UNITS: i64 = 1_000_000;

/// The most an export may hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub records: i64,
    pub bytes: i64,
}

#[derive(Debug, PartialEq)]
pub struct Snapshot<'v> {
    /// When the connector captured it, as it was written.
    pub captured_at: &'v str,
    /// The sha256 of its file.
    pub file: &'v str,
    pub rows: Vec<Row<'v>>,
}

#[derive(Debug, PartialEq)]
pub struct Row<'v> {
    pub key: &'v str,
    pub condition: Option<&'v str>,
    pub quantity: i64,
    pub delta: i64,
    pub price: &'v str,
    pub minor: Option<i64>,
    pub columns: &'v Map<String, Value>,
    pub number: i64,
}

impl<'v> Snapshot<'v> {
    /// `assertDerivedTcgplayerSnapshot`. None is a payload that is no export, or
    /// one larger than the policy admits.
    pub fn read(payload: &'v Value, limits: Limits) -> Option<Self> {
        let sent = closed(payload, &["parsed", "fileSha256", "capturedAt"])?;
        let file = sent.get("fileSha256")?.as_str()?;
        let hex = |digit: u8| digit.is_ascii_digit() || (b'a'..=b'f').contains(&digit);
        if file.len() != 64 || !file.bytes().all(hex) {
            return None;
        }
        // Only a day there is.
        let captured_at = sent.get("capturedAt")?.as_str()?;
        instant(captured_at).ok().flatten()?;
        let parsed = closed(
            sent.get("parsed")?,
            &[
                "kind",
                "surface",
                "header",
                "conditionColumn",
                "parsedRowCount",
                "completeness",
                "rows",
            ],
        )?;
        let says = |key: &str, value: &str| parsed.get(key).is_some_and(|said| said == value);
        let header = parsed.get("header")?.as_array()?;
        let stored = parsed.get("rows")?.as_array()?;
        let count = whole(parsed.get("parsedRowCount")?, 1, limits.records)?;
        if !says("kind", "parsed")
            || !says("surface", "live")
            || !says("completeness", "unverified")
            || !says("conditionColumn", "present")
            || !header.iter().eq(&HEADER)
            || i64::try_from(stored.len()).ok()? != count
        {
            return None;
        }
        let mut listed = HashSet::with_capacity(stored.len());
        let mut last = 1;
        let mut rows = Vec::with_capacity(stored.len());
        for stored in stored {
            let row = Row::read(stored, last)?;
            if !listed.insert((row.key, row.condition)) {
                return None;
            }
            last = row.number;
            rows.push(row);
        }
        // This bounds each of its texts too.
        let bytes = i64::try_from(js::stringify(payload).len()).ok()?;
        (bytes <= limits.bytes).then_some(Self {
            captured_at,
            file,
            rows,
        })
    }

    /// `listedSkus`: what the export says of each SKU, for Inventory to link. One
    /// it says two things of is left out, and so is one with a text too long. A SKU is
    /// in stock when any of its rows has a quantity.
    pub fn listed(&self) -> Vec<Listed> {
        let mut at = HashMap::new();
        let mut skus: Vec<(&str, Option<[&str; 5]>, bool)> = Vec::new();
        for row in &self.rows {
            let sku = row.key.strip_prefix("product:").filter(|sku| is_sku(sku));
            let field = |name: &str| {
                let text = row.columns.get(name)?.as_str()?;
                (js::length(text) <= FIELD).then_some(text)
            };
            let [line, set, name, number, condition] = EVIDENCE.map(field);
            let (Some(sku), Some(line), Some(set), Some(name), Some(number), Some(condition)) =
                (sku, line, set, name, number, condition)
            else {
                continue;
            };
            let evidence = [line, set, name, number, condition];
            let in_stock = row.quantity > 0;
            match at.get(sku) {
                None => {
                    at.insert(sku, skus.len());
                    skus.push((sku, Some(evidence), in_stock));
                }
                Some(&at) => {
                    let said = &mut skus[at];
                    said.1 = said.1.filter(|said| *said == evidence);
                    said.2 |= in_stock;
                }
            }
        }
        let listed = skus
            .into_iter()
            .filter_map(|(sku, evidence, in_stock)| Listed::new(sku, evidence?, in_stock));
        listed.collect()
    }

    /// `liveExportShadowRows`: the rows as Inventory's check reads them.
    pub fn listings(&self) -> Vec<Listing<'v>> {
        let listing = |row: &Row<'v>| Listing {
            number: row.number,
            columns: row.columns,
            delta: row.delta,
            price: row.price,
        };
        self.rows.iter().map(listing).collect()
    }

    /// What the statement that stores the rows reads, as text. Each row is
    /// written by itself, so a large export is never held twice as values.
    pub fn stored(&self) -> String {
        let mut text = String::from("[");
        for row in &self.rows {
            if text.len() > 1 {
                text.push(',');
            }
            let stored = json!({
                "external_key": row.key,
                "condition_text": row.condition,
                "total_quantity": row.quantity,
                "pending_quantity_delta": row.delta,
                "price_amount_text": row.price,
                "price_amount_minor": row.minor,
                "reference_columns": row.columns,
                "row_number": row.number,
            });
            text.push_str(&stored.to_string());
        }
        text.push(']');
        text
    }
}

impl<'v> Row<'v> {
    /// None is a row the incumbent refuses, or one that does not come after `last`.
    fn read(stored: &'v Value, last: i64) -> Option<Self> {
        let row = closed(
            stored,
            &[
                "externalKey",
                "conditionText",
                "totalQuantity",
                "pendingQuantityDelta",
                "priceAmountText",
                "priceAmountMinor",
                "referenceColumns",
                "rowNumber",
            ],
        )?;
        let key = text(row.get("externalKey")?)?;
        let product = key.strip_prefix("product:")?;
        if product.starts_with('0')
            || product.is_empty()
            || !product.bytes().all(|digit| digit.is_ascii_digit())
        {
            return None;
        }
        let condition = match row.get("conditionText")? {
            Value::Null => None,
            condition => Some(text(condition)?),
        };
        let minor = match row.get("priceAmountMinor")? {
            Value::Null => None,
            minor => Some(whole(minor, 0, SAFE_INTEGER)?),
        };
        let columns = closed(row.get("referenceColumns")?, &HEADER)?;
        if !columns.values().all(|column| text(column).is_some()) {
            return None;
        }
        Some(Self {
            key,
            condition,
            quantity: whole(row.get("totalQuantity")?, 0, UNITS)?,
            delta: whole(row.get("pendingQuantityDelta")?, -UNITS, UNITS)?,
            price: text(row.get("priceAmountText")?)?,
            minor,
            columns,
            number: whole(row.get("rowNumber")?, last + 1, SAFE_INTEGER)?,
        })
    }
}

/// `liveExportSnapshotId`: the same event always names the same snapshot.
pub fn id(event: &str) -> String {
    format!("cisn_{}", &sha256(event)[..40])
}

/// `assertClosedRecord`, which asks for no member that is missing.
fn closed<'v>(value: &'v Value, known: &[&str]) -> Option<&'v Map<String, Value>> {
    let record = value.as_object()?;
    let closed = record.keys().all(|key| known.contains(&key.as_str()));
    closed.then_some(record)
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.contains('\0'))
}

pub(crate) fn whole(value: &Value, least: i64, most: i64) -> Option<i64> {
    let number = value.as_f64()?;
    let whole = number.fract() == 0.0 && number.abs() <= SAFE_INTEGER as f64;
    whole
        .then_some(number as i64)
        .filter(|number| (least..=most).contains(number))
}
