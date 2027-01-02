//! A Catalog item: what its events add up to, and the commands an operator changes it with.
//! `features/catalog-items/domain/domain.ts`.

use crate::{
    Refused,
    command::{Event, Record, read},
    lines::{as_json, by_name, one_per_dimension, written},
    must, order, sent,
    structure::nothing,
    text,
};
use chase_sets_catalog_admin_item_runner::history::FieldValue;
use chase_sets_catalog_authoring_jobs_runner::extension::{CLOSED, Extension, INCOMPATIBLE, SAME};
use chase_sets_catalog_authoring_jobs_runner::item::State;
use chase_sets_catalog_product_selection::Selected;
use chase_sets_owner_writes::predicate;
use chase_sets_projection_runner::js;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

const CREATED: &str = "catalog.catalog-item.created";
const REVISED: &str = "catalog.catalog-item.metadata-revised";
const BLUEPRINT_ASSIGNED: &str = "catalog.catalog-item.blueprint-assigned";
const FIELD_SET: &str = "catalog.catalog-item.field-value-set";
const FIELD_CLEARED: &str = "catalog.catalog-item.field-value-cleared";
const CATEGORY_ASSIGNED: &str = "catalog.catalog-item.category-assigned";
const CATEGORY_REMOVED: &str = "catalog.catalog-item.category-removed";
const PUBLISHED: &str = "catalog.catalog-item.published";
const DISPLAY_RESOLVED: &str = "catalog.catalog-item.display-identity-resolved";
const ALIASES_RESOLVED: &str = "catalog.catalog-item.aliases-resolved";
const TAGS_SET: &str = "catalog.catalog-item.tags-set";
const IMAGES_SET: &str = "catalog.catalog-item.image-urls-set";
const ASSETS_SET: &str = "catalog.catalog-item.product-asset-sets-set";
const FALLBACK_SET: &str = "catalog.catalog-item.image-fallback-set";
const FALLBACK_CLEARED: &str = "catalog.catalog-item.image-fallback-cleared";
const PRODUCT_LINKED: &str = "catalog.catalog-item.external-product-reference-linked";
const PRODUCT_UNLINKED: &str = "catalog.catalog-item.external-product-reference-unlinked";
const ITEM_LINKED: &str = "catalog.catalog-item.external-catalog-item-reference-linked";
const ITEM_UNLINKED: &str = "catalog.catalog-item.external-catalog-item-reference-unlinked";
const GTIN_LINKED: &str = "catalog.catalog-item.gtin-linked";
const GTIN_UNLINKED: &str = "catalog.catalog-item.gtin-unlinked";
/// What came before `archived`.
const RETIRED: &str = "catalog.catalog-item.retired";
const ARCHIVED: &str = "catalog.catalog-item.archived";
const REMOVED: &str = "catalog.catalog-item.draft-removed";

/// `CatalogItemState`
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    id: String,
    #[serde(flatten)]
    described: Described,
    pub blueprint_id: Option<String>,
    status: &'static str,
    /// Each as its event has it.
    field_values: Vec<Value>,
    category_ids: Vec<String>,
    tags: Value,
    image_urls: Value,
    product_asset_sets: Value,
    image_fallback: Value,
    external_catalog_item_references: Vec<Reference>,
    external_product_references: Vec<Reference>,
    gtins: Vec<Value>,
}

/// What an event says an item is. A member the event leaves out is left out of an answer too.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Described {
    #[serde(skip_serializing_if = "Option::is_none")]
    language_code: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subtitle: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<Value>,
}

impl Described {
    fn of(payload: &Value) -> Self {
        let said = |name| payload.get(name).cloned();
        Self {
            language_code: said("languageCode"),
            title: said("title"),
            subtitle: said("subtitle"),
            description: said("description"),
        }
    }
}

/// What another system calls an item, or one of its products.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Key {
    pub provider_key: String,
    pub external_key: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Target {
    Item,
    Product,
}

impl Target {
    fn name(self) -> &'static str {
        match self {
            Self::Item => "catalog item",
            Self::Product => "product",
        }
    }
}

impl Key {
    /// `normalizeExternalKey` of both.
    fn normal(&self, target: Target) -> Result<Self, Refused> {
        let small = |text: &str| js::trim(text).to_lowercase();
        let key = Self {
            provider_key: small(&self.provider_key),
            external_key: small(&self.external_key),
        };
        let name = target.name();
        must(
            !key.provider_key.is_empty(),
            &format!("External {name} references require a provider."),
        )?;
        must(
            !key.external_key.is_empty(),
            &format!("External {name} references require an external key."),
        )?;
        Ok(key)
    }

