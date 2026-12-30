//! One leased pass of Pricing's `pricing-catalog-input-projection`, its
//! replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored Catalog fact becomes the
//! statements of the incumbent's composed handlers
//! (`buildPricingCatalogInputProjectionHandlers` and
//! `buildPricingPriceSignalCatalogProjectionHandlers`), in their order and
//! with the values node-postgres would bind. See the README for what it does
//! not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

mod key;
mod slug;
mod text;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.catalog-input-projection";
pub const PROJECTION: &str = "pricing-catalog-input-projection";
pub const CHECKPOINT: &str = "pricing-catalog-input-projection:catalog:v8";
pub const LEASE: &str = "projection-group:pricing.pricing-catalog-input-projection";

pub const CATEGORY_CREATED: &str = "catalog.category.created";
pub const CATEGORY_REVISED: &str = "catalog.category.revised";
pub const CATEGORY_PUBLISHED: &str = "catalog.category.published";
pub const CATEGORY_DEPRECATED: &str = "catalog.category.deprecated";
pub const CATEGORY_ARCHIVED: &str = "catalog.category.archived";
pub const ITEM_CREATED: &str = "catalog.catalog-item.created";
pub const FIELD_VALUE_SET: &str = "catalog.catalog-item.field-value-set";
pub const FIELD_VALUE_CLEARED: &str = "catalog.catalog-item.field-value-cleared";
pub const DISPLAY_IDENTITY: &str = "catalog.catalog-item.display-identity-resolved";
pub const ITEM_PUBLISHED: &str = "catalog.catalog-item.published";
pub const ITEM_RETIRED: &str = "catalog.catalog-item.retired";
pub const ITEM_ARCHIVED: &str = "catalog.catalog-item.archived";
pub const PRODUCT_LINKED: &str = "catalog.catalog-item.external-product-reference-linked";
pub const PRODUCT_UNLINKED: &str = "catalog.catalog-item.external-product-reference-unlinked";
pub const ITEM_LINKED: &str = "catalog.catalog-item.external-catalog-item-reference-linked";
pub const ITEM_UNLINKED: &str = "catalog.catalog-item.external-catalog-item-reference-unlinked";
pub const CATEGORY_ASSIGNED: &str = "catalog.catalog-item.category-assigned";
pub const CATEGORY_REMOVED: &str = "catalog.catalog-item.category-removed";
pub const REFERENCE_CREATED: &str = "catalog.reference-record.created";
pub const REFERENCE_REVISED: &str = "catalog.reference-record.revised";
pub const REFERENCE_PUBLISHED: &str = "catalog.reference-record.published";
pub const REFERENCE_DEPRECATED: &str = "catalog.reference-record.deprecated";
pub const REFERENCE_ARCHIVED: &str = "catalog.reference-record.archived";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 23] = [
    CATEGORY_CREATED,
    CATEGORY_REVISED,
    CATEGORY_PUBLISHED,
    CATEGORY_DEPRECATED,
    CATEGORY_ARCHIVED,
    ITEM_CREATED,
    FIELD_VALUE_SET,
    FIELD_VALUE_CLEARED,
    DISPLAY_IDENTITY,
    ITEM_PUBLISHED,
    ITEM_RETIRED,
    ITEM_ARCHIVED,
    PRODUCT_LINKED,
    PRODUCT_UNLINKED,
    ITEM_LINKED,
    ITEM_UNLINKED,
    CATEGORY_ASSIGNED,
    CATEGORY_REMOVED,
    REFERENCE_CREATED,
    REFERENCE_REVISED,
    REFERENCE_PUBLISHED,
    REFERENCE_DEPRECATED,
    REFERENCE_ARCHIVED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "pricing_catalog_item_inputs",
    "pricing_catalog_category_inputs",
    "pricing_catalog_reference_inputs",
    "pricing_catalog_reference_records",
    "pricing_external_product_reference_inputs",
    "pricing_external_catalog_item_reference_inputs",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "pricing",
    version: 8,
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
    rejected: "pricing catalog input mutation rejected",
    interrupted: "pricing catalog input transaction interrupted",
};

/// `extractIdFromStreamId`'s prefixes.
pub const CATEGORY_STREAM: &str = "catalog.category-";
pub const ITEM_STREAM: &str = "catalog.item-";
pub const REFERENCE_STREAM: &str = "catalog.reference-record-";

