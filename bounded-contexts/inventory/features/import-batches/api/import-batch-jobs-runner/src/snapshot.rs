//! A seller's source as its intake kept it: a header, and rows that a hash in it
//! was taken of. A row is checked against that hash each time it is read, before
//! anything is taken from it (api/safe-snapshot.ts).
use chase_sets_inventory_order_reservation_runner::receipt::fingerprint;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// A source, or a row of it, that is not as its intake kept it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Invalid;

/// `adapterVersion` of every import source.
const ADAPTER: i32 = 2;
pub(crate) const SOURCES: [&str; 7] = [
    "native-csv",
    "saved-list",
    "tcgplayer-csv",
    "ebay-csv",
    "shopify-csv",
    "whatnot-csv",
    "cardtrader-csv",
];
const LONGEST_SAVED_LIST: i64 = 10_000;
/// The sources in Chase Sets' own words (`nativePassthrough`). Any other is a
/// marketplace's file.
const NATIVE: [&str; 2] = ["native-csv", "saved-list"];
const VALUES: [&str; 30] = [
    "catalogItemId",
    "productId",
    "storageLocationId",
    "totalQuantity",
    "acquisitionOccurredAt",
    "acquisitionCostAmount",
    "acquisitionCostCurrencyCode",
    "sellerSku",
    "listingPriceAmount",
    "listingPriceCurrencyCode",
    "listingQuantityCap",
    "rowNote",
    "importSkipReason",
    "sourceListId",
    "sourceListVersion",
    "sourceLineId",
    "sourceRowId",
    "sourcePriceAmount",
    "sourceQuantity",
    "storageLocation",
    // What a TCGplayer Live export says of a listing.
    "tcgplayerSku",
    "tcgplayerProductId",
    "tcgplayerCustomListingId",
    "pendingQuantityDelta",
    "lowPriceAmount",
    "marketPriceAmount",
    "askingPriceAmount",
    // Whether the file named one card by its grader and certificate number, and both.
    "namesOneCard",
    "ebayGrader",
    "ebayCertificate",
];
const ROW: [&str; 7] = [
    "rowNumber",
    "values",
    "rawRow",
    "externalReference",
    "externalReferences",
    "selectedOptionCandidates",
    "rowFingerprint",
];
const REFERENCE: [&str; 4] = ["providerKey", "externalKey", "displayName", "targetIntent"];

/// What a reference names, by which it is looked up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Intent {
    Product,
    CatalogItem,
    AccountSku,
    Gtin,
    SourceListing,
    SourceProduct,
}

impl Intent {
    const ALL: [Self; 6] = [
        Self::Product,
        Self::CatalogItem,
        Self::AccountSku,
        Self::Gtin,
        Self::SourceListing,
        Self::SourceProduct,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Product => "product-reference",
            Self::CatalogItem => "catalog-item-reference",
            Self::AccountSku => "account-sku",
            Self::Gtin => "gtin-reference",
            Self::SourceListing => "source-listing-reference",
            Self::SourceProduct => "source-product-reference",
        }
    }
}

/// What another catalog or the seller calls a row's product.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reference {
    pub provider: String,
    pub key: String,
    pub name: Option<String>,
    pub intent: Option<Intent>,
}

impl Reference {
    /// As a row of a batch keeps it.
    pub fn json(&self) -> Value {
        let mut json = json!({
            "providerKey": self.provider,
            "externalKey": self.key,
            "displayName": self.name,
        });
        if let Some(intent) = self.intent {
            json["targetIntent"] = intent.as_str().into();
        }
        json
    }
}

/// How an import counts: on top of the stock there is, or as all of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Add,
    Replace,
}

impl Mode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Add => "add",
            Self::Replace => "replace",
        }
    }

    pub fn read(text: &str) -> Option<Self> {
        [Self::Add, Self::Replace]
            .into_iter()
            .find(|mode| mode.as_str() == text)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Header {
    pub account: String,
    pub source: String,
    pub adapter: i32,
    pub mode: Mode,
    /// Where a row's stock goes that names no storage location.
    pub location: Option<String>,
    pub rows: i64,
    pub hash: String,
}

/// One row of a source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceRow {
    pub number: i32,
    /// In the order jsonb keeps an object's keys: by length, then by their bytes.
    pub values: Vec<(String, String)>,
    pub references: Vec<Reference>,
    /// What the source calls a dimension, and the option it gives for it.
    pub options: Vec<(String, String)>,
    pub fingerprint: String,
}

impl SourceRow {
    pub fn value(&self, key: &str) -> Option<&str> {
        let mut values = self.values.iter();
        let (_, value) = values.find(|(name, _)| name == key)?;
        Some(value)
    }

