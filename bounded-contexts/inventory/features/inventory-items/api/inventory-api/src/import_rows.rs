//! What a seller picks for a row of a file that came to nothing: `resolveBatchRow` of
//! `import-batches/api/runtime.ts`, and the body its route takes.
//!
//! The row is read again from its columns with the picks put over them, by the rules the file was read
//! by (`chase-sets-inventory-import-batch-jobs-runner`), and is stored only when nothing is left to
//! correct and it still is the row the seller saw.

use crate::{
    Row,
    import_stock::{are_graded, entries, read},
    imports,
    mutations::{self, Making, Step, Stop, Work, closed, text as bind},
    refused, text,
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce, rows};
use chase_sets_event_store::{Param, Pool, Session, Type, create_id, now};
use chase_sets_inventory_import_batch_jobs_runner::{
    adapters::{self, Unread},
    commit::EVIDENCE,
    gate::Link,
    input::setting,
    matching::{Item, Mapping, Records, validate},
    plan::{Plan, Target, plan},
    selection::{Choice, Schema, choices_json, read_choices},
    snapshot::{Mode, Reference, SourceRow},
    statements,
    validation::{Import, Validated, ambiguous},
};
use chase_sets_projection_runner::{js, time};
use http::StatusCode;
use serde_json::{Value, json};

const FIELDS: [&str; 5] = [
    "catalogItemId",
    "selectedOptions",
    "storageLocationId",
    "expectedRowVersion",
    "expectedRowFingerprint",
];
const MOST_CHOICES: usize = 64;
const LONGEST_ID: usize = 256;
const LONGEST_FINGERPRINT: usize = 2_048;

const INVALID: &str = "invalid_resolve_request";
const NO_FACTS: &str = "missing_row_facts";
const BAD_FACTS: &str = "invalid_row_facts";
const CHANGED: &str = "stale_row_facts";
const COMMITTED: &str = "terminal_row";
const NOT_FOUND: &str = "row_not_found";
const CLOSED: &str = "batch_not_resolvable";
const REUSED: &str = "attempt_conflict";

pub const NOT_A_FIX: &str = "Import row fix request is invalid. Reload the batch and try again.";
/// `ImportRowResolveConflictCode`, each with its message.
pub const CONFLICTS: [(&str, &str); 7] = [
    (
        BAD_FACTS,
        "Import row facts are invalid. Reload the batch and try again.",
    ),
    (
        NO_FACTS,
        "Import row facts are missing. Reload the batch and try again.",
    ),
    (
        CHANGED,
        "Import row changed since it was loaded. Reload the batch and try again.",
    ),
    (COMMITTED, "Committed import rows cannot be changed."),
    (NOT_FOUND, "Import row not found."),
    (
        CLOSED,
        "Import batch is not accepting row fixes right now. Reload the batch and try again.",
    ),
    (
        REUSED,
        "This row fix was already submitted with different values. Reload the batch and try again.",
    ),
];
/// `RESOLVABLE_BATCH_STATUSES`
pub const OPEN: [&str; 4] = ["uploaded", "ready-to-commit", "partial", "committed"];
pub const CUSTOM: &str =
    "Custom TCGplayer listings have no TCGplayer SKU to link and cannot be manually resolved.";
pub const LEFT_OUT: &str = "This row was not imported and cannot be manually resolved. Correct it in the file, then import it again.";
pub const TWICE: &str = "Duplicate selected option dimension.";

const ROW: &str = "SELECT row_id, row_number, status, raw_row, row_fingerprint, quantity_mode, set_quantity \
    FROM inventory_import_batch_rows WHERE batch_id = $1 AND row_id = $2";
/// The other rows of the file that set one stock.
const SAME_STOCK: &str = "SELECT row_id, row_number, status, quantity_mode, raw_row, set_quantity, catalog_item_id, \
        product_id, storage_location_id \
    FROM inventory_import_batch_rows \
    WHERE batch_id = $1 AND row_id <> $2 AND catalog_item_id = $3 AND product_id = $4 AND storage_location_id = $5 \
        AND quantity_mode = 'replace' AND status <> 'rejected' \
    ORDER BY row_number";
