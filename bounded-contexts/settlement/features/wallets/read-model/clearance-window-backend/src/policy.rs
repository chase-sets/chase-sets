use serde_json::Value;
use std::{borrow::Cow, fmt};

const MAX_CLEARANCE_DAYS: u8 = 30;
const MONEY_AMOUNT_MAX_CENTS: u64 = 999_999_999_999;

#[derive(Debug, PartialEq, Eq)]
pub struct ClearancePolicy {
    pub base_clearance_days: u8,
    pub extended_clearance_days: u8,
    pub high_value_threshold_amount: String,
}

impl ClearancePolicy {
    pub fn launch() -> Self {
        Self {
            base_clearance_days: 2,
            extended_clearance_days: 7,
            high_value_threshold_amount: "250.00".into(),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum DecodeError {
    Object,
    BaseDays,
    ExtendedDays,
    ExtendedBeforeBase,
    Threshold,
    Coercion,
}

impl fmt::Display for DecodeError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::Object => "Settlement clearance policy value must be an object.",
            Self::BaseDays => {
                "Base clearance days must be a whole number of days between 0 and 30."
            }
            Self::ExtendedDays => {
                "Extended clearance days must be a whole number of days between 0 and 30."
            }
            Self::ExtendedBeforeBase => {
                "Extended clearance days must be at least the base clearance days."
            }
            Self::Threshold => "High-value threshold amount must be a valid decimal.",
            Self::Coercion => "Cannot convert object to primitive value",
        })
    }
}

// A JSON own property can shadow the inherited JS toString method.
// Array.join coerces every item before the result can fail numeric validation.
fn cannot_coerce(value: &Value) -> bool {
    match value {
        Value::Object(object) => object.contains_key("toString"),
        Value::Array(items) => items.iter().any(cannot_coerce),
        _ => false,
    }
}

pub fn decode(raw: Value) -> Result<ClearancePolicy, DecodeError> {
    let row = raw.as_object().ok_or(DecodeError::Object)?;
    let field = |key| {
        let value = row.get(key);
        if value.is_some_and(cannot_coerce) {
            Err(DecodeError::Coercion)
        } else {
            Ok(value)
        }
    };
    let base = days(field("baseClearanceDays")?).ok_or(DecodeError::BaseDays)?;
    let extended = days(field("extendedClearanceDays")?).ok_or(DecodeError::ExtendedDays)?;
    if extended < base {
        return Err(DecodeError::ExtendedBeforeBase);
    }
    let threshold = field("highValueThresholdAmount")?
        .and_then(primitive_text)
        .and_then(|text| normalize_threshold(&text))
        .ok_or(DecodeError::Threshold)?;
    Ok(ClearancePolicy {
        base_clearance_days: base,
        extended_clearance_days: extended,
        high_value_threshold_amount: threshold,
    })
}

// The incumbent decodes days with Number() and amounts with String(value ?? "").
fn days(value: Option<&Value>) -> Option<u8> {
    let number = number(value?)?;
    ((0.0..=f64::from(MAX_CLEARANCE_DAYS)).contains(&number) && number.fract() == 0.0)
        .then_some(number as u8)
}

/// `Number(value)` of a parsed value, for a policy that then bounds it: None, or
/// a number that is not finite, stands for `NaN` and for a radix literal past 32
/// bits. An object is always None, even one whose coercion throws.
// Booleans and null are numeric only at the top level of Number(); an array first
// stringifies. Empty and singleton arrays may make numbers, but commas never do.
pub fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Null => Some(0.0),
        Value::Bool(value) => Some(f64::from(u8::from(*value))),
        Value::Number(value) => value.as_f64(),
        other => parse_number_text(&primitive_text(other)?),
    }
}

fn primitive_text(mut value: &Value) -> Option<Cow<'_, str>> {
    loop {
        match value {
            Value::String(text) => return Some(Cow::Borrowed(text)),
            Value::Number(number) => {
                let number = number.as_f64()?;
                // Nonzero tiny numbers stringify with an exponent in JS. Large
                // numbers exceed both consumers' bounds regardless of spelling.
                if number != 0.0 && number.abs() < 1e-6 {
                    return Some(Cow::Owned(format!("{number:e}")));
                }
                let canonical = if number == 0.0 { 0.0 } else { number };
                return Some(Cow::Owned(canonical.to_string()));
            }
            Value::Bool(value) => {
                return Some(Cow::Borrowed(if *value { "true" } else { "false" }));
            }
            Value::Null => return Some(Cow::Borrowed("")),
            Value::Array(items) => match items.as_slice() {
                [only] => value = only,
                [] => return Some(Cow::Borrowed("")),
                _ => return None,
            },
            Value::Object(_) => return None,
        }
    }
}

fn trim_js(text: &str) -> &str {
    text.trim_matches(|ch| {
        matches!(ch,
            '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' |
            '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    })
}

fn parse_number_text(text: &str) -> Option<f64> {
    let text = trim_js(text);
    if text.is_empty() {
        return Some(0.0);
    }
    for (lower, upper, radix) in [("0x", "0X", 16), ("0b", "0B", 2), ("0o", "0O", 8)] {
        if let Some(digits) = text
            .strip_prefix(lower)
            .or_else(|| text.strip_prefix(upper))
        {
            if digits.is_empty() || !digits.chars().all(|ch| ch.is_digit(radix)) {
                return None;
            }
            let significant = digits.trim_start_matches('0');
            return if significant.is_empty() {
                Some(0.0)
            } else {
                u32::from_str_radix(significant, radix)
                    .ok()
                    .map(f64::from)
            };
        }
    }
    text.parse().ok()
}

fn normalize_threshold(text: &str) -> Option<String> {
    let text = trim_js(text);
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, part))
            if (1..=2).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit()) =>
        {
            let value = part.parse::<u64>().ok()?;
            (whole, if part.len() == 1 { value * 10 } else { value })
        }
        Some(_) => return None,
        None => (text, 0),
    };
    if whole.is_empty() || !whole.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    let whole = if whole.is_empty() {
        0
    } else {
        whole.parse::<u64>().ok()?
    };
    let cents = whole.checked_mul(100)?.checked_add(fraction)?;
    (cents <= MONEY_AMOUNT_MAX_CENTS).then(|| format!("{whole}.{fraction:02}"))
}
