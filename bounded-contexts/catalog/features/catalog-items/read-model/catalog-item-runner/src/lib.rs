//! The leased Catalog item projection replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored catalog item fact becomes the writes of the
//! incumbent `buildCatalogItemProjectionHandlers`, with the values
//! node-postgres would bind. The handler set has no realtime wrapper. See the
//! README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod text;

use text::Text;

pub const SUBSCRIPTION: &str = "catalog.catalog-item-projection";
pub const PROJECTION: &str = "catalog-item-projection";
pub const CHECKPOINT: &str = "catalog-item-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-item-projection";
pub const ARCHIVED: &str = "catalog.catalog-item.archived";
pub const BLUEPRINT_ASSIGNED: &str = "catalog.catalog-item.blueprint-assigned";
pub const CATEGORY_ASSIGNED: &str = "catalog.catalog-item.category-assigned";
pub const CATEGORY_REMOVED: &str = "catalog.catalog-item.category-removed";
pub const CREATED: &str = "catalog.catalog-item.created";
pub const DRAFT_REMOVED: &str = "catalog.catalog-item.draft-removed";
pub const ITEM_REFERENCE_LINKED: &str =
    "catalog.catalog-item.external-catalog-item-reference-linked";
pub const ITEM_REFERENCE_UNLINKED: &str =
    "catalog.catalog-item.external-catalog-item-reference-unlinked";
pub const PRODUCT_REFERENCE_LINKED: &str = "catalog.catalog-item.external-product-reference-linked";
pub const PRODUCT_REFERENCE_UNLINKED: &str =
    "catalog.catalog-item.external-product-reference-unlinked";
pub const FIELD_VALUE_CLEARED: &str = "catalog.catalog-item.field-value-cleared";
pub const FIELD_VALUE_SET: &str = "catalog.catalog-item.field-value-set";
pub const GTIN_LINKED: &str = "catalog.catalog-item.gtin-linked";
pub const GTIN_UNLINKED: &str = "catalog.catalog-item.gtin-unlinked";
pub const IMAGE_FALLBACK_CLEARED: &str = "catalog.catalog-item.image-fallback-cleared";
pub const IMAGE_FALLBACK_SET: &str = "catalog.catalog-item.image-fallback-set";
pub const IMAGE_URLS_SET: &str = "catalog.catalog-item.image-urls-set";
pub const METADATA_REVISED: &str = "catalog.catalog-item.metadata-revised";
pub const PRODUCT_ASSET_SETS_SET: &str = "catalog.catalog-item.product-asset-sets-set";
pub const PUBLISHED: &str = "catalog.catalog-item.published";
pub const RETIRED: &str = "catalog.catalog-item.retired";
pub const TAGS_SET: &str = "catalog.catalog-item.tags-set";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 22] = [
    ARCHIVED,
    BLUEPRINT_ASSIGNED,
    CATEGORY_ASSIGNED,
    CATEGORY_REMOVED,
    CREATED,
    DRAFT_REMOVED,
    ITEM_REFERENCE_LINKED,
    ITEM_REFERENCE_UNLINKED,
    PRODUCT_REFERENCE_LINKED,
    PRODUCT_REFERENCE_UNLINKED,
    FIELD_VALUE_CLEARED,
    FIELD_VALUE_SET,
    GTIN_LINKED,
    GTIN_UNLINKED,
    IMAGE_FALLBACK_CLEARED,
    IMAGE_FALLBACK_SET,
    IMAGE_URLS_SET,
    METADATA_REVISED,
    PRODUCT_ASSET_SETS_SET,
    PUBLISHED,
    RETIRED,
    TAGS_SET,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "catalog_items",
    "catalog_external_catalog_item_references",
    "catalog_external_product_references",
    "catalog_item_gtins",
];
/// The handlers' `STREAM_PREFIX` for `extractIdFromStreamId`.
pub const ITEM_STREAM_PREFIX: &str = "catalog.item-";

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
    rejected: "catalog item mutation rejected",
    interrupted: "catalog item transaction interrupted",
};

