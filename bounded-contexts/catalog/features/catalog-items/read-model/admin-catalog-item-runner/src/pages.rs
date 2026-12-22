//! The list and detail page rows, as `upsertCatalogAdminCatalogItemListPages`
//! and `buildCatalogAdminCatalogItemDetailPageRow` bind them, and the display
//! identity row `persistDisplayIdentities` binds.
use crate::history::{Item, References};
use crate::identity::{Identity, RESOLVER_VERSION};
use crate::{MAX_REFERENCE_DEPTH, Stop, array, strings};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// One row's binds, in the statement's column order.
pub type Binds = Vec<Option<String>>;

/// The names a refresh's pages show, by id.
#[derive(Default)]
pub struct Names {
    pub blueprints: HashMap<String, String>,
    pub fields: HashMap<String, String>,
    pub categories: HashMap<String, String>,
}

/// A `catalog_reference_records` row.
pub struct Record {
    pub id: String,
    pub type_key: String,
    pub key: String,
    pub name: String,
    pub attributes: Value,
    pub relationships: Value,
    pub status: String,
}

impl Record {
    /// The records its relationships name. Reading a member of null throws.
    pub fn related(&self) -> Result<Vec<String>, Stop> {
        let entries = array(&self.relationships);
        if entries.iter().any(Value::is_null) {
            return Err(Stop::Poison);
        }
        Ok(entries
            .iter()
            .filter_map(|entry| entry.get("referenceId")?.as_str().map(str::to_owned))
            .collect())
    }
}

/// The pages' `referenceIdFromValue`: an empty or malformed `referenceId`
/// falls through to the snake-case one, unlike the resolver's.
pub fn reference_id(value: Option<&Value>) -> Option<&str> {
    let map = value?.as_object()?;
    let id = |name: &str| {
        map.get(name)
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
    };
    id("referenceId").or_else(|| id("reference_record_id"))
}

/// `buildReference`: the record with its relationships followed, down to the
/// expansion depth and never back into a record above it.
fn reference<'a>(
    record: &'a Record,
    path: &mut Vec<&'a str>,
    records: &'a HashMap<String, Record>,
) -> Value {
    let depth = path.len();
    path.push(&record.id);
    let relationships = array(&record.relationships)
        .iter()
        .map(|entry| {
            let mut out = Map::new();
            for name in ["relationshipType", "referenceId"] {
                if let Some(value) = entry.get(name) {
                    out.insert(name.to_owned(), value.clone());
                }
            }
            let related = entry
                .get("referenceId")
                .and_then(Value::as_str)
                .and_then(|id| records.get(id))
                .filter(|related| {
                    depth < MAX_REFERENCE_DEPTH as usize && !path.contains(&related.id.as_str())
                });
            if let Some(related) = related {
                out.insert("reference".to_owned(), reference(related, path, records));
            }
            Value::Object(out)
        })
        .collect();
    path.pop();
    json!({
        "referenceId": record.id,
        "typeKey": record.type_key,
        "key": record.key,
        "name": record.name,
        "attributes": record.attributes,
        "relationships": Value::Array(relationships),
        "status": record.status,
    })
}

/// `JSON.stringify(map ?? { defaultLocale: "en", values: { en: text } })`.
fn localized(map: &Value, text: &str) -> String {
    if map.is_null() {
        js::stringify(&json!({ "defaultLocale": "en", "values": { "en": text } }))
    } else {
        js::stringify(map)
    }
}

/// `value === null ? null : JSON.stringify(value)`.
fn nullable(value: &Value) -> Option<String> {
    (!value.is_null()).then(|| js::stringify(value))
}

/// `JSON.stringify(asStringArray(value))`.
fn texts(value: &Value) -> String {
    js::stringify(&Value::from(strings(value)))
}

/// The binds of `PERSIST_IDENTITIES_SQL`.
pub fn identity(item: &Item, identity: &Identity) -> Binds {
    let (key, kind, target) = template(identity);
    vec![
        Some(item.id.clone()),
        Some(identity.language.clone()),
        Some(identity.title.clone()),
        identity.subtitle.clone(),
        key,
        kind,
        target,
        Some(identity.hash.clone()),
        Some(RESOLVER_VERSION.to_string()),
        Some(item.updated_at.clone()),
        Some(identity.status.to_owned()),
        Some(js::stringify(&Value::from(identity.missing.clone()))),
    ]
}

