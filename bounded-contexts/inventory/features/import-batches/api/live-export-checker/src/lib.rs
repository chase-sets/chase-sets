//! The import check Inventory runs by itself on a TCGplayer Live export that a
//! seller's paired connector captured: `ingestConnectorLiveSnapshot`. It measures how
//! the seller's listings resolve against the Catalog and is never committed.
//! Channels' live export job calls `postgres::check`. The library has no lease or
//! checkpoint of its own, and what it queues is Inventory's import worker's.
use chase_sets_inventory_order_reservation_runner::receipt::{fingerprint, hex};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// The two columns Channels keeps apart from the others.
const DELTA: &str = "Add to Quantity";
const PRICE: &str = "TCG Marketplace Price";

const SOURCE: &str = "tcgplayer-csv";
const ADAPTER: i32 = 2;
const MODE: &str = "replace";
/// `INVENTORY_IMPORT_CONNECTOR_SHADOW_JOB_KIND`.
pub(crate) const JOB_KIND: &str = "create-connector-shadow-v1";
/// What the import worker claims for each row.
pub(crate) const UNIT_KIND: &str = "create-snapshot-v1";

/// What Inventory says of an export it cannot read.
const INVALID: &str =
    "Import source snapshot is invalid; reselect the source or reconcile this attempt.";
/// The most columns and bytes a row may have: `importRowLimits`.
const MOST_COLUMNS: usize = 2_000;
const MOST_BYTES: usize = 256 * 1024;
const REUSED: &str = "Inventory import request ID was already used for different source content.";

/// One Live export, as Channels admitted it.
pub struct Export<'a> {
    pub account: &'a str,
    pub connection: &'a str,
    pub snapshot: &'a str,
    /// Its place in its connection's admissions. A lower one never replaces a
    /// higher one.
    pub sequence: i64,
    /// When the connector captured it, as it was written.
    pub captured_at: &'a str,
    /// The sha256 of its file.
    pub content: &'a str,
    /// How many rows it has.
    pub count: usize,
    /// The row at a place, from 0 on, or none if it cannot be read. They are in the
    /// order of their numbers, each of which is there once. A row is asked for whenever
    /// it is needed, so nobody has to hold all those of a large export.
    pub row: &'a (dyn Fn(usize) -> Option<Listing> + Sync),
}

/// One row of an export.
#[derive(Clone)]
pub struct Listing {
    /// As in the file.
    pub number: i64,
    /// Its columns by their names in the file, each a text.
    pub columns: Map<String, Value>,
    /// "Add to Quantity", whatever `columns` says of it.
    pub delta: i64,
    /// "TCG Marketplace Price", whatever `columns` says of it.
    pub price: String,
}

/// The batch, job and staged input of an export: `connectorShadowIdentity`.
#[derive(Debug, PartialEq)]
pub(crate) struct Identity {
    pub batch: String,
    pub job: String,
    pub input: String,
    /// Of what the export holds, which its job keeps.
    pub fingerprint: String,
}

