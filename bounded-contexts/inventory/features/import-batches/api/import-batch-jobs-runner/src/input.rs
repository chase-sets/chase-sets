//! The rows a seller asked to have committed, as they were when they asked
//! (`loadCommitInput` and `commitRowReferences` of api/runtime.ts). A hash was
//! taken of all of them together, and is checked before any of them is stocked.
use crate::{
    plan::{Setting, Target, target},
    selection::plain,
    slab::Slab,
    snapshot::{Invalid, Mode, Reference, SOURCES},
};
use chase_sets_inventory_order_reservation_runner::receipt::{INTENT, canonical};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

/// The source whose rows name a TCGplayer SKU.
const TCGPLAYER: &str = "tcgplayer-csv";
/// The most copies of a listing an export may show.
const MOST: i64 = 1_000_000;

/// What a commit was asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asked {
    pub account: String,
    pub batch: String,
    /// `source_key` of the batch.
    pub source: String,
    pub hash: String,
    pub rows: usize,
}

/// A commit's rows by their ids.
#[derive(Debug, Clone, PartialEq)]
pub struct Input {
    pub asked: Asked,
    pub rows: HashMap<String, Row>,
    /// The rows that set the same stock (`replaceRowsByStock`).
    pub settings: HashMap<Target, Vec<Setting>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub number: i32,
    /// None for one that cannot be read, which fails the commit when its turn comes.
    pub terms: Option<Terms>,
}

/// What a row puts into stock and offers for sale.
#[derive(Debug, Clone, PartialEq)]
pub struct Terms {
    /// Those of its references that a seller's TCGplayer SKU link can answer.
    pub references: Vec<Reference>,
    pub mode: Mode,
    pub delta: Option<i64>,
    pub set: Option<i64>,
    /// Whether it names one graded card by its certificate.
    pub card: bool,
    /// That card. A row that an earlier release checked was stored without it.
    pub slab: Option<Slab>,
    pub item: Option<String>,
    pub product: Option<String>,
    pub location: Option<String>,
    /// `selected_options` as they are stored.
    pub options: Value,
    pub acquired_at: Option<String>,
    pub cost: Option<String>,
    pub cost_currency: Option<String>,
    pub price: Option<String>,
    pub price_currency: Option<String>,
    pub cap: Option<i64>,
    /// The listing and time of a row that was committed before.
    pub listing: Option<String>,
    pub committed_at: Option<String>,
}

impl Input {
    /// Refuses an input that is not the one its hash was taken of, or that the
    /// incumbent's census would refuse once its rows are in stock.
    pub fn read<E: From<Invalid>>(
        asked: Asked,
        stored: impl Iterator<Item = Result<Value, E>>,
    ) -> Result<Self, E> {
        let quoted = |text: &str| js::stringify(&json!(text));
        let (account, batch) = (quoted(&asked.account), quoted(&asked.batch));
        let mut digest = Sha256::new();
        digest.update(INTENT);
        digest.update(format!(
            "{{\"accountId\":{account},\"batchId\":{batch},\"rows\":["
        ));
        let mut rows = HashMap::with_capacity(asked.rows);
        let mut settings: HashMap<Target, Vec<Setting>> = HashMap::new();
        for (at, stored) in stored.enumerate() {
            if at != 0 {
                digest.update(",");
            }
            let stored = stored?;
            digest.update(canonical(&stored));
            let row = stored.as_object().ok_or(Invalid)?;
            let text = |key: &str| row.get(key).and_then(Value::as_str);
            let (id, number) = named(row)?;
            let read = Row {
                number,
                terms: Terms::read(row, &asked.source).ok(),
            };
            // One that cannot be read otherwise still counts beside the others.
            if let Some((target, setting)) = setting(row)? {
                settings.entry(target).or_default().push(setting);
            }
            let known = text("batch_id") == Some(asked.batch.as_str())
                && matches!(text("status"), Some("accepted" | "committed"));
            if !known || rows.insert(id.to_owned(), read).is_some() {
                return Err(Invalid.into());
            }
        }
        digest.update("],\"version\":1}");
        let hash = digest.finalize();
        let hash: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
        if rows.len() == asked.rows && hash == asked.hash {
            Ok(Self {
                asked,
                rows,
                settings,
            })
        } else {
            Err(Invalid.into())
        }
    }
}