const STORE: &str = "UPDATE inventory_import_batch_rows \
    SET status = $2, external_reference = $3::text::jsonb, row_fingerprint = $4, quantity_mode = $5, \
        quantity_delta = $6, set_quantity = $7, source_price_amount = $8::text::numeric, \
        resolution_status = 'resolved', catalog_item_id = $9, product_id = $10, selected_options = $11::text::jsonb, \
        storage_location_id = $12, total_quantity = $13, acquisition_occurred_at = $14::text::timestamptz, \
        acquisition_cost_amount = $15::text::numeric, seller_sku = $16, listing_price_amount = $17::text::numeric, \
        listing_quantity_cap = $18, row_note = $19, validation_errors = '[]'::jsonb, held_reason = NULL, \
        updated_at = clock_timestamp() \
    WHERE row_id = $1 AND batch_id = $20 AND status <> 'committed' AND updated_at = $21::text::timestamptz \
        AND row_fingerprint = $22 \
        AND EXISTS (SELECT 1 FROM inventory_import_batches AS batch WHERE batch.batch_id = $20 AND batch.account_id = $23)";
/// `resolveInventoryImportAccountSkuMapping`
const MAPPED: &str = "SELECT mapping_id, catalog_item_id, selected_options FROM inventory_import_account_sku_mappings \
    WHERE account_id = $1 AND normalized_seller_sku = $2 \
    ORDER BY updated_at DESC, seller_sku ASC, catalog_item_id ASC";
const MAP_AGAIN: &str = "UPDATE inventory_import_account_sku_mappings \
    SET seller_sku = $3, normalized_seller_sku = $4, catalog_item_id = $5, selected_options = $6::text::jsonb, \
        updated_at = now() \
    WHERE mapping_id = $1 AND account_id = $2";
const MAP: &str = "INSERT INTO inventory_import_account_sku_mappings \
    (mapping_id, account_id, seller_sku, normalized_seller_sku, catalog_item_id, selected_options, created_at, updated_at) \
    VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, now(), now())";

fn conflict(code: &'static str) -> Answer {
    let message = CONFLICTS.iter().find(|(known, _)| *known == code);
    let message = message.map_or(NOT_A_FIX, |(_, message)| message);
    let status = match code {
        INVALID | NO_FACTS | BAD_FACTS => StatusCode::BAD_REQUEST,
        _ => StatusCode::CONFLICT,
    };
    Answer::error(status, code, message)
}

fn stopped(code: &'static str) -> Stop {
    Stop::Told(Box::new(conflict(code)))
}

/// What the seller picked for the row, and the row as they saw it.
#[derive(Debug, PartialEq)]
struct Fix {
    item: String,
    location: String,
    choices: Vec<Choice>,
    version: String,
    fingerprint: String,
}

impl Fix {
    /// `parseResolveRowBody`
    fn read(body: &Value) -> Result<Self, &'static str> {
        let body = closed(body, &FIELDS).filter(|body| body.len() == FIELDS.len());
        let body = body.ok_or(INVALID)?;
        let is_id = |id: &&str| js::length(id) <= LONGEST_ID;
        let id = |name: &str| body[name].as_str().filter(is_id).map(js::trim);
        let choice = |entry: &Value| {
            let entry = entry.as_object().filter(|entry| entry.len() == 2)?;
            let id = |name: &str| entry.get(name)?.as_str().filter(is_id);
            let id = |name: &str| id(name).filter(|id| !id.is_empty()).map(str::to_owned);
            Some(Choice {
                dimension: id("dimensionId")?,
                option: id("optionId")?,
            })
        };
        let choices = body["selectedOptions"].as_array();
        let choices = choices.filter(|choices| choices.len() <= MOST_CHOICES);
        let choices = choices.and_then(|choices| choices.iter().map(choice).collect());
        let picked = (id("catalogItemId"), id("storageLocationId"), choices);
        let (Some(item), Some(location), Some(choices)) = picked else {
            return Err(INVALID);
        };
        let facts = [&body["expectedRowVersion"], &body["expectedRowFingerprint"]];
        if facts.contains(&&Value::from("")) {
            return Err(NO_FACTS);
        }
        let version = facts[0].as_str().filter(|version| is_version(version));
        let fingerprint = facts[1].as_str().filter(|print| is_fingerprint(print));
        let (version, fingerprint) = version.zip(fingerprint).ok_or(BAD_FACTS)?;
        Ok(Self {
            item: item.into(),
            location: location.into(),
            choices,
            version: version.into(),
            fingerprint: fingerprint.into(),
        })
    }

    /// `normalizeInventoryMutationIntent`, or none where a dimension is chosen twice.
    fn intent(&self, [account, batch, row]: [&str; 3]) -> Option<Value> {
        let choices = self.choices.iter().map(|choice| Choice {
            dimension: js::trim(&choice.dimension).into(),
            option: js::trim(&choice.option).into(),
        });
        let mut choices: Vec<Choice> = choices.collect();
        // As JavaScript compares texts.
        choices.sort_by(|a, b| a.dimension.encode_utf16().cmp(b.dimension.encode_utf16()));
        let mut pairs = choices.windows(2);
        let is_once = pairs.all(|pair| pair[0].dimension != pair[1].dimension);
        is_once.then(|| {
            json!({
                "accountId": js::trim(account),
                "batchId": js::trim(batch),
                "rowId": js::trim(row),
                "expectedRowVersion": self.version,
                "expectedRowFingerprint": self.fingerprint,
                "catalogItemId": self.item,
                "selectedOptions": choices_json(&choices),
                "storageLocationId": self.location,
            })
        })
    }
}

