//! Whether a draft Catalog Item may be published: what its blueprint asks of it, and
//! whether the display identity stored for it is still the one its own events
//! resolve to.
use crate::{
    Candidate, Outcome, Refusal, Unread,
    item::{NOT_FOUND, State, UNCREATED, sort, texts},
    unique,
};
use chase_sets_catalog_admin_item_runner::{
    Collation,
    history::{self, Blueprint, Item},
    identity::{Identity, RESOLVER_VERSION},
};
use chase_sets_catalog_item_runner::text::{Text, normalize_locale, truthy};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashSet;

pub const PUBLISHED: &str = "catalog.catalog-item.published";
pub const NAMED: &str = "catalog.catalog-item.display-identity-resolved";
pub const PUBLISH_NONE: &str = "Choose at least one draft Catalog Item to publish.";
pub(crate) const NOT_DRAFT: &str = "Only draft Catalog Items can be bulk published.";
pub(crate) const NO_BLUEPRINT: &str = "Catalog Item requires a blueprint before publish.";
pub(crate) const INACTIVE: &str = "Catalog Item blueprint must be active before publish.";
/// What the command says of an item its stream leaves in another status.
pub(crate) const NO_DRAFT: &str = "Only draft items can be published.";
pub(crate) const UNTITLED: &str = "Catalog Item resolved display title is required.";
/// What a job says of an item whose command failed for no reason of the domain's.
pub(crate) const FAILED: &str = "Catalog Item publication failed.";
pub(crate) const NO_LOCALE: &str = "Locale codes are required.";
pub(crate) const JP: &str = "Use the BCP 47 language code \"ja\" for Japanese.";
pub(crate) const BAD_LOCALE: &str = "Locale codes must be valid BCP 47 language tags.";
pub(crate) const NOT_ENGLISH: &str =
    "Localized text maps currently require English as the default locale.";
pub(crate) const NO_ENGLISH: &str = "Localized text maps require an English value.";
/// The code of a refusal by a blueprint's rules.
pub const PRECONDITION: &str = "publication-precondition";

/// `CatalogItemPublicationReadiness`: what the stored display identity is worth.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Readiness {
    Current,
    /// No template resolves the item whole. These tokens are missing.
    Degraded(Vec<String>),
    Outdated,
    Unavailable,
}

impl Readiness {
    pub const fn name(&self) -> &'static str {
        match self {
            Self::Current => "current-resolved",
            Self::Degraded(_) => "degraded",
            Self::Outdated => "outdated",
            Self::Unavailable => "unavailable",
        }
    }

    /// The tokens no template could fill.
    pub fn missing(&self) -> &[String] {
        match self {
            Self::Degraded(missing) => missing,
            _ => &[],
        }
    }

    /// `publicationReadinessMessage`, and the code beside it.
    pub fn refusal(&self) -> Option<(String, String)> {
        let words = match self {
            Self::Current => return None,
            Self::Degraded(missing) if missing.is_empty() => {
                "Display identity is degraded.".to_owned()
            }
            Self::Degraded(missing) => {
                format!(
                    "Display identity is degraded. Missing: {}.",
                    missing.join(", ")
                )
            }
            Self::Outdated => {
                "Display identity is outdated. Recheck and retry publication.".to_owned()
            }
            Self::Unavailable => {
                "Display identity is unavailable. Retry after Catalog projections recover."
                    .to_owned()
            }
        };
        Some((words, format!("display-identity-{}", self.name())))
    }
}

/// Why `PublishCatalogItem` left an item a draft.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refused {
    /// Its display identity, which a later try may find in order.
    Identity(Readiness),
    /// What its blueprint asks of it.
    Unmet(Unmet),
    Rule(Refusal),
    /// Something its events store cannot be read.
    Unread,
}

/// A precondition of `publicationPreconditionForRow`, and the fields it misses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unmet {
    pub code: &'static str,
    pub words: String,
    pub missing: Vec<String>,
}

impl Unmet {
    pub fn new(code: &'static str, words: &str) -> Self {
        Self {
            code,
            words: words.to_owned(),
            missing: Vec::new(),
        }
    }
}

