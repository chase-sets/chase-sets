//! The leased Catalog Product Contents projection replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored resolved fact
//! goes through the incumbent's `replaceResolvedProductContents` in its
//! ambient mode: the container's advisory lock, its version guard over the
//! container's stored stream, then the delete and one upsert per line, with
//! the values node-postgres would bind. See the README for what it does not
//! cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-product-contents-projection";
pub const PROJECTION: &str = "catalog-product-contents-projection";
pub const CHECKPOINT: &str = "catalog-product-contents-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-product-contents-projection";
pub const RESOLVED: &str = "catalog.product-contents.resolved";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [RESOLVED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["catalog_resolved_product_contents"];
pub const TRUNCATE: &str = "TRUNCATE TABLE catalog_resolved_product_contents";
/// The container's Product Contents stream: the prefix and its trimmed id.
pub const STREAM_PREFIX: &str = "catalog.product-contents-";
/// The advisory lock's key: the prefix and the untrimmed id.
pub const LOCK_PREFIX: &str = "catalog.product-contents:";
/// `EVENT_STORE_READ_PAGE_SIZE_MAX`, the page `readCompleteStream` requests.
pub const STREAM_PAGE: i64 = 500;

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "catalog",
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
    rejected: "catalog product contents mutation rejected",
    interrupted: "catalog product contents transaction interrupted",
};

/// `shouldWriteResolvedProductContents`'s lock.
pub const LOCK_SQL: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
/// The event store's `readStream` over the columns the guard reads, in the
/// projection's transaction as `readStreamInTransaction` reads it.
pub const STREAM_SQL: &str = "SELECT stream_version, event_type, payload, metadata FROM event_store_events WHERE stream_id = $1 AND stream_version >= $2 ORDER BY stream_version ASC LIMIT $3";
/// `replaceResolvedProductContentsRows`'s first statement.
pub const DELETE_SQL: &str = r#"DELETE FROM catalog_resolved_product_contents
     WHERE container_catalog_item_id = $1
       AND (
         (container_product_id IS NULL AND $2::text IS NULL)
         OR container_product_id = $2
       )"#;
/// Its statement for each line.
pub const UPSERT_SQL: &str = r#"INSERT INTO catalog_resolved_product_contents (
         line_id,
         container_catalog_item_id,
         container_selected_options,
         container_product_id,
         contained_catalog_item_id,
         contained_selected_options,
         contained_product_id,
         quantity,
         content_type_id,
         content_type_display_name,
         content_type_discovery_search_weight,
         inclusion_policy_id,
         inclusion_policy_display_name,
         provenance,
         resolution_status,
         target_lifecycle_status,
         resolved_fact_hash,
         resolver_version,
         resolved_at,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, now())
       ON CONFLICT (line_id) DO UPDATE SET
         container_catalog_item_id = EXCLUDED.container_catalog_item_id,
         container_selected_options = EXCLUDED.container_selected_options,
         container_product_id = EXCLUDED.container_product_id,
         contained_catalog_item_id = EXCLUDED.contained_catalog_item_id,
         contained_selected_options = EXCLUDED.contained_selected_options,
         contained_product_id = EXCLUDED.contained_product_id,
         quantity = EXCLUDED.quantity,
         content_type_id = EXCLUDED.content_type_id,
         content_type_display_name = EXCLUDED.content_type_display_name,
         content_type_discovery_search_weight = EXCLUDED.content_type_discovery_search_weight,
         inclusion_policy_id = EXCLUDED.inclusion_policy_id,
         inclusion_policy_display_name = EXCLUDED.inclusion_policy_display_name,
         provenance = EXCLUDED.provenance,
         resolution_status = EXCLUDED.resolution_status,
         target_lifecycle_status = EXCLUDED.target_lifecycle_status,
         resolved_fact_hash = EXCLUDED.resolved_fact_hash,
         resolver_version = EXCLUDED.resolver_version,
         resolved_at = EXCLUDED.resolved_at,
         updated_at = EXCLUDED.updated_at"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: an id
    /// that is not a string or is blank, selected options it cannot
    /// normalize, lines it cannot iterate, or a line whose members it cannot
    /// read. Its strict-per-stream policy quarantines the stream, and so does
    /// this port.
    Poison(&'static str),
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly as text. The incumbent sends its
    /// node-postgres array literal; this port does not build it, so it stalls
    /// the group until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly as text. The incumbent sends
    /// `JSON.stringify` of the object in the key order its jsonb payload
    /// parsed to; this port does not reproduce that order, so it stalls.
    ObjectBind(&'static str),
    /// A selected dimension id outside printable ASCII. The incumbent sorts
    /// selections by dimension with `localeCompare`, whose collation this port
    /// does not reproduce beyond printable ASCII, so it stalls. Option ids are
    /// only compared for equality, since a dimension appears once.
    Selection,
    /// The container's stored stream is not one the incumbent's complete
    /// read accepts: a payload that is not an object, metadata that is
    /// neither an object nor null, or versions that are not contiguous from
    /// 1. The incumbent throws an event store error there; this port stalls.
    History,
}

/// One normalized selected option: its trimmed dimension and option ids.
pub type Pair = (String, String);

/// What the guard locks and reads for a fact.
#[derive(Debug, PartialEq, Eq)]
pub struct Target {
    /// The advisory lock key, over the untrimmed container id.
    pub lock: String,
    /// The container's stream id, over the trimmed container id.
    pub stream: String,
    /// The fact's normalized selection; `None` when it has none.
    pub selection: Option<Vec<Pair>>,
}

/// One stored event of the container's stream, as the guard reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct Stored {
    pub version: i64,
    pub kind: String,
    pub payload: Value,
}