/// `isImportRowVersion`, of a day the calendar has.
fn is_version(text: &str) -> bool {
    let shape = "0000-00-00T00:00:00.000000Z".bytes();
    let is_shaped = text.len() == shape.len()
        && text.bytes().zip(shape).all(|(byte, like)| match like {
            b'0' => byte.is_ascii_digit(),
            like => byte == like,
        });
    let part = |from: usize, to: usize| text[from..to].parse::<i64>().unwrap_or(0);
    is_shaped && {
        let (year, month, day) = (part(0, 4), part(5, 7), part(8, 10));
        let is_day = year > 0 && (1..=12).contains(&month);
        let is_day = is_day && (1..=time::days_in_month(year, month)).contains(&day);
        let is_midnight = &text[11..26] == "24:00:00.000000";
        let is_time = part(11, 13) < 24 && part(14, 16) < 60 && part(17, 19) < 60;
        is_day && (is_time || is_midnight)
    }
}

/// `isImportRowFingerprint`
fn is_fingerprint(text: &str) -> bool {
    let is_control = |c: char| c < ' ' || c == '\u{7f}';
    (1..=LONGEST_FINGERPRINT).contains(&js::length(text)) && !text.contains(is_control)
}

/// `POST /import-batches/{id}/rows/{rowId}/resolve`
pub async fn resolve(dbs: [&Pool; 2], call: Call) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let [batch, row] = ["id", "rowId"].map(|name| call.params.get(name).to_owned());
    let attempt = mutations::attempt(call.header(mutations::NAMED));
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body),
        // One that is too large is told as such.
        Err(unread) if unread.status == StatusCode::PAYLOAD_TOO_LARGE => return Ok(unread),
        Err(_) => None,
    };
    let fix = match Fix::read(&body.unwrap_or_default()) {
        Ok(fix) => fix,
        Err(code) => return Ok(conflict(code)),
    };
    let Some(attempt) = attempt else {
        return Ok(conflict(INVALID));
    };
    let account = &caller.account_id;
    let Some(intent) = fix.intent([account, &batch, &row]) else {
        return Ok(refused(TWICE));
    };
    let step = Step {
        path: "",
        family: "import-resolve-row",
        target: &row,
        intent,
    };
    let mut making = Making::new(dbs, &caller, call.trace, Some(&attempt), &call.commits, 0);
    let done = async {
        loop {
            let mut work = making.begin().await?;
            let done = make(&mut work, &step, [account, &batch, &row], &fix).await;
            if making.finish(work, done).await?.is_some() {
                return Ok::<_, Stop>(());
            }
        }
    };
    match done.await {
        Ok(()) => told(dbs[0], account, &batch).await,
        Err(Stop::Refused(why)) if why == mutations::ANOTHER => Ok(conflict(REUSED)),
        Err(stop) => stop.answer(),
    }
}

/// The whole file as it is now, and the first of its rows that waits for its seller.
async fn told(db: &Pool, account: &str, batch: &str) -> Result<Answer, Failed> {
    let Some(mut batch) = imports::whole(db, account, batch).await? else {
        return Ok(conflict(NOT_FOUND));
    };
    let mut rows = batch["rows"].as_array().into_iter().flatten();
    let next = rows.find(|row| row["needs_seller"] == true);
    let next = next.map(|row| row["row_id"].clone()).unwrap_or_default();
    batch.insert("next_needs_seller_row_id".into(), next);
    Ok(Answer::ok(Value::Object(batch)))
}

