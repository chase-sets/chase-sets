//! Which marketplace products each variant of a card is: `tcgdexCardReferencesByVariant` and
//! `promotion/provider-external-reference-extractor.ts`. TCGdex names them, and nobody else is asked.
use super::variants::{Rank, Rules, Variant, is_detailed};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{is_truthy, list, text};
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// A provider, and what it calls the product.
pub type Reference = (String, String);

/// How TCGplayer sells a variant that has no product of its own.
const SHARED: [(&str, &str); 4] = [
    ("holofoil", "foil"),
    ("1st-edition", "1st-edition"),
    ("error-red-cheeks-1st-edition", "1st-edition"),
    ("reverse-holo", "reverse-holofoil"),
];
const PRODUCT: &str = "product:";

/// Those of each variant, at most one for each provider.
pub fn by_variant(
    profile: &Value,
    card: &Value,
    printed: &[Variant],
    language: &str,
) -> Vec<Vec<Reference>> {
    let rules = list(&profile["externalReferenceExtractionRules"], "rules").iter();
    let rules = rules.filter(|rule| rule["target"] == "catalog-item-reference");
    let rules: Vec<&Value> = rules.collect();
    let mut providers: Vec<&str> = Vec::new();
    for rule in &rules {
        let provider = text(rule, "providerKey").unwrap_or_default();
        if !providers.contains(&provider) {
            providers.push(provider);
        }
    }
    let names_of = Rules::of(profile);
    let versions = names_of.versions(card);
    let special_holo = names_of.only_holo(card).map(|_| names_of.key("holo"));
    let is_error = |key: &str| key.starts_with("error-") || key == "shadowless-red-cheeks";
    let mut ordinary_products = HashSet::new();
    let mut red_cheeks = Vec::new();
    let mut found: Vec<Vec<Reference>> = Vec::new();
    for variant in printed {
        let names = names(profile, variant);
        let read = |of: &Value| extracted(&rules, of, &names, language);
        let own = versions.iter().filter(|version| version.key == variant.key);
        let own: Vec<_> = own.collect();
        let rank = own.iter().map(|version| version.rank).min();
        let is_oversized = rank == Some(Rank::Oversized);
        let of_versions: Vec<Reference> = own
            .iter()
            .filter(|version| Some(version.rank) == rank && !is_oversized)
            .flat_map(|version| read(version.detail))
            .collect();
        let is_own_print = variant.source.as_deref().is_some_and(is_detailed)
            || special_holo.as_ref() == Some(&variant.key);
        let of_card = match is_oversized || is_own_print {
            true => Vec::new(),
            false => read(card),
        };
        let mut references = Vec::new();
        for provider in &providers {
            let of = |all: &[Reference]| {
                let of = all.iter().filter(|(of, _)| of == provider);
                of.map(|(_, key)| key.clone()).collect::<HashSet<_>>()
            };
            let mut keys = of(&of_versions);
            if keys.is_empty() {
                keys = of(&of_card);
            }
            // A version with several products names none of them.
            if let (1, Some(key)) = (keys.len(), keys.into_iter().next()) {
                references.push(((*provider).to_owned(), key));
            }
        }
        if !is_error(&variant.key) {
            ordinary_products.extend(references.iter().cloned());
        } else if variant.key == "shadowless-red-cheeks" {
            red_cheeks.clone_from(&references);
        }
        found.push(references);
    }

    // An error never displaces an ordinary print. Only TCGplayer splits Red Cheeks by edition.
    let mut taken = HashSet::new();
    for (variant, references) in printed.iter().zip(&mut found) {
        if is_error(&variant.key) {
            references.retain(|reference| {
                !ordinary_products.contains(reference)
                    && (variant.key != "error-red-cheeks-1st-edition"
                        || reference.0 == "tcgplayer"
                        || !red_cheeks.contains(reference))
            });
        }
        for (provider, key) in references {
            if provider == "tcgplayer" && !taken.insert(key.clone()) {
                let printing = SHARED.iter().find(|(of, _)| *of == variant.key);
                if let Some((_, printing)) = printing {
                    let product = key.get(PRODUCT.len()..).unwrap_or_default();
                    *key = format!("{PRODUCT}{product}:{printing}");
                }
            }
        }
    }

    // `dropRepeatedCatalogItemReferencesAcrossVariants`
    let mut counts: HashMap<Reference, usize> = HashMap::new();
    for reference in found.iter().flatten() {
        *counts.entry(reference.clone()).or_default() += 1;
    }
    for references in &mut found {
        references.retain(|reference| counts[reference] == 1);
    }
    found
}

