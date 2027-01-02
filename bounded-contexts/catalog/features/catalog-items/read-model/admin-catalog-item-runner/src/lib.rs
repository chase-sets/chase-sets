//! The leased Catalog admin catalog item page replay pass, its
//! truncate-owned-tables recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored item, blueprint,
//! category, field, reference record or display template fact does what the
//! incumbent's `buildCatalogAdminCatalogItemProjectionHandlers` does: it
//! queues display identity recompute work, resolves the display identities of
//! the items it touches and rewrites their list and detail pages. See the
//! README for what it does not cover.
use chase_sets_catalog_admin_blueprint_runner::element;
use chase_sets_catalog_admin_component_runner::containment;
use chase_sets_catalog_item_runner as items;
use chase_sets_catalog_item_runner::text::{self, Text};
use chase_sets_catalog_reference_data_runner::admin_topic;
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::num::{NonZeroU32, NonZeroUsize};
use std::sync::OnceLock;
use std::time::Duration;

pub mod history;
pub mod identity;
pub mod pages;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod sql;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-admin-catalog-item-projection";
pub const PROJECTION: &str = "catalog-admin-catalog-item-projection";
pub const CHECKPOINT: &str = "catalog-admin-catalog-item-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-admin-catalog-item-projection";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 46] = [
    "catalog.blueprint.archived",
    "catalog.blueprint.deprecated",
    "catalog.blueprint.published",
    "catalog.blueprint.revised",
    "catalog.catalog-item.aliases-resolved",
    "catalog.catalog-item.archived",
    "catalog.catalog-item.blueprint-assigned",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.created",
    "catalog.catalog-item.draft-removed",
    "catalog.catalog-item.external-catalog-item-reference-linked",
    "catalog.catalog-item.external-catalog-item-reference-unlinked",
    "catalog.catalog-item.external-product-reference-linked",
    "catalog.catalog-item.external-product-reference-unlinked",
    "catalog.catalog-item.field-value-cleared",
    "catalog.catalog-item.field-value-set",
    "catalog.catalog-item.image-fallback-cleared",
    "catalog.catalog-item.image-fallback-set",
    "catalog.catalog-item.image-urls-set",
    "catalog.catalog-item.metadata-revised",
    "catalog.catalog-item.product-asset-sets-set",
    "catalog.catalog-item.published",
    "catalog.catalog-item.retired",
    "catalog.catalog-item.tags-set",
    "catalog.category.archived",
    "catalog.category.created",
    "catalog.category.deprecated",
    "catalog.category.published",
    "catalog.category.revised",
    "catalog.display-template.archived",
    "catalog.display-template.created",
    "catalog.display-template.deprecated",
    "catalog.display-template.published",
    "catalog.display-template.revised",
    "catalog.field.activated",
    "catalog.field.archived",
    "catalog.field.configured",
    "catalog.field.created",
    "catalog.field.deprecated",
    "catalog.reference-record.aliases-resolved",
    "catalog.reference-record.archived",
    "catalog.reference-record.created",
    "catalog.reference-record.deprecated",
    "catalog.reference-record.published",
    "catalog.reference-record.revised",
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The group's `ownedTables`, which its reset truncates.
pub const OWNED_TABLES: &[&str] = &[
    "catalog_admin_catalog_item_list_pages",
    "catalog_admin_catalog_item_detail_pages",
];
pub const TRUNCATE: &str =
    "TRUNCATE TABLE catalog_admin_catalog_item_list_pages, catalog_admin_catalog_item_detail_pages";
/// The prefixes `extractIdFromStreamId` requires of each kind's streams.
pub const ITEM_STREAM_PREFIX: &str = "catalog.item-";
pub const BLUEPRINT_STREAM_PREFIX: &str = "catalog.blueprint-";
pub const CATEGORY_STREAM_PREFIX: &str = "catalog.category-";
pub const FIELD_STREAM_PREFIX: &str = "catalog.field-";
pub const REFERENCE_RECORD_STREAM_PREFIX: &str = "catalog.reference-record-";
/// `MAX_REFERENCE_EXPANSION_DEPTH`, in both the pages and the resolver.
pub const MAX_REFERENCE_DEPTH: u32 = 4;
/// The wrapper's surface.
pub const SURFACE: &str = "catalog-items";
/// The items one read and one write of a refresh carry. The incumbent carries
/// all of them at once; every chunk is in the fact's one transaction.
pub const CHUNK: usize = 500;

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
    statement_seconds: NonZeroU32::new(30).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(20).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(60),
    rejected: "catalog admin catalog item mutation rejected",
    interrupted: "catalog admin catalog item transaction interrupted",
};

