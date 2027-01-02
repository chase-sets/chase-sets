//! The leased Inventory catalog mirror replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake or readiness.
//! Each stored Catalog fact becomes the statements of the incumbent
//! `buildInventoryCatalogItemProjectionHandlers` (the shared
//! `buildCatalogMirrorProjectionHandlers` with Inventory's options, plus
//! Inventory's own reference, card evidence and GTIN handlers), with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod schema;
pub mod sql;
#[cfg(test)]
mod tests;
pub mod text;

use sql::*;

pub const SUBSCRIPTION: &str = "inventory.catalog-item-projection";
pub const PROJECTION: &str = "inventory-catalog-item-projection";
pub const CHECKPOINT: &str = "inventory-catalog-item-projection:catalog:v5";
pub const LEASE: &str = "projection-group:inventory.inventory-catalog-item-projection";

pub const ITEM_CREATED_EVENT: &str = "catalog.catalog-item.created";
pub const BLUEPRINT_ASSIGNED_EVENT: &str = "catalog.catalog-item.blueprint-assigned";
pub const ITEM_PUBLISHED_EVENT: &str = "catalog.catalog-item.published";
pub const DISPLAY_IDENTITY_EVENT: &str = "catalog.catalog-item.display-identity-resolved";
pub const CATALOG_ITEM_REFERENCE_LINKED_EVENT: &str =
    "catalog.catalog-item.external-catalog-item-reference-linked";
pub const CATALOG_ITEM_REFERENCE_UNLINKED_EVENT: &str =
    "catalog.catalog-item.external-catalog-item-reference-unlinked";
pub const PRODUCT_REFERENCE_LINKED_EVENT: &str =
    "catalog.catalog-item.external-product-reference-linked";
pub const PRODUCT_REFERENCE_UNLINKED_EVENT: &str =
    "catalog.catalog-item.external-product-reference-unlinked";
pub const GTIN_LINKED_EVENT: &str = "catalog.catalog-item.gtin-linked";
pub const GTIN_UNLINKED_EVENT: &str = "catalog.catalog-item.gtin-unlinked";
pub const FIELD_VALUE_SET_EVENT: &str = "catalog.catalog-item.field-value-set";
pub const FIELD_VALUE_CLEARED_EVENT: &str = "catalog.catalog-item.field-value-cleared";
pub const ITEM_RETIRED_EVENT: &str = "catalog.catalog-item.retired";
pub const ITEM_ARCHIVED_EVENT: &str = "catalog.catalog-item.archived";
pub const BLUEPRINT_CREATED_EVENT: &str = "catalog.blueprint.created";
pub const BLUEPRINT_REVISED_EVENT: &str = "catalog.blueprint.revised";
pub const DIMENSIONS_SET_EVENT: &str = "catalog.blueprint.dimensions-set";
pub const RESOLUTION_RULES_SET_EVENT: &str = "catalog.blueprint.product-resolution-rules-set";
pub const BLUEPRINT_PUBLISHED_EVENT: &str = "catalog.blueprint.published";
pub const DIMENSION_CREATED_EVENT: &str = "catalog.dimension.created";
pub const DIMENSION_REVISED_EVENT: &str = "catalog.dimension.revised";
pub const OPTION_ADDED_EVENT: &str = "catalog.dimension.option-added";
pub const OPTION_REVISED_EVENT: &str = "catalog.dimension.option-revised";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 23] = [
    ITEM_CREATED_EVENT,
    BLUEPRINT_ASSIGNED_EVENT,
    ITEM_PUBLISHED_EVENT,
    DISPLAY_IDENTITY_EVENT,
    CATALOG_ITEM_REFERENCE_LINKED_EVENT,
    CATALOG_ITEM_REFERENCE_UNLINKED_EVENT,
    PRODUCT_REFERENCE_LINKED_EVENT,
    PRODUCT_REFERENCE_UNLINKED_EVENT,
    GTIN_LINKED_EVENT,
    GTIN_UNLINKED_EVENT,
    FIELD_VALUE_SET_EVENT,
    FIELD_VALUE_CLEARED_EVENT,
    ITEM_RETIRED_EVENT,
    ITEM_ARCHIVED_EVENT,
    BLUEPRINT_CREATED_EVENT,
    BLUEPRINT_REVISED_EVENT,
    DIMENSIONS_SET_EVENT,
    RESOLUTION_RULES_SET_EVENT,
    BLUEPRINT_PUBLISHED_EVENT,
    DIMENSION_CREATED_EVENT,
    DIMENSION_REVISED_EVENT,
    OPTION_ADDED_EVENT,
    OPTION_REVISED_EVENT,
];
/// The group's `ownedTables`. Its reset is replay-only, so no table is cleared.
pub const OWNED_TABLES: &[&str] = &[
    "inventory_catalog_items",
    "inventory_catalog_blueprints",
    "inventory_catalog_dimensions",
    "inventory_catalog_dimension_options",
    "inventory_catalog_external_catalog_item_references",
    "inventory_catalog_external_product_references",
];

