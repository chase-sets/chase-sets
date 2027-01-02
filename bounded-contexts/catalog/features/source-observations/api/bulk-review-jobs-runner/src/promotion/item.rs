//! The Catalog Item of a promotion: what its stream adds up to, and the commands of a plan.
//! `features/catalog-items/domain/domain.ts`, by way of the native Catalog API's decisions.
use super::{
    By, Entry, Refusal,
    keys::{Key, Pair},
    list, text,
};
use chase_sets_catalog_admin_item_runner::identity::{Identity, RESOLVER_VERSION};
use chase_sets_catalog_api::decisions::{
    About, Command, Event, Fallback, Item as Record, Key as External, Record as _, Refused, Target,
};
use chase_sets_catalog_product_selection::Selected;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::borrow::Cow;

pub const STREAM: &str = "catalog.item-";
pub const CREATED: &str = "catalog.catalog-item.created";
pub const REVISED: &str = "catalog.catalog-item.metadata-revised";
pub const FIELD_SET: &str = "catalog.catalog-item.field-value-set";
pub const FALLBACK_SET: &str = "catalog.catalog-item.image-fallback-set";
pub const IMAGES_SET: &str = "catalog.catalog-item.image-urls-set";
pub const ASSETS_SET: &str = "catalog.catalog-item.product-asset-sets-set";
pub const DISPLAY_RESOLVED: &str = "catalog.catalog-item.display-identity-resolved";
const CATEGORY_ASSIGNED: &str = "catalog.catalog-item.category-assigned";

/// An item as its stream says it is, or the lack of one.
#[derive(Debug, Clone, Default)]
pub struct Item {
    now: Option<Record>,
    /// The same as it is answered. Null for no item.
    pub told: Value,
}

/// An event a command writes.
#[derive(Debug, Clone, PartialEq)]
pub struct Written {
    /// Owned only where it was read of a stored plan, which is compared and never written.
    pub kind: Cow<'static, str>,
    pub payload: Value,
    pub by: Option<By>,
}

impl Written {
    pub fn new(kind: impl Into<Cow<'static, str>>, payload: Value) -> Self {
        Self {
            kind: kind.into(),
            payload,
            by: None,
        }
    }

    /// The same, as someone wrote it.
    pub fn by(self, by: By) -> Self {
        Self {
            by: Some(by),
            ..self
        }
    }

    pub fn is(&self, stored: &Entry) -> bool {
        self.kind == stored.kind && super::alike(&self.payload, &stored.payload)
    }

    /// Once it is stored.
    pub fn stored(self) -> Entry {
        Entry {
            kind: self.kind.into_owned(),
            payload: self.payload,
            by: self.by,
            at: None,
        }
    }
}

impl Item {
    /// `foldPromotionTargetItem`
    pub fn target(id: &str, history: &[Entry]) -> Result<Self, Refusal> {
        for (at, entry) in history.iter().enumerate() {
            if (at == 0) != (entry.kind == CREATED) {
                return Err("promotion-target-invalid-item-history".into());
            }
        }
        let mut now = None;
        for entry in history {
            now = Some(after(now, &entry.kind, &entry.payload)?);
        }
        let item = Self::of(now);
        // An item says what it is in its first event only, and nothing follows its last.
        if item.id().is_some_and(|written| written != id) {
            return Err("promotion-target-conflicting-item-identity".into());
        }
        let ends = [
            "catalog.catalog-item.archived",
            "catalog.catalog-item.retired",
            "catalog.catalog-item.draft-removed",
        ];
        let before_last = history.split_last().map_or(&[][..], |(_, before)| before);
        if before_last
            .iter()
            .any(|entry| ends.contains(&entry.kind.as_str()))
        {
            return Err("promotion-target-conflicting-item-terminal".into());
        }
        Ok(item)
    }

    /// `history.reduce(evolveCatalogItem)`
    pub fn read(history: &[Entry]) -> Result<Self, Refusal> {
        let mut now = None;
        for entry in history {
            now = Some(after(now, &entry.kind, &entry.payload)?);
        }
        Ok(Self::of(now))
    }

    fn of(now: Option<Record>) -> Self {
        let told = json!(now);
        Self { now, told }
    }

    pub fn id(&self) -> Option<&str> {
        text(&self.told, "id")
    }

    pub fn status(&self) -> Option<&str> {
        text(&self.told, "status")
    }

    /// Whether it is one an operator still works on.
    pub fn is_open(&self) -> bool {
        matches!(self.status(), Some("draft" | "active"))
    }

    pub fn blueprint(&self) -> Option<&str> {
        text(&self.told, "blueprintId")
    }

    pub fn language(&self) -> Option<&str> {
        text(&self.told, "languageCode")
    }

    /// The value of a field, if it has one.
    pub fn field(&self, id: &str) -> Option<&Value> {
        let mut held = list(&self.told, "fieldValues").iter();
        held.find(|held| held["fieldId"] == id)?.get("value")
    }