/// A fact this port does not write.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// A payload that is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison,
    /// A stored shape no Catalog command writes, which this port does not
    /// follow JavaScript through. The group stalls until an operator hands it
    /// back to the incumbent.
    Unported(&'static str),
}

impl From<items::Stop> for Stop {
    fn from(stop: items::Stop) -> Self {
        match stop {
            items::Stop::Data => Stop::Data,
            items::Stop::Poison => Stop::Poison,
            items::Stop::ArrayBind(name)
            | items::Stop::ObjectBind(name)
            | items::Stop::Unresolved(name) => Stop::Unported(name),
            items::Stop::ForeignLocale => Stop::Unported("languageCode"),
        }
    }
}

/// The items a fact about something else refreshes, among those with a page.
/// An item without one gets it from its own creation, still ahead in the replay.
#[derive(Debug, PartialEq)]
pub enum Dependents {
    Blueprint(String),
    /// The `category_ids` containment.
    Category(String),
    /// The `field_values` containment.
    Field(String),
    /// A record, and every record that relates to it. `None` is an undefined
    /// or null id, which matches nothing.
    Reference(Option<String>),
}

/// What the incumbent's handler does with a fact.
#[derive(Debug, PartialEq)]
pub enum Action {
    /// Insert the item's parent row unless it has one, queue its recompute
    /// and refresh its pages from its rows.
    Created {
        id: String,
        parent: Vec<Option<String>>,
    },
    /// Queue the item's recompute and refresh its pages from its rows.
    Aliases(String),
    /// Refresh the item's pages from its stream's history, queueing its
    /// recompute first unless the fact cannot change its identity.
    Item {
        id: String,
        enqueue: bool,
    },
    /// Delete a removed draft's pages.
    Removed(String),
    /// Queue the recompute of the items the template is for, of both targets when it was revised.
    Template {
        revised: bool,
    },
    Dependents(Dependents, &'static str),
}

/// The `DisplayIdentityRecomputeReason`s this projection queues.
pub const ITEM_CHANGED: &str = "catalog-item-changed";
pub const ALIAS_RESOLVED: &str = "alias-resolved";
pub const TEMPLATE_CHANGED: &str = "display-template-changed";
pub const BLUEPRINT_CHANGED: &str = "blueprint-changed";
pub const CATEGORY_CHANGED: &str = "category-changed";
pub const FIELD_CHANGED: &str = "field-changed";
pub const REFERENCE_CHANGED: &str = "reference-record-changed";

/// What a display template is for: a kind, and the id of the one it names.
pub type Target = (Option<String>, Option<String>);

/// The Blueprints that hold every item templates with these targets can name, or `None`
/// where any item can be one: `enqueueDisplayTemplateTargetRecomputeWork`.
pub fn blueprints(targets: &[Target]) -> Option<Vec<String>> {
    let ids = targets.iter().map(|(kind, id)| {
        let id = id.as_deref().filter(|id| !id.is_empty());
        id.filter(|_| kind.as_deref() == Some("blueprint"))
    });
    let ids: Vec<&str> = ids.collect::<Option<_>>()?;
    (!ids.is_empty()).then(|| unique(ids))
}

/// The incumbent's handling of a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Action>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    route(row, data).map(Some)
}