/// A row's id and number.
fn named(row: &Map<String, Value>) -> Result<(&str, i32), Invalid> {
    let id = row.get("row_id").and_then(Value::as_str);
    let number = row.get("row_number").and_then(Value::as_i64);
    let number = number.and_then(|number| i32::try_from(number).ok());
    let id = id.filter(|id| !id.is_empty()).ok_or(Invalid)?;
    let number = number.filter(|number| *number >= 0).ok_or(Invalid)?;
    Ok((id, number))
}

/// The stock that a row sets and what it sets it to, for a Replace row that is not
/// refused and names all of its stock.
pub(crate) fn setting(row: &Map<String, Value>) -> Result<Option<(Target, Setting)>, Invalid> {
    let text = |key: &str| row.get(key).and_then(Value::as_str);
    let stock = ["catalog_item_id", "product_id", "storage_location_id"].map(text);
    let Some(stock) = target(stock) else {
        return Ok(None);
    };
    let sets = text("quantity_mode").and_then(Mode::read) == Some(Mode::Replace);
    if !sets || text("status") == Some("rejected") {
        return Ok(None);
    }
    let (id, number) = named(row)?;
    let setting = Setting {
        id: id.to_owned(),
        number,
        imported: text("status") == Some("committed"),
        quantity: count(row, "set_quantity")?.unwrap_or(0),
        card: names_card(row),
        certified: slab(row).is_some(),
    };
    Ok(Some((stock, setting)))
}

fn names_card(row: &Map<String, Value>) -> bool {
    row.get("raw_row")
        .is_some_and(|raw| raw["namesOneCard"] == "true")
}

/// `importedSlab`.
fn slab(row: &Map<String, Value>) -> Option<Slab> {
    Slab::of(row.get("raw_row").filter(|_| names_card(row))?)
}

fn count(row: &Map<String, Value>, key: &str) -> Result<Option<i64>, Invalid> {
    match row.get(key) {
        None | Some(Value::Null) => Ok(None),
        // Far beyond what its column holds, so that sums of them stay exact.
        Some(count) => count
            .as_i64()
            .filter(|count| count.abs() <= 1 << 53)
            .map(Some)
            .ok_or(Invalid),
    }
}

impl Terms {
    fn read(row: &Map<String, Value>, source: &str) -> Result<Self, Invalid> {
        let text = |key: &str| match row.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.clone())),
            Some(_) => Err(Invalid),
        };
        let count = |key: &str| count(row, key);
        let mode = text("quantity_mode")?.as_deref().and_then(Mode::read);
        Ok(Self {
            references: references(source, row.get("external_reference"), row.get("raw_row"))?,
            mode: mode.ok_or(Invalid)?,
            delta: count("quantity_delta")?,
            set: count("set_quantity")?,
            card: names_card(row),
            slab: slab(row),
            item: text("catalog_item_id")?,
            product: text("product_id")?,
            location: text("storage_location_id")?,
            options: row.get("selected_options").cloned().unwrap_or_default(),
            acquired_at: text("acquisition_occurred_at")?,
            cost: text("acquisition_cost_amount")?,
            cost_currency: text("acquisition_cost_currency_code")?,
            price: text("listing_price_amount")?,
            price_currency: text("listing_price_currency_code")?,
            cap: count("listing_quantity_cap")?,
            listing: text("committed_listing_id")?,
            committed_at: text("committed_at")?,
        })
    }
}

