//! The leased Catalog display template projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! wake, readiness or serving change. Each stored display template fact
//! becomes the write of the incumbent `buildDisplayTemplateProjectionHandlers`,
//! with the values node-postgres would bind, followed by the Catalog admin
//! invalidation patch its `withCatalogAdminRealtimeInvalidation` wrapper
//! records. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-display-template-projection";
pub const PROJECTION: &str = "catalog-display-template-projection";
pub const CHECKPOINT: &str = "catalog-display-template-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-display-template-projection";
pub const ARCHIVED: &str = "catalog.display-template.archived";
pub const CREATED: &str = "catalog.display-template.created";
pub const DEPRECATED: &str = "catalog.display-template.deprecated";
pub const PUBLISHED: &str = "catalog.display-template.published";
pub const REVISED: &str = "catalog.display-template.revised";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [ARCHIVED, CREATED, DEPRECATED, PUBLISHED, REVISED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["catalog_display_templates"];
/// The handlers' `STREAM_PREFIX` for `extractIdFromStreamId`.
pub const TEMPLATE_STREAM_PREFIX: &str = "catalog.display-template-";
/// The admin surface the wrapper invalidates.
pub const SURFACE: &str = "display-templates";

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
    rejected: "catalog display template mutation rejected",
    interrupted: "catalog display template transaction interrupted",
};

/// `upsertDisplayTemplate`, for created (status `draft`) and revised (status
/// NULL, which keeps a stored status and inserts a draft).
pub const UPSERT_SQL: &str = r#"INSERT INTO catalog_display_templates (
       display_template_id,
       key,
       name_i18n,
       name,
       description_i18n,
       description,
       target_kind,
       target_id,
       priority,
       title_template,
       subtitle_template,
       required_field_keys,
       status,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13, 'draft'), $14)
     ON CONFLICT (display_template_id) DO UPDATE SET
       key = EXCLUDED.key,
       name_i18n = EXCLUDED.name_i18n,
       name = EXCLUDED.name,
       description_i18n = EXCLUDED.description_i18n,
       description = EXCLUDED.description,
       target_kind = EXCLUDED.target_kind,
       target_id = EXCLUDED.target_id,
       priority = EXCLUDED.priority,
       title_template = EXCLUDED.title_template,
       subtitle_template = EXCLUDED.subtitle_template,
       required_field_keys = EXCLUDED.required_field_keys,
       status = COALESCE($13::text, catalog_display_templates.status),
       updated_at = EXCLUDED.updated_at"#;