impl From<Unread> for Refused {
    fn from(_: Unread) -> Self {
        Self::Unread
    }
}

impl From<Refusal> for Refused {
    fn from(refusal: Refusal) -> Self {
        Self::Rule(refusal)
    }
}

impl From<&str> for Refused {
    fn from(words: &str) -> Self {
        Self::Rule(words.into())
    }
}

impl Refused {
    /// The candidate once its command refused it. A rule leaves what its preview
    /// said of the display identity, as the incumbent leaves it.
    pub fn tell(&self, candidate: &mut Candidate) {
        match self {
            Self::Unmet(Unmet { words, .. }) | Self::Rule(Refusal(words)) => {
                candidate.fail(words);
            }
            Self::Unread => candidate.fail(FAILED),
            Self::Identity(readiness) => {
                let (words, code) = readiness.refusal().unwrap_or_default();
                candidate.fail(&words);
                candidate.set("reason_code", code);
                candidate.set("retryable", true);
                candidate.set("display_identity_readiness", readiness.name());
                candidate.set("missing_tokens", readiness.missing());
            }
        }
    }
}

/// A blueprint, in what it asks of its items. Without a status there is none.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Rules {
    pub status: Option<String>,
    pub fields: Value,
    /// The names of the fields its rules are about, by field id.
    pub names: Value,
}

impl Rules {
    /// `requiredFieldIdsFromBlueprint`.
    fn required(&self) -> Vec<&str> {
        let rules = self.fields.as_array().into_iter().flatten();
        let required = rules.filter(|rule| rule.get("required").is_some_and(truthy));
        let fields = required.filter_map(|rule| rule.get("fieldId").and_then(Value::as_str));
        fields.filter(|field| !field.is_empty()).collect()
    }

    /// `fieldName`: what a person calls a field. One that has no name, or is gone, keeps its id.
    pub fn name(&self, field: &str) -> String {
        let name = self.names.get(field).and_then(Value::as_str);
        let name = name.map(js::trim).filter(|name| !name.is_empty());
        name.map_or_else(|| format!("unnamed field ({field})"), str::to_owned)
    }

    /// `publicationPreconditionForRow` of an item in this status, whose blueprint
    /// this is and which has a value for these fields.
    pub fn unmet(
        &self,
        status: &str,
        blueprint: Option<&str>,
        populated: &HashSet<&str>,
    ) -> Option<Unmet> {
        if status != "draft" {
            return Some(Unmet::new("not-draft", NOT_DRAFT));
        }
        if blueprint.is_none_or(str::is_empty) {
            return Some(Unmet::new("blueprint-missing", NO_BLUEPRINT));
        }
        if self.status.as_deref() != Some("active") {
            return Some(Unmet::new("blueprint-inactive", INACTIVE));
        }
        let mut missing = self.required();
        missing.retain(|field| !populated.contains(field));
        let names: Vec<_> = missing.iter().map(|field| self.name(field)).collect();
        (!missing.is_empty()).then(|| Unmet {
            code: "fields-missing",
            words: format!("Missing required field values: {}.", names.join(", ")),
            missing: missing.into_iter().map(str::to_owned).collect(),
        })
    }
}

/// Whether `PublishCatalogItem` may look at the display identity of an item its stream
/// leaves so. `rules` are those of the blueprint its stream names.
pub fn allowed(state: &State, rules: &Rules) -> Result<(), Refused> {
    if !state.created() {
        return Err(UNCREATED.into());
    }
    if state.status != "draft" {
        return Err(NO_DRAFT.into());
    }
    let populated = state.fields.iter().map(|held| held.field.as_str());
    let blueprint = state.blueprint.as_deref();
    match rules.unmet(state.status, blueprint, &populated.collect()) {
        Some(unmet) => Err(Refused::Unmet(unmet)),
        None => Ok(()),
    }
}