// The incumbent's statements, in its handlers' order. Retired and archived
// share one; each reference link and unlink is followed by `TOUCH_SQL`.
pub const CREATED_SQL: &str = r#"INSERT INTO catalog_items (
           catalog_item_id,
           language_code,
           title_i18n,
           title,
           subtitle_i18n,
           subtitle,
           description_i18n,
           description,
           status,
           updated_at,
           source_stream_version
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10)
         ON CONFLICT (catalog_item_id) DO UPDATE SET
           language_code = EXCLUDED.language_code,
           title_i18n = EXCLUDED.title_i18n,
           title = EXCLUDED.title,
           subtitle_i18n = EXCLUDED.subtitle_i18n,
           subtitle = EXCLUDED.subtitle,
           description_i18n = EXCLUDED.description_i18n,
           description = EXCLUDED.description,
           updated_at = EXCLUDED.updated_at,
           source_stream_version = EXCLUDED.source_stream_version"#;
pub const BLUEPRINT_ASSIGNED_SQL: &str = r#"UPDATE catalog_items SET blueprint_id = $2, updated_at = $3, source_stream_version = $4 WHERE catalog_item_id = $1"#;
pub const FIELD_VALUE_SET_SQL: &str = r#"UPDATE catalog_items
         SET field_values = (
           SELECT COALESCE(jsonb_agg(fv), '[]'::jsonb)
           FROM jsonb_array_elements(field_values) AS fv
           WHERE fv->>'fieldId' != $2
         ) || $3::jsonb,
         updated_at = $4,
         source_stream_version = $5
         WHERE catalog_item_id = $1"#;
pub const FIELD_VALUE_CLEARED_SQL: &str = r#"UPDATE catalog_items
         SET field_values = (
           SELECT COALESCE(jsonb_agg(fv), '[]'::jsonb)
           FROM jsonb_array_elements(field_values) AS fv
           WHERE fv->>'fieldId' != $2
         ), updated_at = $3, source_stream_version = $4
         WHERE catalog_item_id = $1"#;
pub const CATEGORY_ASSIGNED_SQL: &str = r#"UPDATE catalog_items
         SET category_ids = CASE
               WHEN category_ids @> $2::jsonb THEN category_ids
               ELSE category_ids || $2::jsonb
             END,
             updated_at = $3,
             source_stream_version = $4
         WHERE catalog_item_id = $1"#;
pub const CATEGORY_REMOVED_SQL: &str = r#"UPDATE catalog_items
         SET category_ids = (
           SELECT COALESCE(jsonb_agg(cid), '[]'::jsonb)
           FROM jsonb_array_elements(category_ids) AS cid
           WHERE cid #>> '{}' != $2
         ), updated_at = $3, source_stream_version = $4
         WHERE catalog_item_id = $1"#;
pub const PUBLISHED_SQL: &str = r#"UPDATE catalog_items SET status = 'active', updated_at = $2, source_stream_version = $3 WHERE catalog_item_id = $1"#;
pub const METADATA_REVISED_SQL: &str = r#"UPDATE catalog_items
         SET language_code = $2,
             title_i18n = $3,
             title = $4,
             subtitle_i18n = $5,
             subtitle = $6,
             description_i18n = $7,
             description = $8,
             updated_at = $9,
             source_stream_version = $10
         WHERE catalog_item_id = $1"#;
