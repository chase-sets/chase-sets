//! One Live export as a seller's connector sent it: the closed shape the
//! incumbent admits, the SKUs it lists and its rows as they are stored.
use chase_sets_channels_observation_retry_runner::observation::{instant, sha256};
use chase_sets_inventory_channel_sku_read_port::{Listed, is_sku};
use chase_sets_inventory_live_export_checker::Listing;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json, value::RawValue};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    ops::Range,
};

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
/// The member with the seller's listings with photos.
const CUSTOMS: &str = "customListings";
/// How many rows one statement stores.
const PAGE: usize = 1_000;

/// The most an export may hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub records: i64,
    pub bytes: i64,
}

/// An export over the text it was kept as. Its rows stay text, and each is read when
/// it is needed: as values, those of a large export take many times its size.
pub struct Snapshot<'v> {
    /// When the connector captured it, as it was written.
    pub captured_at: String,
    /// The sha256 of its file.
    pub file: String,
    rows: Vec<&'v RawValue>,
    /// The seller's listings with photos. None is a connector that does not report them,
    /// which is not one that reports that there are none.
    customs: Option<Vec<&'v RawValue>>,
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
    pub fn read(payload: &'v str, limits: Limits) -> Option<Self> {
        let sent = members(payload, &["parsed", "fileSha256", "capturedAt"])?;
        let text = |name: &str| serde_json::from_str::<String>(sent.get(name)?.get()).ok();
        let file = text("fileSha256")?;
        let hex = |digit: u8| digit.is_ascii_digit() || (b'a'..=b'f').contains(&digit);
        if file.len() != 64 || !file.bytes().all(hex) {
            return None;
        }
        // Only a day there is.
        let captured_at = text("capturedAt")?;
        instant(&captured_at).ok().flatten()?;
        let mut parsed = members(
            sent.get("parsed")?.get(),
            &[
                "kind",
                "surface",
                "header",
                "conditionColumn",
                "parsedRowCount",
                "completeness",
                "rows",
                CUSTOMS,
            ],
        )?;
        let rows: Vec<&RawValue> = serde_json::from_str(parsed.remove("rows")?.get()).ok()?;
        let customs: Option<Vec<&RawValue>> = match parsed.remove(CUSTOMS) {
            Some(customs) => Some(serde_json::from_str(customs.get()).ok()?),
            None => None,
        };
        let parsed = parsed.into_iter();
        let parsed =
            parsed.map(|(name, said)| Some((name, serde_json::from_str(said.get()).ok()?)));
        let mut parsed: Map<String, Value> = parsed.collect::<Option<_>>()?;
        let says = |key: &str, value: &str| parsed.get(key).is_some_and(|said| said == value);
        let header = parsed.get("header")?.as_array()?;
        let count = whole(parsed.get("parsedRowCount")?, 1, limits.records)?;
        if !says("kind", "parsed")
            || !says("surface", "live")
            || !says("completeness", "unverified")
            || !says("conditionColumn", "present")
            || !header.iter().eq(&HEADER)
            || i64::try_from(rows.len()).ok()? != count
        {
            return None;
        }
        let records = rows.len() + customs.as_ref().map_or(0, Vec::len);
        if i64::try_from(records).ok()? > limits.records {
            return None;
        }
        // What it takes as the incumbent writes it: all but its rows and its listings with
        // photos, those, and the commas between them. This bounds each of its texts too.
        parsed.insert("rows".into(), json!([]));
        if customs.is_some() {
            parsed.insert(CUSTOMS.into(), json!([]));
        }
        let without = json!({ "parsed": parsed, "fileSha256": file, "capturedAt": captured_at });
        let mut bytes = js::stringify(&without).len() + rows.len() - 1;
        let mut listed = HashSet::with_capacity(rows.len());
        let mut numbers = HashSet::new();
        let mut last = 1;
        for stored in &rows {
            let stored: Value = serde_json::from_str(stored.get()).ok()?;
            bytes += js::stringify(&stored).len();
            let row = Row::read(&stored, last)?;
            if !listed.insert((row.key.to_owned(), row.condition.map(str::to_owned))) {
                return None;
            }
            last = row.number;
            if customs.is_some() {
                numbers.insert(last);
            }
        }
        if let Some(customs) = &customs {
            bytes += customs.len().saturating_sub(1);
            let mut named = HashSet::with_capacity(customs.len());
            let mut last = 1;
            for stored in customs {
                let stored: Value = serde_json::from_str(stored.get()).ok()?;
                bytes += js::stringify(&stored).len();
                let (id, number) = custom(&stored, last)?;
                if !named.insert(id.to_owned()) || numbers.contains(&number) {
                    return None;
                }
                last = number;
            }
        }
        (i64::try_from(bytes).ok()? <= limits.bytes).then_some(Self {
            captured_at,
            file,
            rows,
            customs,
        })
    }

    /// How many rows are stock. A listing with photos is none of them.
    pub fn count(&self) -> usize {
        self.rows.len()
    }

    /// The seller's listings with photos as a JSON list, as they are stored.
    pub fn customs(&self) -> Result<Option<String>, serde_json::Error> {
        let Some(customs) = &self.customs else {
            return Ok(None);
        };
        let mut text = String::from("[");
        for stored in customs {
            if text.len() > 1 {
                text.push(',');
            }
            let stored: Value = serde_json::from_str(stored.get())?;
            text.push_str(&js::stringify(&stored));
        }
        text.push(']');
        Ok(Some(text))
    }

    /// What `of` makes of the row at a place.
    fn row<T>(&self, at: usize, of: impl FnOnce(&Row<'_>) -> T) -> Option<T> {
        let stored: Value = serde_json::from_str(self.rows.get(at)?.get()).ok()?;
        Row::read(&stored, 0).as_ref().map(of)
    }

    /// `listedSkus`: what the export says of each SKU, for Inventory to link. One
    /// it says two things of is left out, and so is one with a text too long. A SKU is
    /// in stock when any of its rows has a quantity.
    pub fn listed(&self) -> Vec<Listed> {
        let mut at = HashMap::new();
        let mut skus: Vec<(String, Option<[String; 5]>, bool)> = Vec::new();
        let rows = (0..self.count()).filter_map(|at| self.row(at, |row| row.evidence())?);
        for (sku, evidence, in_stock) in rows {
            match at.get(&sku) {
                None => {
                    at.insert(sku.clone(), skus.len());
                    skus.push((sku, Some(evidence), in_stock));
                }
                Some(&at) => {
                    let (_, said, is_in_stock) = &mut skus[at];
                    said.take_if(|said| *said != evidence);
                    *is_in_stock |= in_stock;
                }
            }
        }
        drop(at);
        let listed = skus.into_iter().filter_map(|(sku, evidence, in_stock)| {
            let evidence = evidence?;
            Listed::new(&sku, evidence.each_ref().map(String::as_str), in_stock)
        });
        listed.collect()
    }

    /// `liveExportShadowRows`: the row at a place as Inventory's check reads it.
    pub fn listing(&self, at: usize) -> Option<Listing> {
        self.row(at, |row| Listing {
            number: row.number,
            columns: row.columns.clone(),
            delta: row.delta,
            price: row.price.to_owned(),
        })
    }

    /// What the statement that stores rows reads, as text, for a page of them at a
    /// time. None is a page with a row that cannot be read.
    pub fn stored(&self) -> impl Iterator<Item = Option<String>> {
        let pages = (0..self.count()).step_by(PAGE);
        pages.map(|from| self.page(from..self.count().min(from + PAGE)))
    }

    fn page(&self, rows: Range<usize>) -> Option<String> {
        let mut text = String::from("[");
        for at in rows {
            if text.len() > 1 {
                text.push(',');
            }
            text.push_str(&self.row(at, |row| row.stored())?);
        }
        text.push(']');
        Some(text)
    }
}

