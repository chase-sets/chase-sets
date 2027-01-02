//! Whether Catalog has an Item for a card already that no id of its record leads to: the rules of its
//! provider's profile, one after the other. `provider-duplicate-prevention-resolver.ts`.
use super::{
    Refusal,
    author::filled,
    keys::{self, Pair},
    list,
    profile::small,
    reference::{Records, at, localized, plain, reference_key, replaced},
    source::Revision,
    text,
};
use chase_sets_catalog_api::decisions::{Refused, locale};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashSet;

/// Which keys of an Item a rule looks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Item,
    Product,
}

/// What the rules ask of the projected Items.
#[expect(async_fn_in_trait, reason = "one task runs a promotion")]
pub trait Items: Records {
    /// The Items that have one of these keys, in the order of their ids.
    async fn holders(&mut self, level: Level, keys: &[Pair]) -> Result<Vec<String>, Self::Error>;

    /// An Item with this key of a product.
    async fn holder(&mut self, key: &Pair) -> Result<Option<String>, Self::Error>;

    /// The Items of a language that have all of these fields, the last changed first.
    async fn having(&mut self, language: &str, fields: &Value) -> Result<Vec<String>, Self::Error>;

    /// The last changed draft that has these too, and no key of a product.
    async fn draft(
        &mut self,
        language: &str,
        tags: &Value,
        fields: &Value,
    ) -> Result<Option<String>, Self::Error>;

    /// Which printings of a provider these Items are of, in the order of their ids.
    async fn prints(&mut self, asked: PrintsOf<'_>) -> Result<Vec<Print>, Self::Error>;
}

#[derive(Debug, Clone, Copy)]
pub struct PrintsOf<'a> {
    pub items: &'a [String],
    pub provider: &'a str,
    /// How the keys of printings begin, of an Item and of a product.
    pub begins: [&'a str; 2],
    /// The key of the field that says which art a card has.
    pub art: &'a str,
}

/// `OnePiecePrintIdentityRow`
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Print {
    pub item: String,
    pub items: Vec<String>,
    pub links: Vec<String>,
    pub art: Value,
}

/// What the rules find.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    None,
    Matched(String),
    /// More than one, or one the record disputes: `shouldBlockDuplicatePrevention`. With what
    /// `duplicatePreventionStopDiagnostic` says of it.
    Stopped(Vec<String>, String),
}

/// One record that is looked for.
#[derive(Debug, Clone)]
pub struct Card<'a> {
    pub profile: &'a Value,
    /// The ids of the fields of the profile, by their place in it.
    pub fields: &'a Value,
    provider: String,
    external: String,
    language: String,
    facts: Value,
    /// The type and the id of the record its hierarchy came to.
    reference: Option<(&'a str, &'a str)>,
}

/// What one rule comes to.
enum Step {
    /// It has nothing to go by, or finds nothing: the next one is asked.
    Next,
    End(Verdict),
}

/// Somebody should look, though no Item is known: the rules after it are not asked.
const REVIEW: Step = Step::End(Verdict::None);

impl<'a> Card<'a> {
    /// The record without the ids that its provider gives to other cards too.
    pub fn new(
        profile: &'a Value,
        fields: &'a Value,
        revision: &Revision,
        shared: &HashSet<String>,
        reference: Option<(&'a str, &'a str)>,
    ) -> Result<Self, Refusal> {
        let mut facts = revision.facts().clone();
        let language = locale(text(&facts, "languageCode").unwrap_or_default());
        let language = language.map_err(|Refused(words)| Refusal::plain(words))?;
        facts["languageCode"] = language.clone().into();
        // `normalizeSourceObservationNaturalKeys`, which records made before it have not been through.
        if let Some(code) = text(&facts, "setCode").map(small) {
            facts["setCode"] = code.into();
        }
        if let Some(number) = text(&facts, "cardNumber").map(card_number) {
            facts["cardNumber"] = number.into();
        }
        if !shared.is_empty() {
            let mut kept = Vec::new();
            for of in list(&facts, "externalCatalogItemReferences") {
                let key = keys::Key::Item(Pair::of(of).ok_or(keys::INVALID)?);
                if !shared.contains(&key.identity()?) {
                    kept.push(of.clone());
                }
            }
            facts["externalCatalogItemReferences"] = kept.into();
        }
        Ok(Self {
            profile,
            fields,
            provider: revision.provider.clone(),
            external: revision.external.clone(),
            language,
            facts,
            reference,
        })
    }