/// A `catalog_item_display_identities` row of an item's own language.
#[derive(Debug, Clone, PartialEq)]
pub struct Stored {
    pub title: String,
    pub subtitle: Option<String>,
    pub template: Option<String>,
    pub target_kind: Option<String>,
    pub target_id: Option<String>,
    pub hash: String,
    pub version: i32,
    pub status: String,
    pub missing: Value,
}

impl Stored {
    /// The row a refresh leaves.
    pub fn of(identity: &Identity) -> Self {
        let template = identity.template.as_ref();
        Self {
            title: identity.title.clone(),
            subtitle: identity.subtitle.clone(),
            template: template.map(|template| template.0.clone()),
            target_kind: template.map(|template| template.1.clone()),
            target_id: template.and_then(|template| template.2.clone()),
            hash: identity.hash.clone(),
            version: RESOLVER_VERSION,
            status: identity.status.to_owned(),
            missing: json!(identity.missing),
        }
    }

    /// `displayIdentityFactMatches`, but for the tokens it misses.
    fn matches(&self, identity: &Identity) -> bool {
        let resolved = Self::of(identity);
        let compared = Self {
            missing: resolved.missing.clone(),
            ..self.clone()
        };
        compared == resolved
    }
}

/// An item's row, its blueprint's and its display identity's.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub language: String,
    pub title_i18n: Value,
    pub title: String,
    pub subtitle_i18n: Value,
    pub subtitle: Option<String>,
    pub status: String,
    pub blueprint: Option<String>,
    pub blueprint_name: Option<String>,
    pub rules: Rules,
    pub fields: Value,
    pub categories: Value,
    pub providers: Vec<String>,
    pub stored: Option<Stored>,
}

impl Row {
    /// `publicationPreconditionForRow` of the item, were it in this status.
    fn unmet(&self, status: &str) -> Option<Unmet> {
        let fields = self.fields.as_array().into_iter().flatten();
        let populated = fields.filter_map(|entry| entry.get("fieldId").and_then(Value::as_str));
        let blueprint = self.blueprint.as_deref();
        self.rules.unmet(status, blueprint, &populated.collect())
    }

    /// `preconditionDto`: what a draft still needs before its display identity matters.
    pub fn precondition(&self) -> Value {
        self.unmet("draft").map_or(Value::Null, |unmet| {
            let field = |id: &String| json!({ "field_id": id, "name": self.rules.name(id) });
            let missing: Vec<_> = unmet.missing.iter().map(field).collect();
            json!({ "code": unmet.code, "missing_fields": missing })
        })
    }

    /// What its display identity is resolved from (`resolveLocalizedInput`). None
    /// for a row that cannot be read, which leaves the identity unavailable.
    pub fn item(&self, id: &str) -> Option<Item> {
        let read = |map: &Value, projected: &str| match map {
            Value::Object(_) => Text::Raw(Some(map)).resolve("title").ok(),
            _ => Some(projected.to_owned()),
        };
        let subtitle = match &self.subtitle_i18n {
            Value::Null => None,
            map => Some(read(map, self.subtitle.as_deref().unwrap_or(""))?),
        };
        let blueprint = self.blueprint.clone();
        let categories = self.categories.as_array().into_iter().flatten();
        let categories = categories.filter_map(|category| category.as_str().map(str::to_owned));
        Some(Item {
            id: id.to_owned(),
            language: Some(self.language.clone()),
            title: read(&self.title_i18n, &self.title)?,
            subtitle,
            blueprint: blueprint.map_or(Blueprint::Null, Blueprint::Id),
            status: self.status.clone(),
            fields: history::fields(&self.fields).ok()?,
            categories: categories.collect(),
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
        })
    }

    /// `factIsWellFormed`: whether resolving the item again says anything of the
    /// identity stored for it. The row and its identity share their language.
    pub fn comparable(&self, collation: Collation) -> bool {
        self.stored.as_ref().is_some_and(|stored| {
            locale(&self.language).is_ok()
                && stored.version == RESOLVER_VERSION
                && matches!(stored.status.as_str(), "resolved" | "degraded")
                && tokens(&stored.missing, collation).is_some()
        })
    }