async fn make(
    work: &mut Work<'_>,
    step: &Step<'_>,
    [account, batch, row]: [&str; 3],
    fix: &Fix,
) -> Result<(), Stop> {
    if work.accept(step).await?.is_some() {
        return Ok(());
    }
    change(work.session(), [account, batch, row], fix).await?;
    let told = json!({ "batchId": batch, "rowId": row });
    work.complete(step, &told).await
}

/// `decide` of `resolveBatchRow`.
async fn change(
    session: &mut Session,
    [account, id, row]: [&str; 3],
    fix: &Fix,
) -> Result<(), Stop> {
    let batch = read(session, &imports::HEAD, &[bind(&id), bind(&account)]).await?;
    let row = read(session, ROW, &[bind(&id), bind(&row)]).await?;
    let found = batch.into_iter().next().zip(row.into_iter().next());
    let (batch, row) = found.ok_or_else(|| stopped(NOT_FOUND))?;
    if !batch["connector_shadow"].is_null() {
        return Err(Stop::refused(EVIDENCE));
    }
    if row["status"] == "committed" {
        return Err(stopped(COMMITTED));
    }
    if !OPEN.contains(&text(&batch, "status")?) {
        return Err(stopped(CLOSED));
    }
    // One that was stored before rows had one is never told apart from another.
    if row["row_fingerprint"] == "" {
        return Err(stopped(NO_FACTS));
    }
    let source = text(&batch, "source_key")?;
    let mode = Mode::read(text(&row, "quantity_mode")?).ok_or_else(rows::unread)?;
    let picked = picked(&batch, &row, fix)?;
    let time::Parsed::Ms(ms) = time::parse(&now()) else {
        return Err(Failed("a clock that tells no time".into()).into());
    };
    let import = Import {
        mode,
        native: adapters::is_native(source),
        now: ms,
    };
    let mut records = Stored { session, account };
    let read = validate(&picked, import, Some(&fix.choices), &mut records).await?;
    let target = whole(&read)?;
    if mode == Mode::Replace {
        clear(session, [account, id], &row, &target, &read).await?;
    }
    store(session, [account, id], &row, (&picked, mode, &read), fix).await?;
    if source == "native-csv" {
        map(session, account, &target[0], &read).await?;
    }
    session.query(statements::COUNTS, &[bind(&id)]).await?;
    Ok(())
}

/// `rowForManualResolution`: the row read again from its columns, with what its seller picked.
fn picked(batch: &Row, row: &Row, fix: &Fix) -> Result<SourceRow, Stop> {
    let raw = row["raw_row"].as_object().into_iter().flatten();
    let raw = raw.map(|(name, value)| Some((name.as_str(), value.as_str()?)));
    let raw: Vec<_> = raw.collect::<Option<_>>().ok_or_else(rows::unread)?;
    let skipped = raw.iter().find(|(name, _)| *name == "importSkipReason");
    if let Some((_, reason)) = skipped.filter(|(_, reason)| !reason.is_empty()) {
        let is_custom = *reason == adapters::CUSTOM;
        return Err(Stop::refused(if is_custom { CUSTOM } else { LEFT_OUT }));
    }
    let number = row["row_number"].as_i64();
    let number = number.and_then(|number| i32::try_from(number).ok());
    let number = number.ok_or_else(rows::unread)?;
    let place = batch["default_storage_location_id"].as_str();
    let source = text(batch, "source_key")?;
    let read = adapters::normalize(source, number, &raw, place);
    let mut picked = read.map_err(|unread| match unread {
        Unread::Row(why) => Stop::refused(why),
        Unread::Source => rows::unread().into(),
    })?;
    let Fix { item, location, .. } = fix;
    adapters::set(&mut picked.values, "catalogItemId", item.clone());
    adapters::set(&mut picked.values, "storageLocationId", location.clone());
    picked.fingerprint += &format!("|review:{item}:{location}");
    Ok(picked)
}

/// The stock a row goes to, once nothing is left to correct.
fn whole(read: &Validated) -> Result<Target, Stop> {
    let incomplete = |why: &str| Stop::refused(format!("Import row fix is incomplete: {why}"));
    match (&read.item, &read.product, &read.location) {
        (Some(item), Some(product), location) if read.errors.is_empty() => {
            let location = location.as_ref();
            let location = location.ok_or_else(|| incomplete("Storage location was not found."))?;
            Ok([item, product, location].map(String::clone))
        }
        _ => Err(incomplete(&read.errors.join(" "))),
    }
}

