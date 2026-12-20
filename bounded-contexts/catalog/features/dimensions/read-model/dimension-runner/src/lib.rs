//! The leased Catalog dimension projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored dimension fact becomes the writes
//! of the incumbent `buildDimensionProjectionHandlers`, with the values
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

pub const SUBSCRIPTION: &str = "catalog.catalog-dimension-projection";
pub const PROJECTION: &str = "catalog-dimension-projection";
pub const CHECKPOINT: &str = "catalog-dimension-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-dimension-projection";
pub const ACTIVATED: &str = "catalog.dimension.activated";
pub const ARCHIVED: &str = "catalog.dimension.archived";
pub const CREATED: &str = "catalog.dimension.created";
pub const DEPRECATED: &str = "catalog.dimension.deprecated";
pub const OPTION_ADDED: &str = "catalog.dimension.option-added";
pub const OPTION_DEPRECATED: &str = "catalog.dimension.option-deprecated";
pub const OPTION_REACTIVATED: &str = "catalog.dimension.option-reactivated";
pub const OPTION_REVISED: &str = "catalog.dimension.option-revised";
pub const OPTIONS_REORDERED: &str = "catalog.dimension.options-reordered";
pub const REVISED: &str = "catalog.dimension.revised";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 10] = [
    ACTIVATED,
    ARCHIVED,
    CREATED,
    DEPRECATED,
    OPTION_ADDED,
    OPTION_DEPRECATED,
    OPTION_REACTIVATED,
    OPTION_REVISED,
    OPTIONS_REORDERED,
    REVISED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The handlers' `STREAM_PREFIX` for `extractIdFromStreamId`.
pub const DIMENSION_STREAM_PREFIX: &str = "catalog.dimension-";
/// The admin surface the wrapper invalidates.
pub const SURFACE: &str = "dimensions";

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
    rejected: "catalog dimension mutation rejected",
    interrupted: "catalog dimension transaction interrupted",
};

/// The created handler's upsert, as a draft.
pub const CREATED_SQL: &str = r#"INSERT INTO catalog_dimensions (dimension_id, key, name_i18n, name, description_i18n, description, value_kind, option_matching, status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $9, 'draft', $8)
         ON CONFLICT (dimension_id) DO UPDATE SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, value_kind = $7, option_matching = $9, updated_at = $8"#;
pub const REVISED_SQL: &str = r#"UPDATE catalog_dimensions
         SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, value_kind = COALESCE($7, value_kind),
             option_matching = COALESCE($9, CASE WHEN COALESCE($7, 'unordered') = 'unordered' THEN 'exact' ELSE option_matching END),
             updated_at = $8
         WHERE dimension_id = $1"#;
pub const OPTION_ADDED_SQL: &str = r#"INSERT INTO catalog_dimension_options (option_id, dimension_id, code, label_i18n, label, display_order, numeric_value, status, applies_when)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         ON CONFLICT (dimension_id, option_id) DO UPDATE
         SET code = $3, label_i18n = $4, label = $5, display_order = $6, numeric_value = $7, status = $8, applies_when = $9::jsonb"#;
pub const OPTION_REVISED_SQL: &str = r#"UPDATE catalog_dimension_options
         SET code = $3, label_i18n = $4, label = $5, display_order = $6, numeric_value = $7, status = $8,
             applies_when = COALESCE($9::jsonb, applies_when)
         WHERE dimension_id = $1 AND option_id = $2"#;
pub const OPTIONS_REORDERED_SQL: &str = r#"UPDATE catalog_dimension_options SET display_order = $3 WHERE dimension_id = $1 AND option_id = $2"#;
pub const OPTION_DEPRECATED_SQL: &str = r#"UPDATE catalog_dimension_options SET status = 'deprecated' WHERE dimension_id = $1 AND option_id = $2"#;
pub const OPTION_REACTIVATED_SQL: &str = r#"UPDATE catalog_dimension_options SET status = 'active' WHERE dimension_id = $1 AND option_id = $2"#;
pub const ACTIVATED_SQL: &str =
    r#"UPDATE catalog_dimensions SET status = 'active', updated_at = $2 WHERE dimension_id = $1"#;
pub const DEPRECATED_SQL: &str = r#"UPDATE catalog_dimensions SET status = 'deprecated', updated_at = $2 WHERE dimension_id = $1"#;
pub const ARCHIVED_SQL: &str =
    r#"UPDATE catalog_dimensions SET status = 'archived', updated_at = $2 WHERE dimension_id = $1"#;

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
    /// `extractIdFromStreamId` on a stream without the dimension prefix,
    /// `normalizeLocaleCode` on a localized text key, or reading the length
    /// of a missing or null `optionIds`.
    Poison,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb, or an `optionIds` object with a `length` member, which the
    /// incumbent's loop indexes. This port rebuilds neither; the group stalls.
    ObjectBind(&'static str),
    /// A localized text key with a character outside ASCII, whose JavaScript
    /// case mapping this port does not reproduce; the group stalls.
    ForeignLocale,
}

/// The incumbent's writes for a stored fact, in order, or `None` for another
/// type. A handled fact may write nothing (an empty reorder).
pub fn plan(row: &Fact) -> Result<Option<Vec<Statement>>, Stop> {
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

/// `value ?? fallback` bound: undefined and null take the fallback.
fn bind_or(
    value: Option<&Value>,
    name: &'static str,
    fallback: &str,
) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(Some(fallback.to_owned())),
        given => bind(given, name),
    }
}

/// `extractIdFromStreamId(event.streamId, STREAM_PREFIX)`.
pub fn dimension_id(stream: &str) -> Result<String, Stop> {
    stream
        .strip_prefix(DIMENSION_STREAM_PREFIX)
        .map(str::to_owned)
        .ok_or(Stop::Poison)
}

