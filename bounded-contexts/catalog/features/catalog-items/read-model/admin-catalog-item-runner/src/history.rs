//! An item as its pages read it: from the item projection's rows, or folded
//! from its stream's history as `catalogItemRowFromSourceHistory` does with
//! `evolveCatalogItem`.
use crate::{Collation, Stop, array, stable_sort};
use chase_sets_catalog_item_runner::text::{Text, truthy};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};
use std::collections::HashSet;

/// `blueprint_id`, which a history whose publication names none leaves
/// undefined: the pages bind NULL either way, but the identity's hash leaves
/// an undefined member out.
#[derive(Clone, Debug, PartialEq)]
pub enum Blueprint {
    Undefined,
    Null,
    Id(String),
}

impl Blueprint {
    pub fn id(&self) -> Option<&str> {
        match self {
            Blueprint::Id(id) => Some(id),
            _ => None,
        }
    }
    /// The id where JavaScript tests it for truth.
    pub fn named(&self) -> Option<&str> {
        self.id().filter(|id| !id.is_empty())
    }
}

/// One of an item's field values. An undefined value is `None`.
#[derive(Clone, Debug, PartialEq)]
pub struct FieldValue {
    pub field: String,
    pub value: Option<Value>,
}

impl FieldValue {
    /// Refuses an entry whose field is not a string.
    pub fn read(entry: &Value) -> Result<Self, Stop> {
        match entry.get("fieldId") {
            Some(Value::String(field)) => Ok(Self {
                field: field.clone(),
                value: entry.get("value").cloned(),
            }),
            _ => Err(Stop::Unported("fieldId")),
        }
    }
}

/// `BaseCatalogItemRow`. A jsonb value that is undefined or null is `Null`.
#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub id: String,
    pub language: Option<String>,
    pub title_i18n: Value,
    pub title: String,
    pub subtitle_i18n: Value,
    pub subtitle: Option<String>,
    pub description_i18n: Value,
    pub description: String,
    pub blueprint: Blueprint,
    pub status: String,
    pub fields: Vec<FieldValue>,
    pub categories: Vec<String>,
    pub tags: Value,
    pub image_urls: Value,
    pub product_asset_sets: Value,
    pub image_fallback: Value,
    /// The text its pages bind and its identity's `resolved_at`.
    pub updated_at: String,
    pub version: i64,
}

