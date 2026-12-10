use catalog_observation_bulk_review_status::list::ListFilter;
use percent_encoding::percent_decode_str;
use std::borrow::Cow;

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
    // Hono's single-key lookup prefers a literal key before its decoded scan.
    // The bulk active route instead reads the whole parameter map.
    let pairs = raw
        .split('&')
        .map(|pair| pair.split_once('=').unwrap_or((pair, "")));
    pairs
        .clone()
        .find(|(key, _)| *key == "scopeRecordId")
        .or_else(|| {
            pairs
                .clone()
                .find(|(key, _)| query_component(key) == "scopeRecordId")
        })
        .map(|(_, value)| query_component(value))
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
pub(crate) fn matched_segment(raw: &str) -> Cow<'_, str> {
    if raw.contains("%25") {
        Cow::Owned(decode_runs(&raw.replace("%25", "%2525"), true).into_owned())
    } else {
        decode_runs(raw, true)
    }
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
                    if ";/?:@&=+$,#".contains(character) {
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