/// `optionIds[i]` for each index below `optionIds.length`, as the reorder's
/// loop reads them. A string indexes its UTF-16 code units: node-postgres
/// sends a lone surrogate as the replacement character. A number or boolean
/// has no length, so the loop writes nothing; neither does an object without
/// a `length` member. A missing or null list throws.
pub fn reordered(value: Option<&Value>) -> Result<Vec<Option<String>>, Stop> {
    match value {
        None | Some(Value::Null) => Err(Stop::Poison),
        Some(Value::Array(ids)) => ids.iter().map(|id| bind(Some(id), "optionIds")).collect(),
        Some(Value::String(s)) => Ok(s
            .chars()
            .flat_map(|c| {
                let units = if (c as u32) > 0xFFFF { 2 } else { 1 };
                let unit = if units == 2 { '\u{FFFD}' } else { c };
                std::iter::repeat_n(Some(unit.to_string()), units)
            })
            .collect()),
        Some(Value::Bool(_) | Value::Number(_)) => Ok(Vec::new()),
        Some(Value::Object(map)) if map.contains_key("length") => {
            Err(Stop::ObjectBind("optionIds"))
        }
        Some(Value::Object(_)) => Ok(Vec::new()),
    }
}

/// The writes for a payload object; `recorded_at` is `event.timing.recordedAt`.
pub fn plan_data(
    kind: &str,
    stream: &str,
    data: &Map<String, Value>,
    recorded_at: &str,
) -> Result<Vec<Statement>, Stop> {
    let at = || Some(recorded_at.to_owned());
    let status_sql = match kind {
        ACTIVATED => Some(ACTIVATED_SQL),
        DEPRECATED => Some(DEPRECATED_SQL),
        ARCHIVED => Some(ARCHIVED_SQL),
        _ => None,
    };
    if let Some(sql) = status_sql {
        return Ok(vec![Statement {
            sql,
            values: vec![Some(dimension_id(stream)?), at()],
        }]);
    }
    // Every handler but created extracts its id from the stream first.
    let stream_id = if kind == CREATED {
        None
    } else {
        Some(dimension_id(stream)?)
    };
    match kind {
        OPTION_DEPRECATED | OPTION_REACTIVATED => {
            let sql = if kind == OPTION_DEPRECATED {
                OPTION_DEPRECATED_SQL
            } else {
                OPTION_REACTIVATED_SQL
            };
            let option = bind(data.get("optionId"), "optionId")?;
            return Ok(vec![Statement {
                sql,
                values: vec![stream_id, option],
            }]);
        }
        OPTIONS_REORDERED => {
            return Ok(reordered(data.get("optionIds"))?
                .into_iter()
                .enumerate()
                .map(|(i, option)| Statement {
                    sql: OPTIONS_REORDERED_SQL,
                    values: vec![stream_id.clone(), option, Some(i.to_string())],
                })
                .collect());
        }
        OPTION_ADDED | OPTION_REVISED => {
            // `coerceDimensionOptionLabel(label ?? labels)` throws before
            // node-postgres binds anything.
            let label = match data.get("label") {
                None | Some(Value::Null) => data.get("labels"),
                given => given,
            };
            let label = text::coerce_option_label(label)?;
            let option = bind(data.get("optionId"), "optionId")?;
            let applies = data.get("appliesWhen");
            let (sql, first, second, applies) = if kind == OPTION_ADDED {
                // `JSON.stringify(appliesWhen ?? [])`, cast to jsonb, so
                // member order is immaterial.
                let applies = match applies {
                    None | Some(Value::Null) => "[]".to_owned(),
                    Some(given) => js::stringify(given),
                };
                (OPTION_ADDED_SQL, option, stream_id, Some(applies))
            } else {
                // `appliesWhen == null ? null : JSON.stringify(appliesWhen)`.
                let applies = match applies {
                    None | Some(Value::Null) => None,
                    Some(given) => Some(js::stringify(given)),
                };
                (OPTION_REVISED_SQL, stream_id, option, applies)
            };
            return Ok(vec![Statement {
                sql,
                values: vec![
                    first,
                    second,
                    bind(data.get("code"), "code")?,
                    Some(text::to_json(&label).to_string()),
                    Some(text::resolve(&label)),
                    bind(data.get("displayOrder"), "displayOrder")?,
                    bind(data.get("numericValue"), "numericValue")?,
                    bind(data.get("status"), "status")?,
                    applies,
                ],
            }]);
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
    let (sql, id, value_kind, option_matching) = match stream_id {
        // `valueKind ?? "unordered"`, `optionMatching ?? "exact"`.
        None => (
            CREATED_SQL,
            bind(data.get("dimensionId"), "dimensionId")?,
            bind_or(data.get("valueKind"), "valueKind", "unordered")?,
            bind_or(data.get("optionMatching"), "optionMatching", "exact")?,
        ),
        // `?? null`: the update keeps the stored values.
        Some(id) => (
            REVISED_SQL,
            Some(id),
            bind(data.get("valueKind"), "valueKind")?,
            bind(data.get("optionMatching"), "optionMatching")?,
        ),
    };
    Ok(vec![Statement {
        sql,
        values: vec![
            id,
            bind(data.get("key"), "key")?,
            Some(text::to_json(&name).to_string()),
            Some(text::resolve(&name)),
            Some(text::to_json(&description).to_string()),
            Some(text::resolve(&description)),
            value_kind,
            at(),
            option_matching,
        ],
    }])
}

/// `catalogRealtimeTopics.adminSurface("dimensions")`.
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