    /// What other systems call it and its products.
    pub fn keys(&self) -> impl Iterator<Item = Key> + '_ {
        let of = |member, key: fn(Pair) -> Key| {
            let pairs = list(&self.told, member).iter().filter_map(Pair::of);
            pairs.map(key)
        };
        of("externalCatalogItemReferences", Key::Item)
            .chain(of("externalProductReferences", Key::Product))
    }

    /// `decideCatalogItem` of a command as a plan keeps it.
    pub fn decide(&self, command: &Value) -> Result<Option<Written>, Refusal> {
        let written = decide(self.now.as_ref(), command);
        let written = written.map_err(|Refused(words)| Refusal::plain(words))?;
        Ok(written.map(|(kind, payload)| Written::new(kind, payload)))
    }

    /// `RecordCatalogItemDisplayIdentity`: what readers are shown it as from now on.
    pub fn shown(&self, identity: &Identity, at: &str) -> Written {
        let trimmed = |text: &str| Some(js::trim(text).to_owned()).filter(|text| !text.is_empty());
        let (key, kind, target) = match &identity.template {
            Some((key, kind, target)) => (trimmed(key), trimmed(kind), target.as_deref()),
            None => (None, None, None),
        };
        let payload = json!({
            "catalogItemId": self.id(),
            "languageCode": identity.language,
            "title": js::trim(&identity.title),
            "subtitle": identity.subtitle,
            "displayTemplateKey": key,
            "displayTemplateTargetKind": kind,
            "displayTemplateTargetId": target.and_then(trimmed),
            "displayIdentityHash": identity.hash,
            "resolverVersion": RESOLVER_VERSION,
            "resolvedAt": at,
            "resolutionStatus": identity.status,
            "missingTokens": identity.missing,
        });
        Written::new(DISPLAY_RESOLVED, payload)
    }

    /// What each of these commands writes when they follow one another.
    pub fn decide_all(&self, commands: &[Value]) -> Result<Vec<Option<Written>>, Refusal> {
        let mut item = self.clone();
        commands.iter().map(|command| item.take(command)).collect()
    }

    /// What this command writes, which the item then holds.
    pub fn take(&mut self, command: &Value) -> Result<Option<Written>, Refusal> {
        let written = self.decide(command)?;
        if let Some(written) = &written {
            self.follow(written)?;
        }
        Ok(written)
    }

    /// The item once this is written.
    pub fn follow(&mut self, Written { kind, payload, .. }: &Written) -> Result<(), Refusal> {
        *self = Self::of(Some(after(self.now.take(), kind, payload)?));
        Ok(())
    }
}

fn after(now: Option<Record>, kind: &str, payload: &Value) -> Result<Record, Refusal> {
    let unread = || Refusal::from("promotion-target-invalid-item-history");
    Record::after(now, kind, payload).ok_or_else(unread)
}

fn decide(now: Option<&Record>, command: &Value) -> Result<Option<Event>, Refused> {
    let unread = || Refused("The command of a plan cannot be read.".into());
    let said = |member| {
        let said = text(command, member).map(str::to_owned);
        said.ok_or_else(unread)
    };
    let texts = |member| -> Option<Vec<String>> {
        let texts = command.get(member)?.as_array()?.iter();
        texts.map(|text| Some(text.as_str()?.to_owned())).collect()
    };
    let external = || -> Result<External, Refused> {
        Ok(External {
            provider_key: said("providerKey")?,
            external_key: said("externalKey")?,
        })
    };
    match text(command, "type").unwrap_or_default() {
        "CreateCatalogItem" => Command::Create(said("itemId")?, About::sent(command)?),
        "ReviseCatalogItemMetadata" => Command::Revise(About::sent(command)?),
        "AssignBlueprintToCatalogItem" => Command::AssignBlueprint(said("blueprintId")?),
        "SetCatalogItemFieldValue" => {
            let value = command.get("value").ok_or_else(unread)?;
            Command::SetField(said("fieldId")?, value.clone())
        }
        "SetCatalogItemTags" => Command::SetTags(texts("tags").ok_or_else(unread)?),
        "SetCatalogItemImageUrls" => Command::SetImages(texts("imageUrls").ok_or_else(unread)?),
        "SetCatalogItemImageFallback" => Command::SetFallback(Fallback::sent(command)?),
        "LinkExternalCatalogItemReference" => Command::LinkItem(external()?),
        "UnlinkExternalCatalogItemReference" => Command::Unlink(external()?, Target::Item),
        "UnlinkExternalProductReference" => Command::Unlink(external()?, Target::Product),
        "LinkExternalProductReference" => {
            let options = list(command, "selectedOptions").iter().map(|option| {
                Some(Selected {
                    dimension_id: text(option, "dimensionId")?.to_owned(),
                    option_id: text(option, "optionId")?.to_owned(),
                })
            });
            let options: Option<Vec<Selected>> = options.collect();
            Command::LinkProduct(external()?, options.ok_or_else(unread)?)
        }
        "AssignCatalogItemToCategory" => {
            let told = json!(modifiable(now)?);
            let category = said("categoryId").unwrap_or_default();
            must(
                !js::trim(&category).is_empty(),
                "categoryId must be a category id.",
            )?;
            must(
                !list(&told, "categoryIds").contains(&json!(category)),
                "Item already belongs to that category.",
            )?;
            return Ok(Some((CATEGORY_ASSIGNED, json!({ "categoryId": category }))));
        }
        "SetCatalogItemProductAssetSets" => {
            modifiable(now)?;
            let sets = command
                .get("productAssetSets")
                .filter(|sets| sets.is_array());
            let sets = sets.ok_or_else(unread)?;
            return Ok(Some((ASSETS_SET, json!({ "productAssetSets": sets }))));
        }
        _ => return Err(unread()),
    }
    .decide(now)
}

