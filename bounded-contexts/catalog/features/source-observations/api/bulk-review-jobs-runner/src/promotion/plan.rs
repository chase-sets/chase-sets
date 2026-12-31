//! What a promotion does to its Item: the commands, and the hash that names them.
//! `catalog-merge-candidate-promotion-planner.ts` and `promotion-display-identity.ts`.
use super::{
    Refusal, alike,
    item::Item,
    keys, list,
    profile::small,
    snapshot::{self, fact_of, object, told},
    text,
};
use chase_sets_catalog_admin_item_runner::{
    history::{Blueprint, FieldValue, Item as Named},
    identity::{Identity, RESOLVER_VERSION},
};
use chase_sets_catalog_api::decisions::{Refused, locale};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashSet;

/// `CatalogMergeCandidatePromotionMode`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Create,
    Refresh,
    /// Adds references and pictures to an Item, and leaves what it says alone.
    Link,
}

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Refresh => "refresh",
            Self::Link => "link-existing",
        }
    }

    fn intent(self) -> &'static str {
        match self {
            Self::Create => "create-catalog-item",
            Self::Refresh => "update-catalog-item",
            Self::Link => "link-existing-catalog-item",
        }
    }
}

/// What a plan is made of. Its approver's choices are one plain value each: `snapshot::chosen`.
#[derive(Debug, Clone, Copy)]
pub struct Wanted<'a> {
    pub candidate: &'a str,
    /// Without the references that another card has too.
    pub snapshot: &'a Value,
    pub item: &'a str,
    pub mode: Mode,
    /// `CatalogMergeCandidatePromotionCatalogMapping`, as the plan keeps it.
    pub catalog: &'a Value,
    pub assets: Option<&'a Value>,
    pub choices: &'a [Value],
}

/// A plan but for what the Item will be called.
#[derive(Debug, Clone, PartialEq)]
pub struct Draft {
    candidate: String,
    item: String,
    mode: Mode,
    language: String,
    blueprint_key: Option<String>,
    pub commands: Vec<Value>,
    changes: Value,
    change: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Planned {
    pub commands: Vec<Value>,
    pub fingerprint: String,
}

impl Wanted<'_> {
    /// `constructCatalogMergeCandidatePromotionCommands`
    pub fn draft(&self) -> Result<Draft, Refusal> {
        let mut snapshot = snapshot::resolved(self.snapshot, self.choices);
        snapshot["promotionIntent"] = self.mode.intent().into();
        let snapshot = &snapshot;
        let fields = list(self.catalog, "fields").iter();
        let fields: Vec<&Value> = fields
            .filter(|field| !self.keeps(field, snapshot))
            .collect();
        let title = {
            let name = trimmed(&snapshot["proposedCatalogItemFacts"], "name");
            name.or_else(|| text(&snapshot["identity"], "scopeRecordId"))
        };
        let title = title.unwrap_or_default();
        self.check(snapshot, &fields, title)?;

        let changes: Vec<Value> = fields
            .iter()
            .filter_map(|field| self.change(snapshot, field))
            .collect();
        let language = text(&snapshot["identity"], "languageCode").unwrap_or_default();
        let commands = self.commands(snapshot, title, language, &changes);
        let changes = Value::from(changes);
        let change = self.promotable(snapshot, &fields, &changes);
        Ok(Draft {
            candidate: self.candidate.into(),
            item: self.item.into(),
            mode: self.mode,
            language: language.into(),
            blueprint_key: text(self.catalog, "blueprintKey").map(str::to_owned),
            commands,
            changes,
            change,
        })
    }

