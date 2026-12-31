//! What the promotion of one observation by itself does to its Item: the commands, the contents
//! it lists, and the hash that names them. `provider-promotion-command-planner.ts`.
use super::{
    Refusal,
    item::Item,
    keys, list,
    mapping::{Mapping, reference_field},
    pictures::{is_known, shown},
    plan::{self, Mode, card_back, localized},
    profile::{Version, small},
    text,
};
use chase_sets_catalog_admin_item_runner::{
    history::Item as Named,
    identity::{Identity, RESOLVER_VERSION},
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

/// The records that become an Item when they are promoted by themselves:
/// `requireCatalogItemPromotionObservation`. A Yu-Gi-Oh! card becomes one by its candidate only.
pub fn is_item(kind: &str) -> bool {
    reference_field(kind).is_some() && kind != "yugioh-card-print"
}

/// The records that become a set: `is...SetReferenceSourceObservationNormalized`.
pub fn is_set(kind: &str) -> bool {
    [
        "magic-set-reference",
        "lorcana-set-reference",
        "one-piece-set-reference",
        "yugioh-set-reference",
    ]
    .contains(&kind)
}

/// What a plan says of the picture of its Item: `productAssetSet` and `picturePlan`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Picture<'a> {
    Stored(&'a Value),
    /// There is none. The Item shows what its provider named, if that is the provider's own.
    Named,
    /// The Item's own is left as it is.
    Kept,
    /// The same as `Named`, whoever keeps it. Only for a plan of an earlier release, whose Item
    /// shows all of these already.
    Unchecked,
}

/// `CatalogProviderPromotionPlanInput`
#[derive(Debug, Clone, Copy)]
pub struct Wanted<'a> {
    pub version: &'a Version,
    /// Who sent the record, and what they call it.
    pub provider: &'a str,
    pub external: &'a str,
    pub mode: Mode,
    pub item: &'a str,
    pub facts: &'a Value,
    pub mapping: &'a Mapping,
    /// The set or expansion it belongs to.
    pub reference: &'a str,
    pub picture: Picture<'a>,
}

/// A plan but for what the Item will be called.
#[derive(Debug, Clone, PartialEq)]
pub struct Draft {
    item: String,
    mode: Mode,
    blueprint_key: Option<String>,
    language: String,
    commands: Vec<Value>,
    /// What the hash is of besides the commands.
    told: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Planned {
    pub commands: Vec<Value>,
    pub fingerprint: String,
    told: Value,
}

/// What a record, its profile or its mapping lacks for a plan:
/// `CatalogProviderPromotionCommandPlanDiagnostic`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lack {
    pub code: &'static str,
    pub path: String,
    pub words: String,
}