/// `catalog-mirror.ts`'s stream prefixes, which `extractIdFromStreamId` strips.
pub const ITEM_STREAM_PREFIX: &str = "catalog.item-";
pub const BLUEPRINT_STREAM_PREFIX: &str = "catalog.blueprint-";
pub const DIMENSION_STREAM_PREFIX: &str = "catalog.dimension-";
/// `catalogSeedIds.fields`, whose values Inventory mirrors as card evidence.
pub const CARD_VARIANT_FIELD: &str = "fld_seed_card_variant";
pub const CARD_NUMBER_FIELD: &str = "fld_seed_card_number";
/// Inventory's mirror options: `itemStatusTransitions` is unset, so a
/// publication writes `active` and a retirement or archive `archived`.
pub const PUBLISHED_STATUS: &str = "active";
pub const RETIRED_STATUS: &str = "archived";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "inventory",
    version: 5,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    // The incumbent's: one fact about an option rewrites every card of a blueprint at once.
    statement_seconds: NonZeroU32::new(30).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    // Two such statements fit, one for each of an option's larger blueprints.
    pass_timeout: Duration::from_secs(60),
    rejected: "catalog mirror mutation rejected",
    interrupted: "catalog mirror transaction interrupted",
};

/// One step of a fact's handler, in the incumbent's order. Binds are the
/// text node-postgres sends, or `None` for SQL NULL.
#[derive(Debug, Clone, PartialEq)]
pub enum Op {
    /// One statement.
    Write(&'static str, Vec<Option<String>>),
    /// `mirrorCardEvidence`: the conditional update, then
    /// `reopenChannelSkuLinksForCatalogItem` when it changed a row.
    Evidence {
        sql: &'static str,
        item: String,
        value: Option<String>,
        at: String,
    },
    /// `refreshCatalogMirrorItem` for this item id bind.
    RefreshItem(Option<String>),
    /// `refreshCatalogMirrorItemsByBlueprint`.
    RefreshBlueprint(String),
    /// `findBlueprintIdsByDimension` with these binds, then a refresh of each
    /// blueprint found.
    RefreshByDimension([Option<String>; 3]),
    /// `findBlueprintIdsByDimensionOption` with this bind, then a refresh of
    /// each blueprint found.
    RefreshByOption(Option<String>),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls.
    ObjectBind(&'static str),
    /// `extractIdFromStreamId` throws: the stream lacks the prefix.
    WrongStream,
    /// `normalizeLocaleCode` throws on a localized text key.
    Locale,
    /// A localized text key with a character outside ASCII, whose JavaScript
    /// case mapping this port does not reproduce; the group stalls.
    ForeignLocale,
    /// `data.subtitle?.trim()` throws: the subtitle is neither a string nor
    /// nullish.
    Subtitle,
    /// A stored blueprint's rules have a shape this port does not rebuild a
    /// product schema from (see `schema::rules`); the group stalls.
    Schema,
}

impl Refusal {
    /// Whether the incumbent throws a plain Error for this fact, which
    /// quarantines its stream. Every other refusal stalls the group.
    pub fn quarantines(&self) -> bool {
        matches!(self, Self::WrongStream | Self::Locale | Self::Subtitle)
    }
}

/// The incumbent handler's steps for the stored fact, in order. A type
/// outside the subscription, and card evidence for another field, plan none.
pub fn plan(row: &Fact) -> Result<Vec<Op>, Refusal> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(Vec::new());
    }
    let Value::Object(data) = &row.payload else {
        return Err(Refusal::Data);
    };
    let at = || Some(row.recorded_at.clone());
    let member = |name: &'static str| bind(data.get(name), name);
    let id = |prefix: &str| stream_id(&row.stream, prefix);
    let owned = |s: &str| Some(s.to_owned());
    Ok(match row.kind.as_str() {
        ITEM_CREATED_EVENT => {
            let title = text::resolve(&text::coerce(data.get("title"))?);
            let subtitle = optional_text(data.get("subtitle"))?;
            let item = member("itemId")?;
            vec![
                Op::Write(
                    ITEM_CREATED,
                    vec![item.clone(), language(data)?, Some(title), subtitle, at()],
                ),
                Op::RefreshItem(item),
            ]
        }
        BLUEPRINT_ASSIGNED_EVENT => {
            let item = id(ITEM_STREAM_PREFIX)?;
            vec![
                Op::Write(
                    BLUEPRINT_ASSIGNED,
                    vec![Some(item.clone()), member("blueprintId")?, at()],
                ),
                Op::RefreshItem(Some(item)),
            ]
        }
        ITEM_PUBLISHED_EVENT => {
            let item = id(ITEM_STREAM_PREFIX)?;
            vec![
                Op::Write(
                    ITEM_PUBLISHED,
                    vec![Some(item.clone()), owned(PUBLISHED_STATUS), at()],
                ),
                // `refreshProductSchemaOnItemPublished: true`.
                Op::RefreshItem(Some(item)),
            ]
        }
        ITEM_RETIRED_EVENT | ITEM_ARCHIVED_EVENT => {
            let item = id(ITEM_STREAM_PREFIX)?;
            vec![Op::Write(
                ITEM_STATUS,
                vec![Some(item), owned(RETIRED_STATUS), at()],
            )]
        }
        BLUEPRINT_CREATED_EVENT => {
            let name = text::resolve(&text::coerce(data.get("name"))?);
            vec![Op::Write(
                BLUEPRINT_CREATED,
                vec![member("blueprintId")?, Some(name), at()],
            )]
        }
        BLUEPRINT_REVISED_EVENT => {
            let blueprint = id(BLUEPRINT_STREAM_PREFIX)?;
            let name = text::resolve(&text::coerce(data.get("name"))?);
            vec![
                Op::Write(
                    BLUEPRINT_REVISED,
                    vec![Some(blueprint.clone()), Some(name), at()],
                ),
                Op::RefreshBlueprint(blueprint),
            ]
        }
        DIMENSIONS_SET_EVENT | RESOLUTION_RULES_SET_EVENT => {
            let blueprint = id(BLUEPRINT_STREAM_PREFIX)?;
            let (sql, name) = if row.kind == DIMENSIONS_SET_EVENT {
                (BLUEPRINT_RULES, "dimensionRules")
            } else {
                (BLUEPRINT_ORDER, "canonicalDimensionOrder")
            };
            // `JSON.stringify(Array.isArray(value) ? value : [])`
            let list = match data.get(name) {
                Some(value @ Value::Array(_)) => js::stringify(value),
                _ => "[]".to_owned(),
            };
            vec![
                Op::Write(sql, vec![Some(blueprint.clone()), Some(list), at()]),
                Op::RefreshBlueprint(blueprint),
            ]
        }
        BLUEPRINT_PUBLISHED_EVENT => {
            let blueprint = id(BLUEPRINT_STREAM_PREFIX)?;
            vec![
                Op::Write(BLUEPRINT_PUBLISHED, vec![Some(blueprint.clone()), at()]),
                Op::RefreshBlueprint(blueprint),
            ]
        }
        DIMENSION_CREATED_EVENT => {
            let name = text::resolve(&text::coerce(data.get("name"))?);
            let dimension = data.get("dimensionId");
            vec![
                Op::Write(
                    DIMENSION,
                    vec![bind(dimension, "dimensionId")?, Some(name), at()],
                ),
                Op::RefreshByDimension(dimension_binds(dimension)?),
            ]
        }
        DIMENSION_REVISED_EVENT => {
            let dimension = Value::String(id(DIMENSION_STREAM_PREFIX)?);
            let name = text::resolve(&text::coerce(data.get("name"))?);
            vec![
                Op::Write(
                    DIMENSION,
                    vec![bind(Some(&dimension), "dimensionId")?, Some(name), at()],
                ),
                Op::RefreshByDimension(dimension_binds(Some(&dimension))?),
            ]
        }
        OPTION_ADDED_EVENT | OPTION_REVISED_EVENT => {
            let dimension = id(DIMENSION_STREAM_PREFIX)?;
            // `label ?? labels`
            let label = match data.get("label") {
                None | Some(Value::Null) => data.get("labels"),
                present => present,
            };
            let values = text::coerce_option_label(label)?;
            let option = member("optionId")?;
            vec![
                Op::Write(
                    OPTION,
                    vec![
                        option.clone(),
                        Some(dimension),
                        member("code")?,
                        Some(js::stringify(&text::to_json(&values))),
                        Some(text::resolve(&values)),
                        at(),
                        applies_when(data),
                    ],
                ),
                Op::RefreshByOption(option),
            ]
        }
        DISPLAY_IDENTITY_EVENT => {
            // `data.subtitle?.trim() || null`, evaluated before any bind.
            let subtitle = match data.get("subtitle") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(js::trim(s).to_owned()).filter(|s| !s.is_empty()),
                Some(_) => return Err(Refusal::Subtitle),
            };
            let item = member("catalogItemId")?;
            vec![
                Op::Write(
                    DISPLAY_IDENTITY,
                    vec![
                        item.clone(),
                        language(data)?,
                        member("title")?,
                        subtitle,
                        at(),
                    ],
                ),
                Op::RefreshItem(item),
            ]
        }
        PRODUCT_REFERENCE_LINKED_EVENT => {
            let item = id(ITEM_STREAM_PREFIX)?;
            let selected = match data.get("selectedOptions") {
                Some(value @ Value::Array(_)) => js::stringify(value),
                _ => "[]".to_owned(),
            };
            vec![Op::Write(
                PRODUCT_REFERENCE_LINKED,
                vec![
                    member("providerKey")?,
                    member("externalKey")?,
                    Some(item),
                    Some(selected),
                    at(),
                ],
            )]
        }
        CATALOG_ITEM_REFERENCE_LINKED_EVENT => {
            let item = id(ITEM_STREAM_PREFIX)?;
            vec![Op::Write(
                CATALOG_ITEM_REFERENCE_LINKED,
                vec![
                    member("providerKey")?,
                    member("externalKey")?,
                    Some(item),
                    at(),
                ],
            )]
        }
        PRODUCT_REFERENCE_UNLINKED_EVENT => vec![Op::Write(
            PRODUCT_REFERENCE_UNLINKED,
            vec![member("providerKey")?, member("externalKey")?],
        )],
        CATALOG_ITEM_REFERENCE_UNLINKED_EVENT => vec![Op::Write(
            CATALOG_ITEM_REFERENCE_UNLINKED,
            vec![member("providerKey")?, member("externalKey")?],
        )],
        FIELD_VALUE_SET_EVENT | FIELD_VALUE_CLEARED_EVENT => {
            // `cardEvidenceFact`: only the two card evidence fields.
            let sql = match data.get("fieldId") {
                Some(Value::String(f)) if f == CARD_VARIANT_FIELD => CARD_VARIANT,
                Some(Value::String(f)) if f == CARD_NUMBER_FIELD => CARD_NUMBER,
                _ => return Ok(Vec::new()),
            };
            let item = id(ITEM_STREAM_PREFIX)?;
            // `cardEvidenceText`: non-blank text, trimmed; anything else none.
            let value = match (row.kind.as_str(), data.get("value")) {
                (FIELD_VALUE_SET_EVENT, Some(Value::String(s))) => {
                    Some(js::trim(s).to_owned()).filter(|s| !s.is_empty())
                }
                _ => None,
            };
            vec![Op::Evidence {
                sql,
                item,
                value,
                at: row.recorded_at.clone(),
            }]
        }
        GTIN_LINKED_EVENT => {
            let item = id(ITEM_STREAM_PREFIX)?;
            vec![Op::Write(
                GTIN_LINKED,
                vec![member("gtin")?, Some(item), member("productForm")?, at()],
            )]
        }
        GTIN_UNLINKED_EVENT => vec![Op::Write(GTIN_UNLINKED, vec![member("gtin")?])],
        _ => unreachable!("every subscribed type has a handler"),
    })
}

