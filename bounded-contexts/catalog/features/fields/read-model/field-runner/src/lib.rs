//! The leased Catalog field projection replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored field fact becomes the write of the incumbent
//! `buildFieldProjectionHandlers`, with the values node-postgres would bind,
//! followed by the Catalog admin invalidation patch its
//! `withCatalogAdminRealtimeInvalidation` wrapper records. See the README for
//! what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod text;

pub const SUBSCRIPTION: &str = "catalog.catalog-field-projection";
pub const PROJECTION: &str = "catalog-field-projection";
pub const CHECKPOINT: &str = "catalog-field-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-field-projection";
pub const ACTIVATED: &str = "catalog.field.activated";
pub const ARCHIVED: &str = "catalog.field.archived";
pub const CONFIGURED: &str = "catalog.field.configured";
pub const CREATED: &str = "catalog.field.created";
pub const DEPRECATED: &str = "catalog.field.deprecated";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [ACTIVATED, ARCHIVED, CONFIGURED, CREATED, DEPRECATED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["catalog_fields"];
/// The handlers' `STREAM_PREFIX` for `extractIdFromStreamId`.
pub const FIELD_STREAM_PREFIX: &str = "catalog.field-";
/// The admin surface the wrapper invalidates.
pub const SURFACE: &str = "fields";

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
    rejected: "catalog field mutation rejected",
    interrupted: "catalog field transaction interrupted",
};

/// The created handler's upsert.
pub const CREATED_SQL: &str = r#"INSERT INTO catalog_fields (field_id, key, name_i18n, name, description_i18n, description, status, value_type, filterable, searchable, sortable, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7, $8, $9, $10, $11)
         ON CONFLICT (field_id) DO UPDATE
         SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, value_type = $7, filterable = $8, searchable = $9, sortable = $10, updated_at = $11"#;
/// The configured handler's update.
pub const CONFIGURED_SQL: &str = r#"UPDATE catalog_fields
         SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, value_type = $7, filterable = $8, searchable = $9, sortable = $10, updated_at = $11
         WHERE field_id = $1"#;
pub const ACTIVATED_SQL: &str =
    r#"UPDATE catalog_fields SET status = 'active', updated_at = $2 WHERE field_id = $1"#;
pub const DEPRECATED_SQL: &str =
    r#"UPDATE catalog_fields SET status = 'deprecated', updated_at = $2 WHERE field_id = $1"#;
pub const ARCHIVED_SQL: &str =
    r#"UPDATE catalog_fields SET status = 'archived', updated_at = $2 WHERE field_id = $1"#;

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
    /// `extractIdFromStreamId` on a stream without the field prefix,
    /// `behavior.filterable` on a nullish `behavior`, or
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

/// `extractIdFromStreamId(event.streamId, STREAM_PREFIX)`.
pub fn field_id(stream: &str) -> Result<String, Stop> {
    stream
        .strip_prefix(FIELD_STREAM_PREFIX)
        .map(str::to_owned)
        .ok_or(Stop::Poison)
}

/// The write for a payload object; `recorded_at` is `event.timing.recordedAt`.
pub fn plan_data(
    kind: &str,
    stream: &str,
    data: &Map<String, Value>,
    recorded_at: &str,
) -> Result<Statement, Stop> {
    let status_sql = match kind {
        ACTIVATED => Some(ACTIVATED_SQL),
        DEPRECATED => Some(DEPRECATED_SQL),
        ARCHIVED => Some(ARCHIVED_SQL),
        _ => None,
    };
    if let Some(sql) = status_sql {
        return Ok(Statement {
            sql,
            values: vec![Some(field_id(stream)?), Some(recorded_at.to_owned())],
        });
    }
    // Every throw of the incumbent's handler comes before node-postgres binds
    // anything, so each one is checked before any bind this port stalls on.
    // Configured extracts its id from the stream; created reads it from the
    // payload.
    let (sql, stream_id) = if kind == CREATED {
        (CREATED_SQL, None)
    } else {
        (CONFIGURED_SQL, Some(field_id(stream)?))
    };
    // `behavior.filterable` throws on a nullish behavior; any other
    // non-object has no such members.
    let behavior = match data.get("behavior") {
        None | Some(Value::Null) => return Err(Stop::Poison),
        Some(Value::Object(behavior)) => Some(behavior),
        Some(_) => None,
    };
    // `description ?? ""`. Either map's throw quarantines the stream whatever
    // the other holds, so both are coerced before a stall on either wins.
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
    let id = match stream_id {
        Some(id) => Some(id),
        None => bind(data.get("fieldId"), "fieldId")?,
    };
    let flag = |name: &'static str, member: &str| match behavior {
        Some(behavior) => bind(behavior.get(member), name),
        None => Ok(None),
    };
    let key = bind(data.get("key"), "key")?;
    let value_type = bind(data.get("valueType"), "valueType")?;
    let filterable = flag("behavior.filterable", "filterable")?;
    let searchable = flag("behavior.searchable", "searchable")?;
    let sortable = flag("behavior.sortable", "sortable")?;
    Ok(Statement {
        sql,
        values: vec![
            id,
            key,
            Some(text::to_json(&name).to_string()),
            Some(text::resolve(&name)),
            Some(text::to_json(&description).to_string()),
            Some(text::resolve(&description)),
            value_type,
            filterable,
            searchable,
            sortable,
            Some(recorded_at.to_owned()),
        ],
    })
}

/// `catalogRealtimeTopics.adminSurface("fields")`.
pub fn admin_topic() -> String {
    format!("catalog:admin:{SURFACE}")
}

/// `createCatalogAdminInvalidationPatch` for a handled fact. The wrapper's
/// `id` is `event.streamId || eventType`.
pub fn invalidation(row: &Fact) -> (String, Value) {
    let id = if row.stream.is_empty() {
        row.kind.as_str()
    } else {
        row.stream.as_str()
    };
    let topic = admin_topic();
    let patch = json!({
        "kind": "projection.patch",
        "context": "catalog",
        "projection": PROJECTION,
        "topics": [topic],
        "changes": [{
            "op": "summary",
            "entity": "catalog.adminProjection",
            "id": format!("{SURFACE}:{id}"),
            "value": { "surface": SURFACE, "id": id, "eventType": row.kind },
        }],
    });
    (format!("{SURFACE}:{id}"), patch)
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