    /// `keepsExistingReference`: the approver chose the record the Item names already.
    fn keeps(&self, field: &Value, snapshot: &Value) -> bool {
        if field["valueKind"] != "reference-record" || self.mode == Mode::Create {
            return false;
        }
        let path = &field["fieldPath"];
        let null = &Value::Null;
        let mut conflicts = list(snapshot, "conflicts").iter();
        conflicts.any(|conflict| {
            conflict["fieldPath"] == *path
                && self.choices.iter().any(|choice| {
                    let chosen = choice.get("chosenValue").unwrap_or(null);
                    let existing = conflict.get("existingValue").unwrap_or(null);
                    let is_existing = match existing.as_array() {
                        Some(existing) => existing.iter().any(|one| alike(chosen, one)),
                        None => alike(chosen, existing),
                    };
                    choice["conflictCode"] == conflict["code"]
                        && choice["fieldPath"] == *path
                        && is_existing
                        && !alike(chosen, conflict.get("proposedValue").unwrap_or(null))
                })
        })
    }

    /// `candidatePromotionDiagnostics`, but for what an application never asks for: it
    /// plans approved candidates only, each with its Item and with the record its Set field names.
    fn check(&self, snapshot: &Value, fields: &[&Value], title: &str) -> Result<(), Refusal> {
        let mut told_of: Vec<(&str, String)> = Vec::new();
        for conflict in list(snapshot, "conflicts") {
            if conflict["severity"] == "blocking" && !self.is_settled(conflict, fields) {
                let words = text(conflict, "message").unwrap_or_default();
                told_of.push(("candidate-has-blocking-conflicts", words.into()));
            }
        }
        if title.is_empty() {
            let words = "Catalog Merge Candidate promotion requires a proposed name or printed product name.";
            told_of.push(("missing-title", words.into()));
        }
        let key = |of: &Value| {
            let said = |member| small(text(of, member).unwrap_or_default());
            format!("{}:{}", said("providerKey"), said("externalKey"))
        };
        let of_items = list(snapshot, "proposedExternalCatalogItemReferences");
        let of_products = list(snapshot, "proposedExternalProductReferences");
        for (references, code, level) in [
            (
                of_items,
                "duplicate-external-catalog-item-reference",
                "Catalog Item",
            ),
            (
                of_products,
                "duplicate-external-product-reference",
                "Product",
            ),
        ] {
            for key in twice(references.iter().map(key)) {
                let words =
                    format!("External {level} Reference '{key}' is proposed more than once.");
                told_of.push((code, words));
            }
        }
        let item_keys: HashSet<String> = of_items.iter().map(key).collect();
        for of in of_products {
            let said = |member| text(of, member).unwrap_or_default();
            let named = format!("{}:{}", said("providerKey"), said("externalKey"));
            if item_keys.contains(&key(of)) {
                let words = format!(
                    "External reference '{named}' cannot be both an External Catalog Item Reference and an External Product Reference."
                );
                told_of.push(("conflicting-external-reference-level", words));
            }
            let options = list(of, "selectedOptions");
            if options.is_empty() {
                let words = format!(
                    "External Product Reference '{named}' requires selected Options so it resolves a Product."
                );
                told_of.push(("external-product-reference-missing-selected-options", words));
            }
            let dimensions = options.iter().filter_map(|of| trimmed(of, "dimensionId"));
            let dimensions: Vec<&str> = dimensions.collect();
            if dimensions.iter().collect::<HashSet<_>>().len() != dimensions.len() {
                let words = format!(
                    "External Product Reference '{named}' has more than one selected Option for the same Dimension."
                );
                told_of.push(("external-product-reference-duplicate-dimension", words));
            }
        }
        let facts = snapshot["proposedCatalogItemFacts"].as_object();
        for field in fields {
            let Some(name) = text(field, "factKey") else {
                continue;
            };
            let is_told = facts.is_some_and(|facts| told(facts, name).is_some());
            if field["required"] == true && !is_told {
                let words =
                    format!("Catalog Merge Candidate promotion requires proposed fact '{name}'.");
                told_of.push(("missing-field-value", words));
            }
        }
        let Some((code, _)) = told_of.first() else {
            return Ok(());
        };
        let words: Vec<&str> = told_of.iter().map(|(_, words)| &words[..]).collect();
        Err(Refusal::blocked(code, &words.join(" ")))
    }

