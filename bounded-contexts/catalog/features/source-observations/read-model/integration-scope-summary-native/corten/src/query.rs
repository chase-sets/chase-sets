use catalog_integration_scope_summary::IntegrationScopeQuery;
use percent_encoding::percent_decode_str;
use std::borrow::Cow;

pub(super) fn parse(raw: &str) -> IntegrationScopeQuery {
    let mut query = IntegrationScopeQuery::default();
    for part in raw.split('&') {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        let field = match component(key).as_ref() {
            "provider" => &mut query.provider,
            "source" => &mut query.source,
            "language" => &mut query.language,
            "productLineId" => &mut query.product_line_id,
            "seriesId" => &mut query.series_id,
            "expansionId" => &mut query.expansion_id,
            "setId" => &mut query.set_id,
            _ => continue,
        };
        // Same as Hono's full query map, including an empty first value.
        field.get_or_insert_with(|| component(value).into_owned());
    }
    query
}

fn component(raw: &str) -> Cow<'_, str> {
    if raw.contains('+') {
        Cow::Owned(decode(&raw.replace('+', " ")).into_owned())
    } else {
        decode(raw)
    }
}

// Like Hono, retain an invalid percent-encoded byte run without preventing
// later valid runs from decoding. Decode once; do not recursively decode.
fn decode(raw: &str) -> Cow<'_, str> {
    let bytes = raw.as_bytes();
    let escape = |at| {
        matches!(bytes.get(at..at + 3), Some([b'%', hi, lo])
            if hi.is_ascii_hexdigit() && lo.is_ascii_hexdigit())
    };
    let (mut end, mut start) = (0, 0);
    let mut decoded = String::new();
    while end < bytes.len() {
        if !escape(end) {
            end += 1;
            continue;
        }
        decoded.push_str(&raw[start..end]);
        let run_start = end;
        while escape(end) {
            end += 3;
        }
        let run = &raw[run_start..end];
        decoded.push_str(
            &percent_decode_str(run)
                .decode_utf8()
                .unwrap_or(Cow::Borrowed(run)),
        );
        start = end;
    }
    if start == 0 {
        Cow::Borrowed(raw)
    } else {
        decoded.push_str(&raw[start..]);
        Cow::Owned(decoded)
    }
}
