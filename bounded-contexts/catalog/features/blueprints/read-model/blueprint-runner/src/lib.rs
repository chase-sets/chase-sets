//! The leased Catalog blueprint projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored blueprint fact becomes the write
//! of the incumbent `buildBlueprintProjectionHandlers`, with the values
//! node-postgres would bind, followed by the Catalog admin invalidation patch
//! its `withCatalogAdminRealtimeInvalidation` wrapper records. See the README
//! for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod text;

pub const SUBSCRIPTION: &str = "catalog.catalog-blueprint-projection";
pub const PROJECTION: &str = "catalog-blueprint-projection";
pub const CHECKPOINT: &str = "catalog-blueprint-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-blueprint-projection";
pub const ARCHIVED: &str = "catalog.blueprint.archived";
pub const COMPONENT_ATTACHED: &str = "catalog.blueprint.component-attached";
pub const COMPONENT_DETACHED: &str = "catalog.blueprint.component-detached";
pub const CREATED: &str = "catalog.blueprint.created";
pub const DEPRECATED: &str = "catalog.blueprint.deprecated";
pub const DIMENSIONS_SET: &str = "catalog.blueprint.dimensions-set";
pub const FIELDS_SET: &str = "catalog.blueprint.fields-set";
pub const RESOLUTION_RULES_SET: &str = "catalog.blueprint.product-resolution-rules-set";
pub const PUBLISHED: &str = "catalog.blueprint.published";
pub const REVISED: &str = "catalog.blueprint.revised";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 10] = [
    ARCHIVED,
    COMPONENT_ATTACHED,
    COMPONENT_DETACHED,
    CREATED,
    DEPRECATED,
    DIMENSIONS_SET,
    FIELDS_SET,
    RESOLUTION_RULES_SET,
    PUBLISHED,
    REVISED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["catalog_blueprints"];
/// The handlers' `STREAM_PREFIX` for `extractIdFromStreamId`.
pub const BLUEPRINT_STREAM_PREFIX: &str = "catalog.blueprint-";
/// The admin surface the wrapper invalidates.
pub const SURFACE: &str = "blueprints";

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
    rejected: "catalog blueprint mutation rejected",
    interrupted: "catalog blueprint transaction interrupted",
};

/// The created handler's upsert, as a draft.
pub const CREATED_SQL: &str = r#"INSERT INTO catalog_blueprints (blueprint_id, key, name_i18n, name, description_i18n, description, status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7)
         ON CONFLICT (blueprint_id) DO UPDATE SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, updated_at = $7"#;
/// The revised handler's update.
pub const REVISED_SQL: &str = r#"UPDATE catalog_blueprints
         SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, updated_at = $7
         WHERE blueprint_id = $1"#;
pub const COMPONENT_ATTACHED_SQL: &str = r#"UPDATE catalog_blueprints
         SET component_ids = component_ids || $2::jsonb, updated_at = $3
         WHERE blueprint_id = $1"#;
pub const COMPONENT_DETACHED_SQL: &str = r#"UPDATE catalog_blueprints
         SET component_ids = (
           SELECT COALESCE(jsonb_agg(cid), '[]'::jsonb)
           FROM jsonb_array_elements(component_ids) AS cid
           WHERE cid #>> '{}' != $2
         ), updated_at = $3
         WHERE blueprint_id = $1"#;
pub const FIELDS_SET_SQL: &str =
    r#"UPDATE catalog_blueprints SET field_rules = $2, updated_at = $3 WHERE blueprint_id = $1"#;
pub const DIMENSIONS_SET_SQL: &str = r#"UPDATE catalog_blueprints SET dimension_rules = $2, updated_at = $3 WHERE blueprint_id = $1"#;
pub const RESOLUTION_RULES_SET_SQL: &str = r#"UPDATE catalog_blueprints SET canonical_dimension_order = $2, updated_at = $3 WHERE blueprint_id = $1"#;
pub const PUBLISHED_SQL: &str =
    r#"UPDATE catalog_blueprints SET status = 'active', updated_at = $2 WHERE blueprint_id = $1"#;
pub const DEPRECATED_SQL: &str = r#"UPDATE catalog_blueprints SET status = 'deprecated', updated_at = $2 WHERE blueprint_id = $1"#;
pub const ARCHIVED_SQL: &str =
    r#"UPDATE catalog_blueprints SET status = 'archived', updated_at = $2 WHERE blueprint_id = $1"#;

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
    /// `extractIdFromStreamId` on a stream without the blueprint prefix, or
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

/// `JSON.stringify(value)`: undefined binds NULL, anything else its text.
/// Each such value is written to a jsonb column, so member order is
/// immaterial.
pub fn stringify(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// `extractIdFromStreamId(event.streamId, STREAM_PREFIX)`.
pub fn blueprint_id(stream: &str) -> Result<String, Stop> {
    stream
        .strip_prefix(BLUEPRINT_STREAM_PREFIX)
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
    let at = || Some(recorded_at.to_owned());
    let status_sql = match kind {
        PUBLISHED => Some(PUBLISHED_SQL),
        DEPRECATED => Some(DEPRECATED_SQL),
        ARCHIVED => Some(ARCHIVED_SQL),
        _ => None,
    };
    if let Some(sql) = status_sql {
        return Ok(Statement {
            sql,
            values: vec![Some(blueprint_id(stream)?), at()],
        });
    }
    // Every handler but created extracts its id from the stream first.
    let stream_id = if kind == CREATED {
        None
    } else {
        Some(blueprint_id(stream)?)
    };
    let member = |sql: &'static str, value: Option<String>| Statement {
        sql,
        values: vec![stream_id.clone(), value, at()],
    };
    match kind {
        // `JSON.stringify([componentId])`: an undefined member is `null`.
        COMPONENT_ATTACHED => {
            let id = data.get("componentId").cloned().unwrap_or(Value::Null);
            return Ok(member(
                COMPONENT_ATTACHED_SQL,
                Some(js::stringify(&Value::Array(vec![id]))),
            ));
        }
        COMPONENT_DETACHED => {
            let id = bind(data.get("componentId"), "componentId")?;
            return Ok(member(COMPONENT_DETACHED_SQL, id));
        }
        FIELDS_SET => {
            return Ok(member(FIELDS_SET_SQL, stringify(data.get("fieldRules"))));
        }
        DIMENSIONS_SET => {
            return Ok(member(
                DIMENSIONS_SET_SQL,
                stringify(data.get("dimensionRules")),
            ));
        }
        RESOLUTION_RULES_SET => {
            return Ok(member(
                RESOLUTION_RULES_SET_SQL,
                stringify(data.get("canonicalDimensionOrder")),
            ));
        }
        _ => {}
    }
    // Created and revised. Every throw comes before node-postgres binds
    // anything, so each one is checked before any bind this port stalls on.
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
    let (sql, id) = match stream_id {
        Some(id) => (REVISED_SQL, Some(id)),
        None => (CREATED_SQL, bind(data.get("blueprintId"), "blueprintId")?),
    };
    let key = bind(data.get("key"), "key")?;
    Ok(Statement {
        sql,
        values: vec![
            id,
            key,
            Some(text::to_json(&name).to_string()),
            Some(text::resolve(&name)),
            Some(text::to_json(&description).to_string()),
            Some(text::resolve(&description)),
            at(),
        ],
    })
}

/// `catalogRealtimeTopics.adminSurface("blueprints")`.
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
