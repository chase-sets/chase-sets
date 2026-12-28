//! The text one search row's embedding is made from, and its hash. The row keeps
//! the hash, so an upsert that changes the text drops the vector made from the old.

use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use indexmap::IndexSet;
use serde_json::Value;
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use crate::{envelope::array, localized::trim_subtitle as trim};

/// What the text is made from, as an item or its stored search row holds it.
#[derive(Debug, Clone, Copy)]
pub struct Source<'a> {
    pub title_i18n: &'a Value,
    pub title: &'a str,
    pub subtitle_i18n: &'a Value,
    pub subtitle: &'a str,
    pub description_i18n: &'a Value,
    pub description: &'a str,
    pub resolved_aliases: &'a Value,
    pub categories: &'a [&'a str],
    pub fields: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Document {
    pub text: String,
    pub hash: String,
}

fn sorted_values(map: &Value) -> Vec<&Value> {
    let mut pairs: Vec<_> = map.as_object().into_iter().flatten().collect();
    pairs.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    pairs.into_iter().map(|(_, v)| v).collect()
}

fn localized<'a>(map: &'a Value, fallback: &'a str) -> Vec<&'a str> {
    sorted_values(&map["values"])
        .into_iter()
        .filter_map(Value::as_str)
        .chain([fallback])
        .collect()
}

fn normalize<'a>(
    values: impl IntoIterator<Item = &'a str>,
    collator: &CollatorBorrowed<'_>,
) -> Vec<String> {
    let unique: IndexSet<_> = values
        .into_iter()
        .map(|s| trim(&s.nfkc().collect::<String>()).to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    let mut result: Vec<_> = unique.into_iter().collect();
    result.sort_by(|a, b| collator.compare(a, b));
    result
}

fn truncate(values: Vec<String>) -> Vec<String> {
    let mut remaining = 4000;
    let mut result = Vec::new();
    for value in values {
        if remaining == 0 {
            break;
        }
        let next: String = value.chars().take(remaining).collect();
        remaining -= next.chars().count();
        result.push(next);
    }
    result
}

pub fn document(source: &Source<'_>) -> Document {
    let collator = Collator::try_new(locale!("en").into(), CollatorOptions::default())
        .expect("compiled English collation data");
    // Unlike the search weights, this includes text-only aliases even with
    // rollout disabled. Description normalization precedes the shared budget.
    let aliases = sorted_values(source.resolved_aliases)
        .into_iter()
        .flat_map(array)
        .filter_map(|a| a["aliasText"].as_str())
        .collect();
    let description = truncate(normalize(
        localized(source.description_i18n, source.description),
        &collator,
    ));
    let mut sections = Vec::new();
    for (label, values) in [
        ("title", localized(source.title_i18n, source.title)),
        ("subtitle", localized(source.subtitle_i18n, source.subtitle)),
        ("aliases", aliases),
        ("categories", source.categories.to_vec()),
        ("fields", vec![source.fields]),
        (
            "description",
            description.iter().map(String::as_str).collect(),
        ),
    ] {
        let strings = normalize(values, &collator);
        if !strings.is_empty() {
            sections.push(format!("{label}: {}", strings.join(" | ")));
        }
    }
    let text = sections.join("\n");
    let hash = format!("{:x}", Sha256::digest(text.as_bytes()));
    Document { text, hash }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_document_names_each_section_it_has_text_for() {
        let made = |aliases: Value| {
            document(&Source {
                title_i18n: &json!({"values": {"ja": "リザードン", "en": "Charizard", "fr": 7}}),
                title: " Charizard ",
                subtitle_i18n: &Value::Null,
                subtitle: "",
                description_i18n: &json!(["not a map"]),
                description: "Spits fire.",
                resolved_aliases: &aliases,
                categories: &["Pokémon", "Cards"],
                fields: "4/102 Rare Holo",
            })
        };
        let aliases = json!({
            "fr": [{"aliasText": "Dracaufeu"}, {"aliasText": null}, null],
            "de": "not a list",
        });
        let text = "title: Charizard | リザードン\naliases: Dracaufeu\ncategories: Cards | Pokémon\n\
            fields: 4/102 Rare Holo\ndescription: Spits fire.";
        assert_eq!(made(aliases).text, text);
        // An item whose source row is gone has no aliases.
        let without = made(Value::Null);
        assert_eq!(without.text, text.replace("aliases: Dracaufeu\n", ""));
        assert_eq!(
            without.hash,
            format!("{:x}", Sha256::digest(without.text.as_bytes()))
        );
    }

    #[test]
    fn compatibility_normalize_and_budget_code_points_across_locales() {
        let collator = Collator::try_new(locale!("en").into(), CollatorOptions::default()).unwrap();
        assert_eq!(
            normalize(["Z", "Ｆｏｉｌ", "Foil", " É "], &collator),
            ["É", "Foil", "Z"]
        );
        let text = "𠀀".repeat(3999);
        assert_eq!(
            truncate(vec![text.clone(), "猫犬".into(), "x".into()]),
            [text, "猫".into()]
        );
    }
}