    /// Whether the approver chose what becomes of a conflict that otherwise stops the plan.
    fn is_settled(&self, conflict: &Value, fields: &[&Value]) -> bool {
        let Some(path) = text(conflict, "fieldPath").filter(|path| fact_of(path).is_some()) else {
            return false;
        };
        let field = fields.iter().find(|field| field["fieldPath"] == path);
        let is_record = field.is_some_and(|field| field["valueKind"] == "reference-record");
        let of = |of: &Value, member| of.get(member).cloned().unwrap_or_default();
        self.choices.iter().any(|choice| {
            choice["conflictCode"] == conflict["code"]
                && choice["fieldPath"] == path
                && (!is_record || alike(&of(choice, "chosenValue"), &of(conflict, "proposedValue")))
        })
    }

    /// `fieldChangesForCandidate`. A choice of nothing writes nothing over what was there.
    fn change(&self, snapshot: &Value, field: &Value) -> Option<Value> {
        let path = &field["fieldPath"];
        let value = value_of(snapshot, field);
        let mut choices = self.choices.iter();
        let is_cleared = value.is_none()
            && choices
                .any(|of| of["fieldPath"] == *path && of.get("chosenValue") == Some(&Value::Null));
        let value = value.or(is_cleared.then_some(Value::Null))?;
        Some(json!({
            "fieldPath": path,
            "fieldId": field["fieldId"],
            "value": value,
            "provenance": provenance(snapshot, path),
        }))
    }

    /// `catalogItemCommandsForCandidatePromotion`
    fn commands(
        &self,
        snapshot: &Value,
        title: &str,
        language: &str,
        changes: &[Value],
    ) -> Vec<Value> {
        let subtitle = subtitle(snapshot);
        let mut commands = Vec::new();
        let texts = |head: Value| {
            let mut command = head;
            command["languageCode"] = language.into();
            command["title"] = localized(title);
            command["subtitle"] = localized(&subtitle);
            command["description"] = localized("");
            command
        };
        match self.mode {
            Mode::Create => {
                let head = json!({ "type": "CreateCatalogItem", "itemId": self.item });
                commands.push(texts(head));
                commands.push(json!({
                    "type": "AssignBlueprintToCatalogItem",
                    "blueprintId": self.catalog["blueprintId"],
                }));
            }
            Mode::Refresh => commands.push(texts(json!({ "type": "ReviseCatalogItemMetadata" }))),
            Mode::Link => {}
        }
        if self.mode != Mode::Link {
            commands.extend(changes.iter().map(|change| {
                json!({
                    "type": "SetCatalogItemFieldValue",
                    "fieldId": change["fieldId"],
                    "value": change["value"],
                })
            }));
        }
        if self.mode == Mode::Create {
            commands.push(json!({
                "type": "AssignCatalogItemToCategory",
                "categoryId": self.catalog["categoryId"],
            }));
        }
        let assets = |member: &str| self.assets.and_then(|assets| assets.get(member));
        if let Some(urls) = assets("imageUrls") {
            commands.push(json!({ "type": "SetCatalogItemImageUrls", "imageUrls": urls }));
        }
        if let Some(sets) = assets("productAssetSets") {
            commands.push(json!({
                "type": "SetCatalogItemProductAssetSets", "productAssetSets": sets,
            }));
        }
        for of in list(snapshot, "proposedExternalCatalogItemReferences") {
            commands.push(object([
                ("type", Some("LinkExternalCatalogItemReference".into())),
                ("providerKey", of.get("providerKey").cloned()),
                ("externalKey", of.get("externalKey").cloned()),
            ]));
        }
        for of in list(snapshot, "proposedExternalProductReferences") {
            commands.push(object([
                ("type", Some("LinkExternalProductReference".into())),
                ("providerKey", of.get("providerKey").cloned()),
                ("externalKey", of.get("externalKey").cloned()),
                ("selectedOptions", of.get("selectedOptions").cloned()),
            ]));
        }
        commands
    }