pub const TAGS_SET_SQL: &str = r#"UPDATE catalog_items SET tags = $2, updated_at = $3, source_stream_version = $4 WHERE catalog_item_id = $1"#;
pub const IMAGE_URLS_SET_SQL: &str = r#"UPDATE catalog_items SET image_urls = $2, updated_at = $3, source_stream_version = $4 WHERE catalog_item_id = $1"#;
pub const PRODUCT_ASSET_SETS_SET_SQL: &str = r#"UPDATE catalog_items SET product_asset_sets = $2, updated_at = $3, source_stream_version = $4 WHERE catalog_item_id = $1"#;
pub const IMAGE_FALLBACK_SET_SQL: &str = r#"UPDATE catalog_items SET image_fallback = $2, updated_at = $3, source_stream_version = $4 WHERE catalog_item_id = $1"#;
pub const IMAGE_FALLBACK_CLEARED_SQL: &str = r#"UPDATE catalog_items SET image_fallback = NULL, updated_at = $2, source_stream_version = $3 WHERE catalog_item_id = $1"#;
pub const PRODUCT_REFERENCE_LINKED_SQL: &str = r#"INSERT INTO catalog_external_product_references (
           provider_key,
           external_key,
           catalog_item_id,
           selected_options,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (provider_key, external_key) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           selected_options = EXCLUDED.selected_options,
           updated_at = EXCLUDED.updated_at"#;
pub const TOUCH_SQL: &str = r#"UPDATE catalog_items
         SET updated_at = GREATEST(updated_at, $2),
             source_stream_version = GREATEST(source_stream_version, $3)
         WHERE catalog_item_id = $1"#;
pub const ITEM_REFERENCE_LINKED_SQL: &str = r#"INSERT INTO catalog_external_catalog_item_references (
           provider_key,
           external_key,
           catalog_item_id,
           updated_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (provider_key, external_key) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           updated_at = EXCLUDED.updated_at"#;
pub const PRODUCT_REFERENCE_UNLINKED_SQL: &str = r#"DELETE FROM catalog_external_product_references
         WHERE provider_key = $1
           AND external_key = $2"#;
pub const ITEM_REFERENCE_UNLINKED_SQL: &str = r#"DELETE FROM catalog_external_catalog_item_references
         WHERE provider_key = $1
           AND external_key = $2"#;
pub const GTIN_LINKED_SQL: &str = r#"INSERT INTO catalog_item_gtins (
           gtin,
           catalog_item_id,
           product_form,
           updated_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (gtin) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           product_form = EXCLUDED.product_form,
           updated_at = EXCLUDED.updated_at"#;
pub const GTIN_UNLINKED_SQL: &str = r#"DELETE FROM catalog_item_gtins WHERE gtin = $1"#;
pub const ARCHIVED_SQL: &str = r#"UPDATE catalog_items SET status = 'archived', updated_at = $2, source_stream_version = $3 WHERE catalog_item_id = $1"#;
pub const DRAFT_REMOVED_SQL: &str = r#"DELETE FROM catalog_items WHERE catalog_item_id = $1"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream:
    /// `extractIdFromStreamId` on a stream without the item prefix,
    /// `normalizeLocaleCode` on a language code, or
    /// `resolveLocalizedTextMap` on a text it cannot read.
    Poison,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls.
    ObjectBind(&'static str),
    /// A language code with a character outside ASCII, whose JavaScript case
    /// mapping this port does not reproduce; the group stalls.
    ForeignLocale,
    /// A stored localized text whose English text JavaScript would read from
    /// somewhere this port does not model (see [`text::Text::resolve`]); the
    /// group stalls.
    Unresolved(&'static str),
}

/// The incumbent's writes for a stored fact, in order, or `None` for another
/// type.
pub fn plan(row: &Fact) -> Result<Option<Vec<Statement>>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, &row.stream, row.version, data, &row.recorded_at).map(Some)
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

/// `JSON.stringify(Array.isArray(value) ? value : [])`.
pub fn array_or_empty(value: Option<&Value>) -> Option<String> {
    Some(match value {
        Some(array @ Value::Array(_)) => js::stringify(array),
        _ => "[]".to_owned(),
    })
}

/// `extractIdFromStreamId(event.streamId, STREAM_PREFIX)`.
pub fn item_id(stream: &str) -> Result<String, Stop> {
    stream
        .strip_prefix(ITEM_STREAM_PREFIX)
        .map(str::to_owned)
        .ok_or(Stop::Poison)
}