/// Refuses a row that sets stock where, beside the file's other rows for it, nobody can tell to what.
async fn clear(
    session: &mut Session,
    [account, batch]: [&str; 2],
    row: &Row,
    target: &Target,
    read_as: &Validated,
) -> Result<(), Stop> {
    let id = text(row, "row_id")?;
    let [item, product, location] = target;
    let binds = [
        bind(&batch),
        bind(&id),
        bind(item),
        bind(product),
        bind(location),
    ];
    let mut same = read(session, SAME_STOCK, &binds).await?;
    let mut own = row.clone();
    for (name, value) in [
        ("catalog_item_id", json!(item)),
        ("product_id", json!(product)),
        ("storage_location_id", json!(location)),
        ("status", json!(read_as.status())),
        ("set_quantity", json!(read_as.quantity.set)),
    ] {
        own.insert(name.into(), value);
    }
    same.push(own);
    let settings = same.iter().map(setting).collect::<Result<Vec<_>, _>>();
    let settings = settings.map_err(|_| rows::unread())?.into_iter().flatten();
    let settings: Vec<_> = settings.map(|(_, setting)| setting).collect();
    let mut stock = entries(session, account, [target]).await?;
    let stock = stock.remove(target).unwrap_or_default();
    let Some(Plan::Refuse { message, graded }) = plan(&settings, &stock).remove(id) else {
        return Ok(());
    };
    // The fix is not stored yet, so another row of the same Product says whether it is graded.
    let other = settings.iter().find(|other| other.id != id);
    let other = other.map_or(id, |other| &other.id);
    let is_graded = graded.is_some() && !are_graded(session, batch, &[other]).await?.is_empty();
    Err(Stop::refused(
        graded.filter(|_| is_graded).unwrap_or(message),
    ))
}

async fn store(
    session: &mut Session,
    [account, batch]: [&str; 2],
    row: &Row,
    (picked, mode, read): (&SourceRow, Mode, &Validated),
    fix: &Fix,
) -> Result<(), Stop> {
    let reference = read.reference.as_ref();
    let reference = reference.map(|reference| js::stringify(&reference.json()));
    let choices = js::stringify(&choices_json(&read.choices));
    let (id, status, mode) = (text(row, "row_id")?, read.status(), mode.as_str());
    let terms = &read.terms;
    let binds = [
        bind(&id),
        bind(&status),
        bind(&reference),
        bind(&picked.fingerprint),
        bind(&mode),
        (&read.quantity.delta as _, Type::INT4),
        (&read.quantity.set, Type::INT4),
        bind(&terms.source_price),
        bind(&read.item),
        bind(&read.product),
        bind(&choices),
        bind(&read.location),
        (&read.total, Type::INT4),
        bind(&terms.acquired_at),
        bind(&terms.cost),
        bind(&read.sku),
        bind(&terms.price),
        (&terms.cap, Type::INT4),
        bind(&read.note),
        bind(&batch),
        bind(&fix.version),
        bind(&fix.fingerprint),
        bind(&account),
    ];
    if session.execute(STORE, &binds).await? == 1 {
        Ok(())
    } else {
        Err(stopped(CHANGED))
    }
}

/// `persistAccountSkuMapping`: what the seller's own SKU names from now on.
async fn map(
    session: &mut Session,
    account: &str,
    item: &str,
    read_as: &Validated,
) -> Result<(), Stop> {
    let Some(sku) = &read_as.sku else {
        return Ok(());
    };
    let normal = sku.to_lowercase();
    let known = read(session, MAPPED, &[bind(&account), bind(&normal)]).await?;
    let (sql, id) = match known.as_slice() {
        [] => (MAP, create_id("sku_map")),
        [known] => (MAP_AGAIN, text(known, "mapping_id")?.to_owned()),
        known => {
            let known = known.iter().map(mapping).collect::<Result<Vec<_>, _>>()?;
            return Err(Stop::refused(ambiguous(sku, &known)));
        }
    };
    let choices = js::stringify(&choices_json(&read_as.choices));
    let binds = [
        bind(&id),
        bind(&account),
        bind(sku),
        bind(&normal),
        bind(&item),
        bind(&choices),
    ];
    session.execute(sql, &binds).await?;
    Ok(())
}

