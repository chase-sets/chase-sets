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
    let expansions = judge_vocabulary(document).map_err(|_| InvalidVocabulary)?;
    Ok(expansions.into_iter().collect())
}

/// `decodeQueryVocabulary`: each word and what is searched beside it, in the order they have, or in the incumbent's
/// words why an operator cannot set this.
pub fn judge_vocabulary(document: &Value) -> Result<Vec<(String, String)>, String> {
    const MOST: usize = 200;
    const LONGEST_WORD: usize = 32;
    let fields = document
        .as_object()
        .ok_or("Query Vocabulary must be an object.")?;
    if let Some(name) = fields.keys().find(|name| *name != "expansions") {
        return Err(format!("Query Vocabulary does not accept {name}."));
    }
    let expansions = fields
        .get("expansions")
        .and_then(Value::as_object)
        .ok_or("Query Vocabulary expansions must be an object of key to expansion.")?;
    if expansions.len() > MOST {
        return Err(format!(
            "Query Vocabulary must have at most {MOST} expansions."
        ));
    }
    let judge = |(key, value): (&String, &Value)| {
        if key.chars().count() > LONGEST_WORD {
            return Err(format!(
                "A Query Vocabulary key must be at most {LONGEST_WORD} characters."
            ));
        }
        if !SuggestionQuery::is_vocabulary_key(key) {
            return Err(format!(
                "Query Vocabulary key '{key}' must be one lowercase search word as search normalizes it: \
                 letters only, Latin accents removed."
            ));
        }
        let of = format!("expansion of '{key}' must");
        let text = value.as_str().ok_or_else(|| format!("The {of} be text."))?;
        // JS measures the stored expansion in UTF-16 units, but word lengths in code points.
        if text.encode_utf16().count() > 200 {
            return Err(format!("The {of} be at most 200 characters."));
        }
        let normalized = normalize_word(text).to_lowercase();
        let words: Vec<&str> = normalized.split(' ').filter(|it| !it.is_empty()).collect();
        if words.is_empty() {
            return Err(format!("The {of} have at least one word."));
        }
        if words.len() > 6 {
            return Err(format!("The {of} be at most 6 words."));
        }
        if words.iter().any(|it| it.chars().count() > LONGEST_WORD) {
            return Err(format!(
                "Each word in the {of} be at most {LONGEST_WORD} characters."
            ));
        }
        if words.join(" ") == *key {
            return Err(format!("The {of} differ from '{key}'."));
        }
        Ok((key.clone(), text.trim_matches(js_whitespace).to_owned()))
    };
    expansions.iter().map(judge).collect()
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
    fn what_cannot_be_set_is_told_in_the_words_of_the_incumbent() {
        let many: serde_json::Map<String, Value> =
            (0..201).map(|n| (format!("{n}"), "a".into())).collect();
        let of = |key: &str, value: Value| json!({ "expansions": { key: value } });
        for (document, words) in [
            (json!([]), "Query Vocabulary must be an object."),
            (
                json!({ "more": 1 }),
                "Query Vocabulary does not accept more.",
            ),
            (
                json!({}),
                "Query Vocabulary expansions must be an object of key to expansion.",
            ),
            (
                json!({ "expansions": many }),
                "Query Vocabulary must have at most 200 expansions.",
            ),
            (
                of(&"a".repeat(33), json!("b")),
                "A Query Vocabulary key must be at most 32 characters.",
            ),
            (
                of("Sq", json!("b")),
                "Query Vocabulary key 'Sq' must be one lowercase search word as search normalizes it: letters \
                 only, Latin accents removed.",
            ),
            (of("sq", json!(1)), "The expansion of 'sq' must be text."),
            (
                of("sq", json!("a".repeat(201))),
                "The expansion of 'sq' must be at most 200 characters.",
            ),
            (
                of("sq", json!(" ")),
                "The expansion of 'sq' must have at least one word.",
            ),
            (
                of("sq", json!("a b c d e f g")),
                "The expansion of 'sq' must be at most 6 words.",
            ),
            (
                of("sq", json!("a".repeat(33))),
                "Each word in the expansion of 'sq' must be at most 32 characters.",
            ),
            (
                of("sq", json!(" SQ ")),
                "The expansion of 'sq' must differ from 'sq'.",
            ),
        ] {
            assert_eq!(judge_vocabulary(&document), Err(words.to_owned()));
        }
        let taken = of("sq", json!(" Secret  rare "));
        let taken = judge_vocabulary(&taken);
        assert_eq!(taken, Ok(vec![("sq".into(), "Secret  rare".into())]));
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
