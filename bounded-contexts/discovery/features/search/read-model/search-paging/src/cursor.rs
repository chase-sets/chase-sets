use std::collections::BTreeMap;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Map, Value, value::RawValue};

use crate::{CursorError, Ordering};

const RELEVANCE_VERSION: u8 = 2;
const SELECTED_PRICE_VERSION: u8 = 2;

#[derive(Debug)]
pub(crate) enum Cursor {
    Relevance {
        tier: u8,
        base_match: bool,
        rank: f64,
        title: String,
        id: String,
    },
    Keyset {
        id: String,
        title: String,
        updated_at: String,
        lowest_price_amount: Option<String>,
    },
}

/// Fields of the last visible PostgreSQL row, after decoding driver values.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorRow {
    pub id: String,
    pub title: String,
    pub updated_at: String,
    pub rank: Option<f64>,
    pub base_match: Option<bool>,
    pub tier: Option<f64>,
    pub lowest_price_amount: Option<String>,
}

pub(crate) fn decode(raw: &str, ordering: Ordering) -> Result<Option<Cursor>, CursorError> {
    let bytes = decode_base64(raw);
    let text = String::from_utf8_lossy(&bytes);
    let normalized;
    let (parsed, source) = match serde_json::from_str::<Value>(&text) {
        Ok(value) => (Ok(value), text.as_ref()),
        Err(_) => {
            // The incumbent driver binds lone escaped surrogates as replacement characters.
            normalized = replace_lone_surrogates(&text);
            let source = std::str::from_utf8(&normalized).expect("surrogate replacement is UTF-8");
            (serde_json::from_str::<Value>(source), source)
        }
    };
    let Ok(Value::Object(value)) = parsed else {
        return Ok(None);
    };
    if ordering == Ordering::Relevance {
        return Ok(relevance(&value, source));
    }
    let price = value.get("lowestPriceAmount");
    if ordering.selected_price()
        && (wire_numbers(source).and_then(|fields| number(&fields, "pv"))
            != Some(f64::from(SELECTED_PRICE_VERSION))
            || !nonempty_string(value.get("id"))
            || !matches!(price, Some(Value::Null) | Some(Value::String(_)))
            || price
                .and_then(Value::as_str)
                .is_some_and(|price| !plain_decimal(price)))
    {
        return Ok(None);
    }
    Ok(Some(Cursor::Keyset {
        id: string_or_empty(value.get("id"))?,
        title: string_or_empty(value.get("title"))?,
        updated_at: string_or_empty(value.get("updatedAt"))?,
        lowest_price_amount: price
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
    }))
}

fn relevance(value: &Map<String, Value>, source: &str) -> Option<Cursor> {
    let fields = wire_numbers(source)?;
    if number(&fields, "v")? != f64::from(RELEVANCE_VERSION) {
        return None;
    }
    let tier = match number(&fields, "tier")? {
        0.0 => 0,
        1.0 => 1,
        _ => return None,
    };
    let rank = number(&fields, "rank").filter(|rank| rank.is_finite())?;
    Some(Cursor::Relevance {
        tier,
        base_match: value.get("baseMatch")?.as_bool()?,
        rank,
        title: value.get("title")?.as_str()?.into(),
        id: value
            .get("id")?
            .as_str()
            .filter(|id| !id.is_empty())?
            .into(),
    })
}

fn wire_numbers(source: &str) -> Option<BTreeMap<String, &RawValue>> {
    // Arbitrary-precision Value can interpret an object with serde_json's
    // internal number key as a number. The incumbent requires a numeric token.
    serde_json::from_str(source).ok()
}

fn number(fields: &BTreeMap<String, &RawValue>, key: &str) -> Option<f64> {
    fields.get(key)?.get().parse().ok()
}

fn nonempty_string(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|id| !id.is_empty())
}

fn plain_decimal(text: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit());
    text.split_once('.').map_or_else(
        || digits(text),
        |(whole, frac)| digits(whole) && digits(frac),
    )
}

