use percent_encoding::percent_decode_str;
use std::borrow::Cow;

// Hono takes the first name that decodes to the one asked for.
pub(super) fn parameter<'a>(raw: &'a str, name: &str) -> Option<Cow<'a, str>> {
    raw.split('&')
        .map(|pair| pair.split_once('=').unwrap_or((pair, "")))
        .find(|(key, _)| component(key) == name)
        .map(|(_, value)| component(value))
}

fn component(raw: &str) -> Cow<'_, str> {
    if raw.contains('+') {
        Cow::Owned(decode_runs(&raw.replace('+', " ")).into_owned())
    } else {
        decode_runs(raw)
    }
}

// Invalid UTF-8 leaves that entire contiguous escape run intact. Other
// runs still decode once, as they do in the incumbent Hono request.
pub(super) fn decode_runs(raw: &str) -> Cow<'_, str> {
    let bytes = raw.as_bytes();
    let escape = |i| {
        matches!(bytes.get(i..i + 3), Some([b'%', hi, lo])
            if hi.is_ascii_hexdigit() && lo.is_ascii_hexdigit())
    };
    let (mut end, mut rest) = (0, 0);
    let mut decoded = String::new();
    while end < bytes.len() {
        if !escape(end) {
            end += 1;
            continue;
        }
        decoded.push_str(&raw[rest..end]);
        let start = end;
        while escape(end) {
            end += 3;
        }
        let run = &raw[start..end];
        decoded.push_str(
            &percent_decode_str(run)
                .decode_utf8()
                .unwrap_or(Cow::Borrowed(run)),
        );
        rest = end;
    }
    if rest == 0 {
        Cow::Borrowed(raw)
    } else {
        decoded.push_str(&raw[rest..]);
        Cow::Owned(decoded)
    }
}