/// One seller's records, read in the transaction that keeps what they say.
struct Stored<'a> {
    session: &'a mut Session,
    account: &'a str,
}

impl Stored<'_> {
    async fn first(&mut self, sql: &str, binds: &[Param<'_>]) -> Result<Option<Row>, Stop> {
        Ok(read(self.session, sql, binds).await?.into_iter().next())
    }
}

impl Records for Stored<'_> {
    type Error = Stop;

    async fn links(&mut self, skus: &[String]) -> Result<Vec<Link>, Stop> {
        if skus.is_empty() {
            return Ok(Vec::new());
        }
        let binds = [bind(&self.account), (&skus as _, Type::TEXT_ARRAY)];
        let found = read(self.session, statements::LINKS, &binds).await?;
        let link = |row: &Row| {
            let named = |name: &str| row[name].as_str().map(str::to_owned);
            Ok(Link {
                sku: text(row, "sku_id")?.into(),
                state: text(row, "state")?.into(),
                reason: named("reason"),
                ignored: row["ignored"] == true,
                item: named("catalog_item_id"),
                product: named("product_id"),
                choices: read_choices(&row["selected_options"]),
                readable: row["readable"] != false,
                unread: row["unread"] == true,
            })
        };
        found.iter().map(link).collect()
    }

    async fn by_barcode(&mut self, gtin: &str) -> Result<Option<String>, Stop> {
        item(self.first(statements::BY_BARCODE, &[bind(&gtin)]).await?)
    }

    async fn by_sku(&mut self, sku: &str) -> Result<Vec<Mapping>, Stop> {
        let sku = js::trim(sku).to_lowercase();
        let binds = [bind(&self.account), bind(&sku)];
        let found = read(self.session, statements::BY_SKU, &binds).await?;
        found.iter().map(mapping).collect()
    }

    async fn by_product(&mut self, of: &Reference) -> Result<Option<Mapping>, Stop> {
        let binds = [bind(&of.provider), bind(&of.key)];
        let found = self.first(statements::BY_PRODUCT, &binds).await?;
        found.as_ref().map(mapping).transpose()
    }

    async fn by_item(&mut self, of: &Reference) -> Result<Option<String>, Stop> {
        let binds = [bind(&of.provider), bind(&of.key)];
        item(self.first(statements::BY_ITEM, &binds).await?)
    }

    async fn item(&mut self, id: &str) -> Result<Option<Item>, Stop> {
        let found = self.first(statements::ITEM, &[bind(&id)]).await?;
        Ok(found.map(|row| Item {
            active: row["status"] == "active",
            schema: Schema::read(&row["product_schema"]),
        }))
    }

    async fn locations(&mut self) -> Result<Vec<(String, String)>, Stop> {
        let found = read(self.session, statements::LOCATIONS, &[bind(&self.account)]).await?;
        let place = |row: &Row| {
            let id = text(row, "storage_location_id")?;
            Ok((id.to_owned(), text(row, "name")?.to_owned()))
        };
        found.iter().map(place).collect()
    }

    async fn archived(&mut self, location: &str) -> Result<Option<bool>, Stop> {
        let account = self.account;
        let binds = [bind(&location), bind(&account)];
        let found = self.first(statements::ARCHIVED, &binds).await?;
        Ok(found.map(|row| row["is_archived"] == true))
    }
}

fn item(found: Option<Row>) -> Result<Option<String>, Stop> {
    let id = |row: &Row| Ok(text(row, "catalog_item_id")?.to_owned());
    found.as_ref().map(id).transpose()
}