    /// `PromotableCatalogItemProductChange`
    fn promotable(&self, snapshot: &Value, fields: &[&Value], changes: &Value) -> Value {
        let of = |member| snapshot.get(member).cloned();
        let links = fields.iter().filter_map(|field| {
            let record = text(field, "referenceRecordId").filter(|id| !id.is_empty())?;
            Some(json!({
                "fieldPath": field["fieldPath"],
                "fieldId": field["fieldId"],
                "referenceRecordId": record,
                "provenance": provenance(snapshot, &field["fieldPath"]),
            }))
        });
        let matched = list(&snapshot["matches"], "productIds");
        let products = list(snapshot, "proposedExternalProductReferences").iter();
        let products = products.map(|of| {
            object([
                ("providerKey", of.get("providerKey").cloned()),
                ("externalKey", of.get("externalKey").cloned()),
                ("selectedOptions", of.get("selectedOptions").cloned()),
                ("matchedProductIds", Some(matched.into())),
                ("reviewEvidence", of.get("reviewEvidence").cloned()),
            ])
        });
        let assets = self.assets.map(|assets| {
            object([
                ("imageUrls", assets.get("imageUrls").cloned()),
                ("productAssetSets", assets.get("productAssetSets").cloned()),
            ])
        });
        object([
            ("changeKind", of("promotionIntent")),
            ("approvalStatus", Some("promoted".into())),
            ("candidateId", Some(self.candidate.into())),
            ("catalogItemId", Some(self.item.into())),
            ("catalogItemFacts", of("proposedCatalogItemFacts")),
            ("fieldChanges", Some(changes.clone())),
            ("referenceRecordLinks", Some(links.collect())),
            ("productMappings", Some(products.collect())),
            (
                "externalCatalogItemReferences",
                of("proposedExternalCatalogItemReferences"),
            ),
            (
                "externalProductReferences",
                of("proposedExternalProductReferences"),
            ),
            (
                "sourceProvenance",
                Some(object([
                    ("identityFingerprint", of("identityFingerprint")),
                    ("syncRunIds", of("syncRunIds")),
                    ("membership", of("membership")),
                    ("fieldProvenance", of("fieldProvenance")),
                    ("warnings", of("warnings")),
                    ("conflicts", of("conflicts")),
                    ("resolvedConflicts", Some(self.choices.into())),
                ])),
            ),
            ("assetPlan", Some(assets.unwrap_or_default())),
        ])
    }
}

impl Draft {
    /// What its Item will be called by.
    pub fn named(&self, current: &Item) -> Result<Named, Refusal> {
        named(self.mode, &self.item, &self.commands, current)
    }

    /// The plan, once it is known what its Item will be called. None is made for an Item whose
    /// name would lack something.
    pub fn planned(mut self, current: &Item, identity: &Identity) -> Result<Planned, Refusal> {
        let template = identity.template.as_ref().map(|(key, ..)| key.as_str());
        if identity.status != "resolved" {
            return Err(unresolved(identity, template));
        }
        let has_back = self.mode != Mode::Create && !current.told["imageFallback"].is_null();
        let key = self.blueprint_key.as_deref().filter(|_| !has_back);
        if self.mode != Mode::Link {
            self.commands
                .extend(key.and_then(|key| card_back(key, &self.language)));
        }
        let written = js::stringify(&json!({
            "candidateId": self.candidate,
            "mode": self.mode.name(),
            "catalogItemId": self.item,
            "commands": self.commands,
            "fieldChanges": self.changes,
            "promotableChange": self.change,
            "displayIdentity": {
                "hash": identity.hash,
                "resolverVersion": RESOLVER_VERSION,
                "resolutionStatus": identity.status,
                "missingTokens": identity.missing,
                "templateKey": template,
            },
            "promoteAsDraft": false,
        }));
        Ok(Planned {
            commands: self.commands,
            fingerprint: format!("sha256:{}", keys::sha256(&written)),
        })
    }
}

