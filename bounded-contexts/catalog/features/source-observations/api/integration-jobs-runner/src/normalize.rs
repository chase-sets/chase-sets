//! What is recorded of a provider's record: `promotion/provider-source-observation-normalizer.ts`
//! and the natural keys of `domain/domain.ts`.
use crate::mapping::{Diagnostic, Expression, listed, named, plain};
use chase_sets_catalog_api::{dates, decisions::locale};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::text;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

#[cfg(test)]
mod tests;

/// A record as it is recorded, but for when it was seen and in which run.
#[derive(Debug, Clone, PartialEq)]
pub struct Observation {
    pub id: String,
    pub external: String,
    pub url: String,
    pub language: String,
    pub hash: String,
    pub updated_at: Option<String>,
    pub normalized: Value,
    pub payload: Value,
}

/// The part of a profile's mapping contract that an import goes by.
#[derive(Debug, Clone)]
pub struct Contract {
    pub provider: String,
    pub profile: String,
    pub version: String,
    /// `catalogProviderSourceMappingFingerprint`
    pub fingerprint: String,
    id: Expression,
    external: Expression,
    url: Expression,
    updated_at: Expression,
    payload: Expression,
    kind: String,
    language: Expression,
    fields: Vec<(String, Expression)>,
    material: Vec<Expression>,
}

impl Contract {
    /// None where it is not one an import can go by. Its members are in the order of `ordered`.
    pub fn read(of: &Value) -> Option<Self> {
        let said = |member| text(of, member).map(str::to_owned);
        let (source, normalized) = (&of["sourceObservation"], &of["normalizedObservation"]);
        let from = |member: &str| Expression::read(&source[member]);
        let mut sealed = Map::new();
        for member in [
            "providerKey",
            "profileKey",
            "profileVersion",
            "sourceObservation",
            "normalizedObservation",
            "naturalKeyNormalization",
            "externalReferences",
            "duplicatePrevention",
        ] {
            let value = match member {
                "naturalKeyNormalization" => Some(natural_keys()),
                member => of.get(member).cloned(),
            };
            sealed.extend(value.map(|value| (member.to_owned(), value)));
        }
        Some(Self {
            provider: said("providerKey")?,
            profile: said("profileKey")?,
            version: said("profileVersion")?,
            fingerprint: hash(&sealed.into()),
            id: from("observationId")?,
            external: from("externalKey")?,
            url: from("sourceUrl")?,
            updated_at: from("sourceUpdatedAt")?,
            payload: from("sourcePayload")?,
            kind: text(normalized, "outputKind")?.to_owned(),
            language: Expression::read(&normalized["languageCode"])?,
            fields: named(&normalized["fields"])?,
            material: listed(&normalized["hashMaterial"])?,
        })
    }

    /// `requireCatalogProviderSourceObservation`, or why the record is refused.
    pub fn observation(&self, payload: &Value) -> Result<Observation, String> {
        let mut told = Vec::new();
        let observation = self.mapped(payload, &mut told)?;
        observation.ok_or_else(|| refusal(&self.provider, &told))
    }

    /// `normalizeCatalogProviderSourceObservation`. An error is one the incumbent throws.
    pub fn mapped(
        &self,
        payload: &Value,
        told: &mut Vec<Diagnostic>,
    ) -> Result<Option<Observation>, String> {
        let mut required = |expression: &Expression, path: &str| {
            let value = expression.value(payload, path, told);
            let words = "Provider mapping value must resolve to a non-empty string.";
            let found = value.as_ref().and_then(plain);
            let found = found.filter(|text| !js::trim(text).is_empty());
            if found.is_none() {
                told.push(Diagnostic::open(path.to_owned(), words));
            }
            found
        };
        let id = required(&self.id, "sourceObservation.observationId");
        let external = required(&self.external, "sourceObservation.externalKey");
        let url = required(&self.url, "sourceObservation.sourceUrl");
        let path = "sourceObservation.sourceUpdatedAt";
        let updated_at = match self.updated_at.value(payload, path, told) {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) => {
                Some(js::trim(&text).to_owned()).filter(|text| !text.is_empty())
            }
            Some(value) => {
                let text = plain(&value);
                if text.is_none() {
                    let words = "Provider mapping value must resolve to a string or null.";
                    told.push(Diagnostic::open(path.to_owned(), words));
                }
                text
            }
        };
        // A record is still worth having without the time of its last change.
        let is_wrong = updated_at.as_deref().is_some_and(|at| !dates::exists(at));
        let updated_at = updated_at.filter(|_| !is_wrong);
        if is_wrong {
            let words = "Provider mapping value must resolve to a date that exists or null.";
            told.push(Diagnostic::open(path.to_owned(), words));
        }
        let path = "sourceObservation.sourcePayload";
        let sent = self.payload.value(payload, path, told);
        let path = "normalizedObservation.languageCode";
        let language = self.language.value(payload, path, told);
        let language = language.as_ref().and_then(plain);
        let language = language.filter(|text| !js::trim(text).is_empty());
        if language.is_none() {
            let words = "Provider mapping value must resolve to a non-empty string.";
            told.push(Diagnostic::open(path.to_owned(), words));
        }