/// An item's external references, in the order its detail page lists them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct References {
    pub products: Vec<ProductReference>,
    pub items: Vec<ItemReference>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProductReference {
    pub provider: String,
    pub external: String,
    pub options: Value,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ItemReference {
    pub provider: String,
    pub external: String,
    pub updated_at: String,
}

/// A stored event of the item's stream.
pub struct Event {
    pub id: String,
    pub kind: String,
    pub payload: Value,
    pub version: i64,
}

/// The parts of `CatalogItemState` the pages read. `None` is undefined.
struct State {
    id: Option<Value>,
    language: Option<Value>,
    title: Option<Value>,
    subtitle: Option<Value>,
    description: Option<Value>,
    blueprint: Blueprint,
    status: &'static str,
    fields: Vec<FieldValue>,
    categories: Vec<String>,
    tags: Value,
    image_urls: Value,
    product_asset_sets: Value,
    image_fallback: Value,
    products: Vec<(String, String, Value)>,
    items: Vec<(String, String)>,
}

impl State {
    /// `initialCatalogItemState`.
    fn initial() -> Self {
        Self {
            id: Some(Value::Null),
            language: Some("en".into()),
            title: Some(Value::Null),
            subtitle: Some(Value::Null),
            description: Some("".into()),
            blueprint: Blueprint::Null,
            status: "draft",
            fields: Vec::new(),
            categories: Vec::new(),
            tags: Value::Null,
            image_urls: Value::Null,
            product_asset_sets: Value::Null,
            image_fallback: Value::Null,
            products: Vec::new(),
            items: Vec::new(),
        }
    }
}

/// `loadCatalogItemSourceHistory`'s check, then
/// `catalogItemRowFromSourceHistory`, for the fact with this event id, stream
/// version and recorded time.
pub fn item(
    history: &[Event],
    item: &str,
    event: &str,
    version: i64,
    recorded_at: &str,
    collation: Collation,
) -> Result<(Item, References), Stop> {
    let complete = i64::try_from(history.len()) == Ok(version)
        && (1..).zip(history).all(|(at, row)| row.version == at)
        && history.last().is_some_and(|row| row.id == event);
    if !complete {
        return Err(Stop::Poison);
    }
    let mut state = State::initial();
    for row in history {
        evolve(&mut state, row, collation)?;
    }
    if state.id.as_ref().and_then(Value::as_str) != Some(item) || state.title == Some(Value::Null) {
        return Err(Stop::Poison);
    }
    let language = match state.language {
        None | Some(Value::Null) => None,
        Some(Value::String(code)) => Some(code),
        // `value?.trim()` on a number, boolean, array or object throws.
        Some(_) => return Err(Stop::Poison),
    };
    let (title_i18n, title) = localized(state.title.as_ref(), "title")?;
    let (subtitle_i18n, subtitle) = localized(state.subtitle.as_ref(), "subtitle")?;
    // The fold makes a string an English map, which is truthy.
    let subtitled = state
        .subtitle
        .as_ref()
        .is_some_and(|value| value.is_string() || truthy(value));
    let described = Text::coerce(state.description.as_ref());
    let description = described.resolve("description")?;
    let at = || recorded_at.to_owned();
    Ok((
        Item {
            id: item.to_owned(),
            language,
            title_i18n,
            title,
            subtitle_i18n,
            subtitle: subtitled.then_some(subtitle),
            description_i18n: parsed(&described),
            description,
            blueprint: state.blueprint,
            status: state.status.to_owned(),
            fields: state.fields,
            categories: state.categories,
            tags: state.tags,
            image_urls: state.image_urls,
            product_asset_sets: state.product_asset_sets,
            image_fallback: state.image_fallback,
            updated_at: at(),
            version,
        },
        References {
            products: state
                .products
                .into_iter()
                .map(|(provider, external, options)| ProductReference {
                    provider,
                    external,
                    options,
                    updated_at: at(),
                })
                .collect(),
            items: state
                .items
                .into_iter()
                .map(|(provider, external)| ItemReference {
                    provider,
                    external,
                    updated_at: at(),
                })
                .collect(),
        },
    ))
}

/// The stored map a text becomes, with undefined and null as `Null`.
fn parsed(text: &Text<'_>) -> Value {
    text.json()
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or(Value::Null)
}

/// `normalizeCatalogItemSourceEvent`'s text and `resolveLocalizedTextMap` of
/// it. A resolved number or boolean would reach the identity as one, which
/// this port does not follow.
fn localized(value: Option<&Value>, name: &'static str) -> Result<(Value, String), Stop> {
    let text = Text::coerce(value);
    let resolved = resolved(&text, name)?;
    Ok((parsed(&text), resolved))
}

/// See [`localized`].
pub(crate) fn resolved(text: &Text<'_>, name: &'static str) -> Result<String, Stop> {
    let resolved = text.resolve(name)?;
    if let Text::Raw(Some(Value::Object(map))) = text
        && let Some(Value::Object(values)) = map.get("values")
        && values.values().any(|v| v.is_number() || v.is_boolean())
    {
        return Err(Stop::Unported(name));
    }
    Ok(resolved)
}

/// A payload member that `trim` is called on: not a string, it throws.
fn trimmed(value: Option<&Value>) -> Result<&str, Stop> {
    value
        .and_then(Value::as_str)
        .map(js::trim)
        .ok_or(Stop::Poison)
}

/// `normalizeExternalKey`, asserted non-empty.
fn external_key(value: Option<&Value>) -> Result<String, Stop> {
    let key = trimmed(value)?.to_lowercase();
    if key.is_empty() {
        return Err(Stop::Poison);
    }
    Ok(key)
}

/// `normalizeSelectedOptions`.
fn selected_options(value: Option<&Value>, collation: Collation) -> Result<Value, Stop> {
    let Some(Value::Array(entries)) = value else {
        return Err(Stop::Poison);
    };
    let mut options = Vec::with_capacity(entries.len());
    for entry in entries {
        let dimension = trimmed(entry.get("dimensionId"))?;
        let option = trimmed(entry.get("optionId"))?;
        if !dimension.is_empty() && !option.is_empty() {
            options.push((dimension, option));
        }
    }
    sort_pairs(&mut options, |option| *option, collation);
    let mut seen = HashSet::new();
    if !options.iter().all(|option| seen.insert(option.0)) {
        return Err(Stop::Poison);
    }
    Ok(Value::Array(
        options
            .into_iter()
            .map(|(dimension, option)| {
                let mut entry = Map::new();
                entry.insert("dimensionId".to_owned(), dimension.into());
                entry.insert("optionId".to_owned(), option.into());
                Value::Object(entry)
            })
            .collect(),
    ))
}

/// The domain's comparator over two keys: the first by collation, or the
/// second when the first are the same string.
fn sort_pairs<T>(
    items: &mut Vec<T>,
    keys: impl for<'a> Fn(&'a T) -> (&'a str, &'a str),
    collation: Collation,
) {
    stable_sort(items, |left, right| {
        let (left, right) = (keys(left), keys(right));
        if left.0 == right.0 {
            collation.compare(left.1, right.1)
        } else {
            collation.compare(left.0, right.0)
        }
    });
}

/// Sorts references by provider, then key, and refuses a repeated one.
fn normalize<T>(
    references: &mut Vec<T>,
    keys: impl for<'a> Fn(&'a T) -> (&'a str, &'a str),
    collation: Collation,
) -> Result<(), Stop> {
    sort_pairs(references, &keys, collation);
    let mut seen = HashSet::new();
    let unique = references.iter().all(|reference| {
        let (provider, external) = keys(reference);
        seen.insert(format!("{provider}:{external}"))
    });
    unique.then_some(()).ok_or(Stop::Poison)
}