/// The incumbent's statements, byte for byte.
/// `refreshItemProductLine`: binds the item id and the time.
pub const ITEM_REFRESH: &str = r#"WITH RECURSIVE reference_frontier AS (
       SELECT input.reference_id,
              0 AS depth,
              ARRAY[input.reference_id]::text[] AS path
       FROM pricing_catalog_reference_inputs AS input
       WHERE input.catalog_item_id = $1 AND input.reference_id IS NOT NULL
       UNION ALL
       SELECT relationship.value->>'referenceId',
              frontier.depth + 1,
              array_append(frontier.path, relationship.value->>'referenceId')
       FROM reference_frontier AS frontier
       JOIN pricing_catalog_reference_records AS record
         ON record.reference_id = frontier.reference_id
       CROSS JOIN LATERAL jsonb_array_elements(record.relationships) AS relationship(value)
       WHERE relationship.value->>'relationshipType' = 'part-of'
         AND relationship.value->>'referenceId' IS NOT NULL
         AND NOT (relationship.value->>'referenceId' = ANY(frontier.path))
     ), resolved AS (
       SELECT frontier.reference_id, record.name
       FROM reference_frontier AS frontier
       JOIN pricing_catalog_reference_records AS record ON record.reference_id = frontier.reference_id
       WHERE record.type_key = 'product-line'
       ORDER BY frontier.depth ASC, frontier.reference_id ASC
       LIMIT 1
     )
     UPDATE pricing_catalog_item_inputs AS item
     SET product_line_reference_id = resolved.reference_id,
         product_line_name = resolved.name,
         product_line_version = COALESCE(item.product_line_version, 0) + 1,
         updated_at = $2
     FROM (SELECT 1) AS card LEFT JOIN resolved ON true
     WHERE item.catalog_item_id = $1
       AND (item.product_line_reference_id, item.product_line_name)
           IS DISTINCT FROM (resolved.reference_id, resolved.name)"#;
/// `refreshProductLineInputs`: binds the reference id and the time.
pub const REFRESH: &str = r#"WITH RECURSIVE descendants(reference_id) AS (
       SELECT $1::text
       UNION
       SELECT record.reference_id
       FROM pricing_catalog_reference_records AS record
       CROSS JOIN LATERAL jsonb_array_elements(record.relationships) AS relationship(value)
       JOIN descendants ON relationship.value->>'relationshipType' = 'part-of'
                        AND relationship.value->>'referenceId' = descendants.reference_id
     ), affected AS (
       SELECT DISTINCT input.catalog_item_id
       FROM pricing_catalog_reference_inputs AS input
       JOIN descendants ON descendants.reference_id = input.reference_id
     ), reference_frontier AS (
       SELECT input.catalog_item_id,
              input.reference_id,
              0 AS depth,
              ARRAY[input.reference_id]::text[] AS path
       FROM pricing_catalog_reference_inputs AS input
       JOIN affected ON affected.catalog_item_id = input.catalog_item_id
       WHERE input.reference_id IS NOT NULL
       UNION ALL
       SELECT frontier.catalog_item_id,
              relationship.value->>'referenceId',
              frontier.depth + 1,
              array_append(frontier.path, relationship.value->>'referenceId')
       FROM reference_frontier AS frontier
       JOIN pricing_catalog_reference_records AS record
         ON record.reference_id = frontier.reference_id
       CROSS JOIN LATERAL jsonb_array_elements(record.relationships) AS relationship(value)
       WHERE relationship.value->>'relationshipType' = 'part-of'
         AND relationship.value->>'referenceId' IS NOT NULL
         AND NOT (relationship.value->>'referenceId' = ANY(frontier.path))
     ), resolved AS (
       SELECT DISTINCT ON (frontier.catalog_item_id)
              frontier.catalog_item_id, frontier.reference_id, record.name
       FROM reference_frontier AS frontier
       JOIN pricing_catalog_reference_records AS record ON record.reference_id = frontier.reference_id
       WHERE record.type_key = 'product-line'
       ORDER BY frontier.catalog_item_id, frontier.depth ASC, frontier.reference_id ASC
     )
     UPDATE pricing_catalog_item_inputs AS item
     SET product_line_reference_id = resolved.reference_id,
         product_line_name = resolved.name,
         product_line_version = COALESCE(item.product_line_version, 0) + 1,
         updated_at = $2
     FROM affected LEFT JOIN resolved ON resolved.catalog_item_id = affected.catalog_item_id
     WHERE item.catalog_item_id = affected.catalog_item_id
       AND (item.product_line_reference_id, item.product_line_name)
           IS DISTINCT FROM (resolved.reference_id, resolved.name)"#;
