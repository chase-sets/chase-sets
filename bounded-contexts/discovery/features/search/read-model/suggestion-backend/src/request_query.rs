use std::borrow::Cow;

/// As the suggestion route looks a name up: prefer the first literal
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

/// The route decodes a component as a whole. One that has an escape without a meaning stays as it
/// was sent, with its pluses, but for what `new URL` writes as an escape.
fn decode_component(raw: &str) -> Cow<'_, str> {
    if !raw.contains(['%', '+']) {
        return Cow::Borrowed(raw);
    }
    let decoded = decode_uri_component(&raw.replace('+', " "));
    Cow::Owned(decoded.unwrap_or_else(|| {
        let url = [("'", "%27"), ("\"", "%22"), ("<", "%3C"), (">", "%3E")];
        url.iter().fold(raw.to_owned(), |text, (is, written)| {
            text.replace(is, written)
        })
    }))
}

fn decode_uri_component(text: &str) -> Option<String> {
    let mut parts = text.split('%');
    let mut bytes = parts.next()?.as_bytes().to_vec();
    for part in parts {
        let (escape, rest) = part.split_at_checked(2)?;
        if !escape.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        bytes.push(u8::from_str_radix(escape, 16).ok()?);
        bytes.extend_from_slice(rest.as_bytes());
    }
    String::from_utf8(bytes).ok()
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
    fn decodes_a_whole_component_or_leaves_it_as_it_was_sent() {
        for (raw, expected) in [
            ("%E2%98%83+%31", "☃ 1"),
            ("%E2%98%83+%FF%31+x", "%E2%98%83+%FF%31+x"),
            ("a+%GZ", "a+%GZ"),
            ("'a'%GZ", "%27a%27%GZ"),
            ("a+%4", "a+%4"),
            ("a+%+1", "a+%+1"),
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
