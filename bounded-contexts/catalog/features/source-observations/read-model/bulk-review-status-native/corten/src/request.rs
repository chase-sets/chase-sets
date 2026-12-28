use catalog_observation_bulk_review_status::list::ListFilter;
use percent_encoding::{AsciiSet, CONTROLS, percent_decode_str, utf8_percent_encode};
use std::borrow::Cow;

// What a URL path setter encodes, plus the backslash Hono encodes before it.
const URL_PATH: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'\\')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'}');

#[derive(Default)]
pub(crate) struct ListQuery<'a> {
    scope: Option<Cow<'a, str>>,
    kind: Option<Cow<'a, str>>,
    status: Option<Cow<'a, str>>,
    cursor: Option<Cow<'a, str>>,
}

impl<'a> ListQuery<'a> {
    pub(crate) fn parse(raw: &'a str) -> Self {
        let mut query = Self::default();
        for pair in raw.split('&') {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            let slot = match query_component(key).as_ref() {
                "scopeRecordId" => &mut query.scope,
                "kind" => &mut query.kind,
                "status" => &mut query.status,
                "cursor" => &mut query.cursor,
                _ => continue,
            };
            slot.get_or_insert_with(|| query_component(value));
        }
        query
    }

    pub(crate) fn filter(&self) -> ListFilter<'_> {
        ListFilter {
            scope_record_id: self.scope.as_deref(),
            kind: self.kind.as_deref(),
            status: self.status.as_deref(),
            cursor: self.cursor.as_deref(),
        }
    }
}

pub(crate) fn failed_scope(raw: &str) -> Option<Cow<'_, str>> {
    // Hono looks one key up as it reads the whole map: the first that decodes to it counts.
    ListQuery::parse(raw).scope
}
fn query_component(value: &str) -> Cow<'_, str> {
    if value.contains('+') {
        Cow::Owned(decode_runs(&value.replace('+', " "), false).into_owned())
    } else {
        decode_runs(value, false)
    }
}

// Hono recognizes /%61ctive as the static list but /%2561ctive as a detail.
// Preserve reserved escapes for route matching, including the literal percent
// that Hono protects before decodeURI, then decode the parameter once more.
//
// A bare '%' can join the text decoded after it into a new escape. Hono writes
// its first answer back as a URL path and, if that no longer decodes to the
// same text, starts again with every bare '%' as an encoded percent sign.
pub(crate) fn matched_segment(raw: &str) -> Cow<'_, str> {
    let decoded = decode_runs(raw, true);
    let escaped = escape_bare_percents(raw);
    if escaped == raw {
        return decoded;
    }
    let rewritten = utf8_percent_encode(&decoded, URL_PATH).to_string();
    if decode_runs(&rewritten, true) == decoded {
        decoded
    } else {
        Cow::Owned(decode_runs(&escaped, true).into_owned())
    }
}

fn escape_bare_percents(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for (index, character) in value.char_indices() {
        escaped.push(character);
        let hex = value.as_bytes().get(index + 1..index + 3);
        if character == '%' && !hex.is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit)) {
            escaped.push_str("25");
        }
    }
    escaped
}

pub(crate) fn segment_id(matched: &str) -> Cow<'_, str> {
    decode_runs(matched, false)
}

fn decode_runs(raw: &str, preserve_reserved: bool) -> Cow<'_, str> {
    let bytes = raw.as_bytes();
    let is_escape = |i| {
        matches!(bytes.get(i..i + 3), Some([b'%', hi, lo])
        if hi.is_ascii_hexdigit() && lo.is_ascii_hexdigit())
    };
    let (mut end, mut start) = (0, 0);
    let mut result = String::new();
    while end < bytes.len() {
        if !is_escape(end) {
            end += 1;
            continue;
        }
        result.push_str(&raw[start..end]);
        let run_start = end;
        while is_escape(end) {
            end += 3;
        }
        let run = &raw[run_start..end];
        match percent_decode_str(run).decode_utf8() {
            Ok(decoded) if preserve_reserved => {
                let mut byte_offset = 0;
                for character in decoded.chars() {
                    if ";/?:@&=+$,#%".contains(character) {
                        result.push_str(&run[byte_offset * 3..byte_offset * 3 + 3]);
                    } else {
                        result.push(character);
                    }
                    byte_offset += character.len_utf8();
                }
            }
            Ok(decoded) => result.push_str(&decoded),
            Err(_) => result.push_str(run),
        }
        start = end;
    }
    if start == 0 {
        Cow::Borrowed(raw)
    } else {
        result.push_str(&raw[start..]);
        Cow::Owned(result)
    }
}

#[cfg(test)]
mod tests {
    use super::{ListQuery, failed_scope, matched_segment, segment_id};

    // The answers in both tests are those of Hono 4.13.28, the version the incumbent routes run on.
    #[test]
    fn the_first_scope_key_counts_however_it_is_spelled() {
        for (raw, scope) in [
            ("scopeRecord%49d=a&scopeRecordId=b", Some("a")),
            ("scopeRecord%49d=a&scopeRecordId", Some("a")),
            ("scopeRecordId&scopeRecord%49d=a", Some("")),
            ("scopeRecordIdx=1&scopeRecordId=b%2B+c", Some("b+ c")),
            ("kind=a", None),
        ] {
            assert_eq!(failed_scope(raw).as_deref(), scope, "{raw}");
        }
    }

    #[test]
    fn segments_decode_as_the_incumbent_route_decodes_them() {
        for (raw, matched, id) in [
            ("%61ctive", "active", "active"),
            ("%2561ctive", "%2561ctive", "%61ctive"),
            ("job%2F%25+", "job%2F%25+", "job/%+"),
            ("%FF%25%41", "%FF%25%41", "%FF%25%41"),
            ("%41%25%FF", "%41%25%FF", "%41%25%FF"),
            ("%FF-%41", "%FF-A", "%FF-A"),
            ("100%", "100%", "100%"),
            ("%4%31", "%2541", "%41"),
            ("%2%46", "%2F", "/"),
        ] {
            assert_eq!(matched_segment(raw), matched, "{raw}");
            assert_eq!(segment_id(&matched_segment(raw)), id, "{raw}");
        }
    }

    // The answers of `c.req.query("scopeRecordId")` in Hono 4.13.28. Before
    // 4.13.14 a key written without escapes won over an earlier escaped one.
    #[test]
    fn the_first_scope_wins_however_its_key_is_written() {
        for (raw, scope) in [
            ("scopeRecordId=a&scopeRecord%49d=b", Some("a")),
            ("scopeRecord%49d=a&scopeRecordId=b", Some("a")),
            ("scopeRecord%49d=a&scopeRecordId", Some("a")),
            ("scopeRecordId&scopeRecord%49d=a", Some("")),
            ("scopeRecord%49d=a+b%2B", Some("a b+")),
            ("scope=a&scopeRecordIds=b", None),
            ("", None),
        ] {
            assert_eq!(
                ListQuery::parse(raw).filter().scope_record_id,
                scope,
                "{raw}"
            );
        }
    }
}
