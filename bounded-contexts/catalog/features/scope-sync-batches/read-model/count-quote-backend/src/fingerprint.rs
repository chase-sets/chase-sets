use std::{
    cmp::Ordering,
    collections::{BTreeMap, HashMap},
    fmt,
};

use serde::{
    Deserialize, Deserializer,
    de::{MapAccess, Visitor},
};
use serde_json::{Error, from_str, json, value::RawValue};
use sha2::{Digest, Sha256};

pub(crate) type Fields<'a> = HashMap<String, &'a RawValue>;

pub(crate) fn canonical_json(raw: &RawValue) -> Result<String, Error> {
    let mut out = String::new();
    append_value(raw, &mut out)?;
    Ok(out)
}

pub(crate) fn canonical_object(fields: Fields<'_>) -> Result<String, Error> {
    let mut out = String::new();
    append_parts(ordered_object(fields), &mut out)?;
    Ok(out)
}

/// Mirrors JSON.stringify(JSON.parse(jsonb_text)), not stable key sorting.
/// The caller must supply PostgreSQL's original jsonb::text, not a Value
/// already decoded into a sorted Rust map.
pub fn stringify_postgres_jsonb(raw: &RawValue) -> Result<String, Error> {
    let mut out = String::new();
    append_ordered_parts(vec![Part::Value(raw)], &mut out, true)?;
    Ok(out)
}

struct TextOrder<'a>(Vec<(String, &'a RawValue)>);

impl<'de> Deserialize<'de> for TextOrder<'de> {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        struct Object;
        impl<'de> Visitor<'de> for Object {
            type Value = TextOrder<'de>;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON object from PostgreSQL")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut fields = Vec::new();
                while let Some(field) = map.next_entry()? {
                    fields.push(field);
                }
                Ok(TextOrder(fields))
            }
        }
        input.deserialize_map(Object)
    }
}

pub(crate) fn sha256(bytes: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(bytes.as_bytes());
    let mut encoded = String::with_capacity(digest.len() * 2);
    for &byte in digest.iter() {
        encoded.push(char::from(HEX[usize::from(byte >> 4)]));
        encoded.push(char::from(HEX[usize::from(byte & 0xf)]));
    }
    encoded
}

/// The hash of a flat object of texts, its members in key order however a build
/// of serde_json keeps them.
pub(crate) fn members_fingerprint<const N: usize>(members: [(&str, &str); N]) -> String {
    sha256(&json!(BTreeMap::from(members)).to_string())
}

fn array_index(key: &str) -> Option<u32> {
    if key == "0" {
        return Some(0);
    }
    if !matches!(key.as_bytes().first(), Some(b'1'..=b'9'))
        || !key.bytes().all(|part| part.is_ascii_digit())
    {
        return None;
    }
    key.parse::<u32>().ok().filter(|index| *index < u32::MAX)
}

fn key_order(a: &str, b: &str) -> Ordering {
    match (array_index(a), array_index(b)) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
    }
}

enum Part<'a> {
    Value(&'a RawValue),
    Key(String),
    Char(char),
}

fn ordered_object(fields: Fields<'_>) -> Vec<Part<'_>> {
    let mut fields: Vec<_> = fields.into_iter().collect();
    fields.sort_unstable_by(|(a, _), (b, _)| key_order(a, b));
    object_parts(fields)
}

fn text_object(raw: &str) -> Result<Vec<Part<'_>>, Error> {
    let TextOrder(mut fields) = from_str(raw)?;
    // JS enumerates array-index keys first, then all other keys in the
    // order the jsonb text supplies.
    fields.sort_by_key(|(key, _)| array_index(key).unwrap_or(u32::MAX));
    Ok(object_parts(fields))
}

fn object_parts(fields: Vec<(String, &RawValue)>) -> Vec<Part<'_>> {
    // Work stack, so push the last JSON token first.
    let mut parts = vec![Part::Char('}')];
    for (index, (key, value)) in fields.into_iter().enumerate().rev() {
        parts.extend([Part::Value(value), Part::Char(':'), Part::Key(key)]);
        if index != 0 {
            parts.push(Part::Char(','));
        }
    }
    parts.push(Part::Char('{'));
    parts
}

fn append_value(value: &RawValue, out: &mut String) -> Result<(), Error> {
    append_parts(vec![Part::Value(value)], out)
}

fn append_parts(parts: Vec<Part<'_>>, out: &mut String) -> Result<(), Error> {
    append_ordered_parts(parts, out, false)
}

fn append_ordered_parts(
    mut parts: Vec<Part<'_>>,
    out: &mut String,
    text_order: bool,
) -> Result<(), Error> {
    while let Some(part) = parts.pop() {
        match part {
            Part::Char(value) => out.push(value),
            Part::Key(key) => out.push_str(&serde_json::to_string(&key)?),
            Part::Value(value) => {
                let json = value.get();
                match json.as_bytes()[0] {
                    b'{' if text_order => parts.extend(text_object(json)?),
                    b'{' => parts.extend(ordered_object(from_str(json)?)),
                    b'[' => {
                        let items: Vec<&RawValue> = from_str(json)?;
                        out.push('[');
                        parts.push(Part::Char(']'));
                        for (index, item) in items.into_iter().enumerate().rev() {
                            parts.push(Part::Value(item));
                            if index != 0 {
                                parts.push(Part::Char(','));
                            }
                        }
                    }
                    b'"' => out.push_str(&serde_json::to_string(&from_str::<String>(json)?)?),
                    b'n' | b't' | b'f' => out.push_str(json),
                    _ => {
                        // RawValue has already validated the number syntax. Use JS's
                        // binary64 conversion before spelling the shortest decimal.
                        let number: f64 = json.parse().expect("valid JSON number");
                        if !number.is_finite() {
                            out.push_str("null");
                        } else if number == 0.0 {
                            out.push('0');
                        } else {
                            out.push_str(ryu_js::Buffer::new().format_finite(number));
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Vector {
        name: String,
        input: String,
        canonical: String,
        sha256: String,
    }

    /// The hosts keep an object's members as written, and so do these tests. The
    /// two hashes are the incumbent's, as in tests/retained.rs and current_count.rs.
    #[test]
    fn a_flat_object_is_hashed_in_key_order() {
        assert_eq!(json!({ "b": 1, "a": 2 }).to_string(), r#"{"b":1,"a":2}"#);
        assert_eq!(
            members_fingerprint([
                ("user", "usr_test"),
                ("tenantId", "tnt_test"),
                ("account", "acc_test"),
            ]),
            "2347f24f100c6059dd5266e7dbb8f6b3f57230a7db77c54583b2a20ed7a96a87"
        );
        assert_eq!(
            members_fingerprint([
                ("revision", "runtime"),
                ("provider", "scrydex"),
                ("environment", "unit"),
            ]),
            "9fd28355e07e136fee997307b06d4780cc30acdf1281ad937609930c7cc76d50"
        );
    }

    #[test]
    fn canonical_bytes_and_hashes_match_the_incumbent_count_vectors() {
        let vectors: Vec<Vector> = from_str(include_str!(
            "../../../tests/count-fingerprint-vectors.json"
        ))
        .unwrap();
        assert!(vectors.len() >= 4);
        for vector in vectors {
            let raw: &RawValue = from_str(&vector.input).unwrap();
            assert_eq!(
                canonical_json(raw).unwrap(),
                vector.canonical,
                "{}",
                vector.name
            );
            assert_eq!(
                crate::count_fingerprint(raw).unwrap(),
                vector.sha256,
                "{}",
                vector.name
            );
        }
    }
}