/// Whether a stored reference is not the payload's. The stored keys are
/// normalized and the payload's are not, as in the incumbent.
fn differs(provider: &str, external: &str, data: &Map<String, Value>) -> bool {
    data.get("providerKey").and_then(Value::as_str) != Some(provider)
        || data.get("externalKey").and_then(Value::as_str) != Some(external)
}

/// `event.data.blueprintId`.
fn blueprint(data: &Map<String, Value>) -> Result<Blueprint, Stop> {
    match data.get("blueprintId") {
        None => Ok(Blueprint::Undefined),
        Some(Value::Null) => Ok(Blueprint::Null),
        Some(Value::String(id)) => Ok(Blueprint::Id(id.clone())),
        Some(_) => Err(Stop::Unported("blueprintId")),
    }
}

/// `evolveCatalogItem`.
fn evolve(state: &mut State, row: &Event, collation: Collation) -> Result<(), Stop> {
    let Some(change) = row.kind.strip_prefix("catalog.catalog-item.") else {
        return Err(Stop::Poison);
    };
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |name: &str| data.get(name).cloned();
    let or_null = |name: &str| get(name).unwrap_or(Value::Null);
    match change {
        "created" | "metadata-revised" => {
            if change == "created" {
                state.id = get("itemId");
                state.status = "draft";
            }
            state.language = get("languageCode");
            state.title = get("title");
            state.subtitle = get("subtitle");
            state.description = get("description");
        }
        "blueprint-assigned" => state.blueprint = blueprint(data)?,
        "published" => {
            state.blueprint = blueprint(data)?;
            state.status = "active";
        }
        "field-value-set" => {
            let set = FieldValue::read(&row.payload)?;
            state.fields.retain(|held| held.field != set.field);
            state.fields.push(set);
            state
                .fields
                .sort_by(|left, right| collation.compare(&left.field, &right.field));
        }
        "field-value-cleared" => {
            let field = data.get("fieldId").and_then(Value::as_str);
            state
                .fields
                .retain(|held| Some(held.field.as_str()) != field);
        }
        // The incumbent keeps a repeated assignment.
        "category-assigned" => {
            let Some(Value::String(category)) = data.get("categoryId") else {
                return Err(Stop::Unported("categoryId"));
            };
            state.categories.push(category.clone());
            state
                .categories
                .sort_by(|left, right| collation.compare(left, right));
        }
        "category-removed" => {
            let category = data.get("categoryId").and_then(Value::as_str);
            state
                .categories
                .retain(|held| Some(held.as_str()) != category);
        }
        "tags-set" => state.tags = or_null("tags"),
        "image-urls-set" => state.image_urls = or_null("imageUrls"),
        "product-asset-sets-set" => state.product_asset_sets = or_null("productAssetSets"),
        "image-fallback-set" => state.image_fallback = or_null("imageFallback"),
        "image-fallback-cleared" => state.image_fallback = Value::Null,
        "external-product-reference-linked" => {
            state
                .products
                .retain(|held| differs(&held.0, &held.1, data));
            state.products.push((
                external_key(data.get("providerKey"))?,
                external_key(data.get("externalKey"))?,
                selected_options(data.get("selectedOptions"), collation)?,
            ));
            normalize(&mut state.products, |held| (&held.0, &held.1), collation)?;
        }
        "external-catalog-item-reference-linked" => {
            state.items.retain(|held| differs(&held.0, &held.1, data));
            state.items.push((
                external_key(data.get("providerKey"))?,
                external_key(data.get("externalKey"))?,
            ));
            normalize(&mut state.items, |held| (&held.0, &held.1), collation)?;
        }
        "external-product-reference-unlinked" => state
            .products
            .retain(|held| differs(&held.0, &held.1, data)),
        "external-catalog-item-reference-unlinked" => {
            state.items.retain(|held| differs(&held.0, &held.1, data));
        }
        "retired" | "archived" => state.status = "archived",
        "draft-removed" => state.status = "removed",
        // Nothing these change is on a page.
        "display-identity-resolved" | "aliases-resolved" | "gtin-linked" | "gtin-unlinked" => {}
        // `assertNever` throws.
        _ => return Err(Stop::Poison),
    }
    Ok(())
}

/// A row's jsonb column as node-postgres parses it.
pub fn json(text: Option<&str>) -> Result<Value, Stop> {
    match text {
        None => Ok(Value::Null),
        Some(text) => serde_json::from_str(text).map_err(|_| Stop::Unported("jsonb")),
    }
}

/// `asArray<FieldValue>(item.field_values)`.
pub fn fields(value: &Value) -> Result<Vec<FieldValue>, Stop> {
    array(value).iter().map(FieldValue::read).collect()
}
