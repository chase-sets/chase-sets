//! The leased Catalog admin category pages replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored category fact first waits for
//! `catalog-category-projection` to have applied it (the incumbent's
//! `afterCatalogSourceProjections`), then refreshes the category's list and
//! detail page rows from `catalog_categories` as the incumbent's
//! `buildCatalogAdminCategoryProjectionHandlers` does, followed by the Catalog
//! admin invalidation patch its `withCatalogAdminRealtimeInvalidation`
//! wrapper records. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-admin-category-projection";
pub const PROJECTION: &str = "catalog-admin-category-projection";
pub const CHECKPOINT: &str = "catalog-admin-category-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-admin-category-projection";
pub const ARCHIVED: &str = "catalog.category.archived";
pub const CREATED: &str = "catalog.category.created";
pub const DEPRECATED: &str = "catalog.category.deprecated";
pub const PUBLISHED: &str = "catalog.category.published";
pub const REVISED: &str = "catalog.category.revised";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [ARCHIVED, CREATED, DEPRECATED, PUBLISHED, REVISED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// `CATEGORY_STREAM_PREFIX`, which `extractIdFromStreamId` requires.
pub const STREAM_PREFIX: &str = "catalog.category-";
/// The admin surface the wrapper invalidates.
pub const SURFACE: &str = "categories";
/// `localProjectionCheckpointKey("catalog", "catalog-category-projection")`:
/// the projection that writes `catalog_categories`, which every handler here
/// waits on first.
pub const SOURCE_PROJECTION_KEY: &str = "catalog-category-projection:catalog:v1";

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
    rejected: "catalog admin category mutation rejected",
    interrupted: "catalog admin category transaction interrupted",
};

/// `refreshCatalogAdminCategoryPages`'s read of the category.
pub const CATEGORY_SQL: &str = "SELECT * FROM catalog_categories WHERE category_id = $1";
/// Its deletes when the category has no row.
pub const DELETE_LIST_SQL: &str =
    "DELETE FROM catalog_admin_category_list_pages WHERE category_id = $1";
pub const DELETE_DETAIL_SQL: &str =
    "DELETE FROM catalog_admin_category_detail_pages WHERE category_id = $1";
/// `findCategoryChildren`.
pub const CHILDREN_SQL: &str =
    "SELECT category_id FROM catalog_categories WHERE parent_category_id = $1";

/// The incumbent's `refreshCategoryPageRow` column list, as its text.
macro_rules! columns {
    () => {
        "(
      category_id,
      key,
      name_i18n,
      name,
      description_i18n,
      description,
      status,
      parent_category_id,
      parent_category,
      display_order,
      marketplace_facts,
      updated_at
    )"
    };
}

/// The incumbent's `refreshCategoryPageRow` conflict clause, as its text.
macro_rules! conflict {
    () => {
        "ON CONFLICT (category_id) DO UPDATE SET
      key = EXCLUDED.key,
      name_i18n = EXCLUDED.name_i18n,
      name = EXCLUDED.name,
      description_i18n = EXCLUDED.description_i18n,
      description = EXCLUDED.description,
      status = EXCLUDED.status,
      parent_category_id = EXCLUDED.parent_category_id,
      parent_category = EXCLUDED.parent_category,
      display_order = EXCLUDED.display_order,
      marketplace_facts = EXCLUDED.marketplace_facts,
      updated_at = EXCLUDED.updated_at"
    };
}

/// The incumbent's two page upserts, as one statement that reads the
/// category once and writes the list page row and the detail page row from
/// that one read, as the incumbent binds one set of values into both. The
/// values are the ones the incumbent reads from the category row and binds
/// back, read in the statement itself: the jsonb maps as stored (the category
/// group writes only string texts, so `JSON.parse` and `JSON.stringify`
/// keep them), the parent's name as `loadNameMap` reads it, kept only when
/// both the parent id and its name are non-empty (`a && b`), the marketplace
/// facts with a JSON null read as none (`?? {}`), and
/// `updated_at` as the JavaScript `Date` node-postgres parses it to: whole
/// milliseconds.
macro_rules! refresh {
    () => {
        concat!(
            "WITH category AS (
  SELECT category.category_id, category.key, category.name_i18n, category.name,
    category.description_i18n, category.description, category.status, category.parent_category_id,
    CASE WHEN category.parent_category_id <> '' AND parent.name <> ''
      THEN jsonb_build_object('categoryId', category.parent_category_id, 'name', parent.name) END,
    category.display_order, COALESCE(NULLIF(category.marketplace_facts, 'null'::jsonb), '{}'::jsonb),
    date_trunc('milliseconds', category.updated_at)
  FROM catalog_categories AS category
  LEFT JOIN catalog_categories AS parent ON parent.category_id = category.parent_category_id
  WHERE category.category_id = $1
), list AS (
  INSERT INTO catalog_admin_category_list_pages ",
            columns!(),
            " SELECT * FROM category
    ",
            conflict!(),
            "
)
INSERT INTO catalog_admin_category_detail_pages ",
            columns!(),
            " SELECT * FROM category
    ",
            conflict!()
        )
    };
}

pub const COLUMNS: &str = columns!();
pub const CONFLICT: &str = conflict!();
/// The list page refresh and the detail page refresh, from one read.
pub const REFRESH_SQL: &str = refresh!();

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: a
    /// stream outside `catalog.category-` for every handler but created
    /// (`extractIdFromStreamId`). Its strict-per-stream policy quarantines
    /// the stream, and so does this port.
    Poison,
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
}

/// The pages a handled fact refreshes: the category's, and for every handler
/// but created, its children's too.
#[derive(Debug, PartialEq, Eq)]
pub struct Refresh {
    /// The bound category id: `None` is SQL NULL.
    pub category: Option<String>,
    pub children: bool,
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`. An
/// array or object is refused (see `Stop`).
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

/// Whether the stored fact is one of the subscription's. A payload that is
/// not an object is refused first, as the incumbent's page read refuses it.
pub fn subscribed(row: &Fact) -> Result<bool, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(false);
    }
    match row.payload {
        Value::Object(_) => Ok(true),
        _ => Err(Stop::Data),
    }
}

/// The handler's refresh for a fact the source projection has applied.
pub fn refresh(row: &Fact) -> Result<Option<Refresh>, Stop> {
    if !subscribed(row)? {
        return Ok(None);
    }
    if row.kind == CREATED {
        return Ok(Some(Refresh {
            category: bind(row.payload.get("categoryId"), "categoryId")?,
            children: false,
        }));
    }
    let id = row.stream.strip_prefix(STREAM_PREFIX).ok_or(Stop::Poison)?;
    Ok(Some(Refresh {
        category: Some(id.to_owned()),
        children: true,
    }))
}

/// `catalogRealtimeTopics.adminSurface("categories")`.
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