        let mut facts = Map::from_iter([
            ("kind".to_owned(), self.kind.clone().into()),
            ("languageCode".to_owned(), json!(language)),
        ]);
        for (name, field) in &self.fields {
            let path = format!("normalizedObservation.fields.{name}");
            if let Some(value) = field.value(payload, &path, told) {
                facts.insert(name.clone(), value);
            }
        }
        let mut material = Vec::new();
        for (at, expression) in self.material.iter().enumerate() {
            let path = format!("normalizedObservation.hashMaterial.{at}");
            material.extend(expression.value(payload, &path, told));
        }
        let (Some(id), Some(external), Some(url), Some(_), Some(sent)) =
            (id, external, url, language, sent)
        else {
            return Ok(None);
        };

        if let Err(Unkeyed { path, words }) = key_facts(&mut facts) {
            let path = match path.as_str() {
                "languageCode" => path,
                path => format!("fields.{path}"),
            };
            told.push(Diagnostic::open(
                format!("normalizedObservation.{path}"),
                words,
            ));
            return Ok(None);
        }
        let mut lacks = lacking(&facts);
        let rarity = facts.get("rarity").filter(|rarity| !rarity.is_null());
        if self.kind == "magic-card-print" && rarity.is_some_and(|rarity| !rarity.is_string()) {
            lacks.push(lacks_member("rarity", "must resolve to a string"));
        }
        if !lacks.is_empty() {
            told.extend(lacks);
            return Ok(None);
        }
        if is_basic_land(&facts, payload) {
            facts.insert("rarity".into(), "land".into());
            // Neither provider hashes the rarity.
            material.push(json!({ "rarity": "land" }));
        }
        if let Some(name) = payload.get("card").and_then(|card| text(card, UNREADABLE)) {
            // The rest of what is hashed holds the English name alone.
            material.push(json!({ "unreadableName": name }));
        }
        let material = match <[Value; 1]>::try_from(material) {
            Ok([only]) => only,
            Err(material) => material.into(),
        };
        let material = keyed(material, "languageCode").map_err(|unkeyed| unkeyed.words)?;
        let facts = Value::Object(facts);
        Ok(Some(Observation {
            id,
            external: js::trim(&external).to_owned(),
            url,
            language: text(&facts, "languageCode").unwrap_or_default().to_owned(),
            hash: hash(&material),
            updated_at,
            normalized: facts,
            payload: sent,
        }))
    }
}

/// Where a card's printed name goes that is not text a collector can read.
pub const UNREADABLE: &str = "unreadable_printed_name";

/// `catalogNaturalKeyNormalizationContract`
fn natural_keys() -> Value {
    json!({
        "version": 1,
        "fields": {
            "setCode": "trim and lowercase",
            "collectorNumber": "trim and remove leading zeroes from numeric-only values",
            "cardNumber": "trim and remove leading zeroes from numeric-only values",
            "languageCode": "BCP-47",
            "providerKey": "trim and lowercase",
            "externalKey": "trim and preserve provider-issued casing and formatting",
        },
        "paddingPolicy": "Numeric-only card and collector numbers use their unpadded form. Alphanumeric or composite numbers remain provider/game significant.",
    })
}

