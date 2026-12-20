//! `parseSelectedOptions` and `derivePricingCatalogProductKey` from
//! `price-signals/integrations/catalog/projection.ts`.
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::cmp::Ordering;

/// `parseSelectedOptions`: the array's object entries whose `dimensionId` and
/// `optionId` are strings that are not blank, kept untrimmed in order;
/// anything else is no entries.
pub fn selected_options(value: Option<&Value>) -> Vec<(String, String)> {
    let Some(Value::Array(entries)) = value else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(|entry| {
            let entry = entry.as_object()?;
            let text = |key| match entry.get(key) {
                Some(Value::String(s)) if !js::trim(s).is_empty() => Some(s.clone()),
                _ => None,
            };
            Some((text("dimensionId")?, text("optionId")?))
        })
        .collect()
}

/// `derivePricingCatalogProductKey(catalogItemId, selectedOptions)`: the
/// trimmed pairs sorted by `localeCompare` on the dimension, then the option.
/// `None` when two or more entries carry a character outside the identifier
/// set whose ICU root order `collate` reproduces.
pub fn product_key(item: &str, selected: &[(String, String)]) -> Option<String> {
    let mut entries: Vec<(&str, &str)> = selected
        .iter()
        .map(|(dimension, option)| (js::trim(dimension), js::trim(option)))
        .filter(|(dimension, option)| !dimension.is_empty() && !option.is_empty())
        .collect();
    if entries.len() >= 2
        && !entries
            .iter()
            .all(|(dimension, option)| collatable(dimension) && collatable(option))
    {
        return None;
    }
    entries.sort_by(|left, right| collate(left.0, right.0).then_with(|| collate(left.1, right.1)));
    let pairs: Vec<String> = entries
        .iter()
        .map(|(dimension, option)| format!("{dimension}:{option}"))
        .collect();
    Some(format!("{item}::{}", pairs.join("|")))
}

fn collatable(s: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// ICU's root collation, as V8's `localeCompare` applies it, over
/// `[_0-9A-Za-z-]`: primary weights `_`, `-`, digits, then letters without
/// case (a shorter prefix first), then case, lowercase before uppercase.
fn collate(left: &str, right: &str) -> Ordering {
    let primary = |b: u8| match b {
        b'_' => 0,
        b'-' => 1,
        b'0'..=b'9' => 2 + (b - b'0'),
        _ => 12 + (b.to_ascii_lowercase() - b'a'),
    };
    left.bytes()
        .map(primary)
        .cmp(right.bytes().map(primary))
        .then_with(|| {
            left.bytes()
                .map(|b| b.is_ascii_uppercase())
                .cmp(right.bytes().map(|b| b.is_ascii_uppercase()))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Generated with the incumbent's `parseSelectedOptions` and
    /// `derivePricingCatalogProductKey` under Node 24.
    #[test]
    fn matches_the_incumbent_key_and_options() {
        for (value, key) in [
            (json!(null), "ci_1::"),
            (json!([]), "ci_1::"),
            (json!("x"), "ci_1::"),
            (
                json!([{"dimensionId": " finish ", "optionId": " Foil "}]),
                "ci_1::finish:Foil",
            ),
            (
                json!([
                    {"dimensionId": "Language", "optionId": "en"},
                    {"dimensionId": "finish", "optionId": "foil"},
                    {"dimensionId": "condition", "optionId": "NM"}
                ]),
                "ci_1::condition:NM|finish:foil|Language:en",
            ),
            (
                json!([
                    {"dimensionId": "a", "optionId": "B"},
                    {"dimensionId": "a", "optionId": "b"},
                    {"dimensionId": "A", "optionId": "a"}
                ]),
                "ci_1::a:b|a:B|A:a",
            ),
            (
                json!([
                    {"dimensionId": "d-1", "optionId": "x"},
                    {"dimensionId": "d_1", "optionId": "x"},
                    {"dimensionId": "d1", "optionId": "x"},
                    {"dimensionId": "d", "optionId": "x"},
                    {"dimensionId": "dA", "optionId": "x"}
                ]),
                "ci_1::d:x|d_1:x|d-1:x|d1:x|dA:x",
            ),
            (
                json!([
                    {"dimensionId": "dim_01JA", "optionId": "opt_9"},
                    {"dimensionId": "dim_01J9", "optionId": "opt_10"},
                    {"dimensionId": "dim_01JA", "optionId": "opt_10"}
                ]),
                "ci_1::dim_01J9:opt_10|dim_01JA:opt_10|dim_01JA:opt_9",
            ),
            (
                json!([
                    {"dimensionId": "", "optionId": "x"},
                    {"dimensionId": "d", "optionId": "  "},
                    {"dimensionId": 5, "optionId": "x"},
                    null,
                    3,
                    ["d", "x"],
                    {"dimensionId": "k", "optionId": "v", "extra": 1}
                ]),
                "ci_1::k:v",
            ),
            (
                json!([
                    {"dimensionId": "z", "optionId": "1"},
                    {"dimensionId": "Z", "optionId": "1"},
                    {"dimensionId": "-", "optionId": "1"},
                    {"dimensionId": "_", "optionId": "1"},
                    {"dimensionId": "9", "optionId": "1"}
                ]),
                "ci_1::_:1|-:1|9:1|z:1|Z:1",
            ),
        ] {
            let selected = selected_options(Some(&value));
            assert_eq!(
                product_key("ci_1", &selected).as_deref(),
                Some(key),
                "{value}"
            );
        }
        // The stored options keep their untrimmed text.
        assert_eq!(
            selected_options(Some(
                &json!([{"dimensionId": " finish ", "optionId": " Foil "}])
            )),
            [(" finish ".to_owned(), " Foil ".to_owned())]
        );
    }

    #[test]
    fn an_order_outside_the_identifier_set_is_not_guessed() {
        let pairs = |items: &[(&str, &str)]| -> Vec<(String, String)> {
            items
                .iter()
                .map(|(d, o)| ((*d).to_owned(), (*o).to_owned()))
                .collect()
        };
        assert_eq!(
            product_key("ci_1", &pairs(&[("a", "b"), ("c", "d e")])),
            None
        );
        assert_eq!(
            product_key("ci_1", &pairs(&[("caf\u{e9}", "b"), ("c", "d")])),
            None
        );
        // One entry needs no comparison.
        assert_eq!(
            product_key("ci_1", &pairs(&[("caf\u{e9}", "d e")])).as_deref(),
            Some("ci_1::caf\u{e9}:d e")
        );
    }
}