/// `updateDisplayTemplateStatus`, for published, deprecated and archived.
pub const STATUS_SQL: &str = r#"UPDATE catalog_display_templates SET status = $2, updated_at = $3 WHERE display_template_id = $1"#;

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
    /// `extractIdFromStreamId` on a stream without the template prefix,
    /// `resolveLocalizedTextMap` reading `values` of a name or description
    /// that has none, or `target.kind` on a nullish `target`.
    Poison,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls.
    ObjectBind(&'static str),
    /// A localized text lookup JavaScript answers from a prototype or a
    /// non-object `values` (a string, number, boolean or array), or a
    /// `defaultLocale` that is not a string. This port does not reproduce
    /// those lookups; the group stalls.
    Lookup(&'static str),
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

/// `JSON.stringify(value)`: undefined binds NULL, anything else its text.
/// Every such value is written to a jsonb column, so member order is
/// immaterial.
pub fn stringify(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// `extractIdFromStreamId(event.streamId, STREAM_PREFIX)`.
pub fn template_id(stream: &str) -> Result<String, Stop> {
    stream
        .strip_prefix(TEMPLATE_STREAM_PREFIX)
        .map(str::to_owned)
        .ok_or(Stop::Poison)
}

/// `Object.prototype`'s own keys: a lookup of one of them on a plain object
/// without that own member returns the prototype's function.
const PROTOTYPE_KEYS: [&str; 12] = [
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "__proto__",
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
];

/// `resolveLocalizedTextMap(value)` for English, applied to the payload
/// member as stored (the handler does not coerce it):
/// `value.values.en ?? value.values[value.defaultLocale] ?? value.values.en ?? ""`
/// after a falsy value resolves to "". The result is what node-postgres binds.
pub fn resolve(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    let map = match value {
        None | Some(Value::Null) | Some(Value::Bool(false)) => return Ok(Some(String::new())),
        Some(Value::String(s)) if s.is_empty() => return Ok(Some(String::new())),
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => return Ok(Some(String::new())),
        // `[].values` is `Array.prototype.values`, a function without these
        // members, and an array has no `defaultLocale`.
        Some(Value::Array(_)) => return Ok(Some(String::new())),
        // A string, number or `true` has no `values`; reading a member of
        // undefined throws.
        Some(Value::String(_)) | Some(Value::Number(_)) | Some(Value::Bool(true)) => {
            return Err(Stop::Poison);
        }
        Some(Value::Object(map)) => map,
    };
    let values = match map.get("values") {
        None | Some(Value::Null) => return Err(Stop::Poison),
        Some(Value::Object(values)) => values,
        Some(_) => return Err(Stop::Lookup(name)),
    };
    let lookup = |key: &str| -> Result<Option<&Value>, Stop> {
        match values.get(key) {
            Some(Value::Null) => Ok(None),
            Some(found) => Ok(Some(found)),
            None if PROTOTYPE_KEYS.contains(&key) => Err(Stop::Lookup(name)),
            None => Ok(None),
        }
    };
    if let Some(found) = lookup("en")? {
        return bind(Some(found), name);
    }
    let default_locale = match map.get("defaultLocale") {
        None => "undefined",
        Some(Value::String(s)) => s.as_str(),
        Some(_) => return Err(Stop::Lookup(name)),
    };
    if let Some(found) = lookup(default_locale)? {
        return bind(Some(found), name);
    }
    Ok(Some(String::new()))
}

/// The write for a payload object; `recorded_at` is `event.timing.recordedAt`.
pub fn plan_data(
    kind: &str,
    stream: &str,
    data: &Map<String, Value>,
    recorded_at: &str,
) -> Result<Statement, Stop> {
    let status = match kind {
        PUBLISHED => Some("active"),
        DEPRECATED => Some("deprecated"),
        ARCHIVED => Some("archived"),
        _ => None,
    };
    if let Some(status) = status {
        return Ok(Statement {
            sql: STATUS_SQL,
            values: vec![
                Some(template_id(stream)?),
                Some(status.to_owned()),
                Some(recorded_at.to_owned()),
            ],
        });
    }
    // Revised extracts its id from the stream before anything else; created
    // reads it from the payload.
    let (stream_id, status) = if kind == CREATED {
        (None, Some("draft".to_owned()))
    } else {
        (Some(template_id(stream)?), None)
    };
    // Every throw of the incumbent comes while it builds the bind list, before
    // node-postgres binds anything; a lookup this port does not reproduce
    // never throws. So any throw quarantines the stream before a stall.
    let name = resolve(data.get("name"), "name");
    let description = resolve(data.get("description"), "description");
    let target = match data.get("target") {
        None | Some(Value::Null) => Err(Stop::Poison),
        Some(Value::Object(target)) => Ok(Some(target)),
        Some(_) => Ok(None),
    };
    let (name, description, target) = match (name, description, target) {
        (Err(Stop::Poison), _, _) | (_, Err(Stop::Poison), _) | (_, _, Err(Stop::Poison)) => {
            return Err(Stop::Poison);
        }
        (Err(stop), _, _) | (_, Err(stop), _) | (_, _, Err(stop)) => return Err(stop),
        (Ok(name), Ok(description), Ok(target)) => (name, description, target),
    };
    // `target.kind`, and `target.id ?? null` unless the kind is "global".
    let target_kind = target.and_then(|t| t.get("kind"));
    let target_id = match (target_kind, target) {
        (Some(Value::String(kind)), _) if kind == "global" => None,
        (_, Some(target)) => bind(target.get("id"), "target.id")?,
        (_, None) => None,
    };
    let id = match stream_id {
        Some(id) => Some(id),
        None => bind(data.get("displayTemplateId"), "displayTemplateId")?,
    };
    let required = match data.get("requiredFieldKeys") {
        None | Some(Value::Null) => Some("[]".to_owned()),
        keys => stringify(keys),
    };
    Ok(Statement {
        sql: UPSERT_SQL,
        values: vec![
            id,
            bind(data.get("key"), "key")?,
            stringify(data.get("name")),
            name,
            stringify(data.get("description")),
            description,
            bind(target_kind, "target.kind")?,
            target_id,
            bind(data.get("priority"), "priority")?,
            bind(data.get("titleTemplate"), "titleTemplate")?,
            bind(data.get("subtitleTemplate"), "subtitleTemplate")?,
            required,
            status,
            Some(recorded_at.to_owned()),
        ],
    })
}

/// `catalogRealtimeTopics.adminSurface("display-templates")`.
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