pub const REFERENCE_UPSERT: &str = r#"INSERT INTO pricing_catalog_reference_records
       (reference_id, type_key, name, relationships, status, updated_at, last_stream_version)
     VALUES ($1, $2, $3, $4, 'draft', $5, $6)
     ON CONFLICT (reference_id) DO UPDATE
       SET type_key = EXCLUDED.type_key,
           name = EXCLUDED.name,
           relationships = EXCLUDED.relationships,
           updated_at = EXCLUDED.updated_at,
           last_stream_version = EXCLUDED.last_stream_version
       WHERE pricing_catalog_reference_records.last_stream_version < EXCLUDED.last_stream_version"#;
pub const REFERENCE_STATUS: &str = r#"UPDATE pricing_catalog_reference_records SET status = $2, updated_at = $3, last_stream_version = $4
         WHERE reference_id = $1 AND last_stream_version < $4"#;
pub const REFERENCE_INPUT: &str = r#"INSERT INTO pricing_catalog_reference_inputs
         (catalog_item_id, field_id, reference_id, updated_at, last_stream_version)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (catalog_item_id, field_id) DO UPDATE
         SET reference_id = EXCLUDED.reference_id,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_catalog_reference_inputs.last_stream_version < EXCLUDED.last_stream_version"#;
pub const CATEGORY_STATUS: &str = r#"UPDATE pricing_catalog_category_inputs SET status = $2, updated_at = $3, last_stream_version = $4
       WHERE category_id = $1 AND last_stream_version < $4"#;
pub const CATEGORY_CREATE: &str = r#"INSERT INTO pricing_catalog_category_inputs (category_id, name, status, updated_at, last_stream_version)
         VALUES ($1, $2, 'draft', $3, $4) ON CONFLICT (category_id) DO NOTHING"#;
pub const CATEGORY_REVISE: &str = r#"UPDATE pricing_catalog_category_inputs SET name = $2, updated_at = $3, last_stream_version = $4
         WHERE category_id = $1 AND last_stream_version < $4"#;
pub const ITEM_CREATE: &str = r#"INSERT INTO pricing_catalog_item_inputs (
           catalog_item_id,
           language_code,
           title,
           subtitle,
           status,
           slug,
           updated_at
         ) VALUES ($1, $2, $3, $4, 'draft', $5, $6)
         ON CONFLICT (catalog_item_id) DO UPDATE
         SET language_code = EXCLUDED.language_code,
             title = EXCLUDED.title,
             subtitle = EXCLUDED.subtitle,
             slug = EXCLUDED.slug,
             updated_at = EXCLUDED.updated_at"#;
pub const ITEM_IDENTITY: &str = r#"UPDATE pricing_catalog_item_inputs
         SET language_code = $2,
             title = $3,
             subtitle = $4,
             slug = $5,
             updated_at = $6
         WHERE catalog_item_id = $1"#;
pub const ITEM_PUBLISH: &str = r#"UPDATE pricing_catalog_item_inputs
         SET status = 'active',
             updated_at = $2
         WHERE catalog_item_id = $1"#;
/// The retired and archived handlers share this text.
pub const ITEM_RETIRE: &str = r#"UPDATE pricing_catalog_item_inputs
         SET status = 'archived',
             updated_at = $2
         WHERE catalog_item_id = $1"#;
pub const CATEGORY_ASSIGN: &str = r#"UPDATE pricing_catalog_item_inputs
         SET category_ids = ARRAY(SELECT DISTINCT unnest(category_ids || ARRAY[$2::text])),
             updated_at = $3
         WHERE catalog_item_id = $1"#;
pub const CATEGORY_REMOVE: &str = r#"UPDATE pricing_catalog_item_inputs
         SET category_ids = array_remove(category_ids, $2::text),
             updated_at = $3
         WHERE catalog_item_id = $1"#;
