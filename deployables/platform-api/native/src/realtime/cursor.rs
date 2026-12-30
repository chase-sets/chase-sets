//! Where a page's stream goes on after it was cut off: `infrastructure/platform-runtime/realtime-cursor.ts`,
//! without its signature.

use base64::{
    Engine as _,
    alphabet::URL_SAFE,
    engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig},
};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// As Node reads them: with bits left over at the end or not.
const BASE64: GeneralPurpose = GeneralPurpose::new(
    &URL_SAFE,
    GeneralPurposeConfig::new()
        .with_encode_padding(false)
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
);

/// Which patch of each context a page had last. `positions` are in the order of their names.
pub fn encode(positions: impl Iterator<Item = (&'static str, i64)>) -> String {
    let positions: Map<String, Value> = positions
        .map(|(name, position)| (name.to_owned(), position.to_string().into()))
        .collect();
    BASE64.encode(json!({ "positions": positions, "v": 1 }).to_string())
}

/// What a page names as the last it had. A position that cannot be one is left out, as is everything when
/// it is no cursor.
pub fn decode(text: &str) -> HashMap<String, i64> {
    positions(text).unwrap_or_default()
}

fn positions(text: &str) -> Option<HashMap<String, i64>> {
    let bytes = BASE64
        .decode(text.replace('+', "-").replace('/', "_"))
        .ok()?;
    let Value::Object(mut read) = serde_json::from_slice(&bytes).ok()? else {
        return None;
    };
    let positions = if ["v", "positions", "sig"]
        .iter()
        .any(|name| read.contains_key(*name))
    {
        if read.get("v").and_then(Value::as_f64) != Some(1.0) {
            return None;
        }
        match read.remove("positions") {
            Some(Value::Object(positions)) => positions,
            _ => return None,
        }
    } else {
        read
    };
    let whole = |(name, position): (String, Value)| {
        let text = position.as_str()?;
        let is_plain = text.bytes().all(|byte| byte.is_ascii_digit())
            && (text == "0" || !text.starts_with('0'));
        Some((name, text.parse().ok().filter(|_| is_plain)?))
    };
    Some(positions.into_iter().filter_map(whole).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(json: &str) -> Vec<(String, i64)> {
        let mut all: Vec<_> = decode(&BASE64.encode(json)).into_iter().collect();
        all.sort();
        all
    }

    fn at(positions: &[(&str, i64)]) -> Vec<(String, i64)> {
        let owned = |&(name, position): &(&str, i64)| (name.to_owned(), position);
        positions.iter().map(owned).collect()
    }

    #[test]
    fn a_cursor_is_written_as_the_typescript_api_writes_it() {
        let text = encode([("discovery", 12), ("pricing", 0)].into_iter());
        let json = r#"{"positions":{"discovery":"12","pricing":"0"},"v":1}"#;
        assert_eq!(
            text,
            "eyJwb3NpdGlvbnMiOnsiZGlzY292ZXJ5IjoiMTIiLCJwcmljaW5nIjoiMCJ9LCJ2IjoxfQ"
        );
        assert_eq!(BASE64.decode(&text).unwrap(), json.as_bytes());
        assert_eq!(read(json), at(&[("discovery", 12), ("pricing", 0)]));
    }

    #[test]
    fn what_is_no_position_is_left_out() {
        let last = i64::MAX;
        for (json, positions) in [
            (r#"{"discovery":"7"}"#, &[("discovery", 7)][..]),
            (r#"{"v":1,"positions":{"a":"7"},"sig":"x"}"#, &[("a", 7)]),
            (
                r#"{"v":1.0,"positions":{"a":"9223372036854775807","b":"9223372036854775808"}}"#,
                &[("a", last)],
            ),
            (
                r#"{"v":1,"positions":{"a":"07","b":7,"c":"-1","d":"+1","e":"","f":" 1","g":"0"}}"#,
                &[("g", 0)],
            ),
            (r#"{"v":2,"positions":{"a":"7"}}"#, &[]),
            (r#"{"positions":{"a":"7"}}"#, &[]),
            (r#"{"v":1}"#, &[]),
            (r#"{"v":1,"positions":["7"]}"#, &[]),
            (r#"["7"]"#, &[]),
            ("7", &[]),
            ("{", &[]),
        ] {
            assert_eq!(read(json), at(positions), "{json}");
        }
        for text in ["", "!", "a", "e30="] {
            assert!(decode(text).is_empty(), "{text}");
        }
    }
}
