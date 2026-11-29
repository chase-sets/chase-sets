use crate::query::{SuggestionQuery, Vocabulary, js_whitespace, normalize_word};
use serde_json::Value;
#[cfg(any(feature = "native-postgres", test))]
use std::sync::LazyLock;

#[cfg(any(feature = "native-postgres", test))]
static DEFAULT: LazyLock<Vocabulary> = LazyLock::new(|| {
    let document = serde_json::from_str(include_str!(
        "../../../domain/query-vocabulary-default.json"
    ))
    .expect("checked-in default vocabulary must be JSON");
    decode_stored_vocabulary(&document).expect("checked-in default vocabulary must be valid")
});

/// A row from the restricted active-candidates view, ordered by the database
/// using the same precedence as the Platform Policy read model.
#[cfg(any(feature = "native-postgres", test))]
pub(crate) struct Candidate {
    pub value: String,
    pub from_ms: i64,
    pub until_ms: Option<i64>,
}

#[cfg(any(feature = "native-postgres", test))]
pub(crate) fn resolve_at(
    candidates: &[Candidate],
    at_ms: i64,
) -> Result<Vocabulary, InvalidVocabulary> {
    let Some(candidate) = candidates
        .iter()
        .find(|row| row.from_ms <= at_ms && row.until_ms.is_none_or(|until_ms| at_ms < until_ms))
    else {
        return Ok(DEFAULT.clone());
    };
    let document = serde_json::from_str(&candidate.value).map_err(|_| InvalidVocabulary)?;
    decode_stored_vocabulary(&document)
}

/// An invalid stored document is an error, never an empty vocabulary or the default.
#[derive(Debug, Eq, PartialEq)]
pub struct InvalidVocabulary;

pub fn decode_stored_vocabulary(document: &Value) -> Result<Vocabulary, InvalidVocabulary> {
    let fields = document.as_object().ok_or(InvalidVocabulary)?;
    let expansions = fields
        .get("expansions")
        .and_then(Value::as_object)
        .ok_or(InvalidVocabulary)?;
    if fields.len() != 1 || expansions.len() > 200 {
        return Err(InvalidVocabulary);
    }
    expansions
        .iter()
        .map(|(key, value)| {
            let text = value.as_str().ok_or(InvalidVocabulary)?;
            // JS measures the stored expansion in UTF-16 units, but word lengths in code points.
            if !SuggestionQuery::is_vocabulary_key(key) || text.encode_utf16().count() > 200 {
                return Err(InvalidVocabulary);
            }
            let normalized = normalize_word(text).to_lowercase();
            let mut words = normalized.split(' ').filter(|word| !word.is_empty());
            if !(1..=6).contains(&words.clone().count())
                || words.any(|word| word.chars().count() > 32)
                || normalized == *key
            {
                return Err(InvalidVocabulary);
            }
            Ok((key.clone(), text.trim_matches(js_whitespace).to_owned()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn selects_the_first_effective_revision_and_only_defaults_when_none_covers_the_instant() {
        let candidate = |value: Value, from_ms, until_ms| Candidate {
            value: value.to_string(),
            from_ms,
            until_ms,
        };
        let candidates = [
            candidate(json!({"expansions": {}}), 40, None),
            candidate(json!({"expansions": {"zard": 17}}), 30, Some(40)),
            candidate(
                json!({"expansions": {"zard": "shiny charizard"}}),
                20,
                Some(30),
            ),
            candidate(json!({"expansions": {"zard": "charizard"}}), 20, Some(30)),
            candidate(json!({"expansions": {"zard": "charizard"}}), 10, Some(17)),
        ];
        for instant in [0, 17, 19] {
            assert_eq!(resolve_at(&candidates, instant).unwrap(), *DEFAULT);
        }
        assert_eq!(resolve_at(&candidates, 10).unwrap()["zard"], "charizard");
        assert_eq!(
            resolve_at(&candidates, 20).unwrap()["zard"],
            "shiny charizard"
        );
        assert_eq!(resolve_at(&candidates, 30), Err(InvalidVocabulary));
        assert!(resolve_at(&candidates, 40).unwrap().is_empty());
    }

    #[test]
    fn distinguishes_valid_empty_trimmed_and_malformed_documents() {
        #[derive(serde::Deserialize)]
        struct Case {
            document: Value,
            expected: Option<Vocabulary>,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../../domain/query-vocabulary-parity.fixture.json"
        ))
        .unwrap();
        for case in cases {
            assert_eq!(
                decode_stored_vocabulary(&case.document),
                case.expected.ok_or(InvalidVocabulary)
            );
        }
    }

    #[test]
    fn expansion_size_uses_utf16_but_word_length_uses_code_points() {
        for (padding, valid) in [(98, true), (99, false)] {
            let expansion = format!("word{}", "😀".repeat(padding));
            assert_eq!(
                decode_stored_vocabulary(&json!({"expansions":{"sq":expansion}})).is_ok(),
                valid
            );
        }
        for (n, valid) in [(32, true), (33, false)] {
            assert_eq!(
                decode_stored_vocabulary(&json!({"expansions":{"sq":"𠮷".repeat(n)}})).is_ok(),
                valid
            );
        }
    }
}