pub const EXTERNAL_ITEM_LINK: &str = r#"INSERT INTO pricing_external_catalog_item_reference_inputs (
           provider_key, external_key, catalog_item_id, updated_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (provider_key, external_key) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           updated_at = EXCLUDED.updated_at"#;
pub const EXTERNAL_ITEM_UNLINK: &str = r#"DELETE FROM pricing_external_catalog_item_reference_inputs
         WHERE provider_key = $1 AND external_key = $2"#;
pub const EXTERNAL_PRODUCT_LINK: &str = r#"INSERT INTO pricing_external_product_reference_inputs (
           provider_key,
           external_key,
           catalog_item_id,
           catalog_product_key,
           selected_options,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         ON CONFLICT (provider_key, external_key) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           catalog_product_key = EXCLUDED.catalog_product_key,
           selected_options = EXCLUDED.selected_options,
           updated_at = EXCLUDED.updated_at"#;
pub const EXTERNAL_PRODUCT_UNLINK: &str = r#"DELETE FROM pricing_external_product_reference_inputs
         WHERE provider_key = $1
           AND external_key = $2"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, Clone, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// One step of the incumbent's handler, in its order. A later step runs only
/// when every earlier one succeeded.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Run(Statement),
    /// The handler throws before its first statement. Its strict-per-stream
    /// policy quarantines the stream, and so does this port.
    Throw(&'static str),
    /// A value node-postgres binds as an array literal, an object it binds as
    /// `JSON.stringify` text in its jsonb key order, a localized text key
    /// outside ASCII, a display title that is not text, or an option order
    /// `localeCompare` decides outside the identifiers this port collates.
    /// This port renders none of them, so the group stalls here rather than
    /// diverge. Every throw the incumbent would reach is found first.
    Stall(&'static str),
}

/// `event.data` is not a JSON object. The incumbent's page read refuses such
/// a row before any handler runs, so its group stalls on it.
#[derive(Debug, PartialEq, Eq)]
pub struct NotAnObject;

/// A localized text the incumbent refuses or this port cannot read.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `normalizeLocaleCode` throws on a key.
    Locale,
    /// A key outside ASCII, whose JavaScript case mapping this port does not
    /// reproduce.
    ForeignLocale,
}

/// The incumbent's steps for a stored fact, or `None` for another type. The
/// steps are its statements, or a single throw or stall.
pub fn plan(row: &Fact) -> Result<Option<Vec<Step>>, NotAnObject> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(NotAnObject)?;
    let mut checks = Checks::default();
    let steps = match statements(row, data, &mut checks) {
        Err(reason) => vec![Step::Throw(reason)],
        Ok(_) if checks.stall.is_some() => vec![Step::Stall(checks.stall.unwrap())],
        Ok(statements) => statements.into_iter().map(Step::Run).collect(),
    };
    Ok(Some(steps))
}

/// The first value this port does not render. The incumbent's throws come
/// first: none of its handlers throws after a statement, so a fact that
/// throws anywhere quarantines its stream whatever else it carries.
#[derive(Default)]
struct Checks {
    stall: Option<&'static str>,
}

impl Checks {
    fn stall(&mut self, reason: &'static str) {
        self.stall.get_or_insert(reason);
    }

    /// node-postgres's `prepareValue` for a payload member: SQL NULL for null
    /// or undefined, a string as itself, a number or boolean as its
    /// `JSON.stringify` text. An array or object stalls.
    fn bind(&mut self, value: Option<&Value>, name: &'static str) -> Option<String> {
        match value {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(Value::Array(_) | Value::Object(_)) => {
                self.stall(name);
                None
            }
            Some(value) => Some(js::stringify(value)),
        }
    }

    /// `resolveLocalizedTextMap(coerceLocalizedTextMap(value))`.
    fn text(&mut self, value: Option<&Value>, name: &'static str) -> Result<String, &'static str> {
        match text::coerce(value) {
            Ok(values) => Ok(text::resolve(&values)),
            Err(Refusal::Locale) => Err(name),
            Err(Refusal::ForeignLocale) => {
                self.stall(name);
                Ok(String::new())
            }
        }
    }
}

/// `extractIdFromStreamId`, which throws without the prefix.
fn stream_id(row: &Fact, prefix: &str) -> Result<String, &'static str> {
    row.stream
        .strip_prefix(prefix)
        .map(str::to_owned)
        .ok_or("streamId")
}