/// Where the value of a field comes from.
#[derive(Clone, Copy)]
enum Of {
    /// The record always says it.
    Member(&'static str),
    /// Written only when the record says it.
    Said(&'static str),
    Name,
    Reference,
}

/// What a kind has to say, and in what order: `promotionDiagnostics`.
enum Must {
    Text(&'static str),
    Number(&'static str),
    Field(&'static str),
}

impl Wanted<'_> {
    fn kind(&self) -> &str {
        text(self.facts, "kind").unwrap_or_default()
    }

    /// `constructCatalogProviderPromotionCommands`
    pub fn draft(&self) -> Result<Draft, Refusal> {
        self.check()?;
        let language = text(self.facts, "languageCode").unwrap_or_default();
        let contents = contents(self.facts).map(|lines| {
            let lines: Vec<Value> = lines.iter().map(line).collect();
            json!({
                "planKind": "product-contents-promotion",
                "review": { "lineCount": lines.len() },
                "replacement": { "containerCatalogItemId": self.item, "lines": lines },
            })
        });
        Ok(Draft {
            item: self.item.into(),
            mode: self.mode,
            blueprint_key: self.mapping.blueprint_key.as_str().map(str::to_owned),
            language: language.into(),
            commands: self.commands(language)?,
            told: json!({
                "providerKey": self.provider,
                "profileKey": self.version.key,
                "profileVersion": self.version.version,
                "mappingKind": self.version.kind(),
                "mode": self.mode.name(),
                "productContents": contents,
            }),
        })
    }

    /// That nothing is lacking.
    pub(super) fn check(&self) -> Result<(), Refusal> {
        let lacks = self.lacks();
        if lacks.is_empty() {
            return Ok(());
        }
        let words: Vec<String> = lacks.into_iter().map(|lack| lack.words).collect();
        Err(Refusal::plain(words.join(" ")))
    }

    /// `promotionDiagnostics`, but for the set or expansion: a promotion has it or does not come
    /// this far.
    pub(super) fn lacks(&self) -> Vec<Lack> {
        let mut told = Vec::new();
        let (kind, mapped) = (self.kind(), self.version.kind());
        if !self.version.makes_items() {
            let name = text(&self.version.profile, "displayName").unwrap_or_default();
            told.push(Lack {
                code: "missing-promotion-capability",
                path: "profile.capabilities".into(),
                words: format!("{name} does not declare Catalog Item promotion capability."),
            });
        }
        if mapped != kind {
            told.push(Lack {
                code: "unsupported-profile-mapping-kind",
                path: "profile.normalizedObservationMapping.kind".into(),
                words: format!("Catalog promotion planning cannot use profile kind '{mapped}' for normalized kind '{kind}'."),
            });
        }
        let (owner, needs) = needs(kind);
        for need in needs {
            let (is_there, path, wants) = match *need {
                Must::Text(name) => {
                    let path = format!("normalized.{name}");
                    let is_said = text(self.facts, name).is_some_and(|said| !blank(said));
                    let wants = format!("a non-empty normalized field at '{path}'");
                    (is_said, path, wants)
                }
                Must::Number(name) => {
                    let path = format!("normalized.{name}");
                    let is_said = self.facts.get(name).is_some_and(Value::is_number);
                    let wants = format!("a finite normalized number at '{path}'");
                    (is_said, path, wants)
                }
                Must::Field(name) => {
                    let is_mapped = text(&self.mapping.fields, name).is_some();
                    let wants = "this Catalog field mapping".to_owned();
                    (is_mapped, format!("catalog.fieldIds.{name}"), wants)
                }
            };
            if !is_there {
                told.push(Lack {
                    code: "missing-normalized-field",
                    path,
                    words: format!("{owner} promotion requires {wants}."),
                });
            }
        }
        for (at, line) in contents(self.facts).into_iter().flatten().enumerate() {
            let path = |member| format!("normalized.productContentsPromotion.lines.{at}.{member}");
            let candidates = "candidateContentTypeIds";
            told.extend(chosen(line, "contentTypeId", candidates).err().map(|many| match many {
                false => Lack {
                    code: "missing-product-contents-content-type",
                    path: path("contentTypeId"),
                    words: "Product Contents promotion requires a configured Product Content Type for each line.".into(),
                },
                true => Lack {
                    code: "ambiguous-product-contents-content-type",
                    path: path(candidates),
                    words: "Product Contents promotion found multiple possible Product Content Types; review must choose one before writing Product Contents.".into(),
                },
            }));
            let candidates = "candidateCatalogItemIds";
            told.extend(chosen(line, "containedCatalogItemId", candidates).err().map(|many| {
                let (code, words) = match many {
                    false => (
                        "missing-product-contents-target",
                        "Product Contents promotion requires one reviewed contained Catalog Item target for each line.",
                    ),
                    true => (
                        "ambiguous-product-contents-target",
                        "Product Contents promotion found multiple possible contained Catalog Item targets; review must choose one before writing Product Contents.",
                    ),
                };
                Lack { code, path: path(candidates), words: words.into() }
            }));
        }
        told
    }
    /// `commandsForNormalizedKind`
    fn commands(&self, language: &str) -> Result<Vec<Value>, Refusal> {
        let facts = self.facts;
        let is_card = self.kind() == "pokemon-card";
        let is_new = self.mode == Mode::Create;
        let note = text(facts, "imageDisclaimer").filter(|_| is_card);
        let texts = |mut command: Value| {
            command["languageCode"] = language.into();
            command["title"] = localized(text(facts, "name").unwrap_or_default());
            command["subtitle"] = localized("");
            command["description"] = localized(note.unwrap_or_default());
            command
        };
        let mut commands = Vec::new();
        if is_new {
            commands.push(texts(
                json!({ "type": "CreateCatalogItem", "itemId": self.item }),
            ));
            commands.push(json!({
                "type": "AssignBlueprintToCatalogItem", "blueprintId": self.mapping.blueprint,
            }));
        } else {
            commands.push(texts(json!({ "type": "ReviseCatalogItemMetadata" })));
        }
        commands.extend(self.fields());
        if is_new {
            commands.push(json!({
                "type": "AssignCatalogItemToCategory", "categoryId": self.mapping.category,
            }));
        }
        commands.push(json!({ "type": "SetCatalogItemTags", "tags": self.tags()? }));
        commands.extend(self.pictured(is_card && is_new));
        commands.push(json!({
            "type": "LinkExternalProductReference",
            "providerKey": self.provider,
            "externalKey": keys::link_key(language, self.external)?,
        }));
        for (provider, external, _) in once(list(facts, "externalCatalogItemReferences")) {
            commands.push(json!({
                "type": "LinkExternalCatalogItemReference",
                "providerKey": provider, "externalKey": external,
            }));
        }
        let products = match is_card {
            true => &[][..],
            false => list(facts, "externalProductReferences"),
        };
        for (provider, external, of) in once(products) {
            let mut command = json!({
                "type": "LinkExternalProductReference",
                "providerKey": provider, "externalKey": external,
            });
            if let Some(options) = of.get("selectedOptions") {
                command["selectedOptions"] = options.clone();
            }
            commands.push(command);
        }
        Ok(commands)
    }

    /// `plannedImageUrls`, and the picture itself. A new Pokémon card without one says nothing of it.
    fn pictured(&self, is_new_card: bool) -> Vec<Value> {
        let named = list(self.facts, "imageUrls").iter();
        let is_own = |url: &&Value| url.as_str().is_some_and(|url| is_known(self.provider, url));
        let kind = self.kind();
        let is_pokemon = kind.starts_with("pokemon-");
        let (urls, set) = match self.picture {
            Picture::Kept => return Vec::new(),
            Picture::Stored(set) => (json!(shown(set)), Some(set)),
            Picture::Named if is_pokemon => (named.filter(is_own).cloned().collect(), None),
            Picture::Unchecked if is_pokemon || kind.starts_with("lorcana-") => {
                (named.cloned().collect(), None)
            }
            Picture::Named | Picture::Unchecked => (json!([]), None),
        };
        let mut commands = vec![json!({ "type": "SetCatalogItemImageUrls", "imageUrls": urls })];
        if set.is_some() || !is_new_card {
            let sets: Vec<&Value> = set.into_iter().collect();
            commands.push(json!({
                "type": "SetCatalogItemProductAssetSets", "productAssetSets": sets,
            }));
        }
        commands
    }

    /// `...FieldCommands`. A record without a member it always has leaves the value out, which the
    /// Item then refuses.
    fn fields(&self) -> Vec<Value> {
        use Of::{Member, Name, Reference, Said};
        let set = reference_field(self.kind()).unwrap_or_default();
        let form = Member("sealedProductForm");
        let rows: &[(&str, Of)] = &match self.kind() {
            "pokemon-card" => vec![
                ("cardNumber", Member("cardNumber")),
                ("cardName", Name),
                (set, Reference),
                ("cardVariant", Member("cardVariantLabel")),
                ("rarity", Said("rarity")),
                ("cardIllustrator", Said("illustrator")),
            ],
            "magic-card-print" => vec![
                ("cardNumber", Member("cardNumber")),
                ("cardName", Name),
                (set, Reference),
                ("rarity", Said("rarity")),
                ("cardVariant", Said("cardVariantLabel")),
                ("cardIllustrator", Said("illustrator")),
            ],
            "one-piece-card-print" => vec![
                ("cardNumber", Member("cardNumber")),
                ("cardName", Name),
                (set, Reference),
                ("rarity", Said("rarity")),
                ("cardVariant", Said("cardType")),
                ("finish", Said("cardVariantLabel")),
            ],
            "lorcana-card-print" => vec![
                ("cardNumber", Member("cardNumber")),
                ("cardName", Name),
                (set, Reference),
                ("inkColor", Said("inkColor")),
                ("finish", Said("cardVariantLabel")),
                ("rarity", Said("rarity")),
                ("cardVariant", Said("cardType")),
            ],
            "pokemon-sealed-product" | "magic-sealed-product" => vec![
                ("cardName", Name),
                (set, Reference),
                ("packCount", Member("packCount")),
            ],
            _ => vec![("cardName", Name), (set, Reference), ("cardVariant", form)],
        };
        let mut fields: Vec<Value> = rows
            .iter()
            .filter_map(|(field, of)| {
                let id = text(&self.mapping.fields, field)?;
                let value = match *of {
                    Member(name) => self.facts.get(name).cloned(),
                    Said(name) => {
                        let said = text(self.facts, name).filter(|said| !said.is_empty())?;
                        if name == "inkColor" && blank(said) {
                            return None;
                        }
                        Some(said.into())
                    }
                    Name => Some(localized(text(self.facts, "name").unwrap_or_default())),
                    Reference => Some(json!({ "referenceId": self.reference })),
                };
                Some(field_set(id, value))
            })
            .collect();
        let year = self.facts.get("releaseYear");
        if self.kind() != "yugioh-sealed-product" && year != Some(&Value::Null) {
            let id = text(&self.mapping.fields, "releaseYear").unwrap_or_default();
            fields.push(field_set(id, year.cloned()));
        }
        fields
    }

    /// `...CatalogItemTags`
    fn tags(&self) -> Result<Vec<String>, Refusal> {
        let (facts, kind) = (self.facts, self.kind());
        let said = |member| text(facts, member).filter(|said| !said.is_empty());
        let plain = |member| match facts.get(member) {
            Some(Value::String(said)) => said.clone(),
            Some(other) => js::stringify(other),
            None => "undefined".to_owned(),
        };
        let provider = text(&self.version.profile, "providerKey").unwrap_or_default();
        let game = match kind.split_once('-') {
            Some(("one", _)) => "one-piece",
            Some((game, _)) => game,
            None => kind,
        };
        let mut tags = vec![game.to_owned(), provider.to_owned()];
        if kind == "pokemon-card" {
            let category = text(facts, "category").ok_or_else(|| {
                let words = "Cannot read properties of undefined (reading 'toLowerCase')";
                Refusal::plain(words)
            })?;
            tags.push(format!("expansion:{}", plain("expansionId")));
            tags.push(format!("category:{}", category.to_lowercase()));
            tags.push(format!("variant:{}", plain("cardVariantKey")));
            tags.extend(said("imageDisclaimer").map(|_| "image-note:variant-reference".into()));
            return Ok(tags);
        }
        let set = match game {
            "pokemon" => Some(slug(&plain("setName"))),
            "magic" => Some(plain("setCode").to_lowercase()),
            "one-piece" => said("setCode").map(str::to_lowercase),
            "lorcana" => {
                let mut names = ["setCode", "setId", "setName"].into_iter();
                let first = names.find_map(|name| text(facts, name));
                first.filter(|name| !name.is_empty()).map(slug)
            }
            _ => {
                let mut boxes = list(facts, "boxOfSetEvidence").iter();
                let boxed = boxes.find_map(|name| name.as_str().filter(|name| !blank(name)));
                boxed.map(slug)
            }
        };
        tags.extend(set.map(|set| format!("set:{set}")));
        tags.push(format!("kind:{kind}"));
        match kind {
            "magic-card-print" => {
                tags.extend(said("cardVariantKey").map(|key| format!("variant:{key}")));
            }
            "one-piece-card-print" => {
                let kind = said("cardType").map(str::to_lowercase);
                tags.extend(kind.map(|kind| format!("card-type:{kind}")));
            }
            "lorcana-card-print" => {
                tags.extend(said("cardType").map(|kind| format!("card-type:{}", slug(kind))));
                tags.extend(said("inkColor").map(|ink| format!("ink:{}", slug(ink))));
            }
            _ => tags.push(format!("form:{}", plain("sealedProductForm"))),
        }
        Ok(tags)
    }
}

impl Draft {
    /// What its Item will be called by.
    pub fn named(&self, current: &Item) -> Result<Named, Refusal> {
        plan::named(self.mode, &self.item, &self.commands, current)
    }

    /// The same for an Item as its row has it. None for one that is still to be made.
    pub fn named_over(&self, current: Option<Named>) -> Result<Named, Refusal> {
        let current = current.unwrap_or_else(|| plan::unnamed(&self.item));
        plan::after(current, &self.commands)
    }

    /// Whether the Item would be shown to buyers by this plan.
    pub fn publishes(&self) -> bool {
        let mut kinds = self.commands.iter().map(|command| &command["type"]);
        kinds.any(|kind| kind == "PublishCatalogItem")
    }

    /// The plan, once it is known what its Item will be called. An Item whose name lacks something
    /// is planned only as a draft, and only if its asker chose that.
    pub fn planned(
        &self,
        current: &Item,
        identity: &Identity,
        as_draft: bool,
    ) -> Result<Planned, Refusal> {
        let is_new = self.mode == Mode::Create;
        let is_shown = !is_new && current.status() == Some("active");
        if identity.status != "resolved" && (!as_draft || is_shown) {
            return Err(Refusal::plain(plan::lacks(identity).1));
        }
        let mut told = self.told.clone();
        told["displayIdentity"] = json!({
            "hash": identity.hash,
            "resolverVersion": RESOLVER_VERSION,
            "resolutionStatus": identity.status,
            "missingTokens": identity.missing,
            "templateKey": identity.template.as_ref().map(|(key, ..)| key),
        });
        told["promoteAsDraft"] = as_draft.into();
        let mut commands = self.commands.clone();
        if is_new || current.told["imageFallback"].is_null() {
            commands.extend(self.back());
        }
        let fingerprint = fingerprint(&commands, &told);
        Ok(Planned {
            commands,
            fingerprint,
            told,
        })
    }

    /// `promotionImageFallbackCommand` of its Item.
    pub fn back(&self) -> Option<Value> {
        card_back(self.blueprint_key.as_deref()?, &self.language)
    }
}

impl Planned {
    /// The hash of the same plan with these commands.
    pub fn with(&self, commands: &[Value]) -> String {
        fingerprint(commands, &self.told)
    }

    /// What it lists its Item to contain, if anything.
    pub fn contents(&self) -> Option<&[Value]> {
        let of = &self.told["productContents"];
        (!of.is_null()).then(|| list(&of["replacement"], "lines"))
    }
}

/// `catalogProviderPromotionPlanFingerprint`
fn fingerprint(commands: &[Value], told: &Value) -> String {
    let mut is_own = true;
    let commands: Vec<String> = commands
        .iter()
        .map(|command| {
            let unsaid = match text(command, "type") {
                Some("SetCatalogItemFieldValue") => Some("value"),
                // The first link is the observation's own, and names no options.
                Some("LinkExternalProductReference") => {
                    (!std::mem::take(&mut is_own)).then_some("selectedOptions")
                }
                _ => None,
            };
            written(command, unsaid)
        })
        .collect();
    let rest = js::identity(told);
    // Of the members it is made of, the commands come first.
    let rest = rest.strip_prefix('{').unwrap_or_default();
    keys::sha256(&format!("{{\"commands\":[{}],{rest}", commands.join(",")))
}

/// `stableStringify`, which writes a member that is there without a value too.
fn written(command: &Value, unsaid: Option<&str>) -> String {
    let members = command.as_object().into_iter().flatten();
    let mut members: BTreeMap<&str, String> = members
        .map(|(name, value)| (&name[..], js::identity(value)))
        .collect();
    if let Some(name) = unsaid {
        members
            .entry(name)
            .or_insert_with(|| "undefined".to_owned());
    }
    let members: Vec<String> = members
        .iter()
        .map(|(name, value)| format!("\"{name}\":{value}"))
        .collect();
    format!("{{{}}}", members.join(","))
}

fn field_set(id: &str, value: Option<Value>) -> Value {
    let mut command = json!({ "type": "SetCatalogItemFieldValue", "fieldId": id });
    if let Some(value) = value {
        command["value"] = value;
    }
    command
}

fn needs(kind: &str) -> (&'static str, &'static [Must]) {
    use Must::{Field, Number, Text};
    match kind {
        "pokemon-sealed-product" => (
            "Pokemon sealed product",
            &[
                Text("name"),
                Text("setName"),
                Text("sealedProductForm"),
                Number("packCount"),
                Field("packCount"),
            ],
        ),
        "magic-card-print" => (
            "Magic card print",
            &[
                Text("name"),
                Text("cardNumber"),
                Text("setCode"),
                Text("setName"),
                Field("set"),
            ],
        ),
        "magic-sealed-product" => (
            "Magic sealed product",
            &[
                Text("name"),
                Text("setCode"),
                Text("setName"),
                Text("sealedProductForm"),
                Number("packCount"),
                Field("set"),
                Field("packCount"),
            ],
        ),
        "one-piece-card-print" => (
            "One Piece card print",
            &[
                Text("name"),
                Text("cardNumber"),
                Text("setName"),
                Field("set"),
            ],
        ),
        "one-piece-sealed-product" => (
            "One Piece sealed product",
            &[Text("name"), Text("sealedProductForm"), Field("set")],
        ),
        "lorcana-card-print" => (
            "Lorcana card print",
            &[
                Text("name"),
                Text("cardNumber"),
                Text("setName"),
                Field("set"),
            ],
        ),
        "lorcana-sealed-product" => (
            "Lorcana sealed product",
            &[
                Text("name"),
                Text("setName"),
                Text("sealedProductForm"),
                Field("set"),
            ],
        ),
        "yugioh-sealed-product" => (
            "Yu-Gi-Oh! sealed product",
            &[Text("name"), Field("set"), Text("sealedProductForm")],
        ),
        _ => ("", &[]),
    }
}

/// The lines a record says its Item contains, if there are any.
fn contents(facts: &Value) -> Option<&[Value]> {
    let lines = list(facts.get("productContentsPromotion")?, "lines");
    (!lines.is_empty()).then_some(lines)
}

/// `productContentsPromotionPlan` of a line, both of whose choices are made.
fn line(of: &Value) -> Value {
    let given = |member, other: Value| match of.get(member) {
        None | Some(Value::Null) => other,
        Some(given) => given.clone(),
    };
    let quantity = of.get("quantity").filter(|count| count.is_number());
    json!({
        "containedCatalogItemId":
            chosen(of, "containedCatalogItemId", "candidateCatalogItemIds").ok(),
        "containedSelectedOptions": given("containedSelectedOptions", json!([])),
        "quantity": quantity,
        "contentTypeId":
            chosen(of, "contentTypeId", "candidateContentTypeIds").unwrap_or_default(),
        "inclusionPolicyId": given("inclusionPolicyId", Value::Null),
        "provenance": given("provenance", json!({})),
    })
}

/// The one a line names, or else its only candidate. Otherwise whether there were several.
fn chosen(line: &Value, named: &str, candidates: &str) -> Result<String, bool> {
    if let Some(named) = text(line, named).filter(|named| !blank(named)) {
        return Ok(js::trim(named).to_owned());
    }
    let ids = list(line, candidates).iter().filter_map(Value::as_str);
    let ids: HashSet<&str> = ids.map(js::trim).filter(|id| !id.is_empty()).collect();
    let mut ids = ids.into_iter();
    match (ids.next(), ids.next()) {
        (Some(id), None) => Ok(id.to_owned()),
        (first, _) => Err(first.is_some()),
    }
}

/// `uniqueExternal...References`: each reference once, as it is compared.
fn once(references: &[Value]) -> Vec<(String, String, &Value)> {
    let mut seen = HashSet::new();
    let small = |of, member| small(text(of, member).unwrap_or_default());
    let references = references
        .iter()
        .map(|of| (small(of, "providerKey"), small(of, "externalKey"), of));
    references
        .filter(|(provider, external, _)| {
            !provider.is_empty()
                && !external.is_empty()
                && seen.insert(format!("{provider}:{external}"))
        })
        .collect()
}

/// `slugTagValue`
fn slug(name: &str) -> String {
    let name = small(name);
    let words = name.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()));
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    words.join("-")
}

fn blank(said: &str) -> bool {
    js::trim(said).is_empty()
}

#[cfg(test)]
mod tests;
