use regex::{Captures, Regex};
use std::{borrow::Cow, sync::LazyLock};

static ESCAPED_RUN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:%[0-9a-fA-F]{2})+").expect("literal escape pattern"));

/// Match the suggestion route's pinned Hono lookup: prefer the first literal
/// spelling of a name. Only look at decoded names if no literal one exists.
pub(super) fn parameter<'a>(query: &'a str, name: &str) -> Option<Cow<'a, str>> {
    let mut first_encoded = None;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if key == name {
            return Some(decode_component(value));
        }
        if first_encoded.is_none() && key.contains('%') && decode_component(key) == name {
            first_encoded = Some(value);
        }
    }
    first_encoded.map(decode_component)
}

fn decode_component(raw: &str) -> Cow<'_, str> {
    if !raw.contains(['%', '+']) {
        return Cow::Borrowed(raw);
    }
    let spaced = raw.replace('+', " ");
    Cow::Owned(
        ESCAPED_RUN
            .replace_all(&spaced, |groups: &Captures<'_>| {
                let run = &groups[0];
                let bytes = run
                    .as_bytes()
                    .chunks_exact(3)
                    .map(|triplet| {
                        let high = char::from(triplet[1]).to_digit(16).unwrap();
                        let low = char::from(triplet[2]).to_digit(16).unwrap();
                        (high * 16 + low) as u8
                    })
                    .collect();
                // Preserve an invalid contiguous run as written. Valid runs
                // elsewhere in the same component are still decoded.
                String::from_utf8(bytes).unwrap_or_else(|_| run.to_owned())
            })
            .into_owned(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_literal_precedence_and_encoded_only_parameters() {
        let cases = [
            ("%71=encoded&q=literal&q=last", "q", Some("literal")),
            ("other=1&%71=first&%71=last", "q", Some("first")),
            ("q&%71=nonblank", "q", Some("")),
            ("%6Cimit=1&limit=3", "limit", Some("3")),
            ("%6cimit=+2", "limit", Some(" 2")),
            ("qq=prefix&label=q", "q", None),
        ];
        for (query, name, expected) in cases {
            assert_eq!(parameter(query, name).as_deref(), expected, "{query}");
        }
    }

    #[test]
    fn decodes_plus_and_valid_escapes_without_repairing_invalid_utf8() {
        for (raw, expected) in [
            ("%E2%98%83+%FF%31+%32%30%GZ%33", "☃ %FF%31 20%GZ3"),
            (
                "url+literal%2Bplus%26amp%3Dequals",
                "url literal+plus&amp=equals",
            ),
            ("%2526", "%26"),
            ("%31%FF", "%31%FF"),
            ("%f0%9f%98%80", "😀"),
        ] {
            assert_eq!(decode_component(raw), expected, "{raw}");
        }
    }
}