fn run(sql: &'static str, values: Vec<Option<String>>) -> Statement {
    Statement { sql, values }
}

fn statements(
    row: &Fact,
    data: &Map<String, Value>,
    checks: &mut Checks,
) -> Result<Vec<Statement>, &'static str> {
    let at = Some(row.recorded_at.clone());
    let version = Some(row.version.to_string());
    let kind = row.kind.as_str();
    let status = |kind: &str| -> Option<String> {
        Some(
            match kind {
                CATEGORY_PUBLISHED | REFERENCE_PUBLISHED => "active",
                CATEGORY_DEPRECATED | REFERENCE_DEPRECATED => "deprecated",
                _ => "archived",
            }
            .to_owned(),
        )
    };
    Ok(match kind {
        CATEGORY_CREATED => {
            let id = checks.bind(data.get("categoryId"), "categoryId");
            let name = checks.text(data.get("name"), "name")?;
            vec![run(CATEGORY_CREATE, vec![id, Some(name), at, version])]
        }
        CATEGORY_REVISED => {
            let id = stream_id(row, CATEGORY_STREAM)?;
            let name = checks.text(data.get("name"), "name")?;
            vec![run(
                CATEGORY_REVISE,
                vec![Some(id), Some(name), at, version],
            )]
        }
        CATEGORY_PUBLISHED | CATEGORY_DEPRECATED | CATEGORY_ARCHIVED => {
            let id = stream_id(row, CATEGORY_STREAM)?;
            vec![run(
                CATEGORY_STATUS,
                vec![Some(id), status(kind), at, version],
            )]
        }
        ITEM_CREATED => {
            let title = checks.text(data.get("title"), "title")?;
            // `subtitle === null || subtitle === undefined ? null : text || null`
            let subtitle = match data.get("subtitle") {
                None | Some(Value::Null) => None,
                present => Some(checks.text(present, "subtitle")?).filter(|s| !s.is_empty()),
            };
            let Some(Value::String(id)) = data.get("itemId") else {
                // `createSlugBase(id)` reads `id.normalize`.
                return Err("itemId");
            };
            let slug = slug::item(&[&title, subtitle.as_deref().unwrap_or("")], id);
            let language = language(data, checks);
            vec![run(
                ITEM_CREATE,
                vec![
                    Some(id.clone()),
                    language,
                    Some(title),
                    subtitle,
                    Some(slug),
                    at,
                ],
            )]
        }
        FIELD_VALUE_SET | FIELD_VALUE_CLEARED => {
            let item = stream_id(row, ITEM_STREAM)?;
            let field = checks.bind(data.get("fieldId"), "fieldId");
            let reference = if kind == FIELD_VALUE_SET {
                reference_id(data.get("value"))
            } else {
                None
            };
            vec![
                run(
                    REFERENCE_INPUT,
                    vec![Some(item.clone()), field, reference, at.clone(), version],
                ),
                run(ITEM_REFRESH, vec![Some(item), at]),
            ]
        }
        DISPLAY_IDENTITY => {
            // `data.subtitle?.trim() || null`
            let subtitle = match data.get("subtitle") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(js::trim(s).to_owned()).filter(|s| !s.is_empty()),
                Some(_) => return Err("subtitle"),
            };
            let Some(Value::String(id)) = data.get("catalogItemId") else {
                return Err("catalogItemId");
            };
            // `[data.title, subtitle].filter(Boolean).join(" ")` renders any
            // title; this port reads only text.
            let title = match data.get("title") {
                None | Some(Value::Null) => None,
                Some(Value::String(title)) => Some(title.clone()),
                Some(_) => {
                    checks.stall("title");
                    None
                }
            };
            let slug = slug::item(
                &[
                    title.as_deref().unwrap_or(""),
                    subtitle.as_deref().unwrap_or(""),
                ],
                id,
            );
            let language = language(data, checks);
            vec![run(
                ITEM_IDENTITY,
                vec![Some(id.clone()), language, title, subtitle, Some(slug), at],
            )]
        }
        ITEM_PUBLISHED => vec![run(
            ITEM_PUBLISH,
            vec![Some(stream_id(row, ITEM_STREAM)?), at],
        )],
        ITEM_RETIRED | ITEM_ARCHIVED => {
            vec![run(
                ITEM_RETIRE,
                vec![Some(stream_id(row, ITEM_STREAM)?), at],
            )]
        }
        CATEGORY_ASSIGNED | CATEGORY_REMOVED => {
            let item = stream_id(row, ITEM_STREAM)?;
            let category = checks.bind(data.get("categoryId"), "categoryId");
            let sql = if kind == CATEGORY_ASSIGNED {
                CATEGORY_ASSIGN
            } else {
                CATEGORY_REMOVE
            };
            vec![run(sql, vec![Some(item), category, at])]
        }
        REFERENCE_CREATED | REFERENCE_REVISED => {
            // `data.referenceRecordId ?? extractIdFromStreamId(...)`
            let reference = match data.get("referenceRecordId") {
                None | Some(Value::Null) => Some(stream_id(row, REFERENCE_STREAM)?),
                present => checks.bind(present, "referenceRecordId"),
            };
            let type_key = checks.bind(data.get("typeKey"), "typeKey");
            let name = checks.text(data.get("name"), "name")?;
            let relationships = match data.get("relationships") {
                Some(value @ Value::Array(_)) => js::stringify(value),
                _ => "[]".to_owned(),
            };
            vec![
                run(
                    REFERENCE_UPSERT,
                    vec![
                        reference.clone(),
                        type_key,
                        Some(name),
                        Some(relationships),
                        at.clone(),
                        version,
                    ],
                ),
                run(REFRESH, vec![reference, at]),
            ]
        }
        REFERENCE_PUBLISHED | REFERENCE_DEPRECATED | REFERENCE_ARCHIVED => {
            let reference = stream_id(row, REFERENCE_STREAM)?;
            vec![
                run(
                    REFERENCE_STATUS,
                    vec![Some(reference.clone()), status(kind), at.clone(), version],
                ),
                run(REFRESH, vec![Some(reference), at]),
            ]
        }
        ITEM_LINKED => {
            let item = stream_id(row, ITEM_STREAM)?;
            let provider = checks.bind(data.get("providerKey"), "providerKey");
            let external = checks.bind(data.get("externalKey"), "externalKey");
            vec![run(
                EXTERNAL_ITEM_LINK,
                vec![provider, external, Some(item), at],
            )]
        }
        PRODUCT_LINKED => {
            let item = stream_id(row, ITEM_STREAM)?;
            let selected = key::selected_options(data.get("selectedOptions"));
            let product = match key::product_key(&item, &selected) {
                Some(product) => Some(product),
                None => {
                    checks.stall("selectedOptions");
                    None
                }
            };
            let options: Vec<Value> = selected
                .iter()
                .map(|(dimension, option)| json!({"dimensionId": dimension, "optionId": option}))
                .collect();
            let provider = checks.bind(data.get("providerKey"), "providerKey");
            let external = checks.bind(data.get("externalKey"), "externalKey");
            vec![run(
                EXTERNAL_PRODUCT_LINK,
                vec![
                    provider,
                    external,
                    Some(item),
                    product,
                    Some(js::stringify(&Value::Array(options))),
                    at,
                ],
            )]
        }
        ITEM_UNLINKED | PRODUCT_UNLINKED => {
            let provider = checks.bind(data.get("providerKey"), "providerKey");
            let external = checks.bind(data.get("externalKey"), "externalKey");
            let sql = if kind == ITEM_UNLINKED {
                EXTERNAL_ITEM_UNLINK
            } else {
                EXTERNAL_PRODUCT_UNLINK
            };
            vec![run(sql, vec![provider, external])]
        }
        _ => unreachable!("every subscribed type has a handler"),
    })
}

/// `data.languageCode ?? "en"`.
fn language(data: &Map<String, Value>, checks: &mut Checks) -> Option<String> {
    match data.get("languageCode") {
        None | Some(Value::Null) => Some("en".to_owned()),
        present => checks.bind(present, "languageCode"),
    }
}

/// `referenceIdFromValue`: an object's `referenceId ?? reference_record_id`,
/// when that is a non-empty string.
fn reference_id(value: Option<&Value>) -> Option<String> {
    let Some(Value::Object(value)) = value else {
        return None;
    };
    let candidate = match value.get("referenceId") {
        None | Some(Value::Null) => value.get("reference_record_id"),
        present => present,
    };
    match candidate {
        Some(Value::String(id)) if !id.is_empty() => Some(id.clone()),
        _ => None,
    }
}