fn template(identity: &Identity) -> (Option<String>, Option<String>, Option<String>) {
    match &identity.template {
        Some((key, kind, target)) => (Some(key.clone()), Some(kind.clone()), target.clone()),
        None => (None, None, None),
    }
}

/// The binds of `LIST_UPSERT_SQL`.
pub fn list(item: &Item, identity: &Identity, names: &Names) -> Binds {
    let blueprint = item.blueprint.named().and_then(|id| {
        let name = names.blueprints.get(id).filter(|name| !name.is_empty())?;
        Some(js::stringify(&json!({ "blueprintId": id, "name": name })))
    });
    let mut binds = titles(item, identity);
    binds.extend([
        item.blueprint.id().map(str::to_owned),
        blueprint,
        Some(item.status.clone()),
        Some(texts(&item.tags)),
        Some(item.updated_at.clone()),
        Some(item.version.to_string()),
    ]);
    binds
}

/// The nine columns both pages begin with.
fn titles(item: &Item, identity: &Identity) -> Binds {
    vec![
        Some(item.id.clone()),
        item.language.clone(),
        Some(localized(&item.title_i18n, &item.title)),
        Some(identity.title.clone()),
        nullable(&item.subtitle_i18n),
        identity.subtitle.clone(),
        template(identity).0,
        Some(identity.hash.clone()),
        Some(item.updated_at.clone()),
    ]
}

/// The binds of `DETAIL_UPSERT_SQL`.
pub fn detail(
    item: &Item,
    identity: &Identity,
    names: &Names,
    references: &References,
    records: &HashMap<String, Record>,
) -> Binds {
    let name = |names: &HashMap<String, String>, id: &str| {
        names.get(id).cloned().unwrap_or_else(|| id.to_owned())
    };
    let blueprint = item.blueprint.named().map(|id| {
        js::stringify(&json!({ "blueprintId": id, "name": name(&names.blueprints, id) }))
    });
    let fields = item.fields.iter().map(|entry| {
        let value = entry.value.as_ref();
        let held = reference_id(value).and_then(|id| records.get(id));
        let mut out = Map::new();
        out.insert("fieldId".to_owned(), entry.field.clone().into());
        out.insert(
            "fieldName".to_owned(),
            name(&names.fields, &entry.field).into(),
        );
        if let Some(value) = value {
            out.insert("value".to_owned(), value.clone());
        }
        out.insert(
            "reference".to_owned(),
            held.map_or(Value::Null, |record| {
                reference(record, &mut Vec::new(), records)
            }),
        );
        Value::Object(out)
    });
    let categories = item
        .categories
        .iter()
        .map(|id| json!({ "categoryId": id, "name": name(&names.categories, id) }));
    let items = references.items.iter().map(|reference| {
        json!({
            "providerKey": reference.provider,
            "externalKey": reference.external,
            "updatedAt": reference.updated_at,
        })
    });
    let products = references.products.iter().map(|reference| {
        json!({
            "providerKey": reference.provider,
            "externalKey": reference.external,
            "selectedOptions": array(&reference.options),
            "updatedAt": reference.updated_at,
        })
    });
    let mut binds = titles(item, identity);
    binds.extend([
        Some(localized(&item.description_i18n, &item.description)),
        Some(item.description.clone()),
        item.blueprint.id().map(str::to_owned),
        blueprint,
        Some(item.status.clone()),
        Some(js::stringify(&fields.collect())),
        Some(js::stringify(&categories.collect())),
        Some(js::stringify(&items.collect())),
        Some(js::stringify(&products.collect())),
        Some(texts(&item.tags)),
        Some(texts(&item.image_urls)),
        Some(js::stringify(&json!(array(&item.product_asset_sets)))),
        nullable(&item.image_fallback),
        Some(item.updated_at.clone()),
        Some(item.version.to_string()),
    ]);
    binds
}