    /// The two as one text.
    fn joined(&self) -> String {
        format!("{}:{}", self.provider_key, self.external_key)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Reference {
    #[serde(flatten)]
    key: Key,
    /// Which product is meant. One to a whole item has none.
    #[serde(skip_serializing_if = "Option::is_none")]
    selected_options: Option<Value>,
}

/// Puts what an event says in the place of what was said about the same thing before.
fn put(held: &mut Vec<Value>, payload: &Value, name: &str) -> Option<()> {
    take(held, payload, name)?;
    held.push(payload.clone());
    let id = |value: &Value| value[name].as_str().unwrap_or_default().to_owned();
    held.sort_by(|left, right| order::compare(&id(left), &id(right)));
    Some(())
}

fn take(held: &mut Vec<Value>, payload: &Value, name: &str) -> Option<()> {
    let id = payload.get(name).filter(|id| id.is_string())?;
    held.retain(|value| value.get(name) != Some(id));
    Some(())
}

impl Record for Item {
    fn after(now: Option<Self>, kind: &str, payload: &Value) -> Option<Self> {
        let text = |name: &str| Some(payload.get(name)?.as_str()?.to_owned());
        let said = |name: &str| payload.get(name).cloned();
        let Some(mut now) = now else {
            let id = text("itemId").filter(|_| kind == CREATED)?;
            return Some(Self {
                id,
                described: Described::of(payload),
                blueprint_id: None,
                status: "draft",
                field_values: Vec::new(),
                category_ids: Vec::new(),
                tags: json!([]),
                image_urls: json!([]),
                product_asset_sets: json!([]),
                image_fallback: Value::Null,
                external_catalog_item_references: Vec::new(),
                external_product_references: Vec::new(),
                gtins: Vec::new(),
            });
        };
        match kind {
            REVISED => now.described = Described::of(payload),
            BLUEPRINT_ASSIGNED => now.blueprint_id = Some(text("blueprintId")?),
            FIELD_SET => put(&mut now.field_values, payload, "fieldId")?,
            FIELD_CLEARED => take(&mut now.field_values, payload, "fieldId")?,
            // One that is assigned twice is there twice.
            CATEGORY_ASSIGNED => {
                now.category_ids.push(text("categoryId")?);
                let ids = &mut now.category_ids;
                ids.sort_by(|left, right| order::compare(left, right));
            }
            CATEGORY_REMOVED => {
                let id = text("categoryId")?;
                now.category_ids.retain(|category| *category != id);
            }
            PUBLISHED => {
                now.blueprint_id = Some(text("blueprintId")?);
                now.status = "active";
            }
            DISPLAY_RESOLVED | ALIASES_RESOLVED => {}
            TAGS_SET => now.tags = said("tags")?,
            IMAGES_SET => now.image_urls = said("imageUrls")?,
            ASSETS_SET => now.product_asset_sets = said("productAssetSets")?,
            FALLBACK_SET => now.image_fallback = said("imageFallback")?,
            FALLBACK_CLEARED => now.image_fallback = Value::Null,
            PRODUCT_LINKED => now.link(payload, Target::Product)?,
            PRODUCT_UNLINKED => now.unlink(payload, Target::Product)?,
            ITEM_LINKED => now.link(payload, Target::Item)?,
            ITEM_UNLINKED => now.unlink(payload, Target::Item)?,
            GTIN_LINKED => put(&mut now.gtins, payload, "gtin")?,
            GTIN_UNLINKED => take(&mut now.gtins, payload, "gtin")?,
            RETIRED | ARCHIVED => now.status = "archived",
            REMOVED => now.status = "removed",
            _ => return None,
        }
        Some(now)
    }
}

impl Item {
    pub fn is_active(&self) -> bool {
        self.status == "active"
    }

    pub fn is_draft(&self) -> bool {
        self.status == "draft"
    }

    /// What publishing asks of the item.
    pub fn to_publish(&self) -> Option<State> {
        let said = |member: &Option<Value>| member.clone().filter(|value| !value.is_null());
        let fields = self.field_values.iter().map(FieldValue::read);
        Some(State {
            id: Some(self.id.clone()),
            language: said(&self.described.language_code),
            title: said(&self.described.title),
            subtitle: said(&self.described.subtitle),
            status: self.status,
            blueprint: self.blueprint_id.clone(),
            fields: fields.collect::<Result<_, _>>().ok()?,
            categories: self.category_ids.clone(),
            // It asks nothing of them.
            tags: Vec::new(),
        })
    }

    fn references(&self, target: Target) -> &[Reference] {
        match target {
            Target::Item => &self.external_catalog_item_references,
            Target::Product => &self.external_product_references,
        }
    }

    fn references_mut(&mut self, target: Target) -> &mut Vec<Reference> {
        match target {
            Target::Item => &mut self.external_catalog_item_references,
            Target::Product => &mut self.external_product_references,
        }
    }

    fn link(&mut self, payload: &Value, target: Target) -> Option<()> {
        let key = read::<Key>(payload)?.normal(target).ok()?;
        let selected_options = match target {
            Target::Item => None,
            Target::Product => {
                let options = written(payload.get("selectedOptions")?.as_array()?)?;
                Some(as_json(Some(&one_per_dimension(options, "").ok()?)))
            }
        };
        let references = self.references_mut(target);
        references.retain(|reference| reference.key != key);
        references.push(Reference {
            key,
            selected_options,
        });
        references.sort_by(|left, right| {
            let (left, right) = (&left.key, &right.key);
            if left.provider_key == right.provider_key {
                order::compare(&left.external_key, &right.external_key)
            } else {
                order::compare(&left.provider_key, &right.provider_key)
            }
        });
        Some(())
    }

    fn unlink(&mut self, payload: &Value, target: Target) -> Option<()> {
        let key: Key = read(payload)?;
        self.references_mut(target)
            .retain(|reference| reference.key != key);
        Some(())
    }

    fn has(&self, key: &Key, target: Target) -> bool {
        let mut references = self.references(target).iter();
        references.any(|reference| reference.key == *key)
    }

    /// `assertReadsUnlikeOthers`: two keys that read the same when they are joined are refused.
    fn can_tell_apart(&self, key: &Key, target: Target) -> Result<(), Refused> {
        let joined = key.joined();
        let mut keys = self.references(target).iter().map(|held| &held.key);
        match keys.find(|held| *held != key && held.joined() == joined) {
            Some(Key {
                provider_key,
                external_key,
            }) => Err(Refused(format!(
                r#"This item already has a reference with provider "{provider_key}" and key "{external_key}". Together they read "{joined}", like this one. Unlink that one first."#
            ))),
            None => Ok(()),
        }
    }

    /// Whether a value can go, of those that `required` says an item in use has to have.
    fn can_lose(&self, field: &str, required: Option<&[String]>) -> Result<(), Refused> {
        let mut held = self.field_values.iter();
        must(
            held.any(|value| value["fieldId"] == field),
            "The item does not contain that field value.",
        )?;
        if !self.is_active() {
            return Ok(());
        }
        let told = "Active items require required field context to clear a field value.";
        let required = required.ok_or_else(|| Refused(told.into()))?;
        must(
            !required.iter().any(|id| id == field),
            "Required field values cannot be cleared from active items.",
        )
    }
}

/// What a caller writes an item is.
#[derive(Clone, Debug)]
pub struct About {
    language: Option<String>,
    title: Value,
    subtitle: Option<Value>,
    description: Option<Value>,
}

impl About {
    pub fn sent(body: &Value) -> Result<Self, Refused> {
        let language = sent::given(body, "languageCode");
        let language = language.map(|given| {
            let told = || Refused("languageCode must be text.".into());
            given.as_str().map(str::to_owned).ok_or_else(told)
        });
        let subtitle = body.get("subtitle").filter(|given| is_truthy(given));
        let description = body.get("description");
        Ok(Self {
            language: language.transpose()?,
            title: text::of_item(body.get("title"), "title")?,
            subtitle: subtitle
                .map(|given| text::of_item(Some(given), "subtitle"))
                .transpose()?,
            description: description
                .map(|given| text::of_item(Some(given), "description"))
                .transpose()?,
        })
    }

    /// What an event says. A language and a description nobody wrote stay as they are `now`.
    fn payload(self, now: Option<&Described>) -> Result<Value, Refused> {
        let english = self.title["values"].get("en").and_then(Value::as_str);
        must(
            english.is_some_and(|english| !js::trim(english).is_empty()),
            "Catalog items require an English title.",
        )?;
        let kept = now.and_then(|now| now.language_code.as_ref()?.as_str());
        let language = self.language.as_deref().or(kept).unwrap_or("en");
        let subtitle = self.subtitle.map(|subtitle| text::written(&subtitle));
        let mut payload = json!({
            "languageCode": text::locale(language)?,
            "title": text::written(&self.title)?,
            "subtitle": subtitle.transpose()?,
        });
        let description = match (self.description, now) {
            (Some(description), _) => Some(text::written(&description)?),
            (None, Some(now)) => now.description.clone(),
            (None, None) => Some(text::localized(None)?),
        };
        if let Some(description) = description {
            payload["description"] = description;
        }
        Ok(payload)
    }
}

/// What JavaScript takes for true.
pub fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(is_true) => *is_true,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// The picture of an item that has none of its own.
#[derive(Clone, Debug)]
pub struct Fallback {
    url: String,
    alt: String,
    usage: &'static str,
    variants: Value,
}

impl Fallback {
    /// `toImageFallback`: a body may be the picture itself.
    pub fn sent(body: &Value) -> Result<Self, Refused> {
        let sent = sent::given(body, "imageFallback").unwrap_or(body);
        let text = |name| {
            let text = match sent.get(name) {
                Some(Value::String(text)) => text.as_str(),
                None | Some(Value::Null) => "",
                Some(_) => return Err(Refused(format!("{name} must be text."))),
            };
            Ok(js::trim(text).to_owned())
        };
        let usage = sent.get("usage").and_then(Value::as_str);
        Ok(Self {
            url: text("url")?,
            alt: text("alt")?,
            usage: match usage {
                Some("loading-only") => "loading-only",
                _ => "permanent",
            },
            variants: variants(sent.get("variants")),
        })
    }

    fn payload(self) -> Result<Value, Refused> {
        must(
            !self.url.is_empty(),
            "Catalog item image fallback requires a URL.",
        )?;
        must(
            !self.alt.is_empty(),
            "Catalog item image fallback requires alt text.",
        )?;
        Ok(json!({ "imageFallback": {
            "url": self.url, "alt": self.alt, "usage": self.usage, "variants": self.variants,
        }}))
    }
}

/// `normalizeImageFallbackVariants`: the sizes that have a picture.
fn variants(sent: Option<&Value>) -> Value {
    let Some(Value::Object(sizes)) = sent else {
        return json!({});
    };
    let sizes = by_name(sizes).into_iter().filter_map(|(size, sent)| {
        let mut urls = Map::new();
        for density in ["oneX", "twoX"] {
            let url = sent.get(density).and_then(Value::as_str).map(js::trim);
            if let Some(url) = url.filter(|url| !url.is_empty()) {
                urls.insert(density.into(), url.into());
            }
        }
        (!urls.is_empty()).then(|| (size.to_owned(), Value::Object(urls)))
    });
    Value::Object(sizes.collect())
}

/// `normalizeGtin`: a barcode of 8, 12, 13 or 14 digits as one of 14. None when its last digit does
/// not follow from the others.
pub fn gtin(written: &str) -> Option<String> {
    let digits: Vec<u32> = written.chars().filter_map(|one| one.to_digit(10)).collect();
    let (last, others) = digits.split_last()?;
    let weighed = others.iter().rev().zip([3, 1].into_iter().cycle());
    let sum: u32 = weighed.map(|(digit, weight)| digit * weight).sum();
    let is_one = matches!(digits.len(), 8 | 12 | 13 | 14) && (sum + last).is_multiple_of(10);
    let digits: String = digits.iter().map(u32::to_string).collect();
    is_one.then(|| format!("{digits:0>14}"))
}

fn barcode(written: &str) -> Result<String, Refused> {
    let told = "GTIN must be a valid GTIN-8, GTIN-12, GTIN-13, or GTIN-14 barcode.";
    gtin(written).ok_or_else(|| Refused(told.into()))
}

#[derive(Clone, Debug)]
pub enum Command {
    Create(String, About),
    Revise(About),
    AssignBlueprint(String),
    ExtendBlueprint(String, Extension),
    SetField(String, Value),
    /// With the Fields that an item in use has to have a value for.
    ClearField(String, Option<Vec<String>>),
    AddCategory(String),
    TakeCategory(String),
    SetTags(Vec<String>),
    SetImages(Vec<String>),
    SetFallback(Fallback),
    ClearFallback,
    LinkProduct(Key, Vec<Selected>),
    LinkItem(Key),
    Unlink(Key, Target),
    /// With the form a sealed product is sold in.
    LinkGtin(String, Option<String>),
    UnlinkGtin(String),
    Archive,
    Remove,
}

impl Command {
    /// What others may have decided on that this changes: `ownerPredicates` of
    /// `createCatalogAuthoringPersistence`.
    pub fn closes(&self, item: &str) -> Option<String> {
        match self {
            Self::AddCategory(category) | Self::TakeCategory(category) => {
                Some(predicate("repricing-catalog-category", &[item, category]))
            }
            _ => None,
        }
    }

    /// `decideCatalogItem`. None when there is nothing to change.
    pub fn decide(self, now: Option<&Item>) -> Result<Option<Event>, Refused> {
        if let Self::Create(id, about) = self {
            must(now.is_none(), "Catalog item has already been created.")?;
            let mut payload = about.payload(None)?;
            payload["itemId"] = id.into();
            return Ok(Some((CREATED, payload)));
        }
        let now = now.ok_or_else(|| Refused("Catalog item must be created first.".into()))?;
        let is = |status: &str, told: &str| must(now.status == status, told);
        let is_open = |done: &str| {
            let told = format!("Archived items cannot be {done}.");
            must(now.status != "archived", &told)?;
            let told = format!("Removed draft items cannot be {done}.");
            must(now.status != "removed", &told)
        };
        match self {
            Self::AssignBlueprint(ref to) if now.is_active() => {
                return Err(Refused(
                    if now.blueprint_id.as_deref() == Some(to.as_str()) {
                        SAME
                    } else {
                        INCOMPATIBLE
                    }
                    .into(),
                ));
            }
            Self::AssignBlueprint(_) => is("draft", CLOSED)?,
            Self::ExtendBlueprint(ref to, ref proof) => {
                must(now.is_active(), INCOMPATIBLE)?;
                if let Some(reason) =
                    Extension::refusal(Some(proof), now.blueprint_id.as_deref(), to)
                {
                    return Err(Refused(reason.into()));
                }
            }
            Self::Archive => must(
                now.is_draft() || now.is_active(),
                "Only draft or active items can be archived.",
            )?,
            Self::Remove => is("draft", "Only draft items can be removed.")?,
            Self::Revise(_) => is_open("revised")?,
            _ => is_open("modified")?,
        }
        Ok(Some(match self {
            Self::Create(..) => unreachable!("an item is created above"),
            Self::Revise(about) => (REVISED, about.payload(Some(&now.described))?),
            Self::AssignBlueprint(id) | Self::ExtendBlueprint(id, _) => {
                (BLUEPRINT_ASSIGNED, json!({ "blueprintId": id }))
            }
            Self::SetField(id, value) => (FIELD_SET, json!({ "fieldId": id, "value": value })),
            Self::ClearField(id, required) => {
                now.can_lose(&id, required.as_deref())?;
                (FIELD_CLEARED, json!({ "fieldId": id }))
            }
            Self::AddCategory(id) => {
                must(
                    !now.category_ids.contains(&id),
                    "Item already belongs to that category.",
                )?;
                (CATEGORY_ASSIGNED, json!({ "categoryId": id }))
            }
            Self::TakeCategory(id) => {
                must(
                    now.category_ids.contains(&id),
                    "Item does not belong to that category.",
                )?;
                (CATEGORY_REMOVED, json!({ "categoryId": id }))
            }
            Self::SetTags(tags) => {
                let tags = tags.iter().map(|tag| js::trim(tag).to_owned());
                let tags = tags.filter(|tag| !tag.is_empty()).collect();
                (TAGS_SET, json!({ "tags": order::sorted_unique(tags) }))
            }
            Self::SetImages(urls) => (IMAGES_SET, json!({ "imageUrls": urls })),
            Self::SetFallback(fallback) => (FALLBACK_SET, fallback.payload()?),
            Self::ClearFallback => {
                must(
                    !now.image_fallback.is_null(),
                    "Catalog item does not have an image fallback.",
                )?;
                (FALLBACK_CLEARED, nothing())
            }
            Self::LinkProduct(key, options) => {
                let key = key.normal(Target::Product)?;
                let options = one_per_dimension(
                    options,
                    "External product reference selected options must be unique per dimension.",
                )?;
                now.can_tell_apart(&key, Target::Product)?;
                let mut payload = json!(key);
                payload["selectedOptions"] = as_json(Some(&options));
                (PRODUCT_LINKED, payload)
            }
            Self::LinkItem(key) => {
                let key = key.normal(Target::Item)?;
                if now.has(&key, Target::Item) {
                    return Ok(None);
                }
                now.can_tell_apart(&key, Target::Item)?;
                (ITEM_LINKED, json!(key))
            }
            Self::Unlink(key, target) => {
                let key = key.normal(target)?;
                let name = target.name();
                must(
                    now.has(&key, target),
                    &format!("External {name} reference is not linked to this item."),
                )?;
                let unlinked = match target {
                    Target::Item => ITEM_UNLINKED,
                    Target::Product => PRODUCT_UNLINKED,
                };
                (unlinked, json!(key))
            }
            Self::LinkGtin(written, form) => {
                let form = form.as_deref().map(js::trim);
                let form = form.filter(|form| !form.is_empty());
                let link = json!({ "gtin": barcode(&written)?, "productForm": form });
                (GTIN_LINKED, link)
            }
            Self::UnlinkGtin(written) => {
                let gtin = barcode(&written)?;
                must(
                    now.gtins.iter().any(|link| link["gtin"] == gtin),
                    "GTIN is not linked to this item.",
                )?;
                (GTIN_UNLINKED, json!({ "gtin": gtin }))
            }
            Self::Archive => (ARCHIVED, nothing()),
            Self::Remove => (REMOVED, nothing()),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Life(Option<Item>);

    impl Life {
        /// What a command writes, or what it is refused with.
        fn tries(&mut self, command: Command) -> Result<Option<Event>, String> {
            let event = command.decide(self.0.as_ref()).map_err(|told| told.0)?;
            if let Some((kind, payload)) = &event {
                self.0 = Item::after(self.0.take(), kind, payload);
                assert!(self.0.is_some(), "{kind}");
            }
            Ok(event)
        }

        fn does(&mut self, command: Command) -> Value {
            self.tries(command).unwrap().unwrap().1
        }

        fn refuses(&mut self, command: Command) -> String {
            self.tries(command).unwrap_err()
        }

        /// What another part of Catalog writes about the item.
        fn sees(&mut self, kind: &str, payload: Value) {
            self.0 = Item::after(self.0.take(), kind, &payload);
            assert!(self.0.is_some(), "{kind}");
        }

        fn told(&self) -> Value {
            json!(self.0)
        }
    }

    fn about(body: Value) -> About {
        About::sent(&body).unwrap()
    }

    fn drafted() -> Life {
        let mut life = Life(None);
        let create = Command::Create("cat_1".into(), about(json!({ "title": " Card " })));
        life.does(create);
        life
    }

    fn published() -> Life {
        let mut life = drafted();
        life.sees(PUBLISHED, json!({ "blueprintId": "bpr_1" }));
        life
    }

    fn key(provider: &str, external: &str) -> Key {
        Key {
            provider_key: provider.into(),
            external_key: external.into(),
        }
    }

    fn options(pairs: &[(&str, &str)]) -> Vec<Selected> {
        let pairs = pairs.iter().map(|(dimension, option)| Selected {
            dimension_id: (*dimension).into(),
            option_id: (*option).into(),
        });
        pairs.collect()
    }

    fn fallback(body: Value) -> Command {
        Command::SetFallback(Fallback::sent(&body).unwrap())
    }

    #[test]
    fn an_item_is_answered_as_it_was_written() {
        let life = drafted();
        assert_eq!(
            serde_json::to_string(&life.0).unwrap(),
            r#"{"id":"cat_1","languageCode":"en","title":{"defaultLocale":"en","values":{"en":"Card"}},"subtitle":null,"description":{"defaultLocale":"en","values":{}},"blueprintId":null,"status":"draft","fieldValues":[],"categoryIds":[],"tags":[],"imageUrls":[],"productAssetSets":[],"imageFallback":null,"externalCatalogItemReferences":[],"externalProductReferences":[],"gtins":[]}"#
        );
    }

    /// One command of each kind that changes what an item in use may change.
    fn changes() -> Vec<Command> {
        vec![
            Command::SetField("fld_1".into(), json!(1)),
            Command::ClearField("fld_1".into(), None),
            Command::AddCategory("ctg_1".into()),
            Command::TakeCategory("ctg_1".into()),
            Command::SetTags(vec![]),
            Command::SetImages(vec![]),
            fallback(json!({})),
            Command::ClearFallback,
            Command::LinkProduct(key("", ""), vec![]),
            Command::LinkItem(key("", "")),
            Command::Unlink(key("", ""), Target::Item),
            Command::LinkGtin("1".into(), None),
            Command::UnlinkGtin("1".into()),
        ]
    }

    #[test]
    fn an_item_is_created_once_and_first() {
        let mut life = Life(None);
        let others = [
            Command::Archive,
            Command::Remove,
            Command::Revise(about(json!({}))),
            Command::AssignBlueprint("bpr_1".into()),
        ];
        for early in changes().into_iter().chain(others) {
            assert_eq!(life.refuses(early), "Catalog item must be created first.");
        }
        let again = Command::Create("cat_1".into(), about(json!({})));
        assert_eq!(
            drafted().refuses(again),
            "Catalog item has already been created."
        );
    }

    #[test]
    fn what_an_item_is_no_longer_decides_what_can_be_done_with_it() {
        let blueprint = || Command::AssignBlueprint("bpr_1".into());
        let mut active = published();
        for (command, told) in [
            (blueprint(), SAME),
            (Command::Remove, "Only draft items can be removed."),
        ] {
            assert_eq!(active.refuses(command), told);
        }
        let mut unpublished = drafted();
        for life in [&mut active, &mut unpublished] {
            assert_eq!(life.does(Command::Archive), json!({}));
        }
        let mut removed = drafted();
        assert_eq!(removed.does(Command::Remove), json!({}));
        let mut retired = published();
        retired.sees(RETIRED, json!({}));
        for (life, status, who) in [
            (&mut active, "archived", "Archived"),
            (&mut unpublished, "archived", "Archived"),
            (&mut retired, "archived", "Archived"),
            (&mut removed, "removed", "Removed draft"),
        ] {
            assert_eq!(life.told()["status"], status);
            let told = "Only draft or active items can be archived.";
            assert_eq!(life.refuses(Command::Archive), told);
            // This comes before anything a command says is looked at.
            for command in changes() {
                let told = format!("{who} items cannot be modified.");
                assert_eq!(life.refuses(command), told);
            }
            let revise = Command::Revise(about(json!({})));
            let told = format!("{who} items cannot be revised.");
            assert_eq!(life.refuses(revise), told);
        }
    }

    #[test]
    fn a_revision_keeps_the_language_and_the_description_nobody_wrote() {
        let mut life = Life(None);
        let first = json!({
            "languageCode": " JA ", "title": { "defaultLocale": "en", "values": { "en": "a" } },
            "subtitle": "b", "description": "c",
        });
        let created = life.does(Command::Create("cat_1".into(), about(first)));
        assert_eq!(created["languageCode"], "ja");
        assert_eq!(created["subtitle"]["values"], json!({ "en": "b" }));
        let revised = life.does(Command::Revise(about(json!({ "title": "d" }))));
        assert_eq!(
            revised.to_string(),
            r#"{"languageCode":"ja","title":{"defaultLocale":"en","values":{"en":"d"}},"subtitle":null,"description":{"defaultLocale":"en","values":{"en":"c"}}}"#
        );
        let emptied =
            json!({ "title": "e", "description": null, "languageCode": "de", "subtitle": 0 });
        let revised = life.does(Command::Revise(about(emptied)));
        assert_eq!(revised["title"]["values"], json!({ "en": "e" }));
        assert_eq!(revised["subtitle"], Value::Null);
        assert_eq!(revised["description"]["values"], json!({}));
        assert_eq!(life.told()["languageCode"], "de");
    }

    #[test]
    fn an_item_has_an_english_title() {
        let refused =
            |body: Value| Life(None).refuses(Command::Create("cat_1".into(), about(body)));
        let map = |values: Value| json!({ "defaultLocale": "ja", "values": values });
        for title in [
            json!(null),
            json!(" "),
            map(json!({ "ja": "a" })),
            map(json!({ "en": " " })),
            map(json!({})),
        ] {
            let told = refused(json!({ "title": title, "languageCode": "" }));
            assert_eq!(told, "Catalog items require an English title.", "{title}");
        }
        // The language is looked at next, and then the title itself.
        let title = map(json!({ "en": "a" }));
        assert_eq!(
            refused(json!({ "title": title, "languageCode": "" })),
            "Locale codes are required."
        );
        assert_eq!(
            refused(json!({ "title": title })),
            "Localized text maps currently require English as the default locale."
        );
        let told = About::sent(&json!({ "title": "a", "languageCode": 1 })).unwrap_err();
        assert_eq!(told.0, "languageCode must be text.");
    }

    #[test]
    fn a_field_has_one_value_and_its_place_is_by_its_id() {
        let mut life = drafted();
        for (field, value) in [
            ("fld_b", json!(1)),
            ("fld_A", json!({ "a": null })),
            ("fld_b", json!(null)),
        ] {
            life.does(Command::SetField(field.into(), value));
        }
        assert_eq!(
            life.told()["fieldValues"].to_string(),
            r#"[{"fieldId":"fld_A","value":{"a":null}},{"fieldId":"fld_b","value":null}]"#
        );
        let clear = |field: &str| Command::ClearField(field.into(), None);
        assert_eq!(life.does(clear("fld_A")), json!({ "fieldId": "fld_A" }));
        assert_eq!(
            life.refuses(clear("fld_A")),
            "The item does not contain that field value."
        );
        assert_eq!(life.told()["fieldValues"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn an_item_in_use_keeps_the_values_it_has_to_have() {
        let mut life = drafted();
        life.does(Command::SetField("fld_1".into(), json!(1)));
        life.sees(PUBLISHED, json!({ "blueprintId": "bpr_1" }));
        let clear = |required: Option<&[&str]>| {
            let required = required.map(|ids| ids.iter().map(|id| (*id).to_owned()).collect());
            Command::ClearField("fld_1".into(), required)
        };
        assert_eq!(
            life.refuses(clear(None)),
            "Active items require required field context to clear a field value."
        );
        assert_eq!(
            life.refuses(clear(Some(&["fld_2", "fld_1"]))),
            "Required field values cannot be cleared from active items."
        );
        life.does(clear(Some(&["fld_2"])));
        // That it has no such value comes before what it has to have.
        assert_eq!(
            life.refuses(clear(None)),
            "The item does not contain that field value."
        );
    }

    #[test]
    fn an_item_is_put_in_a_category_once_and_taken_out_once() {
        let (add, take) = (
            |id: &str| Command::AddCategory(id.into()),
            |id: &str| Command::TakeCategory(id.into()),
        );
        let mut life = drafted();
        for id in ["ctg_b", "ctg_a"] {
            assert_eq!(life.does(add(id)), json!({ "categoryId": id }));
        }
        assert_eq!(
            life.refuses(add("ctg_a")),
            "Item already belongs to that category."
        );
        life.does(take("ctg_b"));
        assert_eq!(life.told()["categoryIds"], json!(["ctg_a"]));
        assert_eq!(
            life.refuses(take("ctg_b")),
            "Item does not belong to that category."
        );
    }

    #[test]
    fn what_an_item_is_in_may_have_been_decided_on() {
        let key = r#"predicate:["repricing-catalog-category","cat_1","ctg_a"]"#;
        for command in [
            Command::AddCategory("ctg_a".into()),
            Command::TakeCategory("ctg_a".into()),
        ] {
            assert_eq!(command.closes("cat_1").as_deref(), Some(key));
        }
        assert_eq!(Command::Archive.closes("cat_1"), None);
    }

    #[test]
    fn a_tag_is_kept_once_in_order_and_a_picture_as_it_is() {
        let mut life = drafted();
        let texts = |texts: [&str; 5]| texts.map(str::to_owned).to_vec();
        let tags = life.does(Command::SetTags(texts([" b ", "B", "", "a", "b"])));
        assert_eq!(tags, json!({ "tags": ["a", "b", "B"] }));
        let urls = texts([" b ", "B", "", "a", "a"]);
        let set = life.does(Command::SetImages(urls.clone()));
        assert_eq!(set, json!({ "imageUrls": urls }));
        life.sees(ASSETS_SET, json!({ "productAssetSets": [{ "a": 1 }] }));
        let told = life.told();
        assert_eq!(told["tags"], tags["tags"]);
        assert_eq!(told["imageUrls"], set["imageUrls"]);
        assert_eq!(told["productAssetSets"], json!([{ "a": 1 }]));
    }

    #[test]
    fn a_fallback_picture_has_an_address_and_a_text() {
        let mut life = drafted();
        assert_eq!(
            life.refuses(Command::ClearFallback),
            "Catalog item does not have an image fallback."
        );
        for (body, told) in [
            (json!({}), "Catalog item image fallback requires a URL."),
            (json!(7), "Catalog item image fallback requires a URL."),
            (
                json!({ "url": "a", "alt": " " }),
                "Catalog item image fallback requires alt text.",
            ),
        ] {
            assert_eq!(life.refuses(fallback(body)), told);
        }
        for (body, told) in [
            (json!({ "url": 7, "alt": "a" }), "url must be text."),
            (json!({ "url": "a", "alt": ["b"] }), "alt must be text."),
        ] {
            assert_eq!(Fallback::sent(&body).unwrap_err().0, told);
        }
        // A body can be the picture itself.
        let set = life.does(fallback(
            json!({ "url": " a ", "alt": " 7 ", "usage": "other" }),
        ));
        assert_eq!(
            set.to_string(),
            r#"{"imageFallback":{"url":"a","alt":"7","usage":"permanent","variants":{}}}"#
        );
        let within = json!({ "url": "x", "imageFallback": {
            "url": "a", "alt": "b", "usage": "loading-only",
            "variants": { "small": { "oneX": " c ", "twoX": 7 }, " Large ": { "twoX": "d" },
                "none": { "oneX": " " }, " ": { "oneX": "e" }, "text": "f" },
        }});
        life.does(fallback(within));
        assert_eq!(
            life.told()["imageFallback"].to_string(),
            r#"{"url":"a","alt":"b","usage":"loading-only","variants":{"Large":{"twoX":"d"},"small":{"oneX":"c"}}}"#
        );
        assert_eq!(life.does(Command::ClearFallback), json!({}));
        assert_eq!(life.told()["imageFallback"], Value::Null);
    }

    #[test]
    fn a_product_reference_replaces_the_one_of_the_same_key() {
        let mut life = drafted();
        let link =
            |external, pairs: &[_]| Command::LinkProduct(key(" TCG ", external), options(pairs));
        life.does(link("B", &[]));
        let first = link(
            " A ",
            &[("dim_2", " chc_2 "), ("dim_1", "chc_1"), (" ", "chc_3")],
        );
        assert_eq!(
            life.does(first).to_string(),
            r#"{"providerKey":"tcg","externalKey":"a","selectedOptions":[{"dimensionId":"dim_1","optionId":"chc_1"},{"dimensionId":"dim_2","optionId":"chc_2"}]}"#
        );
        life.does(link("a", &[]));
        assert_eq!(
            life.told()["externalProductReferences"].to_string(),
            r#"[{"providerKey":"tcg","externalKey":"a","selectedOptions":[]},{"providerKey":"tcg","externalKey":"b","selectedOptions":[]}]"#
        );
        assert_eq!(
            life.refuses(link("a", &[("dim_1", "chc_1"), (" dim_1", "chc_2")])),
            "External product reference selected options must be unique per dimension."
        );
        let unlink = || Command::Unlink(key("Tcg", "A"), Target::Product);
        let unlinked = life.does(unlink());
        assert_eq!(
            unlinked,
            json!({ "providerKey": "tcg", "externalKey": "a" })
        );
        assert_eq!(
            life.refuses(unlink()),
            "External product reference is not linked to this item."
        );
    }

    #[test]
    fn an_item_reference_is_linked_once() {
        let mut life = drafted();
        let link = |external| Command::LinkItem(key("tcg", external));
        life.does(link("b"));
        life.does(link("a"));
        assert_eq!(life.tries(link(" B ")), Ok(None));
        assert_eq!(
            life.told()["externalCatalogItemReferences"].to_string(),
            r#"[{"providerKey":"tcg","externalKey":"a"},{"providerKey":"tcg","externalKey":"b"}]"#
        );
        life.does(Command::Unlink(key("tcg", "b"), Target::Item));
        // One to a product is another matter.
        assert_eq!(
            life.refuses(Command::Unlink(key("tcg", "a"), Target::Product)),
            "External product reference is not linked to this item."
        );
        assert_eq!(
            life.refuses(Command::Unlink(key("tcg", "b"), Target::Item)),
            "External catalog item reference is not linked to this item."
        );
    }

    #[test]
    fn a_reference_has_a_provider_and_a_key_that_are_not_taken_for_others() {
        let mut life = drafted();
        for (target, name) in [(Target::Item, "catalog item"), (Target::Product, "product")] {
            let link = |key| match target {
                Target::Item => Command::LinkItem(key),
                Target::Product => Command::LinkProduct(key, vec![]),
            };
            let unlink = |key| Command::Unlink(key, target);
            for linked in [&link as &dyn Fn(Key) -> Command, &unlink] {
                assert_eq!(
                    life.refuses(linked(key(" ", ""))),
                    format!("External {name} references require a provider.")
                );
                assert_eq!(
                    life.refuses(linked(key("a", " "))),
                    format!("External {name} references require an external key.")
                );
            }
            life.does(link(key("a", "b:c")));
            assert_eq!(
                life.refuses(link(key("a:b", "c"))),
                r#"This item already has a reference with provider "a" and key "b:c". Together they read "a:b:c", like this one. Unlink that one first."#
            );
            life.does(link(key("a:b", "d")));
        }
    }

    #[test]
    fn a_barcode_has_14_digits_and_the_last_follows_from_the_others() {
        for (written, whole) in [
            ("73513537", "00000073513537"),
            ("036000291452", "00036000291452"),
            ("4006381333931", "04006381333931"),
            ("400-6381 333931", "04006381333931"),
            ("10012345678902", "10012345678902"),
        ] {
            assert_eq!(gtin(written).as_deref(), Some(whole));
        }
        for none in [
            "",
            "7",
            "73513538",
            "735135370",
            "4006381333932",
            "\u{0667}3513537",
        ] {
            assert_eq!(gtin(none), None, "{none}");
        }
    }

    #[test]
    fn a_barcode_is_linked_with_the_form_a_product_is_sold_in() {
        let mut life = drafted();
        let link = |written: &str, form: Option<&str>| {
            Command::LinkGtin(written.into(), form.map(str::to_owned))
        };
        life.does(link("4006381333931", Some(" Booster Box ")));
        life.does(link("73513537", Some(" ")));
        assert_eq!(
            life.told()["gtins"].to_string(),
            r#"[{"gtin":"00000073513537","productForm":null},{"gtin":"04006381333931","productForm":"Booster Box"}]"#
        );
        life.does(link("04006381333931", None));
        assert_eq!(life.told()["gtins"][1]["productForm"], Value::Null);
        let told = "GTIN must be a valid GTIN-8, GTIN-12, GTIN-13, or GTIN-14 barcode.";
        let unlink = |written: &str| Command::UnlinkGtin(written.into());
        assert_eq!(life.refuses(link("1", None)), told);
        assert_eq!(life.refuses(unlink("1")), told);
        assert_eq!(
            life.does(unlink("73513537")),
            json!({ "gtin": "00000073513537" })
        );
        assert_eq!(
            life.refuses(unlink("73513537")),
            "GTIN is not linked to this item."
        );
    }

    #[test]
    fn what_others_write_about_an_item_is_followed() {
        let mut life = drafted();
        for id in ["ctg_b", "ctg_a", "ctg_b"] {
            life.sees(CATEGORY_ASSIGNED, json!({ "categoryId": id }));
        }
        assert_eq!(
            life.told()["categoryIds"],
            json!(["ctg_a", "ctg_b", "ctg_b"])
        );
        life.sees(CATEGORY_REMOVED, json!({ "categoryId": "ctg_b" }));
        assert_eq!(life.told()["categoryIds"], json!(["ctg_a"]));
        let before = life.told();
        life.sees(DISPLAY_RESOLVED, json!({}));
        life.sees(ALIASES_RESOLVED, json!({}));
        assert_eq!(life.told(), before);
        life.does(Command::AssignBlueprint("bpr_1".into()));
        assert_eq!(life.told()["blueprintId"], "bpr_1");
        assert!(!life.0.as_ref().unwrap().is_active());
        // An old event may say less.
        life.sees(REVISED, json!({ "title": { "values": {} } }));
        let told = life.told();
        assert!(told.get("languageCode").is_none() && told.get("subtitle").is_none());
        assert!(!is_truthy(&json!(0.0)) && is_truthy(&json!([])));
    }

    #[test]
    fn an_event_that_cannot_be_followed_makes_an_item_unreadable() {
        let refused = |kind: &str, payload: Value| Item::after(drafted().0, kind, &payload);
        for (kind, payload) in [
            (CREATED, json!({ "itemId": "cat_1" })),
            ("catalog.catalog-item.unheard-of", json!({})),
            (FIELD_SET, json!({ "value": 1 })),
            (CATEGORY_ASSIGNED, json!({})),
            (PUBLISHED, json!({})),
            (TAGS_SET, json!({})),
            (GTIN_LINKED, json!({ "gtin": 7 })),
            (
                ITEM_LINKED,
                json!({ "providerKey": "a", "externalKey": " " }),
            ),
            (
                PRODUCT_LINKED,
                json!({ "providerKey": "a", "externalKey": "b" }),
            ),
            (ITEM_UNLINKED, json!({ "providerKey": "a" })),
        ] {
            assert!(refused(kind, payload.clone()).is_none(), "{kind} {payload}");
        }
        assert!(Item::after(None, PUBLISHED, &json!({ "itemId": "cat_1" })).is_none());
        assert!(Item::after(None, CREATED, &json!({})).is_none());
    }
}