fn mapping(row: &Row) -> Result<Mapping, Stop> {
    let item = text(row, "catalog_item_id")?.to_owned();
    Ok((item, read_choices(&row["selected_options"])))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VERSION: &str = "2026-12-01T10:00:00.123456Z";

    fn body(change: Value) -> Value {
        let mut body = json!({
            "catalogItemId": " cat_1 ",
            "selectedOptions": [{ "dimensionId": "b", "optionId": "2" }, { "dimensionId": " a ", "optionId": " 1" }],
            "storageLocationId": "loc_1",
            "expectedRowVersion": VERSION,
            "expectedRowFingerprint": "native-csv|1",
        });
        for (name, value) in change.as_object().unwrap() {
            body[name] = value.clone();
        }
        body
    }

    #[test]
    fn a_fix_says_all_it_has_to_and_nothing_else() {
        let fix = Fix::read(&body(json!({}))).unwrap();
        assert_eq!((&*fix.item, &*fix.location), ("cat_1", "loc_1"));
        // A row is matched to the options as they were sent.
        assert_eq!(fix.choices[1].dimension, " a ");
        let long = "x".repeat(257);
        let choice = |id: &str| json!([{ "dimensionId": id, "optionId": "1" }]);
        let many: Vec<Value> = vec![choice("a")[0].clone(); 65];
        for change in [
            json!({ "catalogItemId": null }),
            json!({ "catalogItemId": long }),
            json!({ "storageLocationId": 1 }),
            json!({ "accountId": "acc_1" }),
            json!({ "selectedOptions": {} }),
            json!({ "selectedOptions": ["a"] }),
            json!({ "selectedOptions": choice("") }),
            json!({ "selectedOptions": choice(&long) }),
            json!({ "selectedOptions": [{ "dimensionId": "a" }] }),
            json!({ "selectedOptions": [{ "dimensionId": "a", "optionId": "1", "label": "x" }] }),
            json!({ "selectedOptions": many, "expectedRowVersion": "" }),
        ] {
            assert_eq!(Fix::read(&body(change.clone())), Err(INVALID), "{change}");
        }
        let mut less = body(json!({}));
        less.as_object_mut().unwrap().remove("selectedOptions");
        for body in [less, Value::Null, json!([])] {
            assert_eq!(Fix::read(&body), Err(INVALID), "{body}");
        }
        for (change, code) in [
            (json!({ "expectedRowVersion": "" }), NO_FACTS),
            (
                json!({ "expectedRowVersion": 1, "expectedRowFingerprint": "" }),
                NO_FACTS,
            ),
            (json!({ "expectedRowVersion": null }), BAD_FACTS),
            (json!({ "expectedRowFingerprint": "a\u{7f}" }), BAD_FACTS),
            (json!({ "expectedRowFingerprint": "a\nb" }), BAD_FACTS),
            (
                json!({ "expectedRowFingerprint": "x".repeat(2_049) }),
                BAD_FACTS,
            ),
        ] {
            assert_eq!(Fix::read(&body(change.clone())), Err(code), "{change}");
        }
    }

    #[test]
    fn a_version_is_a_time_there_was() {
        for (version, is_one) in [
            (VERSION, true),
            ("2024-02-29T23:59:59.999999Z", true),
            ("2026-12-01T24:00:00.000000Z", true),
            ("2026-12-01T24:00:00.000001Z", false),
            ("2026-02-29T10:00:00.000000Z", false),
            ("0000-01-01T10:00:00.000000Z", false),
            ("2026-13-01T10:00:00.000000Z", false),
            ("2026-12-01T10:60:00.000000Z", false),
            ("2026-12-01T10:00:00.123Z", false),
            ("2026-12-01T10:00:00.123456+", false),
            ("2026-12-01T10:00:00.12345\u{e9}", false),
        ] {
            assert_eq!(is_version(version), is_one, "{version}");
        }
    }

    #[test]
    fn a_fix_is_known_again_whatever_order_its_options_have() {
        let of = ["acc_1", "imb_1", "imr_1_1"];
        let fix = Fix::read(&body(json!({}))).unwrap();
        let intent = fix.intent(of).unwrap();
        assert_eq!(
            intent["selectedOptions"],
            json!([{ "dimensionId": "a", "optionId": "1" }, { "dimensionId": "b", "optionId": "2" }])
        );
        assert_eq!(intent["expectedRowVersion"], VERSION);
        let twice = json!([{ "dimensionId": "a", "optionId": "1" }, { "dimensionId": "a ", "optionId": "2" }]);
        let twice = Fix::read(&body(json!({ "selectedOptions": twice }))).unwrap();
        assert_eq!(twice.intent(of), None);
    }

    #[test]
    fn a_refusal_says_whether_the_row_is_to_be_looked_at_again() {
        let told = |code| {
            let told = conflict(code);
            (told.status.as_u16(), told.body["error"]["code"].clone())
        };
        for code in [INVALID, NO_FACTS, BAD_FACTS] {
            assert_eq!(told(code), (400, code.into()));
        }
        for code in [CHANGED, COMMITTED, NOT_FOUND, CLOSED, REUSED] {
            assert_eq!(told(code), (409, code.into()));
        }
        assert_eq!(conflict(INVALID).body["error"]["message"], NOT_A_FIX);
    }
}