/// `composeProposedDisplayIdentityItem`: the Item once all of this is done to it.
pub fn named(mode: Mode, item: &str, commands: &[Value], current: &Item) -> Result<Named, Refusal> {
    let named = match mode {
        Mode::Create => unnamed(item),
        _ => now(current)?,
    };
    match mode {
        Mode::Link => Ok(named),
        _ => after(named, commands),
    }
}

/// The same of an Item as it is called now.
pub fn after(mut named: Named, commands: &[Value]) -> Result<Named, Refusal> {
    for command in commands {
        let said = |member| text(command, member).unwrap_or_default().to_owned();
        match text(command, "type").unwrap_or_default() {
            "CreateCatalogItem" | "ReviseCatalogItemMetadata" => {
                let language = locale(&said("languageCode"));
                let language = language.map_err(|Refused(words)| Refusal::plain(words))?;
                named.language = Some(language);
                named.title = spoken(&command["title"], "en");
                let subtitle = command.get("subtitle").filter(|given| !given.is_null());
                named.subtitle = subtitle.map(|subtitle| spoken(subtitle, "en"));
            }
            "AssignBlueprintToCatalogItem" => {
                named.blueprint = Blueprint::Id(said("blueprintId"));
            }
            "SetCatalogItemFieldValue" => {
                let field = said("fieldId");
                named.fields.retain(|held| held.field != field);
                let value = command.get("value").cloned();
                named.fields.push(FieldValue { field, value });
            }
            "AssignCatalogItemToCategory" => {
                let category = said("categoryId");
                if !named.categories.contains(&category) {
                    named.categories.push(category);
                }
            }
            _ => {}
        }
    }
    Ok(named)
}

/// `displayIdentityUnresolvableDiagnostic`, with what a job may say of it.
fn unresolved(identity: &Identity, template: Option<&str>) -> Refusal {
    let (reason, words) = lacks(identity);
    Refusal {
        identity: Some(Box::new(json!({
            "missingTokens": identity.missing,
            "templateKey": template,
            "templateReason": reason,
        }))),
        ..Refusal::blocked("display-identity-unresolvable", words)
    }
}

/// Why a name is not whole, and how that is said.
pub fn lacks(identity: &Identity) -> (&'static str, &'static str) {
    if identity.template.is_some() {
        (
            "unresolved-title-tokens",
            "Matched template has unresolved title tokens.",
        )
    } else if identity.missing.iter().any(|token| token == "template") {
        (
            "no-targeted-template",
            "No display template targets this item.",
        )
    } else {
        (
            "missing-required-fields",
            "Targeted template is missing required fields.",
        )
    }
}

/// `promotionImageFallbackCommand`
pub fn card_back(blueprint: &str, language: &str) -> Option<Value> {
    let (file, of) = match blueprint {
        "pokemon-card-single" | "pokemon-sealed-product" if language == "ja" => {
            ("pokemon-card-back.png", "Pokemon TCG Japanese")
        }
        "pokemon-card-single" | "pokemon-sealed-product" => ("pokemon_tcg_back.png", "Pokemon TCG"),
        "magic-card-print" | "magic-sealed-product" => {
            ("magic-card-back.svg", "Magic: The Gathering")
        }
        "yugioh-card-print" | "yugioh-sealed-product" => ("yugioh-card-back.svg", "Yu-Gi-Oh!"),
        "one-piece-card-print" | "one-piece-sealed-product" => {
            ("one-piece-card-back.png", "One Piece Card Game")
        }
        "lorcana-card-print" | "lorcana-sealed-product" => {
            ("lorcana-card-back.png", "Disney Lorcana")
        }
        _ => return None,
    };
    let is_sealed = blueprint.ends_with("-sealed-product");
    Some(json!({
        "type": "SetCatalogItemImageFallback",
        "imageFallback": {
            "url": format!("/fake-cdn/assets/{file}"),
            "alt": format!("{of} card back"),
            "usage": if is_sealed { "loading-only" } else { "permanent" },
            "variants": {},
        },
    }))
}

