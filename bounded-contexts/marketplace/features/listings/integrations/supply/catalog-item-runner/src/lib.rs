//! The leased Marketplace catalog mirror replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake or readiness.
//! Each stored Catalog fact becomes the statements of the incumbent
//! `buildMarketplaceCatalogProjectionHandlers`: the shared
//! `buildCatalogMirrorProjectionHandlers` with Marketplace's options, planned
//! by the shared `chase-sets-catalog-mirror` crate, then the Product Measure
//! Publication staging around Marketplace's replacement handler, then the
//! category handlers. See the README for what it does not cover.
use chase_sets_catalog_mirror::{
    BLUEPRINT_ASSIGNED_EVENT, BLUEPRINT_CREATED_EVENT, BLUEPRINT_PUBLISHED_EVENT,
    BLUEPRINT_REVISED_EVENT, DIMENSION_CREATED_EVENT, DIMENSION_REVISED_EVENT,
    DIMENSIONS_SET_EVENT, DISPLAY_IDENTITY_EVENT, ITEM_ARCHIVED_EVENT, ITEM_CREATED_EVENT,
    ITEM_PUBLISHED_EVENT, ITEM_RETIRED_EVENT, ITEM_STREAM_PREFIX, OPTION_ADDED_EVENT,
    OPTION_REVISED_EVENT, RESOLUTION_RULES_SET_EVENT, bind, js, measures, stream_id,
};
pub use chase_sets_catalog_mirror::{Op, Refusal, Spec, statements};
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod sql;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.catalog-item-projection";
pub const PROJECTION: &str = "marketplace-catalog-item-projection";
/// Also the key the incumbent stages measure publication parts under.
pub const CHECKPOINT: &str = "marketplace-catalog-item-projection:catalog:v4";
pub const LEASE: &str = "projection-group:marketplace.marketplace-catalog-item-projection";

pub const MEASURES_RESOLVED_EVENT: &str = "catalog.catalog-item.product-measures-resolved";
pub const PART_RECORDED_EVENT: &str =
    "catalog.catalog-item.product-measures-publication-part-recorded";
pub const PUBLICATION_COMPLETED_EVENT: &str =
    "catalog.catalog-item.product-measures-publication-completed";
pub const CATEGORY_ASSIGNED_EVENT: &str = "catalog.catalog-item.category-assigned";
pub const CATEGORY_REMOVED_EVENT: &str = "catalog.catalog-item.category-removed";
pub const CATEGORY_CREATED_EVENT: &str = "catalog.category.created";
pub const CATEGORY_REVISED_EVENT: &str = "catalog.category.revised";
pub const CATEGORY_PUBLISHED_EVENT: &str = "catalog.category.published";
pub const CATEGORY_DEPRECATED_EVENT: &str = "catalog.category.deprecated";
pub const CATEGORY_ARCHIVED_EVENT: &str = "catalog.category.archived";
/// The category handlers cut this many UTF-16 code units off the stream
/// (`streamId.slice("catalog.category-".length)`) without checking them.
pub const CATEGORY_STREAM_PREFIX: &str = "catalog.category-";

/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 25] = [
    ITEM_CREATED_EVENT,
    BLUEPRINT_ASSIGNED_EVENT,
    DISPLAY_IDENTITY_EVENT,
    ITEM_PUBLISHED_EVENT,
    ITEM_RETIRED_EVENT,
    ITEM_ARCHIVED_EVENT,
    MEASURES_RESOLVED_EVENT,
    PART_RECORDED_EVENT,
    PUBLICATION_COMPLETED_EVENT,
    CATEGORY_ASSIGNED_EVENT,
    CATEGORY_REMOVED_EVENT,
    BLUEPRINT_CREATED_EVENT,
    BLUEPRINT_REVISED_EVENT,
    DIMENSIONS_SET_EVENT,
    RESOLUTION_RULES_SET_EVENT,
    BLUEPRINT_PUBLISHED_EVENT,
    DIMENSION_CREATED_EVENT,
    DIMENSION_REVISED_EVENT,
    OPTION_ADDED_EVENT,
    OPTION_REVISED_EVENT,
    CATEGORY_CREATED_EVENT,
    CATEGORY_REVISED_EVENT,
    CATEGORY_PUBLISHED_EVENT,
    CATEGORY_DEPRECATED_EVENT,
    CATEGORY_ARCHIVED_EVENT,
];
/// The handlers the incumbent adds after the shared mirror's, in its order:
/// `buildProductMeasurePublicationHandlers`, then the category handlers.
pub const OWN_HANDLERS: [&str; 10] = [
    PART_RECORDED_EVENT,
    PUBLICATION_COMPLETED_EVENT,
    MEASURES_RESOLVED_EVENT,
    CATEGORY_ASSIGNED_EVENT,
    CATEGORY_REMOVED_EVENT,
    CATEGORY_CREATED_EVENT,
    CATEGORY_REVISED_EVENT,
    CATEGORY_PUBLISHED_EVENT,
    CATEGORY_DEPRECATED_EVENT,
    CATEGORY_ARCHIVED_EVENT,
];
/// The group's `ownedTables`. Its reset is replay-only, so no table is
/// cleared; the group's own reset clears its staged measure parts.
pub const OWNED_TABLES: &[&str] = &[
    "marketplace_catalog_items",
    "marketplace_catalog_categories",
    "marketplace_catalog_blueprints",
    "marketplace_catalog_dimensions",
    "marketplace_catalog_dimension_options",
];