impl Export<'_> {
    pub(crate) fn identity(&self) -> Identity {
        let text = |text: &str| js::stringify(&text.into());
        let (account, connection, snapshot) = (self.account, self.connection, self.snapshot);
        let seed = format!("connector-shadow:{account}:{connection}:{snapshot}");
        Identity {
            batch: format!("imb_{}", &hex(&seed)[..24]),
            job: format!("job_{}", &hex(&format!("job:{seed}"))[..24]),
            input: format!("job_input_{}", &hex(&format!("input:{seed}"))[..24]),
            fingerprint: hex(&format!(
                r#"{{"accountId":{},"connectionId":{},"snapshotId":{},"contentSha256":{}}}"#,
                text(account),
                text(connection),
                text(snapshot),
                text(self.content),
            )),
        }
    }

    /// `prepareInventoryImportSnapshot`, but for the rows, which `Listing::row` reads
    /// again when they are stored. An error is what Inventory says of the export.
    pub(crate) fn staged(&self, location: Option<&str>) -> Result<Staged, String> {
        let location = location
            .map(js::trim)
            .filter(|location| !location.is_empty());
        let leaf = |row: &Listing| {
            let kept = row.row(location)?;
            Some(fingerprint(
                &json!({ "rowNumber": row.number, "rowFingerprint": kept["rowFingerprint"] }),
            ))
        };
        let mut leaves = Vec::with_capacity(self.count);
        let mut refusal = None;
        for at in 0..self.count {
            let row = (self.row)(at).ok_or(INVALID)?;
            // One that no sheet can hold comes before any stock that is wrong, and that
            // before a text that is unsafe.
            if !row.printable() {
                return Err(INVALID.into());
            }
            if refusal.is_some() {
                continue;
            }
            // Nobody reads the stock of a row that is refused by itself.
            let wrong = match row.refusal() {
                None => row.stock().err(),
                Some(_) => None,
            };
            match wrong {
                None => leaves.extend(leaf(&row)),
                Some(reason) => {
                    let number = row.number;
                    refusal = Some(format!(
                        "Invalid TCGplayer Live stock row {number}: {reason}."
                    ));
                }
            }
        }
        if let Some(refusal) = refusal {
            return Err(refusal);
        }
        let is_safe = safe(self.account) && location.is_none_or(safe);
        if !is_safe || leaves.len() != self.count {
            return Err(INVALID.into());
        }
        let tree = Tree::of(leaves);
        let hash = fingerprint(&json!({
            "version": 1,
            "accountId": js::trim(self.account),
            "sourceKey": SOURCE,
            "adapterVersion": ADAPTER,
            "quantityMode": MODE,
            "defaultStorageLocationId": location,
            "rowCount": self.count,
            "root": tree.root(),
        }));
        Ok(Staged {
            location: location.map(str::to_owned),
            hash,
            tree,
        })
    }
}

/// What an export's staged input keeps beside its rows.
#[derive(Debug)]
pub(crate) struct Staged {
    pub location: Option<String>,
    pub hash: String,
    pub tree: Tree,
}

impl Listing {
    /// A column without the spaces around it, empty when the row has none.
    fn column(&self, name: &str) -> &str {
        let text = self.columns.get(name).and_then(Value::as_str);
        js::trim(text.unwrap_or_default())
    }

    /// `importRowWithinLimits`: why a row is not read, if it has too many columns or is too long.
    fn refusal(&self) -> Option<String> {
        let (number, delta) = (self.number, self.delta.to_string());
        let kept = self.columns.iter();
        let kept = kept.filter(|(name, _)| *name != DELTA && *name != PRICE);
        let kept = kept.map(|(name, text)| (name.as_str(), text.as_str().unwrap_or_default()));
        let own = [(DELTA, delta.as_str()), (PRICE, self.price.as_str())];
        let (columns, bytes) = kept
            .chain(own)
            .fold((0, 0), |(columns, bytes), (name, text)| {
                (columns + 1, bytes + name.len() + text.len())
            });
        if columns > MOST_COLUMNS {
            return Some(format!(
                "Row {number} has more than 2,000 columns, the most one row may have. Leave out those you don't need, then import it again."
            ));
        }
        (bytes > MOST_BYTES).then(|| {
            format!(
                "Row {number} is larger than 256 KiB, the most one row may have. Shorten it, then import it again."
            )
        })
    }

    /// `refusedRow`: such a row keeps its number and why.
    fn refused(&self, why: &str) -> Value {
        let values = json!({ "importSkipReason": why, "pendingQuantityDelta": "0" });
        let mut row = json!({
            "rowNumber": self.number,
            "values": values,
            "rawRow": values,
            "externalReference": null,
            "externalReferences": [],
            "selectedOptionCandidates": [],
        });
        row["rowFingerprint"] = fingerprint(&row).into();
        row
    }

    /// Whether every text of the row is free of what a sheet cannot hold.
    fn printable(&self) -> bool {
        let kept = self.columns.iter();
        let kept = kept.filter(|(name, _)| *name != DELTA && *name != PRICE);
        kept.filter_map(|(_, text)| text.as_str())
            .chain([self.price.as_str()])
            .all(printable)
    }

    /// `normalizeTcgplayerExportRow`: the row's SKU, or its custom listing, and how
    /// many there are.
    fn stock(&self) -> Result<Stock<'_>, &'static str> {
        let id = self.column("TCGplayer Id");
        if id.strip_prefix("C-").is_some_and(digits) {
            return Ok(Stock::Custom(id));
        }
        if !number(id) {
            return Err("invalid-input");
        }
        let total = match self.column("Total Quantity") {
            "0" | "-0" => "0",
            total if number(total) && total.parse().is_ok_and(|total: u32| total <= 1_000_000) => {
                total
            }
            _ => return Err("invalid-integer"),
        };
        Ok(Stock::Sku { id, total })
    }