    /// `readInventoryImportSnapshotRow`.
    pub fn read(stored: &Value) -> Result<Self, Invalid> {
        let row = object(stored, &ROW)?;
        let number = row.get("rowNumber").and_then(Value::as_i64);
        let number = number.and_then(|number| i32::try_from(number).ok());
        let values = values(row.get("values"))?;
        if row.get("values") != row.get("rawRow") {
            return Err(Invalid);
        }
        let references = list(row.get("externalReferences"), 32)?;
        if row.get("externalReference") != Some(references.first().unwrap_or(&Value::Null)) {
            return Err(Invalid);
        }
        let options = list(row.get("selectedOptionCandidates"), 64)?.iter();
        let options = options.map(|option| {
            let option = object(option, &["dimensionKey", "value"])?;
            Ok((named(option, "dimensionKey")?, named(option, "value")?))
        });
        let mut intent = row.clone();
        let kept = intent.remove("rowFingerprint").ok_or(Invalid)?;
        let print = fingerprint(&Value::Object(intent));
        if kept.as_str() != Some(&print) {
            return Err(Invalid);
        }
        Ok(Self {
            number: number.filter(|number| *number > 0).ok_or(Invalid)?,
            values,
            references: references.iter().map(reference).collect::<Result<_, _>>()?,
            options: options.collect::<Result<_, _>>()?,
            fingerprint: print,
        })
    }
}

impl Header {
    /// `loadInventoryImportSnapshotHeader`, of the row its table holds.
    pub fn read(stored: &Map<String, Value>) -> Result<Self, Invalid> {
        let text = |key: &str| stored.get(key).and_then(Value::as_str);
        let count = |key: &str| stored.get(key).and_then(Value::as_i64);
        let rows = count("row_count").filter(|rows| *rows > 0);
        let source = text("source_key").filter(|source| SOURCES.contains(source));
        let location = match stored.get("default_storage_location_id") {
            Some(Value::Null) => None,
            location => {
                let location = location.filter(|location| safe(location).is_some());
                Some(location.and_then(Value::as_str).ok_or(Invalid)?.to_owned())
            }
        };
        let header = Self {
            account: text("account_id").ok_or(Invalid)?.to_owned(),
            source: source.ok_or(Invalid)?.to_owned(),
            adapter: ADAPTER,
            mode: text("quantity_mode").and_then(Mode::read).ok_or(Invalid)?,
            location,
            rows: rows.ok_or(Invalid)?,
            hash: text("snapshot_hash").ok_or(Invalid)?.to_owned(),
        };
        let known = count("snapshot_version") == Some(1)
            && count("adapter_version") == Some(ADAPTER.into())
            && hash(&header.hash)
            && (header.source != "saved-list" || header.rows <= LONGEST_SAVED_LIST);
        if known { Ok(header) } else { Err(Invalid) }
    }

    /// Whether the seller wrote it in Chase Sets' own words.
    pub fn native(&self) -> bool {
        NATIVE.contains(&self.source.as_str())
    }

    /// `loadInventoryImportSnapshotPage`, of one row its table holds.
    pub fn row(&self, stored: &Map<String, Value>) -> Result<SourceRow, Invalid> {
        let row = SourceRow::read(stored.get("snapshot_row").ok_or(Invalid)?)?;
        let count = |key: &str| stored.get(key).and_then(Value::as_i64);
        let kept = count("snapshot_version") == Some(1)
            && count("row_number") == Some(row.number.into())
            && stored.get("row_hash").and_then(Value::as_str) == Some(&row.fingerprint);
        let index = count("row_index").ok_or(Invalid)?;
        let proof = stored.get("row_proof").ok_or(Invalid)?;
        if kept && self.holds(&row, index, proof)? {
            Ok(row)
        } else {
            Err(Invalid)
        }
    }

    /// `verifyRowProof`: whether the header's hash was taken of a source with this
    /// row at `index`.
    fn holds(&self, row: &SourceRow, mut index: i64, proof: &Value) -> Result<bool, Invalid> {
        let steps = proof.as_array().ok_or(Invalid)?;
        if !(0..self.rows).contains(&index) {
            return Err(Invalid);
        }
        let mut above =
            fingerprint(&json!({ "rowNumber": row.number, "rowFingerprint": row.fingerprint }));
        let mut width = self.rows;
        let mut steps = steps.iter();
        while width > 1 {
            let step = object(steps.next().ok_or(Invalid)?, &["hash", "side"])?;
            let beside = step.get("hash").and_then(Value::as_str);
            let beside = beside.filter(|beside| hash(beside)).ok_or(Invalid)?;
            let left = index % 2 == 0;
            let side = if left { "right" } else { "left" };
            // The last of an odd number is paired with itself.
            let alone = left && index + 1 == width;
            if step.get("side") != Some(&json!(side)) || (alone && beside != above) {
                return Err(Invalid);
            }
            above = fingerprint(&if left {
                json!({ "left": above, "right": beside })
            } else {
                json!({ "left": beside, "right": above })
            });
            width = (width + 1) / 2;
            index /= 2;
        }
        let whole = json!({
            "version": 1,
            "accountId": self.account,
            "sourceKey": self.source,
            "adapterVersion": self.adapter,
            "quantityMode": self.mode.as_str(),
            "defaultStorageLocationId": self.location,
            "rowCount": self.rows,
            "root": above,
        });
        Ok(steps.next().is_none() && fingerprint(&whole) == self.hash)
    }
}

