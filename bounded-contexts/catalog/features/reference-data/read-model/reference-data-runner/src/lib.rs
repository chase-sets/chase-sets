//! The leased Catalog reference data projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored reference type or record fact
//! becomes the write of the incumbent `buildReferenceDataProjectionHandlers`,
//! with the values node-postgres would bind, followed by the Catalog admin
//! invalidation patch its `withCatalogAdminRealtimeInvalidation` wrappers
//! record. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod text;

pub const SUBSCRIPTION: &str = "catalog.catalog-reference-data-projection";
pub const PROJECTION: &str = "catalog-reference-data-projection";
pub const CHECKPOINT: &str = "catalog-reference-data-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-reference-data-projection";
pub const RECORD_ARCHIVED: &str = "catalog.reference-record.archived";
pub const RECORD_CREATED: &str = "catalog.reference-record.created";
pub const RECORD_DEPRECATED: &str = "catalog.reference-record.deprecated";
pub const RECORD_PUBLISHED: &str = "catalog.reference-record.published";
pub const RECORD_REVISED: &str = "catalog.reference-record.revised";
pub const TYPE_ARCHIVED: &str = "catalog.reference-type.archived";
pub const TYPE_CREATED: &str = "catalog.reference-type.created";
pub const TYPE_DEPRECATED: &str = "catalog.reference-type.deprecated";
pub const TYPE_PUBLISHED: &str = "catalog.reference-type.published";
pub const TYPE_REVISED: &str = "catalog.reference-type.revised";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 10] = [
    RECORD_ARCHIVED,
    RECORD_CREATED,
    RECORD_DEPRECATED,
    RECORD_PUBLISHED,
    RECORD_REVISED,
    TYPE_ARCHIVED,
    TYPE_CREATED,
    TYPE_DEPRECATED,
    TYPE_PUBLISHED,
    TYPE_REVISED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The handlers' prefixes for `extractIdFromStreamId`.
pub const TYPE_STREAM_PREFIX: &str = "catalog.reference-type-";
pub const RECORD_STREAM_PREFIX: &str = "catalog.reference-record-";
/// The admin surfaces the two wrappers invalidate.
pub const TYPE_SURFACE: &str = "reference-types";
pub const RECORD_SURFACE: &str = "reference-records";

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
    rejected: "catalog reference data mutation rejected",
    interrupted: "catalog reference data transaction interrupted",
};

/// The type created handler's upsert, as a draft.
pub const TYPE_CREATED_SQL: &str = r#"INSERT INTO catalog_reference_types (
           reference_type_id, key, name_i18n, name, description_i18n, description, attribute_keys, status, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', $8)
         ON CONFLICT (reference_type_id) DO UPDATE SET
           key = EXCLUDED.key,
           name_i18n = EXCLUDED.name_i18n,
           name = EXCLUDED.name,
           description_i18n = EXCLUDED.description_i18n,
           description = EXCLUDED.description,
           attribute_keys = EXCLUDED.attribute_keys,
           updated_at = EXCLUDED.updated_at"#;
pub const TYPE_REVISED_SQL: &str = r#"UPDATE catalog_reference_types
         SET key = $2,
             name_i18n = $3,
             name = $4,
             description_i18n = $5,
             description = $6,
             attribute_keys = $7,
             updated_at = $8
         WHERE reference_type_id = $1"#;
/// The record created handler's upsert, as a draft.
pub const RECORD_CREATED_SQL: &str = r#"INSERT INTO catalog_reference_records (
           reference_record_id,
           type_key,
           key,
           name_i18n,
           name,
           description_i18n,
           description,
           attributes,
           relationships,
           status,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'draft', $10)
         ON CONFLICT (reference_record_id) DO UPDATE SET
           type_key = EXCLUDED.type_key,
           key = EXCLUDED.key,
           name_i18n = EXCLUDED.name_i18n,
           name = EXCLUDED.name,
           description_i18n = EXCLUDED.description_i18n,
           description = EXCLUDED.description,
           attributes = EXCLUDED.attributes,
           relationships = EXCLUDED.relationships,
           updated_at = EXCLUDED.updated_at"#;