    /// The row as the snapshot keeps it, with its own fingerprint. None is a text
    /// that `safeText` refuses, or a row `stock` does.
    pub(crate) fn row(&self, location: Option<&str>) -> Option<Value> {
        if let Some(why) = self.refusal() {
            return Some(self.refused(&why));
        }
        let location = location.unwrap_or_default();
        let title = match self.column("Product Name") {
            "" => self.column("Title"),
            title => title,
        };
        let (set, condition) = (self.column("Set Name"), self.column("Condition"));
        let joined = |parts: [&str; 3]| {
            let parts = parts.into_iter().filter(|part| !part.is_empty());
            parts.collect::<Vec<_>>().join(" | ")
        };
        let (values, reference) = match self.stock().ok()? {
            Stock::Custom(id) => {
                let label = joined([id, title, set]);
                let values = json!({
                    "tcgplayerCustomListingId": id,
                    "tcgplayerSku": "",
                    "tcgplayerProductId": "",
                    "storageLocationId": location,
                    "totalQuantity": "0",
                    "sourceQuantity": "0",
                    "pendingQuantityDelta": "0",
                    "lowPriceAmount": "",
                    "marketPriceAmount": "",
                    "askingPriceAmount": "",
                    "sourcePriceAmount": "",
                    "rowNote": format!(
                        "Not imported: custom TCGplayer listing {label} has no TCGplayer SKU to link."
                    ),
                    "importSkipReason": "Custom TCGplayer listings have no TCGplayer SKU to link.",
                });
                (values, None)
            }
            Stock::Sku { id, total } => {
                let price = js::trim(&self.price);
                let note = joined([title, set, condition]);
                let reference = json!({
                    "providerKey": "tcgplayer",
                    "externalKey": format!("sku:{id}"),
                    "displayName": Some(note.as_str()).filter(|note| !note.is_empty()),
                    "targetIntent": "product-reference",
                });
                let values = json!({
                    "tcgplayerSku": id,
                    "tcgplayerProductId": "",
                    "storageLocationId": location,
                    "totalQuantity": total,
                    "sourceQuantity": total,
                    "pendingQuantityDelta": self.delta.to_string(),
                    "lowPriceAmount": self.column("TCG Low Price"),
                    "marketPriceAmount": self.column("TCG Market Price"),
                    "askingPriceAmount": price,
                    "sourcePriceAmount": cents(price),
                    "rowNote": note,
                });
                (values, Some(reference))
            }
        };
        let named = reference
            .as_ref()
            .map(|reference| &reference["externalKey"]);
        let mut texts = values.as_object()?.values().chain(named);
        if !texts.all(|text| text.as_str().is_some_and(safe)) || !safe(condition) {
            return None;
        }
        let chosen = json!({ "dimensionKey": "condition", "value": condition });
        let chosen = if condition.is_empty() {
            vec![]
        } else {
            vec![chosen]
        };
        let mut row = json!({
            "rowNumber": self.number,
            "values": values,
            "rawRow": values,
            "externalReference": reference,
            "externalReferences": Vec::from_iter(&reference),
            "selectedOptionCandidates": chosen,
        });
        row["rowFingerprint"] = fingerprint(&row).into();
        Some(row)
    }
}

#[derive(Debug, PartialEq)]
enum Stock<'a> {
    Custom(&'a str),
    Sku { id: &'a str, total: &'a str },
}

/// Each row's hash, and above it the hash of each two up to the one of them all:
/// `snapshotTree`.
#[derive(Debug)]
pub(crate) struct Tree(Vec<Vec<String>>);

impl Tree {
    fn of(leaves: Vec<String>) -> Self {
        let mut levels = vec![leaves];
        while let Some(level) = levels.last().filter(|level| level.len() > 1) {
            // The last of an odd number is paired with itself.
            let pair = |of: &[String]| fingerprint(&json!({ "left": of[0], "right": of.last() }));
            let above = level.chunks(2).map(pair).collect();
            levels.push(above);
        }
        Self(levels)
    }

    fn root(&self) -> Option<&String> {
        self.0.last().and_then(|level| level.first())
    }