/// `pricingKeysForVariant`
fn names<'a>(profile: &'a Value, variant: &'a Variant) -> Vec<&'a str> {
    let Some(rule) = Rules::of(profile).of_key(&variant.key) else {
        let source = variant.source.as_deref();
        return std::iter::once(variant.key.as_str())
            .chain(source)
            .collect();
    };
    let of = |member| list(rule, member).iter().filter_map(Value::as_str);
    let own = std::iter::once(variant.key.as_str());
    of("pricingKeys")
        .chain(own)
        .chain(of("sourceKeys"))
        .collect()
}

/// `extractCatalogProviderExternalReferences` for Catalog Items.
fn extracted(rules: &[&Value], of: &Value, names: &[&str], language: &str) -> Vec<Reference> {
    let mut references = Vec::new();
    for rule in rules {
        let languages = rule.get("languageCodes").and_then(Value::as_array);
        let is_it = |code: &Value| {
            let code = code.as_str().unwrap_or_default();
            js::trim(code).to_lowercase() == language
        };
        if languages.is_some_and(|codes| !codes.iter().any(is_it)) {
            continue;
        }
        let mut ids = Vec::new();
        for container in containers(rule, of, names) {
            gather(rule, container, &mut ids);
        }
        let provider = text(rule, "providerKey").unwrap_or_default();
        let prefix = text(rule, "externalKeyPrefix").unwrap_or_default();
        for id in ids {
            let id = js::trim(&id).to_lowercase();
            let key = match id.starts_with(prefix) {
                true => id,
                false => format!("{prefix}{id}"),
            };
            let reference = (provider.to_owned(), key);
            if !reference.1.starts_with("sku:") && !references.contains(&reference) {
                references.push(reference);
            }
        }
    }
    references
}

/// `containersForRule`: the places of a record where a rule looks for a product.
fn containers<'a>(rule: &Value, of: &'a Value, names: &[&str]) -> Vec<&'a Value> {
    let mut containers = vec![of];
    let there = |of: &'a Value, member: &str| of.get(member).filter(|value| !value.is_null());
    let said = |member| list(rule, member).iter().filter_map(Value::as_str);
    containers.extend(said("containerKeys").filter_map(|name| there(of, name)));
    let is_by_variant = rule["pricingScope"] == "by-variant";
    for name in said("pricingRootKeys") {
        let root = there(of, name).or_else(|| there(of.get("pricing")?, name));
        let Some(root) = root.filter(|root| is_truthy(root)) else {
            continue;
        };
        containers.push(root);
        let own = names.iter().filter(|_| is_by_variant);
        containers.extend(own.filter_map(|name| there(root, name)));
    }
    containers
}

/// `candidatesFromValue`
fn gather(rule: &Value, of: &Value, ids: &mut Vec<String>) {
    let clean = |value: &Value| {
        let text = match value {
            Value::String(text) => js::trim(text).to_owned(),
            Value::Number(_) => js::stringify(value),
            _ => String::new(),
        };
        (!text.is_empty()).then_some(text)
    };
    match of {
        Value::Array(entries) => entries.iter().for_each(|entry| gather(rule, entry, ids)),
        Value::Object(record) => {
            let members = ["valueKeys", "recordIdKeys"].into_iter();
            let members = members
                .flat_map(|of| list(rule, of))
                .filter_map(Value::as_str);
            ids.extend(members.filter_map(|member| clean(record.get(member)?)));
        }
        value => ids.extend(clean(value)),
    }
}