/// The fact's payload, or `Stop::Data` for a row the page read refuses.
pub fn data(row: &Fact) -> Result<&Map<String, Value>, Stop> {
    row.payload.as_object().ok_or(Stop::Data)
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`. An
/// array or object is refused (see `Stop`).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(other) => Some(js::stringify(other)),
    })
}

/// `jsonOrNull`: undefined and null bind NULL, anything else its
/// `JSON.stringify` text. The jsonb column parses it, so key order does not
/// matter.
fn json_or_null(value: Option<&Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => None,
        Some(value) => Some(js::stringify(value)),
    }
}

/// JavaScript truthiness of a parsed JSON value.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `normalizeOptionalSelectedOptions` as the guard calls it, after `?? undefined`:
/// a missing or null selection is none. Anything but an array of objects
/// whose two ids are strings throws, and so does a repeated dimension. The
/// incumbent sorts the trimmed pairs by dimension with `localeCompare` only to
/// compare them, so for dimension ids in printable ASCII, where that collation
/// tells every two distinct ids apart, comparing the sorted pairs is comparing
/// them as sets.
pub fn selection(value: Option<&Value>) -> Result<Option<Vec<Pair>>, Stop> {
    let entries = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Array(entries)) => entries,
        Some(_) => return Err(Stop::Poison("selected options are not an array")),
    };
    let mut pairs = Vec::with_capacity(entries.len());
    for entry in entries {
        let (Some(Value::String(dimension)), Some(Value::String(option))) =
            (entry.get("dimensionId"), entry.get("optionId"))
        else {
            return Err(Stop::Poison("a selected option is not a pair of ids"));
        };
        let (dimension, option) = (js::trim(dimension), js::trim(option));
        if !dimension.is_empty() && !option.is_empty() {
            pairs.push((dimension.to_owned(), option.to_owned()));
        }
    }
    for (i, (dimension, _)) in pairs.iter().enumerate() {
        if pairs[..i].iter().any(|(earlier, _)| earlier == dimension) {
            return Err(Stop::Poison("a dimension is selected twice"));
        }
    }
    let printable = |s: &str| s.bytes().all(|b| (0x20..=0x7e).contains(&b));
    if !pairs.iter().all(|(dimension, _)| printable(dimension)) {
        return Err(Stop::Selection);
    }
    pairs.sort_unstable();
    Ok(Some(pairs))
}

/// The guard's lock key, stream and selection. A container id that is not a
/// string throws in `normalizeRequiredId` (after the lock, which the rolled
/// back transaction releases), as does a blank one; the selection is
/// normalized first. Its throw comes first, then the id's, and only then a
/// selection this port stalls on, since the incumbent throws on the id there.
pub fn target(data: &Map<String, Value>) -> Result<Target, Stop> {
    let selection = selection(data.get("containerSelectedOptions"));
    if let Err(Stop::Poison(reason)) = selection {
        return Err(Stop::Poison(reason));
    }
    let Some(Value::String(item)) = data.get("containerCatalogItemId") else {
        return Err(Stop::Poison("the container id is not a string"));
    };
    let trimmed = js::trim(item);
    if trimmed.is_empty() {
        return Err(Stop::Poison("the container id is blank"));
    }
    Ok(Target {
        lock: format!("{LOCK_PREFIX}{item}"),
        stream: format!("{STREAM_PREFIX}{trimmed}"),
        selection: selection?,
    })
}

/// One page of the stored stream as `readCompleteStream` accepts it: each row
/// `(version, type, payload, metadata)` continues contiguously from `from`,
/// with a payload object and metadata that is an object or null.
pub fn page(rows: Vec<(i64, String, Value, Value)>, from: i64) -> Result<Vec<Stored>, Stop> {
    rows.into_iter()
        .enumerate()
        .map(|(i, (version, kind, payload, metadata))| {
            let contiguous = i64::try_from(i).is_ok_and(|i| from.checked_add(i) == Some(version));
            if !contiguous || !payload.is_object() || !(metadata.is_object() || metadata.is_null())
            {
                return Err(Stop::History);
            }
            Ok(Stored {
                version,
                kind,
                payload,
            })
        })
        .collect()
}

/// `shouldWriteResolvedProductContents` after its stream read: the latest
/// stored resolved fact with the same selection, visited from the newest,
/// decides; the fact is written unless that one is newer than it. Each
/// visited resolved fact's selection is normalized, so one the incumbent
/// cannot normalize throws before an older match is reached. One with a
/// dimension id outside printable ASCII cannot equal the fact's own, whose
/// dimension ids are all printable, so the visit goes on to older facts.
pub fn writes(target: &Target, history: &[Stored], version: i64) -> Result<bool, Stop> {
    for stored in history.iter().rev() {
        if stored.kind != RESOLVED {
            continue;
        }
        let Value::Object(payload) = &stored.payload else {
            return Err(Stop::History);
        };
        match selection(payload.get("containerSelectedOptions")) {
            Ok(stored_selection) if stored_selection == target.selection => {
                return Ok(stored.version <= version);
            }
            Ok(_) | Err(Stop::Selection) => {}
            Err(stop) => return Err(stop),
        }
    }
    Ok(true)
}

/// A written fact's statements: the delete, then each line's upsert. The
/// incumbent runs the delete before it iterates the lines and runs each upsert
/// before it reads the next line, so a throw anywhere in the fact rolls back
/// what ran before it and quarantines the stream. This port plans them all
/// before running any: a throw anywhere outranks a bind it stalls on, and the
/// first stall decides only when nothing throws.
pub fn statements(data: &Map<String, Value>) -> Result<Vec<Statement>, Stop> {
    let mut planned = vec![delete(data)];
    match lines(data) {
        Ok(lines) => planned.extend(lines.iter().map(|line| upsert(data, line))),
        Err(stop) => planned.push(Err(stop)),
    }
    let mut stall = None;
    let mut ready = Vec::with_capacity(planned.len());
    for step in planned {
        match step {
            Ok(statement) => ready.push(statement),
            Err(Stop::Poison(reason)) => return Err(Stop::Poison(reason)),
            Err(stop) => {
                stall.get_or_insert(stop);
            }
        }
    }
    stall.map_or(Ok(ready), Err)
}

/// The delete of the container's rows for its product, over the untrimmed id.
pub fn delete(data: &Map<String, Value>) -> Result<Statement, Stop> {
    Ok(Statement {
        sql: DELETE_SQL,
        values: vec![
            bind(data.get("containerCatalogItemId"), "containerCatalogItemId")?,
            bind(data.get("containerProductId"), "containerProductId")?,
        ],
    })
}

/// The lines `for...of` visits after the delete: an array's members. An empty
/// string visits none; any other string visits characters whose members
/// cannot be read (see `upsert`), and anything else is not iterable.
pub fn lines(data: &Map<String, Value>) -> Result<&[Value], Stop> {
    match data.get("lines") {
        Some(Value::Array(lines)) => Ok(lines),
        Some(Value::String(s)) if s.is_empty() => Ok(&[]),
        Some(Value::String(_)) => Err(Stop::Poison("a line is not an object")),
        _ => Err(Stop::Poison("the lines are not iterable")),
    }
}

/// One line's upsert. The incumbent builds the whole bind list before the
/// query, so its throws decide first: a null line, and a line with no
/// content type display name whose content type id is not a string (the
/// English fallback trims it). A primitive or array line has no display name
/// and no string content type id, so it throws there too.
pub fn upsert(data: &Map<String, Value>, line: &Value) -> Result<Statement, Stop> {
    let Value::Object(line) = line else {
        return Err(Stop::Poison("a line is not an object"));
    };
    let display = match line.get("contentTypeDisplayName") {
        None | Some(Value::Null) => {
            let Some(Value::String(id)) = line.get("contentTypeId") else {
                return Err(Stop::Poison("a line has no content type name"));
            };
            let english = js::trim(id);
            let mut values = Map::new();
            if !english.is_empty() {
                values.insert("en".into(), Value::String(english.into()));
            }
            let mut map = Map::new();
            map.insert("defaultLocale".into(), Value::String("en".into()));
            map.insert("values".into(), Value::Object(values));
            js::stringify(&Value::Object(map))
        }
        Some(name) => js::stringify(name),
    };
    let member = |name: &'static str| bind(line.get(name), name);
    let policy = line.get("inclusionPolicyDisplayName");
    Ok(Statement {
        sql: UPSERT_SQL,
        values: vec![
            member("lineId")?,
            member("containerCatalogItemId")?,
            json_or_null(line.get("containerSelectedOptions")),
            member("containerProductId")?,
            member("containedCatalogItemId")?,
            json_or_null(line.get("containedSelectedOptions")),
            member("containedProductId")?,
            member("quantity")?,
            member("contentTypeId")?,
            Some(display),
            member("contentTypeDiscoverySearchWeight")?,
            member("inclusionPolicyId")?,
            truthy(policy).then(|| js::stringify(policy.unwrap_or(&Value::Null))),
            // JSON.stringify(undefined) is undefined, which binds NULL.
            line.get("provenance").map(js::stringify),
            member("resolutionStatus")?,
            member("targetLifecycleStatus")?,
            bind(data.get("resolvedFactHash"), "resolvedFactHash")?,
            bind(data.get("resolverVersion"), "resolverVersion")?,
            bind(data.get("resolvedAt"), "resolvedAt")?,
        ],
    })
}