fn reference(stored: &Value) -> Result<Reference, Invalid> {
    let stored = object(stored, &REFERENCE)?;
    let name = match stored.get("displayName") {
        Some(Value::Null) => None,
        name => Some(name.and_then(safe).ok_or(Invalid)?.to_owned()),
    };
    let intent = stored.get("targetIntent").map(|intent| {
        let mut known = Intent::ALL.into_iter();
        known.find(|known| intent == known.as_str()).ok_or(Invalid)
    });
    Ok(Reference {
        provider: named(stored, "providerKey")?,
        key: named(stored, "externalKey")?,
        name,
        intent: intent.transpose()?,
    })
}

/// `safeValues`.
fn values(stored: Option<&Value>) -> Result<Vec<(String, String)>, Invalid> {
    let stored = stored.and_then(Value::as_object).ok_or(Invalid)?;
    let mut values = Vec::with_capacity(stored.len());
    for (key, value) in stored {
        let option = |id: &str| {
            let kept = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
            !id.is_empty() && id.bytes().all(kept)
        };
        if !VALUES.contains(&key.as_str()) && !key.strip_prefix("option:").is_some_and(option) {
            return Err(Invalid);
        }
        safe(value).ok_or(Invalid)?;
        let value = value.as_str().ok_or(Invalid)?;
        values.push((key.clone(), value.to_owned()));
    }
    values.sort_by(|(a, _), (b, _)| (a.len(), a).cmp(&(b.len(), b)));
    Ok(values)
}

fn object<'a>(value: &'a Value, keys: &[&str]) -> Result<&'a Map<String, Value>, Invalid> {
    let object = value.as_object().ok_or(Invalid)?;
    let known = object.keys().all(|key| keys.contains(&key.as_str()));
    if known { Ok(object) } else { Err(Invalid) }
}

fn list(value: Option<&Value>, most: usize) -> Result<&[Value], Invalid> {
    let list = value.and_then(Value::as_array).ok_or(Invalid)?;
    if list.len() <= most {
        Ok(list)
    } else {
        Err(Invalid)
    }
}

/// A safe text that says something.
fn named(of: &Map<String, Value>, key: &str) -> Result<String, Invalid> {
    let value = of.get(key).ok_or(Invalid)?;
    let said = safe(value).filter(|text| !text.is_empty());
    said.and(value.as_str()).map(str::to_owned).ok_or(Invalid)
}

fn hash(text: &str) -> bool {
    let digit = |byte: u8| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte);
    text.len() == 64 && text.bytes().all(digit)
}

/// `safeText`: nothing for a text no source keeps.
fn safe(value: &Value) -> Option<&str> {
    let refused =
        |c: char| matches!(c, '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffd}');
    let text = value.as_str()?;
    let kept = js::length(text) <= 1024 && !text.chars().any(refused) && !unsafe_text(text);
    kept.then(|| js::trim(text))
}

/// Whether a text looks like a link, a file path or a credential.
fn unsafe_text(text: &str) -> bool {
    let mut inside = false;
    text.contains("\\\\")
        || text.char_indices().any(|(at, c)| {
            let begins = !inside;
            inside = c.is_ascii_alphanumeric() || c == '_';
            begins && unsafe_word(&text[at..])
        })
}

/// The same of a text from one of its words on.
fn unsafe_word(text: &str) -> bool {
    let after = |word: &str| {
        let said = text.get(..word.len())?.eq_ignore_ascii_case(word);
        said.then(|| &text[word.len()..])
    };
    let given = |word: &str| Some(after(word)?.trim_start_matches(js::is_whitespace));
    let drive = |text: &[u8]| matches!(text, [letter, b':', b'\\' | b'/', ..] if letter.is_ascii_alphabetic());
    ["http://", "https://", "file://", "s3://"]
        .into_iter()
        .any(|scheme| after(scheme).is_some())
        || drive(text.as_bytes())
        || ["password", "authorization", "credential"]
            .into_iter()
            .any(|word| given(word).is_some_and(|rest| rest.starts_with([':', '='])))
        || ["secret", "token"]
            .into_iter()
            .any(|word| given(word).is_some_and(secret))
}

/// What follows "secret" or "token". Cards are named "Token: Yami Yugi", so words
/// after a colon and a space are a name unless the first is long.
fn secret(rest: &str) -> bool {
    let Some(said) = rest.strip_prefix(':') else {
        return rest.starts_with('=');
    };
    let word = said.trim_start_matches(js::is_whitespace);
    let word = (word.len() < said.len()).then(|| word.split(js::is_whitespace).next());
    word.is_none_or(|word| js::length(word.unwrap_or_default()) >= 24)
}
