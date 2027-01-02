//! Parts of addresses as JavaScript writes them.

/// A value as `URLSearchParams` writes it.
pub fn form(text: &str) -> String {
    written(text, b"*-._", "+")
}

/// `encodeURIComponent`
pub fn segment(text: &str) -> String {
    written(text, b"-_.!~*'()", "%20")
}

fn written(text: &str, kept: &[u8], space: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        match byte {
            b' ' => out.push_str(space),
            _ if byte.is_ascii_alphanumeric() || kept.contains(&byte) => out.push(byte.into()),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}
