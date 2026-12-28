use serde_json::{Value, json};
use std::{borrow::Cow, collections::HashSet, fmt};

const SHIPPING_ALLOWANCE_BPS: u16 = 500;
const MAX_MONEY_CENTS: u64 = 999_999_999_999;
const CATEGORIES: [&str; 3] = ["card", "bank-account", "platform-credit"];
/// The one category a band can still have, before those a stored band may have had.
const BAND_CATEGORIES: [&str; 3] = [ANY, "raw", "graded"];
const ANY: &str = "any";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    Marketplace,
    Checkout,
    Authenticity,
}

impl Policy {
    pub const fn key(self) -> &'static str {
        match self {
            Self::Marketplace => "commercial-terms.marketplace-sales-fee-schedule",
            Self::Checkout => "commercial-terms.checkout-processing-fee",
            Self::Authenticity => "commercial-terms.authenticity-fee",
        }
    }

    pub fn launch(self) -> Value {
        match self {
            Self::Marketplace => json!({
                "label": "Standard seller terms",
                "marketplaceSalesFeePercentageBps": 500,
                "marketplaceSalesFeeFixedAmount": "0.00",
                "marketplaceSalesFeeCapAmount": "25.00",
                "shippingAllowancePercentageBps": SHIPPING_ALLOWANCE_BPS
            }),
            Self::Checkout => json!({
                "enabledJurisdictions": ["US"],
                "base": {"percentageBps": 290, "fixedAmount": "0.30"},
                "methodAdjustments": [
                    {"paymentMethodCategory":"card","percentageBpsDelta":0,"fixedAmountDelta":"0.00"},
                    {"paymentMethodCategory":"bank-account","percentageBpsDelta":-240,"fixedAmountDelta":"-0.30"},
                    {"paymentMethodCategory":"platform-credit","percentageBpsDelta":-290,"fixedAmountDelta":"-0.30"}
                ]
            }),
            Self::Authenticity => json!({
                "optInThresholdAmount": "100.00",
                "bands": [{
                    "minOrderValueAmount": "0.00",
                    "category": ANY,
                    "flatAmount": "8.00",
                    "percentageBps": 200,
                    "capAmount": "50.00"
                }]
            }),
        }
    }

    pub fn decode(self, raw: Value) -> Result<Value, DecodeError> {
        if !raw.is_object() {
            return Err(domain(match self {
                Self::Marketplace => {
                    "Marketplace sales fee schedule policy value must be an object."
                }
                Self::Checkout => "Checkout processing-fee policy value must be an object.",
                Self::Authenticity => "Authenticity fee policy value must be an object.",
            }));
        }
        match self {
            Self::Marketplace => marketplace(&raw),
            Self::Checkout => checkout(&raw),
            Self::Authenticity => authenticity(&raw),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum DecodeError {
    Domain(Cow<'static, str>),
    Coercion,
}

fn domain(message: impl Into<Cow<'static, str>>) -> DecodeError {
    DecodeError::Domain(message.into())
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Domain(text) => f.write_str(text),
            Self::Coercion => f.write_str("Cannot convert object to primitive value"),
        }
    }
}

fn marketplace(raw: &Value) -> Result<Value, DecodeError> {
    let label = string(&raw["label"])?;
    let label = trim_js(&label);
    if label.is_empty() {
        return Err(domain("Marketplace sales fee schedule label is required."));
    }
    let bps = nonnegative_bps(
        number(raw.get("marketplaceSalesFeePercentageBps"))?,
        "Marketplace sales fee percentage",
    )?;
    let fixed = nonnegative_money(
        &raw["marketplaceSalesFeeFixedAmount"],
        "Marketplace sales fee fixed amount",
        true,
    )?;
    let cap = nonnegative_money(
        &raw["marketplaceSalesFeeCapAmount"],
        "Marketplace sales fee cap amount",
        false,
    )?;
    let shipping = match raw
        .get("shippingAllowancePercentageBps")
        .filter(|value| !value.is_null())
    {
        None => SHIPPING_ALLOWANCE_BPS,
        value => nonnegative_bps(number(value)?, "Shipping allowance percentage")?,
    };
    Ok(json!({
        "label": label,
        "marketplaceSalesFeePercentageBps": bps,
        "marketplaceSalesFeeFixedAmount": fixed,
        "marketplaceSalesFeeCapAmount": cap,
        "shippingAllowancePercentageBps": shipping
    }))
}

fn checkout(raw: &Value) -> Result<Value, DecodeError> {
    let jurisdictions = raw["enabledJurisdictions"]
        .as_array()
        .filter(|codes| !codes.is_empty())
        .ok_or_else(|| {
            domain("Checkout processing-fee policy must enable at least one jurisdiction.")
        })?;
    let jurisdictions = jurisdictions
        .iter()
        .map(|entry| {
            let code = entry
                .as_str()
                .ok_or_else(|| domain("Enabled jurisdiction codes must be strings."))?;
            let code = trim_js(code).to_uppercase();
            if code.len() != 2 || !code.bytes().all(|byte| byte.is_ascii_uppercase()) {
                return Err(domain(
                    "Enabled jurisdiction codes must be a two-letter ISO country code.",
                ));
            }
            Ok(code)
        })
        .collect::<Result<Vec<_>, _>>()?;

    let base = &raw["base"];
    if !base.is_object() && !base.is_array() {
        return Err(domain(
            "Checkout processing-fee policy base terms are required.",
        ));
    }
    let base_bps = nonnegative_bps(
        number(base.get("percentageBps"))?,
        "Checkout processing-fee base percentage",
    )?;
    let base_fixed = nonnegative_money(
        &base["fixedAmount"],
        "Checkout processing-fee base fixed amount",
        true,
    )?;
    let adjustments = raw["methodAdjustments"].as_array().ok_or_else(|| {
        domain("Checkout processing-fee policy method adjustments must be a list.")
    })?;
    let adjustments = adjustments
        .iter()
        .map(method)
        .collect::<Result<Vec<_>, _>>()?;
    let mut seen = [false; 3];
    let mut serialized = Vec::with_capacity(adjustments.len());
    for (category, bps, fixed) in adjustments {
        if std::mem::replace(&mut seen[category], true) {
            return Err(domain(
                "Checkout processing-fee policy method adjustments must not repeat a category.",
            ));
        }
        serialized.push(json!({
            "paymentMethodCategory": CATEGORIES[category], "percentageBpsDelta": bps, "fixedAmountDelta": fixed
        }));
    }
    Ok(json!({
        "enabledJurisdictions": jurisdictions,
        "base": {"percentageBps": base_bps, "fixedAmount": base_fixed},
        "methodAdjustments": serialized
    }))
}

fn method(raw: &Value) -> Result<(usize, i16, String), DecodeError> {
    if !raw.is_object() && !raw.is_array() {
        return Err(domain(
            "Checkout processing-fee method adjustment must be an object.",
        ));
    }
    let category = CATEGORIES.iter().position(|category| raw["paymentMethodCategory"] == *category)
        .ok_or_else(|| domain("Checkout processing-fee method adjustment category must be one of card, bank-account, platform-credit."))?;
    let bps = raw["percentageBpsDelta"]
        .as_f64()
        .filter(|value| value.fract() == 0.0)
        .ok_or_else(|| {
            domain("Method adjustment percentage delta must be a whole number of basis points.")
        })?;
    if !(-10_000.0..=10_000.0).contains(&bps) {
        return Err(domain(
            "Method adjustment percentage delta must be between -10000 and 10000 basis points.",
        ));
    }
    let fixed = raw["fixedAmountDelta"]
        .as_str()
        .ok_or_else(|| domain("Method adjustment fixed-amount delta must be a decimal string."))?;
    let fixed = money(fixed, true)
        .ok_or_else(|| domain("Method adjustment fixed-amount delta must be a signed decimal."))?;
    Ok((category, bps as i16, format_money(fixed)))
}

/// Every band is checked, and compared with the others, before those of a retired category go.
fn authenticity(raw: &Value) -> Result<Value, DecodeError> {
    let threshold = nonnegative_money(
        &raw["optInThresholdAmount"],
        "Authenticity fee opt-in threshold",
        true,
    )?;
    let bands = raw["bands"]
        .as_array()
        .filter(|bands| !bands.is_empty())
        .ok_or_else(|| domain("Authenticity fee policy must declare at least one band."))?;
    let bands = bands.iter().map(band).collect::<Result<Vec<_>, _>>()?;
    let mut seen = HashSet::new();
    let mut pairs = bands
        .iter()
        .map(|band| (&band["category"], &band["minOrderValueAmount"]));
    if !pairs.all(|pair| seen.insert(pair)) {
        return Err(domain(
            "Authenticity fee policy bands must not repeat a minimum order value.",
        ));
    }
    let bands: Vec<&Value> = bands
        .iter()
        .filter(|band| band["category"] == ANY)
        .collect();
    Ok(json!({ "optInThresholdAmount": threshold, "bands": bands }))
}

fn band(raw: &Value) -> Result<Value, DecodeError> {
    if !raw.is_object() && !raw.is_array() {
        return Err(domain("Authenticity fee band must be an object."));
    }
    let minimum = nonnegative_money(
        &raw["minOrderValueAmount"],
        "Authenticity fee band minimum order value",
        true,
    )?;
    let category = BAND_CATEGORIES
        .into_iter()
        .find(|category| raw["category"] == *category)
        .ok_or_else(|| domain("Authenticity fee band category must be \"any\"."))?;
    let flat = nonnegative_money(
        &raw["flatAmount"],
        "Authenticity fee band flat amount",
        true,
    )?;
    let bps = nonnegative_bps(
        number(raw.get("percentageBps"))?,
        "Authenticity fee band percentage",
    )?;
    let cap = nonnegative_money(&raw["capAmount"], "Authenticity fee band cap amount", false)?;
    Ok(json!({
        "minOrderValueAmount": minimum,
        "category": category,
        "flatAmount": flat,
        "percentageBps": bps,
        "capAmount": cap
    }))
}

fn trim_js(input: &str) -> &str {
    input.trim_matches(|ch| {
        matches!(ch,
        '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' |
        '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

fn string(raw: &Value) -> Result<Cow<'_, str>, DecodeError> {
    Ok(match raw {
        // All direct callers use String(value ?? "") and Array#join writes an
        // empty element for null, including in nested arrays.
        Value::Null => Cow::Borrowed(""),
        Value::String(s) => Cow::Borrowed(s),
        Value::Bool(true) => Cow::Borrowed("true"),
        Value::Bool(false) => Cow::Borrowed("false"),
        Value::Number(n) => Cow::Owned(
            ryu_js::Buffer::new()
                .format(n.as_f64().ok_or(DecodeError::Coercion)?)
                .into(),
        ),
        Value::Array(values) => {
            let mut out = String::new();
            for (index, value) in values.iter().enumerate() {
                if index != 0 {
                    out.push(',');
                }
                out.push_str(&string(value)?);
            }
            Cow::Owned(out)
        }
        Value::Object(fields) if fields.contains_key("toString") => {
            return Err(DecodeError::Coercion);
        }
        Value::Object(_) => Cow::Borrowed("[object Object]"),
    })
}

fn number(raw: Option<&Value>) -> Result<Option<f64>, DecodeError> {
    let Some(raw) = raw else { return Ok(None) };
    Ok(match raw {
        Value::Null => Some(0.0),
        Value::Bool(value) => Some(u8::from(*value).into()),
        Value::Number(value) => value.as_f64(),
        _ => {
            let text = string(raw)?;
            let text = trim_js(&text);
            let base = [
                ("0x", 16),
                ("0X", 16),
                ("0b", 2),
                ("0B", 2),
                ("0o", 8),
                ("0O", 8),
            ]
            .into_iter()
            .find_map(|(prefix, base)| text.strip_prefix(prefix).map(|digits| (digits, base)));
            if text.is_empty() {
                Some(0.0)
            } else if let Some((digits, base)) = base {
                if digits.is_empty() || !digits.chars().all(|ch| ch.is_digit(base)) {
                    None
                } else {
                    let digits = digits.trim_start_matches('0');
                    radix_number(digits, base)
                }
            } else {
                text.parse().ok()
            }
        }
    })
}

fn radix_number(digits: &str, base: u32) -> Option<f64> {
    if digits.is_empty() {
        return Some(0.0);
    }
    if let Ok(number) = u32::from_str_radix(digits, base) {
        return Some(number.into());
    }
    // We only need to distinguish a finite integer above the policy range from
    // numbers that round to Infinity (at least 54 leading ones in 1024 bits).
    let mut bits = digits
        .chars()
        .flat_map(|ch| {
            let digit = ch.to_digit(base).expect("validated radix digit");
            (0..base.ilog2())
                .rev()
                .map(move |position| digit & (1 << position) != 0)
        })
        .skip_while(|bit| !bit);
    let leading_ones = bits.by_ref().take(54).filter(|bit| *bit).count() == 54;
    let width = bits.take(971).count() + 54;
    if width > 1024 || (width == 1024 && leading_ones) {
        None
    } else {
        Some(f64::from(u32::MAX))
    }
}

fn nonnegative_bps(value: Option<f64>, field: &str) -> Result<u16, DecodeError> {
    let bps = value
        .filter(|value| value.fract() == 0.0)
        .ok_or_else(|| domain(format!("{field} must be a whole number of basis points.")))?;
    if bps < 0.0 {
        return Err(domain(format!("{field} must be zero or greater.")));
    }
    if bps > 10_000.0 {
        return Err(domain(format!("{field} cannot exceed 10000 basis points.")));
    }
    Ok(bps as u16)
}

fn money(text: &str, signed: bool) -> Option<i64> {
    let text = trim_js(text);
    let (text, negative) = if signed {
        text.strip_prefix('-')
            .map_or((text, false), |rest| (rest, true))
    } else {
        (text, false)
    };
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) if (1..=2).contains(&fraction.len()) => (whole, fraction),
        Some(_) => return None,
        None => (text, ""),
    };
    if whole.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let whole = match whole.trim_start_matches('0') {
        "" => 0,
        digits => digits.parse::<u64>().ok()?,
    };
    let fraction = fraction
        .bytes()
        .zip([10, 1])
        .map(|(byte, place)| u64::from(byte - b'0') * place)
        .sum::<u64>();
    let cents = whole.checked_mul(100)?.checked_add(fraction)?;
    if cents > MAX_MONEY_CENTS {
        return None;
    }
    Some(if negative {
        -(cents as i64)
    } else {
        cents as i64
    })
}

fn nonnegative_money(raw: &Value, field: &str, allow_zero: bool) -> Result<String, DecodeError> {
    let cents = money(&string(raw)?, false)
        .ok_or_else(|| domain(format!("{field} must be a valid decimal.")))?;
    if cents == 0 && !allow_zero {
        return Err(domain(format!("{field} must be greater than zero.")));
    }
    Ok(format_money(cents))
}

fn format_money(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let cents = cents.unsigned_abs();
    format!("{sign}{}.{:02}", cents / 100, cents % 100)
}