    fn rules(&self) -> &'a [Value] {
        list(&self.profile["duplicatePreventionMapping"], "rules")
    }

    fn kind(&self) -> &str {
        text(&self.facts, "kind").unwrap_or_default()
    }

    /// `resolveCatalogProviderDuplicatePrevention`
    pub async fn resolve<R: Items>(&self, reads: &mut R) -> Result<Verdict, R::Error> {
        for rule in self.rules() {
            if let Step::End(verdict) = self.evaluate(rule, reads).await? {
                return Ok(verdict);
            }
        }
        Ok(Verdict::None)
    }

    async fn evaluate<R: Items>(&self, rule: &Value, reads: &mut R) -> Result<Step, R::Error> {
        let kind = text(rule, "matchKind").unwrap_or_default();
        let is_kind = text(rule, "normalizedKind") == Some(self.kind());
        let found = match kind {
            "exact-external-catalog-item-reference" | "exact-external-product-reference" => {
                let (level, member) = match kind {
                    "exact-external-product-reference" => {
                        (Level::Product, "externalProductReferences")
                    }
                    _ => (Level::Item, "externalCatalogItemReferences"),
                };
                let keys = unique(list(&self.facts, member));
                if keys.is_empty() {
                    return Ok(Step::Next);
                }
                reads.holders(level, &keys).await?
            }
            "source-observation-link" => {
                let external = keys::link_key(&self.language, &self.external)?;
                let link = written(&self.provider, &external);
                reads.holder(&link).await?.into_iter().collect()
            }
            "deterministic-pokemon-card-field-match"
            | "deterministic-magic-catalog-item-field-match"
            | "deterministic-one-piece-catalog-item-field-match" => {
                if !is_kind {
                    return Ok(Step::Next);
                }
                let Some(found) = self.fielded(rule, &rule["referenceRecord"], reads).await? else {
                    return Ok(Step::Next);
                };
                let guard = rule.get("printIdentity").filter(|guard| !guard.is_null());
                let guard = guard.filter(|_| self.is_print() && !found.is_empty());
                let Some(guard) = guard else {
                    return Ok(self.ruled(rule, found));
                };
                let mut disputes = self.disputes(guard, &found, reads).await?;
                // The other printings of the card share all that is printed, and each is an Item.
                let is_other =
                    |id: &String| disputes.iter().any(|of| of.is_other && of.item == *id);
                let found: Vec<String> = found.into_iter().filter(|id| !is_other(id)).collect();
                disputes.retain(|of| !of.is_other);
                if !disputes.is_empty() {
                    let words = self.contradiction(&disputes);
                    return Ok(Step::End(Verdict::Stopped(found, words)));
                }
                return Ok(self.ruled(rule, found));
            }
            "partial-draft-pokemon-card-field-match" => {
                let Some(fields) = self.fields(rule).filter(|_| is_kind) else {
                    return Ok(Step::Next);
                };
                let tags = list(rule, "requiredTags").iter();
                let tags: Value = tags.filter_map(|tag| self.tag(tag)).collect();
                let draft = reads.draft(&self.language, &tags, &fields.into()).await?;
                draft.into_iter().collect()
            }
            "sealed-product-match" => {
                let form = said(
                    &self.facts,
                    text(rule, "productFormPath").unwrap_or_default(),
                );
                let is_sealed = form.is_some_and(|form| {
                    let forms = list(rule, "sealedValues");
                    forms.contains(&form.into())
                });
                if !is_kind || !is_sealed {
                    return Ok(Step::Next);
                }
                if self.kind() != "magic-sealed-product" || list(rule, "fieldMatches").is_empty() {
                    return Ok(REVIEW);
                }
                let set =
                    json!({ "typeKey": "set", "keyPath": "setName", "targetFieldKey": "set" });
                let Some(found) = self.fielded(rule, &set, reads).await? else {
                    return Ok(Step::Next);
                };
                found
            }
            "barcode-gtin-match" => {
                let paths = list(rule, "barcodePaths").iter().filter_map(Value::as_str);
                let is_told = { paths }.any(|path| said(&self.facts, path).is_some());
                return Ok(if is_told { REVIEW } else { Step::Next });
            }
            _ => {
                let bridges = list(rule, "bridgeReferenceProviderKeys");
                let keys = unique(list(&self.facts, "externalCatalogItemReferences"));
                let is_told = keys
                    .iter()
                    .any(|key| bridges.contains(&json!(key.provider)));
                return Ok(if is_told { REVIEW } else { Step::Next });
            }
        };
        let step = self.ruled(rule, found);
        // Another rule can lead to an Item that is another printing of the card.
        if let (Step::End(Verdict::Matched(id)), Some(guard)) = (&step, self.guard()) {
            let found = std::slice::from_ref(id);
            if self.is_print() {
                let disputes = self.disputes(guard, found, reads).await?;
                if !disputes.is_empty() {
                    let words = self.contradiction(&disputes);
                    return Ok(Step::End(Verdict::Stopped(found.to_vec(), words)));
                }
            }
        }
        Ok(step)
    }

    fn ruled(&self, rule: &Value, found: Vec<String>) -> Step {
        let mut found = texts(found);
        Step::End(match found.len() {
            0 => return Step::Next,
            1 => Verdict::Matched(found.remove(0)),
            _ => {
                let words = self.ambiguous(rule, &found);
                Verdict::Stopped(found, words)
            }
        })
    }

    /// `ambiguousDiagnosticText`, or what is said where the profile leaves it to a person.
    fn ambiguous(&self, rule: &Value, found: &[String]) -> String {
        let key = text(rule, "ruleKey").unwrap_or_default();
        let policy = &self.profile["duplicatePreventionMapping"]["ambiguousCandidatePolicy"];
        if policy == "review-only" {
            let found = found.join(", ");
            return format!(
                "Duplicate-prevention rule '{key}' needs review before promotion: candidate Catalog Items {found}."
            );
        }
        let by_rule = format!("duplicate-prevention rule '{key}'");
        let by = match text(rule, "matchKind").unwrap_or_default() {
            "exact-external-catalog-item-reference" => "external catalog item references",
            "deterministic-pokemon-card-field-match" => "deterministic card evidence",
            "deterministic-magic-catalog-item-field-match" => {
                "deterministic Magic identity evidence"
            }
            "deterministic-one-piece-catalog-item-field-match" => {
                "deterministic One Piece identity evidence"
            }
            _ => &by_rule,
        };
        format!("Multiple Catalog Items match this Source Observation's {by}.")
    }

    /// `onePiecePrintContradiction`
    fn contradiction(&self, disputes: &[Dispute]) -> String {
        let Pair { provider, external } = written(&self.provider, &self.external);
        let told: Vec<&str> = disputes.iter().map(|of| of.words.as_str()).collect();
        let told = told.join("; ");
        format!("Review before promoting {provider} {external}: {told}.")
    }

    fn is_print(&self) -> bool {
        self.kind() == "one-piece-card-print"
    }

    /// `onePiecePrintIdentityGuard`
    fn guard(&self) -> Option<&'a Value> {
        self.rules().iter().find_map(|rule| {
            let is_it = rule["matchKind"] == "deterministic-one-piece-catalog-item-field-match";
            let guard = rule.get("printIdentity").filter(|guard| !guard.is_null());
            guard.filter(|_| is_it)
        })
    }

    /// The Items with the fields of a rule that point at the card's own Set.
    async fn fielded<R: Items>(
        &self,
        rule: &Value,
        reference: &Value,
        reads: &mut R,
    ) -> Result<Option<Vec<String>>, R::Error> {
        let of = text(reference, "typeKey").unwrap_or_default();
        let record = match self.reference {
            Some((own, id)) if own == of => Some(id.to_owned()),
            _ => {
                let path = text(reference, "keyPath").unwrap_or_default();
                let key = said(&self.facts, path).map(|name| reference_key(&name));
                match key.filter(|key| !key.is_empty()) {
                    None => None,
                    Some(key) => reads.keyed(of, &key, false).await?,
                }
            }
        };
        let Some(record) = record else {
            return Ok(None);
        };
        let field = text(reference, "targetFieldKey").and_then(|key| text(self.fields, key));
        let Some((mut fields, field)) = self.fields(rule).zip(field) else {
            return Ok(Some(Vec::new()));
        };
        fields.push(json!({ "fieldId": field, "value": { "referenceId": record } }));
        let former = self.formerly(rule, &fields);
        let mut found = reads.having(&self.language, &fields.into()).await?;
        if let Some(former) = former {
            found.extend(reads.having(&self.language, &former.into()).await?);
        }
        Ok(Some(texts(found)))
    }

    /// The fields of an Item made before its print was called Unlimited, which is still that print.
    /// `formerPokemonCardVariantLabel`
    fn formerly(&self, rule: &Value, fields: &[Value]) -> Option<Vec<Value>> {
        if rule["matchKind"] != "deterministic-pokemon-card-field-match" {
            return None;
        }
        let former = match text(&self.facts, "cardVariantLabel")? {
            "Unlimited" => "Standard Set",
            "Unlimited Foil" => "Standard Set Foil",
            _ => return None,
        };
        let mut matches = list(rule, "fieldMatches").iter();
        let index = matches.position(|of| of["valuePath"] == "cardVariantLabel")?;
        let mut fields = fields.to_vec();
        fields.get_mut(index)?["value"] = former.into();
        Some(fields)
    }

    /// `fieldValuesForRule`. None if one of them is not there: the others would match more.
    fn fields(&self, rule: &Value) -> Option<Vec<Value>> {
        let one = |of: &Value| {
            let value = at(&self.facts, text(of, "valuePath")?);
            let value = value.filter(|value| !value.is_null())?;
            let id = text(of, "fieldKey").and_then(|key| text(self.fields, key));
            let is_localized = of["valueTransform"] == "localized-text";
            let written = value.as_str().filter(|_| is_localized).map(localized);
            let value = written.unwrap_or_else(|| value.clone());
            Some(json!({ "fieldId": id?, "value": value }))
        };
        list(rule, "fieldMatches").iter().map(one).collect()
    }

    /// `tagValueForRule`
    fn tag(&self, rule: &Value) -> Option<Value> {
        match text(rule, "kind")? {
            "profile-provider-key" => self.profile.get("providerKey").cloned(),
            "static" => {
                let tag = text(rule, "value").filter(|tag| !tag.is_empty());
                tag.map(Value::from)
            }
            _ => {
                let template = text(rule, "template").filter(|template| !template.is_empty())?;
                let mut tag = template.to_owned();
                for (key, path) in rule["values"].as_object()? {
                    let value = path.as_str().and_then(|path| said(&self.facts, path));
                    tag = replaced(&tag, &format!("{{{key}}}"), &value.unwrap_or_default());
                }
                Some(tag.into())
            }
        }
    }

    /// `onePiecePrintIdentityDisputes`: the Items that may be another printing than this.
    async fn disputes<R: Items>(
        &self,
        guard: &Value,
        items: &[String],
        reads: &mut R,
    ) -> Result<Vec<Dispute>, R::Error> {
        let own = written(&self.provider, &self.external);
        let begins = small(text(guard, "referenceKeyPrefix").unwrap_or_default());
        let art_key = text(guard, "artVariantFieldKey").unwrap_or_default();
        let link = |key: &str| -> Result<String, Refusal> {
            Ok(keys::link_key(&self.language, key)?.to_lowercase())
        };
        let own_link = link(&self.external)?;
        let begins_link = link(&begins)?;
        // The key of the card's plain printing, which the key of every other one goes on from.
        let variant = text(&self.facts, "cardVariantKey").filter(|key| !key.is_empty());
        let card = match variant {
            None => own.external.clone(),
            Some(variant) => {
                let units: Vec<u16> = own.external.encode_utf16().collect();
                let kept = units.len().saturating_sub(js::length(variant) + 1);
                String::from_utf16_lossy(&units[..kept])
            }
        };
        let card_link = link(&card)?;
        let asked = PrintsOf {
            items,
            provider: &own.provider,
            begins: [&begins, &begins_link],
            art: art_key,
        };
        let is_printing = |key: &String, card: &str| {
            key.strip_prefix(card)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
        };
        let dispute = |print: Print| {
            let Print {
                item,
                items,
                links,
                art,
            } = print;
            let Pair { provider, external } = &own;
            let others = items.iter().filter(|key| *key != external);
            let others = others.chain(links.iter().filter(|key| **key != own_link));
            let others: Vec<&str> = others.map(String::as_str).collect();
            if !others.is_empty() {
                let is_other = others.len() == items.len() + links.len()
                    && items.iter().all(|key| is_printing(key, &card))
                    && links.iter().all(|key| is_printing(key, &card_link));
                let others = others.join(", ");
                return Some(Dispute {
                    words: format!(
                        "Catalog Item {item} holds {provider} print {others}, not {external}"
                    ),
                    item,
                    is_other,
                });
            }
            let is_known = !items.is_empty() || !links.is_empty();
            if is_known || (art.is_null() && variant.is_none()) {
                return None;
            }
            let says = match art.is_null() {
                true => "does not say which printing it is and".to_owned(),
                false => format!("records {art_key} {} but", js::stringify(&art)),
            };
            Some(Dispute {
                words: format!(
                    "Catalog Item {item} {says} holds no {provider} print reference, so the printed fields cannot show it is {external}; link its {provider} card reference to reuse it"
                ),
                item,
                is_other: false,
            })
        };
        let prints = reads.prints(asked).await?;
        Ok(prints.into_iter().filter_map(dispute).collect())
    }
}

