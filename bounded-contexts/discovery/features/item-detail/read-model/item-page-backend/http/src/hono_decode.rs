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

// Hono decodes the route path first, where reserved delimiters and encoded
// percent signs stay encoded, then decodes the matched parameter.
pub(crate) fn decode_segment(value: &str) -> Cow<'_, str> {
    if !value.contains('%') {
        return Cow::Borrowed(value);
    }
    Cow::Owned(decode_runs(&decode_path(value), false))
}

// A bare '%' can join the text decoded after it into a new escape. Hono writes
// its first answer back as a URL path and, if that no longer decodes to the
// same text, starts again with every bare '%' as an encoded percent sign.
fn decode_path(value: &str) -> String {
    let decoded = decode_runs(value, true);
    let escaped = escape_bare_percents(value);
    if escaped == value {
        return decoded;
    }
    let rewritten = utf8_percent_encode(&decoded, URL_PATH).to_string();
    if decode_runs(&rewritten, true) == decoded {
        decoded
    } else {
        decode_runs(&escaped, true)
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

// Both incumbent passes fall back to contiguous %HH runs if a complete
// decode fails. Each run is valid UTF-8 in full or stays escaped in full.
pub(crate) fn decode_runs(value: &str, preserve_reserved: bool) -> String {
    let mut out = Vec::with_capacity(value.len());
    let mut remaining = value;
    while let Some(start) = remaining.find('%') {
        out.extend_from_slice(&remaining.as_bytes()[..start]);
        remaining = &remaining[start..];
        let mut end = 0;
        while let Some([b'%', a, b]) = remaining.as_bytes().get(end..end + 3) {
            if !a.is_ascii_hexdigit() || !b.is_ascii_hexdigit() {
                break;
            }
            end += 3;
        }
        if end == 0 {
            out.push(b'%');
            remaining = &remaining[1..];
        } else {
            let run = &remaining[..end];
            match percent_decode_str(run).decode_utf8() {
                Ok(decoded) if preserve_reserved => {
                    for (escape, byte) in run.as_bytes().as_chunks::<3>().0.iter().zip(decoded.bytes()) {
                        if b";/?:@&=+$,#%".contains(&byte) {
                            out.extend_from_slice(escape);
                        } else {
                            out.push(byte);
                        }
                    }
                }
                Ok(decoded) => out.extend_from_slice(decoded.as_bytes()),
                Err(_) => out.extend_from_slice(run.as_bytes()),
            }
            remaining = &remaining[end..];
        }
    }
    out.extend_from_slice(remaining.as_bytes());
    // The only replacements inside decoded UTF-8 runs are ASCII delimiters.
    String::from_utf8(out).expect("decoded path is UTF-8")
}
