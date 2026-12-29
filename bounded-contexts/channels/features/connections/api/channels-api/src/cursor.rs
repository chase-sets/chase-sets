//! Where a list goes on, as the TypeScript writes it: JSON in URL-safe base64.

use crate::{Row, safe};
use base64::{
    Engine,
    alphabet::URL_SAFE,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
    prelude::BASE64_URL_SAFE_NO_PAD,
};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::Value;

pub fn written(value: &Value) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(js::stringify(value))
}

/// Whether it is 1 to `most` characters of URL-safe base64.
pub fn is_plain(text: &str, most: usize) -> bool {
    let is_one = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_');
    (1..=most).contains(&text.len()) && text.bytes().all(is_one)
}

/// What `Buffer.from(text, "base64url").toString("utf8")` parses to. Node passes over what is no
/// base64, and over bits and a character left at the end.
pub fn read(text: &str) -> Option<Value> {
    const NODE: GeneralPurpose = GeneralPurpose::new(
        &URL_SAFE,
        GeneralPurposeConfig::new()
            .with_decode_allow_trailing_bits(true)
            .with_decode_padding_mode(DecodePaddingMode::RequireNone),
    );
    let mut kept: Vec<u8> = text
        .bytes()
        .filter_map(|byte| match byte {
            b'+' => Some(b'-'),
            b'/' => Some(b'_'),
            b'-' | b'_' => Some(byte),
            _ => byte.is_ascii_alphanumeric().then_some(byte),
        })
        .collect();
    if kept.len() % 4 == 1 {
        kept.pop();
    }
    let bytes = NODE.decode(kept).ok()?;
    serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()
}

/// The same for a cursor that has to be written as this writes one, down to its last character.
pub fn exactly(text: &str) -> Option<Value> {
    let bytes = BASE64_URL_SAFE_NO_PAD.decode(text).ok()?;
    serde_json::from_str(std::str::from_utf8(&bytes).ok()?).ok()
}

/// An object with these members and no other.
pub fn members<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Row> {
    let row = value.as_object()?;
    (row.len() == names.len() && names.iter().all(|name| row.contains_key(*name))).then_some(row)
}

/// A time that ends in its zone, in the form these reads take: `2026-12-01T00:00:00.000Z`, or with
/// an offset such as `+01:00`.
pub fn instant(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    let is_offset = |zone: &[u8]| {
        let is_digits = [1, 2, 4, 5].iter().all(|at| zone[*at].is_ascii_digit());
        matches!(zone[0], b'+' | b'-') && zone[3] == b':' && is_digits
    };
    let is_zoned = text.ends_with('Z') || bytes.last_chunk::<6>().is_some_and(|z| is_offset(z));
    match time::parse(text) {
        Parsed::Ms(at) if is_zoned => Some(at),
        _ => None,
    }
}

/// A member that is a safe integer.
pub fn number(row: &Row, name: &str) -> Option<i64> {
    row.get(name)?.as_f64().and_then(safe)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Each is what Node 24's `Buffer.from(text, "base64url").toString("utf8")` gives, as JSON.
    #[test]
    fn a_cursor_is_read_as_node_reads_it() {
        for (text, value) in [
            ("WyJhIiwiYiJd", Some(json!(["a", "b"]))),
            ("WyJhIiwiYiJd=", Some(json!(["a", "b"]))),
            ("Wy Jh.IiwiYiJd", Some(json!(["a", "b"]))),
            ("WyJhIiwiYiJdA", Some(json!(["a", "b"]))),
            ("MTI", Some(json!(12))),
            ("MTJ", Some(json!(12))),
            ("Iv8i", Some(json!("\u{fffd}"))),
            ("Ij8/Ig", Some(json!("??"))),
            ("", None),
            ("nope", None),
        ] {
            assert_eq!(read(text), value, "{text}");
        }
        assert_eq!(exactly("MTI"), Some(json!(12)));
        assert_eq!(exactly("MTJ"), None);
        assert_eq!(exactly("Iv8i"), None);
        assert_eq!(written(&json!(["a", "b"])), "WyJhIiwiYiJd");
    }

    #[test]
    fn a_time_carries_its_zone() {
        let noon = 1_796_126_400_000;
        for (text, at) in [
            ("2026-12-01T12:00:00Z", Some(noon)),
            ("2026-12-01T12:00:00.000Z", Some(noon)),
            ("2026-12-01T13:00:00+01:00", Some(noon)),
            ("2026-12-01T12:00:00", None),
            ("2026-12-01", None),
            ("", None),
            ("Z", None),
        ] {
            assert_eq!(instant(text), at, "{text}");
        }
    }

    #[test]
    fn a_plain_cursor_has_a_length() {
        assert!(is_plain("aZ0-_", 5));
        assert!(!is_plain("aZ0-_a", 5));
        assert!(!is_plain("", 5));
        assert!(!is_plain("a+b", 5));
    }

    #[test]
    fn an_object_has_its_members_and_no_other() {
        let value = json!({ "a": 1, "b": 2.5 });
        let row = members(&value, &["b", "a"]).unwrap();
        assert_eq!((number(row, "a"), number(row, "b")), (Some(1), None));
        assert_eq!(members(&value, &["a"]), None);
        assert_eq!(members(&value, &["a", "c"]), None);
    }
}
