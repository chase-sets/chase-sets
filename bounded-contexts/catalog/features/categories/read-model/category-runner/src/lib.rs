//! The leased Catalog category projection replay pass, its replay recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored category fact becomes the write of the
//! incumbent `buildCategoryProjectionHandlers`, with the values node-postgres
//! would bind. The admin category pages are a separate group. See the README
//! for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod text;

pub const SUBSCRIPTION: &str = "catalog.catalog-category-projection";
pub const PROJECTION: &str = "catalog-category-projection";
pub const CHECKPOINT: &str = "catalog-category-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-category-projection";
pub const ARCHIVED: &str = "catalog.category.archived";
pub const CREATED: &str = "catalog.category.created";
pub const DEPRECATED: &str = "catalog.category.deprecated";
pub const PUBLISHED: &str = "catalog.category.published";
pub const REVISED: &str = "catalog.category.revised";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [ARCHIVED, CREATED, DEPRECATED, PUBLISHED, REVISED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// Catalog's `context.json` lists no group for this projection, so it owns no
/// tables and its reset clears none: a replay re-applies each fact over the
/// kept rows.
pub const OWNED_TABLES: &[&str] = &[];
/// The handlers' `STREAM_PREFIX` for `extractIdFromStreamId`.
pub const CATEGORY_STREAM_PREFIX: &str = "catalog.category-";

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
    rejected: "catalog category mutation rejected",
    interrupted: "catalog category transaction interrupted",
};

/// The created handler's upsert.
pub const CREATED_SQL: &str = r#"INSERT INTO catalog_categories (category_id, key, name_i18n, name, description_i18n, description, status, parent_category_id, display_order, marketplace_facts, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7, $8, $9, $10)
         ON CONFLICT (category_id) DO UPDATE
         SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, parent_category_id = $7, display_order = $8, marketplace_facts = $9, updated_at = $10"#;
/// The revised handler's update.
pub const REVISED_SQL: &str = r#"UPDATE catalog_categories
         SET key = $2, name_i18n = $3, name = $4, description_i18n = $5, description = $6, parent_category_id = $7, display_order = $8, marketplace_facts = COALESCE($9::jsonb, marketplace_facts), updated_at = $10
         WHERE category_id = $1"#;
pub const PUBLISHED_SQL: &str =
    r#"UPDATE catalog_categories SET status = 'active', updated_at = $2 WHERE category_id = $1"#;
pub const DEPRECATED_SQL: &str = r#"UPDATE catalog_categories SET status = 'deprecated', updated_at = $2 WHERE category_id = $1"#;
pub const ARCHIVED_SQL: &str =
    r#"UPDATE catalog_categories SET status = 'archived', updated_at = $2 WHERE category_id = $1"#;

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
    /// `extractIdFromStreamId` on a stream without the category prefix, or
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
pub fn category_id(stream: &str) -> Result<String, Stop> {
    stream
        .strip_prefix(CATEGORY_STREAM_PREFIX)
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
        PUBLISHED => Some(PUBLISHED_SQL),
        DEPRECATED => Some(DEPRECATED_SQL),
        ARCHIVED => Some(ARCHIVED_SQL),
        _ => None,
    };
    if let Some(sql) = status_sql {
        return Ok(Statement {
            sql,
            values: vec![Some(category_id(stream)?), Some(recorded_at.to_owned())],
        });
    }
    // Every throw of the incumbent's handler comes before node-postgres binds
    // anything, so each one is checked before any bind this port stalls on.
    // Revised extracts its id from the stream; created reads it from the
    // payload.
    let (sql, stream_id) = if kind == CREATED {
        (CREATED_SQL, None)
    } else {
        (REVISED_SQL, Some(category_id(stream)?))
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
        None => bind(data.get("categoryId"), "categoryId")?,
    };
    let key = bind(data.get("key"), "key")?;
    let parent = bind(data.get("parentCategoryId"), "parentCategoryId")?;
    let order = bind(data.get("displayOrder"), "displayOrder")?;
    // Whatever was written is kept as JSON. A created category without any has
    // none; a revision that says nothing of them leaves them as they are.
    let facts = data.get("marketplaceFacts");
    let facts = match kind {
        CREATED => Some(match facts {
            None | Some(Value::Null) => "{}".to_owned(),
            Some(facts) => js::stringify(facts),
        }),
        _ => facts.map(js::stringify),
    };
    Ok(Statement {
        sql,
        values: vec![
            id,
            key,
            Some(text::to_json(&name).to_string()),
            Some(text::resolve(&name)),
            Some(text::to_json(&description).to_string()),
            Some(text::resolve(&description)),
            parent,
            order,
            facts,
            Some(recorded_at.to_owned()),
        ],
    })
}