/// Marketplace's mirror options: `tablePrefix: "marketplace_catalog"`,
/// `retired` on retirement and the `displayIdentityResolved` handler; every
/// other option is its default.
pub const MIRROR: Spec = Spec {
    statements: statements!(
        "marketplace_catalog_items",
        "marketplace_catalog_blueprints",
        "marketplace_catalog_dimensions",
        "marketplace_catalog_dimension_options",
    ),
    published: "active",
    retired: "retired",
    archived: "archived",
    refresh_on_publish: false,
    draft_status: true,
    metadata_revised: false,
    display_identity: true,
};

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "marketplace",
    version: 4,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    // Far more rows than a transaction has time for: its time ends one, not their number.
    cascades: Cascades::Bounded {
        budget: NonZeroU32::new(50_000).unwrap(),
    },
    // The incumbent's.
    statement_seconds: NonZeroU32::new(30).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "catalog mirror mutation rejected",
    interrupted: "catalog mirror transaction interrupted",
};

/// One step of the incumbent's handler, in order.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    /// A shared mirror step.
    Mirror(Op),
    /// One of Marketplace's own statements with its text binds.
    Write(&'static str, Vec<Option<String>>),
    /// Stage the part's payload text under the checkpoint key, stream and
    /// version; the statement must return one row.
    Stage(String),
    /// Read the parts staged for this completion, assemble them, purge them
    /// and replace the item's measures with the products.
    Complete { item: String, part_count: i64 },
    /// Purge the stream's staged parts up to this version.
    Purge,
    /// Replace the item's measure snapshots: the item bind and the products'
    /// `JSON.stringify` text.
    Replace(Option<String>, String),
}

/// Why a fact is not applied as planned.
#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// A shared mirror refusal.
    Mirror(Refusal),
    /// `@chase-sets/product-measures` throws its `ProductMeasurePublicationError`.
    Measures,
    /// A category name whose `values` is an array, which `categoryName` reads
    /// through the array's own and inherited members; the group stalls.
    ArrayName,
    /// A category stream whose cut falls inside a UTF-16 surrogate pair; the
    /// group stalls.
    Surrogate,
}

impl Refused {
    /// Whether the incumbent throws for this fact, which quarantines its
    /// stream. Every other refusal stalls the group.
    pub fn quarantines(&self) -> bool {
        match self {
            Self::Mirror(refusal) => refusal.quarantines(),
            Self::Measures => true,
            Self::ArrayName | Self::Surrogate => false,
        }
    }
}

impl From<Refusal> for Refused {
    fn from(refusal: Refusal) -> Self {
        Self::Mirror(refusal)
    }
}

impl From<measures::Invalid> for Refused {
    fn from(_: measures::Invalid) -> Self {
        Self::Measures
    }
}

/// `Object.prototype`'s members, which a plain object's lookup finds when it
/// has no own member of that name.
const INHERITED: [&str; 12] = [
    "__proto__",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
];

/// `values?.[key]` on a parsed object: the own member, an inherited member
/// (never nullish, never a string), or nothing.
enum Lookup<'v> {
    Own(&'v Value),
    Inherited,
    Missing,
}

fn lookup<'v>(values: &'v Map<String, Value>, key: &str) -> Lookup<'v> {
    match values.get(key) {
        Some(value) => Lookup::Own(value),
        None if INHERITED.contains(&key) => Lookup::Inherited,
        None => Lookup::Missing,
    }
}