    /// `publicationReadinessForRows`, where the item resolves to this identity. None
    /// where it could not be resolved.
    pub fn readiness(&self, resolved: Option<&Identity>, collation: Collation) -> Readiness {
        let stored = self.stored.as_ref().filter(|_| self.comparable(collation));
        let (Some(stored), Some(identity)) = (stored, resolved) else {
            return Readiness::Unavailable;
        };
        let missing = tokens(&stored.missing, collation);
        if !stored.matches(identity) || missing.as_ref() != Some(&identity.missing) {
            return Readiness::Outdated;
        }
        if identity.status == "degraded" {
            return Readiness::Degraded(identity.missing.clone());
        }
        Readiness::Current
    }

    /// `publicationRowMatchesAggregate`. `item` is what this row reads as. A title or
    /// subtitle its event stores as anything but a map throws there.
    fn matches(&self, item: &Item, state: &State, collation: Collation) -> Result<bool, Refused> {
        let text = |text: &Value| {
            let text = Text::Raw(Some(text)).resolve("title");
            text.map_err(|_| Refused::from(Unread))
        };
        let language = state.language.as_ref().and_then(Value::as_str);
        let same = language.and_then(|language| locale(language).ok());
        let title = state.title.as_ref().filter(|title| truthy(title));
        let subtitle = state.subtitle.as_ref().filter(|subtitle| truthy(subtitle));
        let Some(title) = title else {
            return Ok(false);
        };
        if same.is_none() || same != locale(&self.language).ok() {
            return Ok(false);
        }
        if item.title != text(title)? || self.title != item.title {
            return Ok(false);
        }
        if item.subtitle != subtitle.map(text).transpose()? || self.subtitle != item.subtitle {
            return Ok(false);
        }
        if !same_json(&self.title_i18n, &normalized(title, true)?) {
            return Ok(false);
        }
        let subtitle = subtitle.map(|subtitle| normalized(subtitle, false));
        if !same_json(
            &self.subtitle_i18n,
            &subtitle.transpose()?.unwrap_or_default(),
        ) {
            return Ok(false);
        }
        let sorted = |mut texts: Vec<String>| {
            sort(&mut texts, collation);
            texts
        };
        let mut fields = item.fields.clone();
        fields.sort_by(|left, right| collation.compare(&left.field, &right.field));
        let mut pairs = fields.iter().zip(&state.fields);
        Ok(self.blueprint == state.blueprint
            && self.fields.is_array()
            && fields.len() == state.fields.len()
            && pairs.all(|(left, right)| {
                let value = |value: &Option<Value>| value.as_ref().map(js::identity);
                left.field == right.field && value(&left.value) == value(&right.value)
            })
            && texts(Some(&self.categories)).map(sorted) == Some(sorted(state.categories.clone())))
    }

    /// Whether this row shows the item as its stream leaves it. `item` is what the row
    /// reads as.
    pub fn shows(
        &self,
        item: Option<&Item>,
        state: &State,
        collation: Collation,
    ) -> Result<(), Refused> {
        let item = item.ok_or(Refused::Identity(Readiness::Unavailable))?;
        if !self.matches(item, state, collation)? {
            return Err(Refused::Identity(Readiness::Outdated));
        }
        Ok(())
    }
}

/// What publishing asks of the display identity itself, once it is current.
pub fn titled(identity: &Identity) -> Result<(), Refused> {
    if js::trim(&identity.title).is_empty() {
        return Err(UNTITLED.into());
    }
    Ok(())
}

/// `normalizeDisplayIdentityResolvedData` of the identity an item is published with, resolved at
/// this time.
pub fn named(id: &str, identity: &Identity, resolved_at: &str) -> Value {
    let stored = Stored::of(identity);
    let text = |text: &Option<String>| {
        let text = text.as_deref().map(js::trim);
        text.filter(|text| !text.is_empty()).map(str::to_owned)
    };
    json!({
        "catalogItemId": id,
        "languageCode": identity.language,
        "title": js::trim(&stored.title),
        "subtitle": text(&stored.subtitle),
        "displayTemplateKey": text(&stored.template),
        "displayTemplateTargetKind": text(&stored.target_kind),
        "displayTemplateTargetId": text(&stored.target_id),
        "displayIdentityHash": js::trim(&stored.hash),
        "resolverVersion": stored.version,
        "resolvedAt": resolved_at,
        "resolutionStatus": stored.status,
        "missingTokens": stored.missing,
    })
}