fn string_or_empty(value: Option<&Value>) -> Result<String, CursorError> {
    match value {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(value)) => Ok(value.clone()),
        Some(Value::Bool(value)) => Ok(value.to_string()),
        Some(Value::Number(value)) => Ok(ryu_js::Buffer::new()
            .format(value.as_str().parse::<f64>().map_err(|_| CursorError)?)
            .into()),
        Some(Value::Array(values)) => Ok(values
            .iter()
            .map(|value| string_or_empty(Some(value)))
            .collect::<Result<Vec<_>, _>>()?
            .join(",")),
        Some(Value::Object(value)) if !value.contains_key("toString") => {
            Ok("[object Object]".into())
        }
        Some(Value::Object(_)) => Err(CursorError),
    }
}

// Buffer's base64url reader accepts both alphabets and skips nonalphabet
// bytes until padding. It looks at the low byte of each UTF-16 code unit.
fn decode_base64(value: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(value.len() * 3 / 4);
    let mut word = 0_u16;
    let mut bits = 0;
    for unit in value.encode_utf16() {
        let digit = match unit as u8 {
            byte @ b'A'..=b'Z' => byte - b'A',
            byte @ b'a'..=b'z' => byte - b'a' + 26,
            byte @ b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        word = (word << 6) | u16::from(digit);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((word >> bits) as u8);
        }
    }
    bytes
}

fn replace_lone_surrogates(text: &str) -> Vec<u8> {
    fn escaped_unit(bytes: &[u8]) -> Option<u16> {
        if bytes.get(..2)? != b"\\u" {
            return None;
        }
        u16::from_str_radix(std::str::from_utf8(bytes.get(2..6)?).ok()?, 16).ok()
    }
    let mut rest = text.as_bytes();
    let mut normalized = Vec::with_capacity(rest.len());
    while !rest.is_empty() {
        let consumed = match escaped_unit(rest) {
            Some(0xd800..=0xdbff) if matches!(escaped_unit(&rest[6..]), Some(0xdc00..=0xdfff)) => {
                normalized.extend_from_slice(&rest[..12]);
                12
            }
            Some(0xd800..=0xdfff) => {
                normalized.extend_from_slice(b"\\ufffd");
                6
            }
            _ => {
                let length = if rest[0] == b'\\' && rest.len() > 1 {
                    2
                } else {
                    1
                };
                normalized.extend_from_slice(&rest[..length]);
                length
            }
        };
        rest = &rest[consumed..];
    }
    normalized
}

pub(crate) fn encode(row: &CursorRow, ordering: Ordering) -> String {
    fn json_text(s: &str) -> String {
        serde_json::to_string(s).expect("string is serializable")
    }
    fn json_number(num: f64) -> String {
        if num.is_finite() {
            ryu_js::Buffer::new().format_finite(num).into()
        } else {
            "null".into()
        }
    }
    let prefix = if ordering == Ordering::Relevance {
        format!(r#""v":{},"#, RELEVANCE_VERSION)
    } else if ordering.selected_price() {
        format!(r#""pv":{},"#, SELECTED_PRICE_VERSION)
    } else {
        String::new()
    };
    let tier = if ordering == Ordering::Relevance {
        format!(r#","tier":{}"#, json_number(row.tier.unwrap_or(0.0)))
    } else {
        String::new()
    };
    let json = format!(
        r#"{{{prefix}"id":{},"title":{},"updatedAt":{},"rank":{},"baseMatch":{}{tier},"lowestPriceAmount":{}}}"#,
        json_text(&row.id),
        json_text(&row.title),
        json_text(&row.updated_at),
        json_number(row.rank.unwrap_or(0.0)),
        row.base_match.unwrap_or(false),
        row.lowest_price_amount
            .as_deref()
            .map_or_else(|| "null".into(), json_text),
    );
    URL_SAFE_NO_PAD.encode(json)
}