/// `categoryName`.
pub fn category_name(value: Option<&Value>) -> Result<String, Refused> {
    const UNNAMED: &str = "Unnamed category";
    let record = match value {
        Some(Value::String(name)) => return Ok(name.clone()),
        Some(Value::Object(record)) => record,
        _ => return Ok(UNNAMED.to_owned()),
    };
    let values = match record.get("values") {
        Some(Value::Object(values)) => values,
        Some(Value::Array(_)) => return Err(Refused::ArrayName),
        _ => return Ok(UNNAMED.to_owned()),
    };
    let default_locale = match record.get("defaultLocale") {
        Some(Value::String(locale)) => locale.as_str(),
        _ => "en",
    };
    // `values?.[defaultLocale] ?? values?.en`
    let localized = match lookup(values, default_locale) {
        Lookup::Own(Value::Null) | Lookup::Missing => match lookup(values, "en") {
            Lookup::Own(value) => Some(value),
            Lookup::Inherited | Lookup::Missing => None,
        },
        Lookup::Own(value) => Some(value),
        Lookup::Inherited => None,
    };
    Ok(match localized {
        Some(Value::String(name)) => name.clone(),
        _ => UNNAMED.to_owned(),
    })
}

/// `streamId.slice("catalog.category-".length)`, counted in UTF-16 code units.
pub fn category_id(stream: &str) -> Result<String, Refused> {
    let cut = CATEGORY_STREAM_PREFIX.encode_utf16().count();
    let mut units = 0;
    for (at, c) in stream.char_indices() {
        if units == cut {
            return Ok(stream[at..].to_owned());
        }
        units += c.len_utf16();
        if units > cut {
            return Err(Refused::Surrogate);
        }
    }
    Ok(String::new())
}

/// `JSON.stringify(Array.isArray(products) ? products : [])`.
fn products_text(products: Option<&Value>) -> String {
    match products {
        Some(list @ Value::Array(_)) => js::stringify(list),
        _ => "[]".to_owned(),
    }
}

/// The incumbent handler's steps for the stored fact, in order. A type
/// outside the subscription plans none.
pub fn plan(row: &Fact) -> Result<Vec<Step>, Refused> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(Vec::new());
    }
    let Value::Object(data) = &row.payload else {
        return Err(Refusal::Data.into());
    };
    if let Some(ops) = MIRROR.plan(&row.kind, &row.stream, data, &row.recorded_at) {
        return Ok(ops?.into_iter().map(Step::Mirror).collect());
    }
    let at = Some(row.recorded_at.clone());
    let kind = row.kind.as_str();
    Ok(match kind {
        PART_RECORDED_EVENT => {
            let part = measures::part(&row.payload)?;
            measures::identity(&row.stream, row.version, part.catalog_item_id)?;
            vec![Step::Stage(js::stringify(&row.payload))]
        }
        PUBLICATION_COMPLETED_EVENT => {
            let completion = measures::completion(&row.payload)?;
            measures::identity(&row.stream, row.version, completion.catalog_item_id)?;
            vec![Step::Complete {
                item: completion.catalog_item_id.to_owned(),
                part_count: completion.part_count,
            }]
        }
        MEASURES_RESOLVED_EVENT => {
            let item = bind(data.get("catalogItemId"), "catalogItemId")?;
            vec![
                Step::Purge,
                Step::Replace(item, products_text(data.get("products"))),
            ]
        }
        CATEGORY_ASSIGNED_EVENT | CATEGORY_REMOVED_EVENT => {
            let item = stream_id(&row.stream, ITEM_STREAM_PREFIX)?;
            let category = bind(data.get("categoryId"), "categoryId")?;
            let statement = if kind == CATEGORY_ASSIGNED_EVENT {
                sql::ASSIGN_CATEGORY
            } else {
                sql::REMOVE_CATEGORY
            };
            vec![Step::Write(statement, vec![Some(item), category, at])]
        }
        CATEGORY_CREATED_EVENT => {
            let category = bind(data.get("categoryId"), "categoryId")?;
            let name = category_name(data.get("name"))?;
            vec![Step::Write(
                sql::CREATE_CATEGORY,
                vec![category, Some(name), at],
            )]
        }
        CATEGORY_REVISED_EVENT => {
            let category = category_id(&row.stream)?;
            let name = category_name(data.get("name"))?;
            vec![Step::Write(
                sql::REVISE_CATEGORY,
                vec![Some(category), Some(name), at],
            )]
        }
        CATEGORY_PUBLISHED_EVENT | CATEGORY_DEPRECATED_EVENT | CATEGORY_ARCHIVED_EVENT => {
            let statement = match kind {
                CATEGORY_PUBLISHED_EVENT => sql::PUBLISH_CATEGORY,
                CATEGORY_DEPRECATED_EVENT => sql::DEPRECATE_CATEGORY,
                _ => sql::ARCHIVE_CATEGORY,
            };
            vec![Step::Write(
                statement,
                vec![Some(category_id(&row.stream)?), at],
            )]
        }
        _ => unreachable!("every subscribed type has a handler"),
    })
}