/// `classifyBulkPublishCandidate` of one item. An item whose display identity is not
/// in order is tried all the same, as its command may refresh it.
pub fn candidate(id: &str, row: Option<(&Row, &Readiness)>) -> Candidate {
    let Some((row, readiness)) = row else {
        let missing = json!({
            "catalog_item_id": id, "title": id, "subtitle": null, "status": "missing",
            "blueprint_id": null, "blueprint_name": null, "source_providers": [],
            "outcome": null, "reason": null, "reason_code": PRECONDITION, "retryable": false,
            "display_identity_readiness": Readiness::Unavailable.name(),
            "missing_tokens": [], "required_field_ids": [],
        });
        return Candidate::new(missing, Outcome::Skipped, Some(NOT_FOUND));
    };
    let (outcome, refusal) = match row.unmet(&row.status) {
        Some(unmet) => (
            Outcome::Skipped,
            Some((unmet.words, PRECONDITION.to_owned())),
        ),
        None => (Outcome::Ready, readiness.refusal()),
    };
    let (reason, code) = refusal.unzip();
    let item = json!({
        "catalog_item_id": id, "title": row.title, "subtitle": row.subtitle,
        "status": row.status, "blueprint_id": row.blueprint,
        "blueprint_name": row.blueprint_name, "source_providers": row.providers,
        "outcome": null, "reason": null, "reason_code": code, "retryable": reason.is_some() && row.status == "draft",
        "display_identity_readiness": readiness.name(),
        "missing_tokens": readiness.missing(), "required_field_ids": row.rules.required(),
    });
    Candidate::new(item, outcome, reason.as_deref())
}

/// The candidate once it was published.
pub fn published(candidate: &mut Candidate) {
    candidate.end(Outcome::Succeeded, None);
    candidate.set("status", "active");
    candidate.set("outcome", "published");
    candidate.set("reason_code", Value::Null);
    candidate.set("retryable", false);
    candidate.set("display_identity_readiness", Readiness::Current.name());
    candidate.set("missing_tokens", json!([]));
}

/// `normalizeLocaleCode`.
fn locale(code: &str) -> Result<String, Refusal> {
    let code = js::trim(code);
    if code.is_empty() {
        return Err(NO_LOCALE.into());
    }
    if code.eq_ignore_ascii_case("jp") {
        return Err(JP.into());
    }
    let normal = code.is_ascii().then(|| normalize_locale(code)).flatten();
    normal.ok_or_else(|| BAD_LOCALE.into())
}

/// `normalizeLocalizedTextMap`.
fn normalized(map: &Value, english: bool) -> Result<Value, Refused> {
    if map.get("defaultLocale").and_then(Value::as_str) != Some("en") {
        return Err(NOT_ENGLISH.into());
    }
    let mut values = serde_json::Map::new();
    let stored = map.get("values").and_then(Value::as_object);
    for (code, text) in stored.ok_or(Unread)? {
        let code = locale(code)?;
        let text = js::trim(text.as_str().ok_or(Unread)?);
        if !text.is_empty() {
            values.insert(code, text.into());
        }
    }
    if english && !values.contains_key("en") {
        return Err(NO_ENGLISH.into());
    }
    Ok(json!({ "defaultLocale": "en", "values": values }))
}

fn same_json(left: &Value, right: &Value) -> bool {
    js::identity(left) == js::identity(right)
}

/// `normalizedMissingTokens`.
fn tokens(value: &Value, collation: Collation) -> Option<Vec<String>> {
    let stored = texts(Some(value))?;
    let trimmed: Vec<_> = stored.iter().map(|token| js::trim(token)).collect();
    let mut normal = unique(trimmed.iter().copied());
    sort(&mut normal, collation);
    (normal == trimmed).then_some(normal)
}