/// The first stop, a throw before any stall: the incumbent throws while it
/// builds its binds, before node-postgres binds any of them.
fn first_stop(stops: impl IntoIterator<Item = Option<Stop>>) -> Result<(), Stop> {
    let mut stall = None;
    for stop in stops.into_iter().flatten() {
        if stop == Stop::Poison {
            return Err(Stop::Poison);
        }
        stall.get_or_insert(stop);
    }
    stall.map_or(Ok(()), Err)
}

/// The writes for a payload object. `version` is `event.streamVersion` and
/// `recorded_at` is `event.timing.recordedAt`.
pub fn plan_data(
    kind: &str,
    stream: &str,
    version: i64,
    data: &Map<String, Value>,
    recorded_at: &str,
) -> Result<Vec<Statement>, Stop> {
    let at = || Some(recorded_at.to_owned());
    let ver = || Some(version.to_string());
    let get = |name: &str| data.get(name);
    // Only created and the GTIN unlink take no id from the stream; every
    // other handler extracts it first.
    if kind == CREATED {
        return texts(
            CREATED_SQL,
            bind(get("itemId"), "itemId"),
            data,
            at(),
            ver(),
        );
    }
    if kind == GTIN_UNLINKED {
        return Ok(vec![Statement {
            sql: GTIN_UNLINKED_SQL,
            values: vec![bind(get("gtin"), "gtin")?],
        }]);
    }
    let id = Some(item_id(stream)?);
    let one = |sql: &'static str, values: Vec<Option<String>>| Ok(vec![Statement { sql, values }]);
    let touch = || Statement {
        sql: TOUCH_SQL,
        values: vec![id.clone(), at(), ver()],
    };
    match kind {
        METADATA_REVISED => texts(METADATA_REVISED_SQL, Ok(id.clone()), data, at(), ver()),
        BLUEPRINT_ASSIGNED => one(
            BLUEPRINT_ASSIGNED_SQL,
            vec![
                id.clone(),
                bind(get("blueprintId"), "blueprintId")?,
                at(),
                ver(),
            ],
        ),
        // `JSON.stringify([{ fieldId, value }])`: an undefined member is left
        // out of the object.
        FIELD_VALUE_SET => {
            let field = bind(get("fieldId"), "fieldId")?;
            let mut entry = Map::new();
            for name in ["fieldId", "value"] {
                if let Some(value) = get(name) {
                    entry.insert(name.to_owned(), value.clone());
                }
            }
            let entries = Value::Array(vec![Value::Object(entry)]);
            one(
                FIELD_VALUE_SET_SQL,
                vec![
                    id.clone(),
                    field,
                    Some(js::stringify(&entries)),
                    at(),
                    ver(),
                ],
            )
        }
        FIELD_VALUE_CLEARED => one(
            FIELD_VALUE_CLEARED_SQL,
            vec![id.clone(), bind(get("fieldId"), "fieldId")?, at(), ver()],
        ),
        // `JSON.stringify([categoryId])`: an undefined member is `null`.
        CATEGORY_ASSIGNED => {
            let category = get("categoryId").cloned().unwrap_or(Value::Null);
            one(
                CATEGORY_ASSIGNED_SQL,
                vec![
                    id.clone(),
                    Some(js::stringify(&Value::Array(vec![category]))),
                    at(),
                    ver(),
                ],
            )
        }
        CATEGORY_REMOVED => one(
            CATEGORY_REMOVED_SQL,
            vec![
                id.clone(),
                bind(get("categoryId"), "categoryId")?,
                at(),
                ver(),
            ],
        ),
        PUBLISHED => one(PUBLISHED_SQL, vec![id.clone(), at(), ver()]),
        RETIRED | ARCHIVED => one(ARCHIVED_SQL, vec![id.clone(), at(), ver()]),
        IMAGE_FALLBACK_CLEARED => one(IMAGE_FALLBACK_CLEARED_SQL, vec![id.clone(), at(), ver()]),
        TAGS_SET => one(
            TAGS_SET_SQL,
            vec![id.clone(), stringify(get("tags")), at(), ver()],
        ),
        IMAGE_URLS_SET => one(
            IMAGE_URLS_SET_SQL,
            vec![id.clone(), stringify(get("imageUrls")), at(), ver()],
        ),
        PRODUCT_ASSET_SETS_SET => one(
            PRODUCT_ASSET_SETS_SET_SQL,
            vec![
                id.clone(),
                array_or_empty(get("productAssetSets")),
                at(),
                ver(),
            ],
        ),
        IMAGE_FALLBACK_SET => one(
            IMAGE_FALLBACK_SET_SQL,
            vec![id.clone(), stringify(get("imageFallback")), at(), ver()],
        ),
        PRODUCT_REFERENCE_LINKED => Ok(vec![
            Statement {
                sql: PRODUCT_REFERENCE_LINKED_SQL,
                values: vec![
                    bind(get("providerKey"), "providerKey")?,
                    bind(get("externalKey"), "externalKey")?,
                    id.clone(),
                    array_or_empty(get("selectedOptions")),
                    at(),
                ],
            },
            touch(),
        ]),
        ITEM_REFERENCE_LINKED => Ok(vec![
            Statement {
                sql: ITEM_REFERENCE_LINKED_SQL,
                values: vec![
                    bind(get("providerKey"), "providerKey")?,
                    bind(get("externalKey"), "externalKey")?,
                    id.clone(),
                    at(),
                ],
            },
            touch(),
        ]),
        PRODUCT_REFERENCE_UNLINKED | ITEM_REFERENCE_UNLINKED => {
            let sql = if kind == PRODUCT_REFERENCE_UNLINKED {
                PRODUCT_REFERENCE_UNLINKED_SQL
            } else {
                ITEM_REFERENCE_UNLINKED_SQL
            };
            Ok(vec![
                Statement {
                    sql,
                    values: vec![
                        bind(get("providerKey"), "providerKey")?,
                        bind(get("externalKey"), "externalKey")?,
                    ],
                },
                touch(),
            ])
        }
        GTIN_LINKED => one(
            GTIN_LINKED_SQL,
            vec![
                bind(get("gtin"), "gtin")?,
                id.clone(),
                bind(get("productForm"), "productForm")?,
                at(),
            ],
        ),
        DRAFT_REMOVED => one(DRAFT_REMOVED_SQL, vec![id.clone()]),
        _ => Err(Stop::Data),
    }
}