pub const RECORD_REVISED_SQL: &str = r#"UPDATE catalog_reference_records
         SET type_key = $2,
             key = $3,
             name_i18n = $4,
             name = $5,
             description_i18n = $6,
             description = $7,
             attributes = $8,
             relationships = $9,
             updated_at = $10
         WHERE reference_record_id = $1"#;
pub const TYPE_STATUS_SQL: &str = r#"UPDATE catalog_reference_types SET status = $2, updated_at = $3 WHERE reference_type_id = $1"#;
pub const RECORD_STATUS_SQL: &str = r#"UPDATE catalog_reference_records SET status = $2, updated_at = $3 WHERE reference_record_id = $1"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream:
    /// `extractIdFromStreamId` on a stream without its family's prefix, or
    /// `normalizeLocaleCode` on a localized text key.
    Poison,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls.
    ObjectBind(&'static str),
    /// A localized text key with a character outside ASCII, whose JavaScript
    /// case mapping this port does not reproduce; the group stalls.
    ForeignLocale,
}

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, &row.stream, data, &row.recorded_at).map(Some)
}

/// node-postgres's `prepareValue` for a value: undefined and null bind NULL,
/// a string as itself, a number or boolean through `String`. Arrays and
/// objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// Whether a fact is a reference record's (otherwise a reference type's).
pub fn is_record(kind: &str) -> bool {
    kind.starts_with("catalog.reference-record.")
}

/// `extractIdFromStreamId(event.streamId, <family>_STREAM_PREFIX)`.
pub fn stream_id(kind: &str, stream: &str) -> Result<String, Stop> {
    let prefix = if is_record(kind) {
        RECORD_STREAM_PREFIX
    } else {
        TYPE_STREAM_PREFIX
    };
    stream
        .strip_prefix(prefix)
        .map(str::to_owned)
        .ok_or(Stop::Poison)
}

/// `JSON.stringify(Array.isArray(value) ? value : [])`, written to jsonb, so
/// member order is immaterial.
fn array_or_empty(value: Option<&Value>) -> String {
    match value {
        Some(array @ Value::Array(_)) => js::stringify(array),
        _ => "[]".to_owned(),
    }
}

/// `JSON.stringify(isRecord(value) ? value : {})`, written to jsonb.
fn object_or_empty(value: Option<&Value>) -> String {
    match value {
        Some(object @ Value::Object(_)) => js::stringify(object),
        _ => "{}".to_owned(),
    }
}