impl<'v> Row<'v> {
    /// The SKU, what the export says it is and whether it is in stock here. None is a
    /// row that names no SKU, or that has a text too long.
    fn evidence(&self) -> Option<(String, [String; 5], bool)> {
        let sku = self
            .key
            .strip_prefix("product:")
            .filter(|sku| is_sku(sku))?;
        let field = |name: &str| {
            let text = self.columns.get(name)?.as_str()?;
            (js::length(text) <= FIELD).then(|| text.to_owned())
        };
        let [line, set, name, number, condition] = EVIDENCE.map(field);
        let evidence = [line?, set?, name?, number?, condition?];
        Some((sku.to_owned(), evidence, self.quantity > 0))
    }

    /// The row as the statement that stores it reads it.
    fn stored(&self) -> String {
        let stored = json!({
            "external_key": self.key,
            "condition_text": self.condition,
            "total_quantity": self.quantity,
            "pending_quantity_delta": self.delta,
            "price_amount_text": self.price,
            "price_amount_minor": self.minor,
            "reference_columns": self.columns,
            "row_number": self.number,
        });
        stored.to_string()
    }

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

/// `assertCustomListings` of one: its number at TCGplayer and that of its row. None is one the
/// incumbent refuses, or one that does not come after `last`.
fn custom(stored: &Value, last: i64) -> Option<(&str, i64)> {
    let listing = closed(
        stored,
        &[
            "externalId",
            "productLine",
            "setName",
            "productName",
            "title",
            "number",
            "conditionText",
            "quantity",
            "priceAmountText",
            "priceAmountMinor",
            "photoUrl",
            "rowNumber",
        ],
    )?;
    let id = text(listing.get("externalId")?)?;
    let digits = id.strip_prefix("C-")?;
    if !(1..=32).contains(&digits.len()) || !digits.bytes().all(|digit| digit.is_ascii_digit()) {
        return None;
    }
    for name in [
        "productLine",
        "setName",
        "productName",
        "title",
        "number",
        "priceAmountText",
    ] {
        text(listing.get(name)?)?;
    }
    let is_none_or = |name: &str, is: &dyn Fn(&Value) -> bool| {
        let value = listing.get(name);
        value.is_some_and(|value| value.is_null() || is(value))
    };
    let is_whole = |most| move |value: &Value| whole(value, 0, most).is_some();
    let is_taken = is_none_or("conditionText", &|value| text(value).is_some())
        && is_none_or("quantity", &is_whole(UNITS))
        && is_none_or("priceAmountMinor", &is_whole(SAFE_INTEGER))
        && is_none_or("photoUrl", &|value| text(value).is_some_and(is_picture));
    let number = whole(listing.get("rowNumber")?, last + 1, SAFE_INTEGER)?;
    is_taken.then_some((id, number))
}

/// Whether an address is https, and has neither a query nor a name before its host.
fn is_picture(address: &str) -> bool {
    let rest = address.strip_prefix("https://");
    let Some((host, path)) = rest.and_then(|rest| rest.split_once('/')) else {
        return false;
    };
    let is_plain = |c: char| !matches!(c, '?' | '#') && !js::is_whitespace(c);
    !host.is_empty() && host.chars().all(|c| c != '@' && is_plain(c)) && path.chars().all(is_plain)
}

/// `liveExportSnapshotId`: the same event always names the same snapshot.
pub fn id(event: &str) -> String {
    format!("cisn_{}", &sha256(event)[..40])
}

/// `closed` of a record that is still text. The writer names no member twice.
fn members<'v>(text: &'v str, known: &[&str]) -> Option<BTreeMap<String, &'v RawValue>> {
    let record: BTreeMap<String, &RawValue> = serde_json::from_str(text).ok()?;
    let closed = record.keys().all(|key| known.contains(&key.as_str()));
    closed.then_some(record)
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