/// `extractIdFromStreamId`.
fn stream_id(stream: &str, prefix: &str) -> Result<String, Refusal> {
    stream
        .strip_prefix(prefix)
        .map(str::to_owned)
        .ok_or(Refusal::WrongStream)
}

/// `appliesWhen == null ? null : JSON.stringify(appliesWhen)`.
fn applies_when(data: &Map<String, Value>) -> Option<String> {
    let clauses = data.get("appliesWhen").filter(|value| !value.is_null());
    clauses.map(js::stringify)
}

/// `languageCode ?? "en"`.
fn language(data: &Map<String, Value>) -> Result<Option<String>, Refusal> {
    match data.get("languageCode") {
        None | Some(Value::Null) => Ok(Some("en".to_owned())),
        present => bind(present, "languageCode"),
    }
}

/// A created item's subtitle: nullish is NULL, anything else its resolved
/// text, with empty text NULL.
fn optional_text(value: Option<&Value>) -> Result<Option<String>, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => None,
        present => Some(text::resolve(&text::coerce(present)?)).filter(|s| !s.is_empty()),
    })
}

/// `findBlueprintIdsByDimension`'s binds: `JSON.stringify([{ dimensionId }])`
/// (an absent id leaves the object empty), `JSON.stringify([dimensionId])`
/// (absent is `null`) and the id itself.
fn dimension_binds(dimension: Option<&Value>) -> Result<[Option<String>; 3], Refusal> {
    let one = match dimension {
        None => json!([{}]),
        Some(value) => json!([{ "dimensionId": value }]),
    };
    let list = json!([dimension.cloned().unwrap_or(Value::Null)]);
    Ok([
        Some(js::stringify(&one)),
        Some(js::stringify(&list)),
        bind(dimension, "dimensionId")?,
    ])
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Refusal`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(Value::Number(n)) => Some(number(n.as_f64().unwrap_or(f64::NAN))),
        Some(Value::Array(_)) => return Err(Refusal::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Refusal::ObjectBind(name)),
    })
}

/// JavaScript's `String(n)`.
pub fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}