/// `assertCatalogItemCanBeModified` of an item that was created.
fn modifiable(now: Option<&Record>) -> Result<&Record, Refused> {
    let now = now.ok_or_else(|| Refused("Catalog item must be created first.".into()))?;
    let told = json!(now);
    let is = |status: &str| told["status"] == status;
    must(!is("archived"), "Archived items cannot be modified.")?;
    must(!is("removed"), "Removed draft items cannot be modified.")?;
    Ok(now)
}

fn must(holds: bool, told: &str) -> Result<(), Refused> {
    holds.then_some(()).ok_or_else(|| Refused(told.into()))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn entries(written: Vec<Option<Written>>) -> Vec<Entry> {
        let written = written.into_iter().flatten();
        written.map(Written::stored).collect()
    }

    /// The commands of a plan that makes an item.
    pub fn commands(id: &str) -> Vec<Value> {
        let en = |text: &str| json!({ "defaultLocale": "en", "values": { "en": text } });
        vec![
            json!({
                "type": "CreateCatalogItem", "itemId": id, "languageCode": "EN",
                "title": en("Card"), "subtitle": en("Set #1"), "description": en(""),
            }),
            json!({ "type": "AssignBlueprintToCatalogItem", "blueprintId": "bpr_1" }),
            json!({ "type": "SetCatalogItemFieldValue", "fieldId": "fld_1", "value": "Rare" }),
            json!({ "type": "AssignCatalogItemToCategory", "categoryId": "ctg_1" }),
            json!({ "type": "SetCatalogItemImageUrls", "imageUrls": ["https://a.example/a"] }),
            json!({ "type": "SetCatalogItemProductAssetSets", "productAssetSets": [{ "a": 1 }] }),
            json!({
                "type": "LinkExternalCatalogItemReference",
                "providerKey": "P", "externalKey": " Card-1 ",
            }),
            json!({
                "type": "LinkExternalProductReference", "providerKey": "p", "externalKey": "sku",
                "selectedOptions": [{ "dimensionId": "dim_1", "optionId": "chc_1" }],
            }),
            json!({
                "type": "SetCatalogItemImageFallback",
                "imageFallback": { "url": "u", "alt": "a", "usage": "permanent", "variants": {} },
            }),
        ]
    }

    #[test]
    fn a_plan_is_followed_one_command_after_the_other() {
        let all = commands("cat_1");
        let written = Item::default().decide_all(&all).unwrap();
        assert!(written.iter().all(Option::is_some));
        let history = entries(written);
        let item = Item::target("cat_1", &history).unwrap();
        assert_eq!((item.id(), item.status()), (Some("cat_1"), Some("draft")));
        assert_eq!(item.language(), Some("en"));
        assert_eq!(item.field("fld_1"), Some(&json!("Rare")));
        assert_eq!(item.told["categoryIds"], json!(["ctg_1"]));
        let pair = |external: &str| Pair {
            provider: "p".into(),
            external: external.into(),
        };
        let keys: Vec<Key> = item.keys().collect();
        assert_eq!(keys, [Key::Item(pair("card-1")), Key::Product(pair("sku"))]);
        // A reference it has already is not written again.
        assert_eq!(item.decide(&all[6]).unwrap(), None);
        assert_eq!(
            item.decide(&all[3]).unwrap_err().words,
            "Item already belongs to that category."
        );
        assert_eq!(
            Item::default().decide(&all[3]).unwrap_err().words,
            "Catalog item must be created first."
        );
    }

    #[test]
    fn a_target_begins_with_its_creation_and_ends_with_its_end() {
        let history = entries(Item::default().decide_all(&commands("cat_1")).unwrap());
        let refused = |id, history: &[Entry]| Item::target(id, history).unwrap_err().words;
        assert_eq!(Item::target("cat_1", &[]).unwrap().id(), None);
        assert_eq!(
            refused("cat_2", &history),
            "promotion-target-conflicting-item-identity"
        );
        assert_eq!(
            refused("cat_1", &history[1..]),
            "promotion-target-invalid-item-history"
        );
        let mut ended = history.clone();
        ended.push(Entry {
            kind: "catalog.catalog-item.draft-removed".into(),
            payload: json!({}),
            by: None,
            at: None,
        });
        let removed = Item::target("cat_1", &ended).unwrap();
        assert!(!removed.is_open());
        assert_eq!(
            removed.decide(&commands("cat_1")[5]).unwrap_err().words,
            "Removed draft items cannot be modified."
        );
        ended.push(history[1].clone());
        assert_eq!(
            refused("cat_1", &ended),
            "promotion-target-conflicting-item-terminal"
        );
    }
}
