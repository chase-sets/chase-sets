//! The leased Catalog component projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored component fact becomes the write
//! of the incumbent `buildComponentProjectionHandlers`, with the values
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

pub const SUBSCRIPTION: &str = "catalog.catalog-component-projection";
pub const PROJECTION: &str = "catalog-component-projection";
pub const CHECKPOINT: &str = "catalog-component-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-component-projection";
pub const ACTIVATED: &str = "catalog.component.activated";
pub const ARCHIVED: &str = "catalog.component.archived";
pub const CREATED: &str = "catalog.component.created";
pub const DEPRECATED: &str = "catalog.component.deprecated";
pub const DIMENSION_RULE_ADDED: &str = "catalog.component.dimension-rule-added";
pub const DIMENSION_RULE_REMOVED: &str = "catalog.component.dimension-rule-removed";
pub const FIELD_RULE_ADDED: &str = "catalog.component.field-rule-added";
pub const FIELD_RULE_REMOVED: &str = "catalog.component.field-rule-removed";
pub const REVISED: &str = "catalog.component.revised";
pub const RULES_CONFIGURED: &str = "catalog.component.rules-configured";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 10] = [
    ACTIVATED,
    ARCHIVED,
    CREATED,
    DEPRECATED,
    DIMENSION_RULE_ADDED,
    DIMENSION_RULE_REMOVED,
    FIELD_RULE_ADDED,
    FIELD_RULE_REMOVED,
    REVISED,
    RULES_CONFIGURED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The handlers' `STREAM_PREFIX` for `extractIdFromStreamId`.
pub const COMPONENT_STREAM_PREFIX: &str = "catalog.component-";
/// The admin surface the wrapper invalidates.
pub const SURFACE: &str = "components";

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
    rejected: "catalog component mutation rejected",
    interrupted: "catalog component transaction interrupted",
};

/// The created handler's upsert, as a draft.
pub const CREATED_SQL: &str = r#"INSERT INTO catalog_components (component_id, key, name_i18n, name, description_i18n, description, status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7)
         ON CONFLICT (component_id) DO UPDATE SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, updated_at = $7"#;
pub const FIELD_RULE_ADDED_SQL: &str = r#"UPDATE catalog_components
         SET field_rules = field_rules || $2::jsonb, updated_at = $3
         WHERE component_id = $1"#;
pub const FIELD_RULE_REMOVED_SQL: &str = r#"UPDATE catalog_components
         SET field_rules = (
           SELECT COALESCE(jsonb_agg(rule), '[]'::jsonb)
           FROM jsonb_array_elements(field_rules) AS rule
           WHERE rule->>'fieldId' != $2
         ), updated_at = $3
         WHERE component_id = $1"#;
pub const DIMENSION_RULE_ADDED_SQL: &str = r#"UPDATE catalog_components
         SET dimension_rules = dimension_rules || $2::jsonb, updated_at = $3
         WHERE component_id = $1"#;
pub const DIMENSION_RULE_REMOVED_SQL: &str = r#"UPDATE catalog_components
         SET dimension_rules = (
           SELECT COALESCE(jsonb_agg(rule), '[]'::jsonb)
           FROM jsonb_array_elements(dimension_rules) AS rule
           WHERE rule->>'dimensionId' != $2
         ), updated_at = $3
         WHERE component_id = $1"#;
pub const RULES_CONFIGURED_SQL: &str = r#"UPDATE catalog_components
         SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, field_rules = $7, dimension_rules = $8, updated_at = $9
         WHERE component_id = $1"#;
pub const REVISED_SQL: &str = r#"UPDATE catalog_components
         SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, updated_at = $7
         WHERE component_id = $1"#;
pub const ACTIVATED_SQL: &str =
    r#"UPDATE catalog_components SET status = 'active', updated_at = $2 WHERE component_id = $1"#;
pub const DEPRECATED_SQL: &str = r#"UPDATE catalog_components SET status = 'deprecated', updated_at = $2 WHERE component_id = $1"#;
pub const ARCHIVED_SQL: &str =
    r#"UPDATE catalog_components SET status = 'archived', updated_at = $2 WHERE component_id = $1"#;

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
    /// `extractIdFromStreamId` on a stream without the component prefix, or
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
pub fn component_id(stream: &str) -> Result<String, Stop> {
    stream
        .strip_prefix(COMPONENT_STREAM_PREFIX)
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
        ACTIVATED => Some(ACTIVATED_SQL),
        DEPRECATED => Some(DEPRECATED_SQL),
        ARCHIVED => Some(ARCHIVED_SQL),
        _ => None,
    };
    if let Some(sql) = status_sql {
        return Ok(Statement {
            sql,
            values: vec![Some(component_id(stream)?), at()],
        });
    }
    // Every handler but created extracts its id from the stream first.
    let stream_id = if kind == CREATED {
        None
    } else {
        Some(component_id(stream)?)
    };
    let member = |sql: &'static str, value: Option<String>| Statement {
        sql,
        values: vec![stream_id.clone(), value, at()],
    };
    match kind {
        // `JSON.stringify([{ fieldId, required }])`: an undefined member is
        // left out of the object.
        FIELD_RULE_ADDED => {
            let mut rule = Map::new();
            for name in ["fieldId", "required"] {
                if let Some(value) = data.get(name) {
                    rule.insert(name.to_owned(), value.clone());
                }
            }
            let rules = Value::Array(vec![Value::Object(rule)]);
            return Ok(member(FIELD_RULE_ADDED_SQL, Some(js::stringify(&rules))));
        }
        FIELD_RULE_REMOVED => {
            let id = bind(data.get("fieldId"), "fieldId")?;
            return Ok(member(FIELD_RULE_REMOVED_SQL, id));
        }
        // `JSON.stringify([event.data])`: the whole payload is the rule.
        DIMENSION_RULE_ADDED => {
            let rules = Value::Array(vec![Value::Object(data.clone())]);
            return Ok(member(
                DIMENSION_RULE_ADDED_SQL,
                Some(js::stringify(&rules)),
            ));
        }
        DIMENSION_RULE_REMOVED => {
            let id = bind(data.get("dimensionId"), "dimensionId")?;
            return Ok(member(DIMENSION_RULE_REMOVED_SQL, id));
        }
        _ => {}
    }
    // Created, revised and rules-configured. Every throw comes before
    // node-postgres binds anything, so each one is checked before any bind
    // this port stalls on. `description ?? ""`. Either map's throw
    // quarantines the stream whatever the other holds, so both are coerced
    // before a stall on either wins.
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
    let (sql, id) = match (kind, stream_id) {
        (RULES_CONFIGURED, Some(id)) => (RULES_CONFIGURED_SQL, Some(id)),
        (_, Some(id)) => (REVISED_SQL, Some(id)),
        (_, None) => (CREATED_SQL, bind(data.get("componentId"), "componentId")?),
    };
    let key = bind(data.get("key"), "key")?;
    let mut values = vec![
        id,
        key,
        Some(text::to_json(&name).to_string()),
        Some(text::resolve(&name)),
        Some(text::to_json(&description).to_string()),
        Some(text::resolve(&description)),
    ];
    if sql == RULES_CONFIGURED_SQL {
        values.push(stringify(data.get("fieldRules")));
        values.push(stringify(data.get("dimensionRules")));
    }
    values.push(at());
    Ok(Statement { sql, values })
}

/// `catalogRealtimeTopics.adminSurface("components")`.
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