struct Dispute {
    item: String,
    /// Whether every key of the Item is of another printing of the same card.
    is_other: bool,
    /// Why it may be another one than the record's.
    words: String,
}

/// `uniqueStrings`
fn texts(found: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let is_new = |id: &String| {
        let key = small(id);
        !key.is_empty() && seen.insert(key)
    };
    found.into_iter().filter(is_new).collect()
}

/// `normalizeExternalReferenceKeys`: as the projection of Items writes a key.
fn written(provider: &str, external: &str) -> Pair {
    Pair {
        provider: small(provider),
        external: small(external),
    }
}

fn unique(references: &[Value]) -> Vec<Pair> {
    let mut seen = HashSet::new();
    let keys = references.iter().filter_map(Pair::of);
    let keys = keys.map(|key| written(&key.provider, &key.external));
    let keys = keys.filter(|key| !key.provider.is_empty() && !key.external.is_empty());
    keys.filter(|key| seen.insert(key.clone())).collect()
}

/// `stringAtPath`
fn said(facts: &Value, path: &str) -> Option<String> {
    filled(&plain(at(facts, path)?)?).map(str::to_owned)
}

/// `normalizeCardNumber`
fn card_number(number: &str) -> String {
    let number = js::trim(number);
    let is_number = !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit());
    let short = number.trim_start_matches('0');
    match short {
        _ if !is_number => number,
        "" => "0",
        short => short,
    }
    .to_owned()
}

#[cfg(test)]
mod tests;
