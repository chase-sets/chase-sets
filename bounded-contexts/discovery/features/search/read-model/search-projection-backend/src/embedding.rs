use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use indexmap::IndexSet;
use serde_json::Value;
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use crate::{document::ItemRow, envelope::array, localized::trim_subtitle as trim};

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

pub fn hash(item: &ItemRow, categories: &[&str], fields: &str) -> String {
    let collator = Collator::try_new(locale!("en").into(), CollatorOptions::default())
        .expect("compiled English collation data");
    // Unlike the search weights, this includes text-only aliases even with
    // rollout disabled. Description normalization precedes the shared budget.
    let aliases = sorted_values(&item.resolved_aliases)
        .into_iter()
        .flat_map(array)
        .filter_map(|a| a["aliasText"].as_str())
        .collect();
    let description = truncate(normalize(
        localized(&item.description_i18n, &item.description),
        &collator,
    ));
    let mut sections = Vec::new();
    for (label, values) in [
        ("title", localized(&item.title_i18n, &item.title)),
        (
            "subtitle",
            localized(
                &item.subtitle_i18n,
                item.subtitle.as_deref().unwrap_or_default(),
            ),
        ),
        ("aliases", aliases),
        ("categories", categories.to_vec()),
        ("fields", vec![fields]),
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
    format!("{:x}", Sha256::digest(sections.join("\n").as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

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