/// The write for a payload object; `recorded_at` is `event.timing.recordedAt`.
pub fn plan_data(
    kind: &str,
    stream: &str,
    data: &Map<String, Value>,
    recorded_at: &str,
) -> Result<Statement, Stop> {
    let at = || Some(recorded_at.to_owned());
    let record = is_record(kind);
    let status = match kind {
        TYPE_PUBLISHED | RECORD_PUBLISHED => Some("active"),
        TYPE_DEPRECATED | RECORD_DEPRECATED => Some("deprecated"),
        TYPE_ARCHIVED | RECORD_ARCHIVED => Some("archived"),
        _ => None,
    };
    if let Some(status) = status {
        return Ok(Statement {
            sql: if record {
                RECORD_STATUS_SQL
            } else {
                TYPE_STATUS_SQL
            },
            values: vec![
                Some(stream_id(kind, stream)?),
                Some(status.to_owned()),
                at(),
            ],
        });
    }
    let created = kind == TYPE_CREATED || kind == RECORD_CREATED;
    // The revised handlers extract their id from the stream first.
    let revised_id = if created {
        None
    } else {
        Some(stream_id(kind, stream)?)
    };
    // Every throw comes before node-postgres binds anything, so each one is
    // checked before any bind this port stalls on. `description ?? ""`.
    // Either map's throw quarantines the stream whatever the other holds, so
    // both are coerced before a stall on either wins.
    let name = text::coerce(data.get("name"));
    let description = match data.get("description") {
        None | Some(Value::Null) => Ok(text::Values::new()),
        described => text::coerce(described),
    };
    let (name, description) = match (name, description) {
        (Err(Stop::Poison), _) | (_, Err(Stop::Poison)) => return Err(Stop::Poison),
        (Err(stop), _) | (_, Err(stop)) => return Err(stop),
        (Ok(name), Ok(description)) => (name, description),
    };
    let texts = [
        Some(text::to_json(&name).to_string()),
        Some(text::resolve(&name)),
        Some(text::to_json(&description).to_string()),
        Some(text::resolve(&description)),
    ];
    if record {
        let id = match revised_id {
            Some(id) => Some(id),
            None => bind(data.get("referenceRecordId"), "referenceRecordId")?,
        };
        let mut values = vec![
            id,
            bind(data.get("typeKey"), "typeKey")?,
            bind(data.get("key"), "key")?,
        ];
        values.extend(texts);
        values.push(Some(object_or_empty(data.get("attributes"))));
        values.push(Some(array_or_empty(data.get("relationships"))));
        values.push(at());
        return Ok(Statement {
            sql: if created {
                RECORD_CREATED_SQL
            } else {
                RECORD_REVISED_SQL
            },
            values,
        });
    }
    let id = match revised_id {
        Some(id) => Some(id),
        None => bind(data.get("referenceTypeId"), "referenceTypeId")?,
    };
    let mut values = vec![id, bind(data.get("key"), "key")?];
    values.extend(texts);
    values.push(Some(array_or_empty(data.get("attributeKeys"))));
    values.push(at());
    Ok(Statement {
        sql: if created {
            TYPE_CREATED_SQL
        } else {
            TYPE_REVISED_SQL
        },
        values,
    })
}

/// The wrapper's surface for a fact.
pub fn surface(kind: &str) -> &'static str {
    if is_record(kind) {
        RECORD_SURFACE
    } else {
        TYPE_SURFACE
    }
}

/// `catalogRealtimeTopics.adminSurface(surface)`.
pub fn admin_topic(surface: &str) -> String {
    format!("catalog:admin:{surface}")
}

/// `createCatalogAdminInvalidationPatch` for a handled fact. The wrapper's
/// `id` is `event.streamId || eventType`.
pub fn invalidation(row: &Fact) -> (String, String, Value) {
    let id = if row.stream.is_empty() {
        row.kind.as_str()
    } else {
        row.stream.as_str()
    };
    let surface = surface(&row.kind);
    let topic = admin_topic(surface);
    let patch = json!({
        "kind": "projection.patch",
        "context": "catalog",
        "projection": PROJECTION,
        "topics": [topic],
        "changes": [{
            "op": "summary",
            "entity": "catalog.adminProjection",
            "id": format!("{surface}:{id}"),
            "value": { "surface": surface, "id": id, "eventType": row.kind },
        }],
    });
    (format!("{surface}:{id}"), topic, patch)
}

/// The surfaces `catalogAdminRealtimeSurfaces` lists.
pub const ADMIN_SURFACES: [&str; 11] = [
    "blueprints",
    "catalog-aliases",
    "catalog-items",
    "categories",
    "components",
    "dimensions",
    "display-templates",
    "fields",
    "reference-records",
    "reference-types",
    "source-observations",
];

/// `catalogRealtimeTopicPolicyManifest`'s one policy, `catalog-admin-surface`.
pub fn catalog_topic(topic: &str) -> bool {
    matches!(
        topic.split(':').collect::<Vec<_>>().as_slice(),
        ["catalog", "admin", surface] if ADMIN_SURFACES.contains(surface)
    )
}
