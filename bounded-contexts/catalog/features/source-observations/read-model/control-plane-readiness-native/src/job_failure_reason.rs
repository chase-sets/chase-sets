use std::{fmt::Write, sync::LazyLock};

use regex::{Captures, Regex};
use serde_json::value::RawValue;
use url::Url;

// JavaScript's non-Unicode /i and word boundary are ASCII. Whitespace has
// already been reduced to ASCII spaces using the incumbent's character set.
static URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u:https?://)[^ ),]+").expect("fixed URL pattern"));
static ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?-u:\b)(?i-u:api[-_ ]?key|x-api-key|team[-_ ]?id|x-team-id|authorization|bearer|token|secret|password)( *[=:] *)([^ ,;]+)",
    )
    .expect("fixed credential assignment pattern with bounded tokens")
});

pub(crate) fn js_space(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

pub fn redact(reason: &str) -> Result<Option<Box<RawValue>>, serde_json::Error> {
    let normalized = reason
        .split(js_space)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if normalized.is_empty() {
        return Ok(None);
    }
    let urls_removed = URL.replace_all(&normalized, |captures: &Captures<'_>| {
        let Ok(mut url) = Url::parse(&captures[0]) else {
            return "[redacted-url]".to_owned();
        };
        if url.set_username("").is_err() || url.set_password(None).is_err() {
            return "[redacted-url]".to_owned();
        }
        url.set_query(None);
        url.set_fragment(None);
        String::from(url)
    });
    let redacted = ASSIGNMENT.replace_all(&urls_removed, |captures: &Captures<'_>| {
        let matched = &captures[0];
        let prefix = matched.len() - captures[2].len();
        format!("{}[redacted]", &matched[..prefix])
    });

    // The incumbent slices by UTF-16 code units. If it splits a pair, JSON
    // preserves the final high surrogate as an escape rather than a UTF-8 scalar.
    let mut remaining = 240;
    for (index, ch) in redacted.char_indices() {
        if ch.len_utf16() > remaining {
            let mut json = serde_json::to_string(&redacted[..index])?;
            if remaining == 1 {
                json.pop();
                let high = ch.encode_utf16(&mut [0; 2])[0];
                write!(json, "\\u{high:04x}\"").expect("writing to a String cannot fail");
            }
            return RawValue::from_string(json).map(Some);
        }
        remaining -= ch.len_utf16();
    }
    RawValue::from_string(serde_json::to_string(redacted.as_ref())?).map(Some)
}

#[cfg(test)]
mod tests {
    use super::redact;

    #[test]
    fn caps_the_incumbent_json_at_240_utf16_units() {
        let result = redact(&format!("{}😀 private", "a".repeat(239)))
            .unwrap()
            .unwrap();
        assert!(result.get().ends_with("\\ud83d\""));
        assert!(!result.get().contains("private"));
    }

    #[test]
    fn strips_credentials_from_urls_and_repeated_assignments() {
        let result = redact(
            "\u{feff}HTTP://fixture-user:fixture-pass@example.test?token=fixture#fragment\tapi key = fixture; secret:fixture",
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            result.get(),
            r#""http://example.test/ api key = [redacted]; secret:[redacted]""#
        );
    }
}