/// Created and revised: the language code and the three localized texts.
/// `id` is the payload's bound item id (created) or the stream's (revised).
fn texts(
    sql: &'static str,
    id: Result<Option<String>, Stop>,
    data: &Map<String, Value>,
    at: Option<String>,
    ver: Option<String>,
) -> Result<Vec<Statement>, Stop> {
    let title = Text::coerce(data.get("title"));
    // `subtitle ? coerceLocalizedTextMap(subtitle) : null`.
    let subtitle = data
        .get("subtitle")
        .filter(|v| text::truthy(v))
        .map(|v| Text::coerce(Some(v)));
    // `coerceLocalizedTextMap(description ?? "")`.
    let empty = Value::String(String::new());
    let description = match data.get("description") {
        None | Some(Value::Null) => Text::coerce(Some(&empty)),
        described => Text::coerce(described),
    };
    let language = text::language(data.get("languageCode"));
    let title_text = title.resolve("title");
    let subtitle_text = subtitle.as_ref().map(|s| s.resolve("subtitle"));
    let description_text = description.resolve("description");
    first_stop([
        id.as_ref().err().copied(),
        language.as_ref().err().copied(),
        title_text.as_ref().err().copied(),
        subtitle_text
            .as_ref()
            .and_then(|r| r.as_ref().err().copied()),
        description_text.as_ref().err().copied(),
    ])?;
    Ok(vec![Statement {
        sql,
        values: vec![
            id?,
            Some(language?),
            title.json(),
            Some(title_text?),
            subtitle.as_ref().and_then(Text::json),
            subtitle_text.transpose()?,
            description.json(),
            Some(description_text?),
            at,
            ver,
        ],
    }])
}