/// Whether the refresh of `next`, the same stream's next fact, writes over all that
/// `row`'s does. Both write the item as its history leaves it. A revision may change
/// the item's language, and each language keeps an identity of its own.
pub fn repeats(row: &Fact, next: &Fact) -> bool {
    let item = |fact| matches!(plan(fact), Ok(Some(Action::Item { .. })));
    item(row) && item(next) && next.kind != "catalog.catalog-item.metadata-revised"
}

fn route(row: &Fact, data: &Map<String, Value>) -> Result<Action, Stop> {
    // `extractIdFromStreamId(event.streamId, prefix)`.
    let id = |prefix: &str| {
        row.stream
            .strip_prefix(prefix)
            .map(str::to_owned)
            .ok_or(Stop::Poison)
    };
    let mut names = row.kind.splitn(3, '.').skip(1);
    let (subject, change) = (
        names.next().unwrap_or_default(),
        names.next().unwrap_or_default(),
    );
    Ok(match (subject, change) {
        ("catalog-item", "created") => created(row, data, id(ITEM_STREAM_PREFIX))?,
        ("catalog-item", "aliases-resolved") => Action::Aliases(id(ITEM_STREAM_PREFIX)?),
        ("catalog-item", "draft-removed") => Action::Removed(id(ITEM_STREAM_PREFIX)?),
        ("catalog-item", _) => Action::Item {
            id: id(ITEM_STREAM_PREFIX)?,
            enqueue: matches!(
                change,
                "blueprint-assigned"
                    | "field-value-set"
                    | "field-value-cleared"
                    | "category-assigned"
                    | "category-removed"
                    | "published"
                    | "metadata-revised"
            ),
        },
        ("display-template", _) => Action::Template {
            revised: change == "revised",
        },
        ("blueprint", _) => Action::Dependents(
            Dependents::Blueprint(id(BLUEPRINT_STREAM_PREFIX)?),
            BLUEPRINT_CHANGED,
        ),
        ("category", _) => Action::Dependents(
            Dependents::Category(if change == "created" {
                element(data.get("categoryId"))
            } else {
                element(Some(&Value::String(id(CATEGORY_STREAM_PREFIX)?)))
            }),
            CATEGORY_CHANGED,
        ),
        ("field", _) => Action::Dependents(
            Dependents::Field(if change == "created" {
                containment("fieldId", data.get("fieldId"))
            } else {
                containment("fieldId", Some(&Value::String(id(FIELD_STREAM_PREFIX)?)))
            }),
            FIELD_CHANGED,
        ),
        ("reference-record", _) => {
            let record = if change == "created" {
                match data.get("referenceRecordId") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(id)) => Some(id.clone()),
                    Some(_) => return Err(Stop::Unported("referenceRecordId")),
                }
            } else {
                Some(id(REFERENCE_RECORD_STREAM_PREFIX)?)
            };
            let reason = if change == "aliases-resolved" {
                ALIAS_RESOLVED
            } else {
                REFERENCE_CHANGED
            };
            Action::Dependents(Dependents::Reference(record), reason)
        }
        _ => return Err(Stop::Unported("type")),
    })
}

/// `ensureCatalogItemParentForCreatedEvent`: the item id and the parent row's
/// binds. The id is the payload's, trimmed, or the stream's when the payload
/// has none.
fn created(
    row: &Fact,
    data: &Map<String, Value>,
    stream_id: Result<String, Stop>,
) -> Result<Action, Stop> {
    let id = match data.get("itemId") {
        Some(Value::String(id)) if !js::trim(id).is_empty() => js::trim(id).to_owned(),
        _ => stream_id?,
    };
    let title = parent_text(data.get("title"), "title")?;
    let subtitle = data
        .get("subtitle")
        .filter(|value| text::truthy(value))
        .map(|value| parent_text(Some(value), "subtitle"))
        .transpose()?;
    let description = parent_text(data.get("description"), "description")?;
    let language = text::language(data.get("languageCode").filter(|value| value.is_string()))?;
    let (subtitle_i18n, subtitle) = subtitle.unzip();
    Ok(Action::Created {
        parent: vec![
            Some(id.clone()),
            Some(language),
            Some(title.0),
            Some(title.1),
            subtitle_i18n,
            subtitle,
            Some(description.0),
            Some(description.1),
            Some(row.recorded_at.clone()),
            Some(row.version.to_string()),
        ],
        id,
    })
}