/// `hashJson`
fn hash(value: &Value) -> String {
    let digest = Sha256::digest(js::stringify(value).as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `formatCatalogProviderNormalizationDiagnostics`
fn refusal(provider: &str, told: &[Diagnostic]) -> String {
    let paths: Vec<&str> = told.iter().map(|one| one.path.as_str()).collect();
    let paths = match paths.as_slice() {
        [] => "unknown".to_owned(),
        paths => paths.join(", "),
    };
    let open = told.iter().filter(|one| one.is_open);
    let open: Vec<&str> = open.map(|one| one.text.as_str()).collect();
    let words = match open.as_slice() {
        [] => ".".to_owned(),
        open => format!(": {}", open.join(" ")),
    };
    format!(
        "Catalog provider '{provider}' source observation normalization failed at {paths}{words}"
    )
}

/// `SourceObservationNaturalKeyError`
#[derive(Debug, PartialEq)]
struct Unkeyed {
    path: String,
    words: String,
}

fn language(written: &str, path: &str) -> Result<String, Unkeyed> {
    locale(written).map_err(|refused| Unkeyed {
        path: path.to_owned(),
        words: refused.0,
    })
}

/// `normalizeSourceObservationNaturalKeys`
fn key_facts(facts: &mut Map<String, Value>) -> Result<(), Unkeyed> {
    let written = facts.get("languageCode");
    let written = written.filter(|value| !value.is_null());
    let written = written.map(|value| plain(value).unwrap_or_else(|| js::stringify(value)));
    let locale = language(&written.unwrap_or_default(), "languageCode")?;
    facts.insert("languageCode".into(), locale.into());
    for (member, change) in [
        ("setCode", set_code as fn(&str) -> String),
        ("cardNumber", number),
    ] {
        if let Some(Value::String(text)) = facts.get_mut(member) {
            *text = change(text);
        }
    }
    if let Some(identity) = facts.get_mut("mergeIdentity") {
        *identity = keyed(identity.take(), "mergeIdentity.languageCode")?;
    }
    for member in ["externalCatalogItemReferences", "externalProductReferences"] {
        let Some(references) = facts.get_mut(member).filter(|value| is_truthy(value)) else {
            continue;
        };
        let told = |path: String, words: &str| Unkeyed {
            path,
            words: words.to_owned(),
        };
        let references = references
            .as_array_mut()
            .ok_or_else(|| told(member.to_owned(), "External references must be an array."))?;
        for (at, reference) in references.iter_mut().enumerate() {
            for (key, change) in [
                ("providerKey", set_code as fn(&str) -> String),
                ("externalKey", trimmed),
            ] {
                let Some(Value::String(text)) = reference.get_mut(key) else {
                    let words = format!("External reference {key} must be a string.");
                    return Err(told(format!("{member}.{at}.{key}"), &words));
                };
                *text = change(text);
            }
        }
    }
    Ok(())
}

pub(crate) fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}

/// `normalizeNaturalKeyJson`
fn keyed(value: Value, path: &str) -> Result<Value, Unkeyed> {
    Ok(match value {
        Value::Array(items) => {
            let items = items.into_iter().map(|item| keyed(item, path));
            items.collect::<Result<Vec<_>, _>>()?.into()
        }
        Value::Object(members) => {
            let keyed = |(name, value): (String, Value)| {
                let value = match (name.as_str(), value) {
                    ("setCode" | "providerKey", Value::String(text)) => set_code(&text).into(),
                    ("cardNumber" | "collectorNumber", Value::String(text)) => number(&text).into(),
                    ("languageCode", Value::String(text)) => language(&text, path)?.into(),
                    ("externalKey", Value::String(text)) => trimmed(&text).into(),
                    (_, value) => keyed(value, path)?,
                };
                Ok((name, value))
            };
            let members: Map<_, _> = members.into_iter().map(keyed).collect::<Result<_, _>>()?;
            members.into()
        }
        value => value,
    })
}

fn trimmed(text: &str) -> String {
    js::trim(text).to_owned()
}

/// `normalizeSetCode`, and `normalizeSourceObservationProviderKey`.
fn set_code(text: &str) -> String {
    js::trim(text).to_lowercase()
}

/// `normalizeCardNumber`
fn number(text: &str) -> String {
    let text = js::trim(text);
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return text.to_owned();
    }
    let number = text.trim_start_matches('0');
    if number.is_empty() { "0" } else { number }.to_owned()
}