/// `commitRowReferences`: the reference the row was resolved by, and what its
/// source row says again, so that a SKU which resolved nothing is still seen. Only
/// TCGplayer's own export names a SKU of theirs.
fn references(
    source: &str,
    stored: Option<&Value>,
    raw: Option<&Value>,
) -> Result<Vec<Reference>, Invalid> {
    if !SOURCES.contains(&source) {
        return Err(Invalid);
    }
    let raw = raw.and_then(Value::as_object).ok_or(Invalid)?;
    let raw = raw
        .iter()
        .map(|(name, value)| Some((name, value.as_str()?)));
    let mut raw = raw.collect::<Option<Vec<_>>>().ok_or(Invalid)?;
    // As jsonb keeps an object's keys.
    raw.sort_by_key(|(name, _)| (name.len(), *name));
    let mut named = Vec::new();
    if let Some(stored) = stored.filter(|stored| !stored.is_null()) {
        let part = |key: &str| {
            let part = stored.get(key).and_then(Value::as_str).ok_or(Invalid)?;
            Ok(js::trim(part).to_lowercase())
        };
        named.push((part("providerKey")?, part("externalKey")?));
    }
    if source == TCGPLAYER
        && let Some(sku) = sku(&raw)?
    {
        named.push(("tcgplayer".into(), format!("sku:{}", sku.to_lowercase())));
    }
    let reference = |(provider, key): (String, String)| {
        let answered = provider == "tcgplayer" && key.starts_with("sku:");
        answered.then_some(Reference {
            provider,
            key,
            name: None,
            intent: None,
        })
    };
    Ok(named.into_iter().filter_map(reference).collect())
}

/// The SKU a row of a TCGplayer export names, if it names one. A Live export's row
/// is refused unless all of it reads as one (`liveStockValues` of
/// domain/import-source-adapters.ts, and `normalizeTcgplayerExportRow`).
fn sku<'a>(raw: &[(&String, &'a str)]) -> Result<Option<&'a str>, Invalid> {
    let columns: Vec<_> = raw
        .iter()
        .map(|(name, value)| (plain(name), js::trim(value)))
        .collect();
    let kept = |key: &str| raw.iter().find(|(name, _)| *name == key);
    let live = |(name, _): &(String, &str)| name == "tcgplayerid" || name == "addtoquantity";
    let retained = kept("pendingQuantityDelta").is_some() && kept("tcgplayerSku").is_some();
    if !columns.iter().any(live) && !retained {
        let kept = kept("tcgplayerSku").filter(|(_, sku)| !sku.is_empty());
        let sku = match kept {
            Some((_, sku)) => Some(js::trim(sku)),
            None => {
                // An empty column may stand beside the one that is filled.
                let names = ["sku", "tcgplayersku", "productsku"];
                let mut columns = columns.iter().filter(|(_, sku)| !sku.is_empty());
                let column = columns.find(|(name, _)| names.contains(&name.as_str()));
                column.map(|(_, sku)| *sku)
            }
        };
        return Ok(sku.filter(|sku| !sku.is_empty()));
    }
    // Of two columns that read as the same, the last one counts.
    let last = |key: &str| {
        let mut columns = columns.iter().rev();
        columns.find(|(name, _)| name == key).map(|(_, text)| *text)
    };
    let ids = ["tcgplayercustomlistingid", "tcgplayerid", "tcgplayersku"];
    let id = ids.into_iter().filter_map(last).find(|id| !id.is_empty());
    let id = id.unwrap_or_default();
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if id.strip_prefix("C-").is_some_and(digits) {
        return Ok(None);
    }
    let named = |id: &str| digits(id) && !id.starts_with('0');
    let product = last("tcgplayerproductid").or_else(|| last("productid"));
    let count = |text: &str, least: i64| {
        let size = text.strip_prefix('-').unwrap_or(text);
        let count = (size == "0" || named(size)).then(|| text.parse().ok())??;
        (least..=MOST).contains(&count).then_some(count)
    };
    let added = last("addtoquantity").or_else(|| last("pendingquantitydelta"));
    let read = named(id)
        && product.is_none_or(|product| product.is_empty() || named(product))
        && count(last("totalquantity").unwrap_or_default(), 0).is_some()
        && count(added.unwrap_or("0"), -MOST).is_some();
    if read { Ok(Some(id)) } else { Err(Invalid) }
}