/// The admin projection's own `coerceLocalizedTextMap`, as the jsonb text and
/// the English text it binds. An object with both keys is kept; anything else
/// is the English map of `String(value ?? "")`.
fn parent_text(value: Option<&Value>, name: &'static str) -> Result<(String, String), Stop> {
    let coerced;
    let text = match value {
        Some(Value::Object(map))
            if map.contains_key("defaultLocale") && map.contains_key("values") =>
        {
            Text::Raw(value)
        }
        Some(Value::Array(_)) => return Err(Stop::Unported(name)),
        other => {
            coerced = Value::String(match other {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(text)) => text.clone(),
                Some(Value::Object(_)) => "[object Object]".to_owned(),
                Some(scalar) => js::stringify(scalar),
            });
            Text::coerce(Some(&coerced))
        }
    };
    let resolved = text.resolve(name)?;
    Ok((text.json().unwrap_or_default(), resolved))
}

/// `createCatalogAdminInvalidationPatch` for a handled fact, whose `id` is
/// `event.streamId || eventType`: the patch key, its topic and the patch.
pub fn invalidation(row: &Fact) -> (String, String, Value) {
    let id = if row.stream.is_empty() {
        row.kind.as_str()
    } else {
        row.stream.as_str()
    };
    let topic = admin_topic(SURFACE);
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
    (format!("{SURFACE}:{id}"), topic, patch)
}

/// `String.prototype.localeCompare` in the worker's default locale: V8
/// resolves an unset or POSIX locale to en-US. The pinned ICU4X data must
/// match the worker's ICU (see the README).
#[derive(Clone, Copy)]
pub struct Collation(&'static CollatorBorrowed<'static>);

impl Collation {
    pub fn new() -> Result<Self, Stop> {
        static COLLATOR: OnceLock<Option<CollatorBorrowed<'static>>> = OnceLock::new();
        COLLATOR
            .get_or_init(|| {
                Collator::try_new(locale!("en-US").into(), CollatorOptions::default()).ok()
            })
            .as_ref()
            .map(Collation)
            .ok_or(Stop::Unported("collation"))
    }

    pub fn compare(self, left: &str, right: &str) -> Ordering {
        self.0.compare(left, right)
    }
}

/// `Array.prototype.sort` for a comparator that need not be a total order:
/// stable, and unlike `slice::sort_by` it never panics on one.
pub(crate) fn stable_sort<T>(items: &mut Vec<T>, compare: impl Fn(&T, &T) -> Ordering) {
    let mut sorted: Vec<T> = Vec::with_capacity(items.len());
    for item in items.drain(..) {
        let at = sorted
            .iter()
            .rposition(|before| compare(before, &item) != Ordering::Greater)
            .map_or(0, |index| index + 1);
        sorted.insert(at, item);
    }
    *items = sorted;
}

/// The first of each value, in order: `[...new Set(values)]`.
pub(crate) fn unique<'a>(values: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    values
        .into_iter()
        .filter(|value| seen.insert(*value))
        .map(str::to_owned)
        .collect()
}

/// `asStringArray(value)`.
pub(crate) fn strings(value: &Value) -> Vec<String> {
    array(value)
        .iter()
        .filter_map(|entry| entry.as_str().map(str::to_owned))
        .collect()
}

/// `asArray(value)`.
pub(crate) fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}