/// What a kind of record must say.
enum Must {
    Text(&'static str),
    Number(&'static str),
    Game(&'static str),
    Pictures,
}

/// `validateNormalizedObservationContract`
fn lacking(facts: &Map<String, Value>) -> Vec<Diagnostic> {
    use Must::{Game, Number, Pictures, Text};
    let kind = facts.get("kind").and_then(Value::as_str);
    let must: &[Must] = match kind.unwrap_or_default() {
        "pokemon-sealed-product" => &[
            Text("name"),
            Text("setName"),
            Text("sealedProductForm"),
            Number("packCount"),
            Game("pokemon"),
            Pictures,
        ],
        "magic-card-print" => &[
            Text("name"),
            Text("cardNumber"),
            Text("setCode"),
            Text("setName"),
            Game("magic"),
            Pictures,
        ],
        "magic-set-reference" => &[
            Text("name"),
            Text("setCode"),
            Text("setName"),
            Game("magic"),
        ],
        "magic-sealed-product" => &[
            Text("name"),
            Text("setCode"),
            Text("setName"),
            Text("sealedProductForm"),
            Number("packCount"),
            Game("magic"),
            Pictures,
        ],
        // The print code is the number a card is merged by: a blank one would merge a whole set.
        "yugioh-card-print" => &[
            Text("name"),
            Text("cardNumber"),
            Text("setName"),
            Game("yugioh"),
            Pictures,
        ],
        "yugioh-set-reference" => &[Text("name"), Text("setName"), Game("yugioh")],
        "yugioh-sealed-product" => &[
            Text("name"),
            Text("sealedProductForm"),
            Game("yugioh"),
            Pictures,
        ],
        "yugioh-pack-reference" => &[Text("name"), Text("packName"), Game("yugioh")],
        "one-piece-card-print" => &[
            Text("name"),
            Text("cardNumber"),
            Text("setId"),
            Text("setName"),
            Game("one-piece"),
            Pictures,
        ],
        "one-piece-set-reference" => &[
            Text("name"),
            Text("setId"),
            Text("setName"),
            Game("one-piece"),
        ],
        "one-piece-sealed-product" => &[
            Text("name"),
            Text("sealedProductForm"),
            Game("one-piece"),
            Pictures,
        ],
        "lorcana-card-print" => &[
            Text("name"),
            Text("cardNumber"),
            Text("setId"),
            Text("setName"),
            Game("lorcana"),
            Pictures,
        ],
        "lorcana-set-reference" => &[
            Text("name"),
            Text("setId"),
            Text("setName"),
            Game("lorcana"),
        ],
        "lorcana-sealed-product" => &[
            Text("name"),
            Text("sealedProductForm"),
            Game("lorcana"),
            Pictures,
        ],
        _ => &[],
    };
    let lacks = |must: &Must| {
        let said = |member: &str| facts.get(member).unwrap_or(&Value::Null);
        let (member, is_met, told) = match must {
            Text(member) => {
                let text = said(member).as_str();
                let is_met = text.is_some_and(|text| !js::trim(text).is_empty());
                let told = "must resolve to a non-empty string";
                (*member, is_met, told.to_owned())
            }
            Number(member) => {
                let told = "must resolve to a finite number";
                (*member, said(member).is_number(), told.to_owned())
            }
            Game(game) => {
                let told = format!("must resolve to '{game}'");
                ("tcg", said("tcg") == *game, told)
            }
            Pictures => {
                let told = "must resolve to an array";
                ("imageUrls", said("imageUrls").is_array(), told.to_owned())
            }
        };
        (!is_met).then(|| lacks_member(member, &told))
    };
    must.iter().filter_map(lacks).collect()
}

/// `requiredFieldDiagnostic`
fn lacks_member(member: &str, told: &str) -> Diagnostic {
    Diagnostic::open(
        format!("normalizedObservation.fields.{member}"),
        format!("Normalized observation field '{member}' {told}."),
    )
}

/// `magicBasicLandRarity`: whether the publisher gives a card its own rarity that its provider
/// files under the commons.
fn is_basic_land(facts: &Map<String, Value>, payload: &Value) -> bool {
    let said = |member: &str| {
        facts
            .get(member)
            .and_then(Value::as_str)
            .unwrap_or_default()
    };
    if said("kind") != "magic-card-print" || js::trim(said("rarity")).to_lowercase() != "common" {
        return false;
    }
    // MTGJSON and Scryfall wrap the card, and only MTGJSON calls its type line `type`.
    let card = payload.get("card").filter(|card| card.is_object());
    let card = card.unwrap_or(payload);
    let line = card.get("type_line").filter(|line| !line.is_null());
    let line = line.or_else(|| card.get("type")).and_then(Value::as_str);
    let line = js::trim(line.unwrap_or_default()).to_lowercase();
    let Some(line) = line.strip_prefix("basic ") else {
        return false;
    };
    let snowless = line.strip_prefix("snow ");
    let is_land = snowless
        .unwrap_or(line)
        .strip_prefix("land \u{2014} ")
        .is_some_and(|land| ["plains", "island", "swamp", "mountain", "forest"].contains(&land));
    let keeps_snow = ["ice", "csp"].contains(&said("setCode").to_lowercase().as_str());
    is_land && !(snowless.is_some() && keeps_snow)
}