pub fn unnamed(id: &str) -> Named {
    Named {
        id: id.to_owned(),
        language: Some("en".into()),
        title: String::new(),
        subtitle: None,
        blueprint: Blueprint::Null,
        status: String::new(),
        fields: Vec::new(),
        categories: Vec::new(),
        // Nothing below is part of a display identity.
        title_i18n: Value::Null,
        subtitle_i18n: Value::Null,
        description_i18n: Value::Null,
        description: String::new(),
        tags: Value::Null,
        image_urls: Value::Null,
        product_asset_sets: Value::Null,
        image_fallback: Value::Null,
        updated_at: String::new(),
        version: 0,
    }
}

/// `promotionCurrentItem`
fn now(item: &Item) -> Result<Named, Refusal> {
    let words = "Catalog Merge Candidate promotion requires the matched Catalog Item to exist.";
    let id = item.id();
    let id = id.ok_or_else(|| Refusal::blocked("missing-catalog-item-target", words))?;
    let told = &item.told;
    let language = locale(item.language().unwrap_or("en"));
    let language = language.map_err(|Refused(words)| Refusal::plain(words))?;
    let fields = list(told, "fieldValues").iter().filter_map(|held| {
        Some(FieldValue {
            field: text(held, "fieldId")?.to_owned(),
            value: held.get("value").cloned(),
        })
    });
    let categories = list(told, "categoryIds").iter();
    let categories = categories.filter_map(|id| Some(id.as_str()?.to_owned()));
    let subtitle = told.get("subtitle").filter(|subtitle| !subtitle.is_null());
    Ok(Named {
        title: spoken(&told["title"], &language),
        subtitle: subtitle.map(|subtitle| spoken(subtitle, &language)),
        language: Some(language),
        blueprint: item
            .blueprint()
            .map_or(Blueprint::Null, |id| Blueprint::Id(id.to_owned())),
        fields: fields.collect(),
        categories: categories.collect(),
        ..unnamed(id)
    })
}

/// `resolveLocalizedTextMap`
fn spoken(map: &Value, language: &str) -> String {
    let values = &map["values"];
    let other = text(map, "defaultLocale").unwrap_or("en");
    let mut said = [language, other, "en"].into_iter();
    said.find_map(|language| text(values, language))
        .unwrap_or_default()
        .to_owned()
}

/// `candidateSubtitle`
fn subtitle(snapshot: &Value) -> String {
    let facts = &snapshot["proposedCatalogItemFacts"];
    let set = trimmed(facts, "setName").or_else(|| trimmed(facts, "expansionName"));
    let number = trimmed(&snapshot["identity"], "collectorNumber");
    let parts: Vec<&str> = set.into_iter().chain(number).collect();
    parts.join(" #")
}

/// `fieldMappingValue`
fn value_of(snapshot: &Value, field: &Value) -> Option<Value> {
    if field["valueKind"] == "reference-record" {
        let record = text(field, "referenceRecordId").filter(|id| !id.is_empty())?;
        return Some(json!({ "referenceId": record }));
    }
    let facts = snapshot["proposedCatalogItemFacts"].as_object()?;
    let value = told(facts, text(field, "factKey")?)?;
    let is_localized = field["valueKind"] == "localized-text";
    let localized = value.as_str().filter(|_| is_localized).map(localized);
    Some(localized.unwrap_or(value))
}

fn provenance(snapshot: &Value, path: &Value) -> Value {
    let entries = list(snapshot, "fieldProvenance").iter();
    entries
        .filter(|entry| entry["fieldPath"] == *path)
        .cloned()
        .collect()
}

pub fn localized(text: &str) -> Value {
    json!({ "defaultLocale": "en", "values": { "en": text } })
}

fn trimmed<'a>(of: &'a Value, member: &str) -> Option<&'a str> {
    super::author::filled(text(of, member)?)
}

/// `duplicateKeys`
fn twice(keys: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let again: HashSet<String> = keys.filter(|key| !seen.insert(key.clone())).collect();
    let mut again: Vec<String> = again.into_iter().collect();
    js::sort(&mut again);
    again
}

#[cfg(test)]
mod tests;
