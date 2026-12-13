use percent_encoding::percent_decode_str;
use std::borrow::Cow;

// Hono protects encoded percent signs before decoding the route path (where
// reserved delimiters stay encoded), then decodes the matched parameter.
pub(crate) fn decode_segment(value: &str) -> Cow<'_, str> {
    if !value.contains('%') {
        return Cow::Borrowed(value);
    }
    let protected = value.replace("%25", "%2525");
    Cow::Owned(decode_runs(&decode_runs(&protected, true), false))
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
                        if b";/?:@&=+$,#".contains(&byte) {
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