    /// What proves that a row is one of them: the hash beside its own on each level.
    pub(crate) fn proof(&self, mut row: usize) -> Value {
        let below = &self.0[..self.0.len() - 1];
        let step = |level: &Vec<String>| {
            let left = row.is_multiple_of(2);
            let beside = level.get(if left { row + 1 } else { row - 1 });
            let hash = beside.unwrap_or(&level[row]);
            row /= 2;
            json!({ "side": if left { "right" } else { "left" }, "hash": hash })
        };
        below.iter().map(step).collect()
    }
}

/// The context the queued job runs in: `connectorShadowContext`.
pub(crate) fn context(account: &str) -> Value {
    json!({
        "tenantId": "tnt_inventory_connector_shadow",
        "audit": {
            "performedByUserId": "usr_inventory_connector_shadow",
            "forAccountId": account,
        },
    })
}

/// The progress a check of so many rows starts with.
pub(crate) fn queued(rows: usize) -> Value {
    json!({
        "phase": "queued",
        "completed": 0,
        "total": rows,
        "currentRowId": null,
        "message": "Import validation queued.",
    })
}

/// `toDurableJobPublicSnapshot` of the job as it was stored.
pub(crate) fn snapshot(job: &str, rows: usize, created_at: &str, updated_at: &str) -> Value {
    json!({
        "jobId": job,
        "jobKind": JOB_KIND,
        "status": "queued",
        "progress": queued(rows),
        "result": null,
        "errorMessage": null,
        "createdAt": created_at,
        "startedAt": null,
        "completedAt": null,
        "updatedAt": updated_at,
    })
}

/// `emitDurableJobWorkSignal`'s envelope.
pub(crate) fn notification(job: &str, sequence: i32, emitted_at: &str) -> Value {
    json!({
        "schemaVersion": 1,
        "payloadVersion": 1,
        "kind": "durable-job.event",
        "source": "durable-job-store",
        "emittedAt": emitted_at,
        "payload": { "jobId": job, "sequence": sequence },
    })
}

fn digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|c| c.is_ascii_digit())
}

/// `/^[1-9]\d*$/`.
fn number(text: &str) -> bool {
    digits(text) && !text.starts_with('0')
}

/// A price as `numeric(12, 2)` holds it, or empty when that would not be the same
/// amount.
fn cents(price: &str) -> String {
    let (whole, fraction) = price.split_once('.').unwrap_or((price, "0"));
    let exact = (whole == "0" || number(whole))
        && digits(fraction)
        && fraction.bytes().skip(2).all(|c| c == b'0');
    if !exact || whole.len() > 10 {
        return String::new();
    }
    format!("{whole}.{}", &format!("{fraction:0<2}")[..2])
}

fn printable(text: &str) -> bool {
    !text.contains(
        |c: char| matches!(c, '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffd}'),
    )
}

/// `safeText`.
fn safe(text: &str) -> bool {
    js::length(text) <= 1_024 && printable(text) && !suspicious(text)
}

/// Whether a text looks like a link, a file path or a credential: `unsafeText`.
fn suspicious(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let text = lower.as_str();
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    // What follows each place where a word starts with these letters.
    let after = |letters: &'static str| {
        let found = text.match_indices(letters);
        found
            .filter(move |(at, _)| !text[..*at].ends_with(word))
            .map(|(at, _)| &text[at + letters.len()..])
    };
    let any = |starts: &[&'static str], follows: &dyn Fn(&str) -> bool| {
        starts.iter().any(|letters| after(letters).any(follows))
    };
    let drive = |(at, _): (usize, &str)| {
        let mut before = text[..at].chars().rev();
        before.next().is_some_and(|c| c.is_ascii_alphabetic())
            && !before.next().is_some_and(word)
            && text[at + 1..].starts_with(['\\', '/'])
    };
    let given = |rest: &str| {
        rest.trim_start_matches(js::is_whitespace)
            .starts_with([':', '='])
    };
    // A name may follow "Token: ", but not something long and unbroken.
    let held = |rest: &str| {
        let rest = rest.trim_start_matches(js::is_whitespace);
        let Some(rest) = rest.strip_prefix(':') else {
            return rest.starts_with('=');
        };
        let value = rest.trim_start_matches(js::is_whitespace);
        let value = value.split(js::is_whitespace).next().unwrap_or_default();
        !rest.starts_with(js::is_whitespace) || js::length(value) >= 24
    };
    text.contains("\\\\")
        || text.match_indices(':').any(drive)
        || any(&["http://", "https://", "file://", "s3://"], &|_| true)
        || any(&["password", "authorization", "credential"], &given)
        || any(&["secret", "token"], &held)
}
