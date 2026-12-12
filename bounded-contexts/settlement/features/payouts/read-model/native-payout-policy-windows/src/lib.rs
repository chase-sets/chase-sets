//! Settlement's public owner-policy reads, not a payout quote or command.

use chase_sets_native_fresh_policy_window::{
    ACTIVE_ORDERED_SQL, ActivePolicyRow, FreshWindow, OrderedActiveDocuments, WindowError,
    resolve_fresh_window,
};
use serde_json::{Value, json};
use std::{borrow::Cow, fmt, future::Future};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    Bounds,
    Fee,
}

impl Policy {
    pub const fn key(self) -> &'static str {
        match self {
            Self::Bounds => "settlement.payout-bounds",
            Self::Fee => "settlement.payout-fee",
        }
    }

    pub fn launch(self) -> Value {
        match self {
            Self::Bounds => {
                json!({"currencyCode":"usd","minimumAmount":"5.00","maximumAmount":"10000.00"})
            }
            Self::Fee => json!({
                "label":"Payout fee","percentageBps":25,"fixedAmount":"0.25","firstPayoutOfMonthFixedAmount":"0.00"
            }),
        }
    }

    pub fn decode(self, raw: Value) -> Result<Value, DecodeError> {
        let value = raw.as_object().ok_or(DecodeError::Object(self))?;
        match self {
            Self::Bounds => {
                let field = |key| value.get(key).unwrap_or(&Value::Null);
                let currency = default_text(field("currencyCode"), "usd")?;
                if !trim_js(&currency).eq_ignore_ascii_case("usd") {
                    return Err(DecodeError::Currency);
                }
                let minimum = money(&default_text(field("minimumAmount"), "")?, MINIMUM, true)?;
                let maximum = money(&default_text(field("maximumAmount"), "")?, MAXIMUM, false)?;
                if minimum > maximum {
                    return Err(DecodeError::Bounds);
                }
                Ok(json!({
                    "currencyCode":"usd","minimumAmount":display_money(minimum),"maximumAmount":display_money(maximum)
                }))
            }
            Self::Fee => {
                let fields = [
                    "label",
                    "percentageBps",
                    "fixedAmount",
                    "firstPayoutOfMonthFixedAmount",
                ];
                if value.len() != fields.len() || !fields.iter().all(|key| value.contains_key(*key))
                {
                    return Err(DecodeError::FeeFields);
                }
                let label = value["label"].as_str().ok_or(DecodeError::LabelType)?;
                let bps = value["percentageBps"]
                    .as_f64()
                    .ok_or(DecodeError::BpsType)?;
                if !(0.0..=1_000.0).contains(&bps) || bps.fract() != 0.0 {
                    return Err(DecodeError::BpsRange);
                }
                let fixed = value["fixedAmount"]
                    .as_str()
                    .ok_or(DecodeError::FeeAmountType(FIXED))?;
                let first = value["firstPayoutOfMonthFixedAmount"]
                    .as_str()
                    .ok_or(DecodeError::FeeAmountType(FIRST))?;
                let fixed = bounded_fee(fixed, FIXED)?;
                let first = bounded_fee(first, FIRST)?;
                let label = trim_js(label);
                if label.is_empty() {
                    return Err(DecodeError::EmptyLabel);
                }
                Ok(json!({
                    "label":label,"percentageBps":bps as u16,"fixedAmount":display_money(fixed),
                    "firstPayoutOfMonthFixedAmount":display_money(first)
                }))
            }
        }
    }
}

const MINIMUM: &str = "Payout minimum amount";
const MAXIMUM: &str = "Payout maximum amount";
const FIXED: &str = "Payout fee fixed amount";
const FIRST: &str = "First-payout-of-month fixed amount";
const MONEY_MAX_CENTS: u64 = 999_999_999_999;
const FEE_MAX_CENTS: u64 = 500;

#[derive(Debug, PartialEq, Eq)]
pub enum DecodeError {
    Object(Policy),
    Currency,
    Decimal(&'static str),
    Positive(&'static str),
    Bounds,
    FeeFields,
    LabelType,
    BpsType,
    BpsRange,
    FeeAmountType(&'static str),
    FeeAmountRange(&'static str),
    EmptyLabel,
    Coercion,
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Object(Policy::Bounds) => f.write_str("Settlement payout-bounds policy value must be an object."),
            Self::Object(Policy::Fee) => f.write_str("Settlement payout-fee policy value must be an object."),
            Self::Currency => f.write_str("Only USD settlement is supported."),
            Self::Decimal(field) => write!(f, "{field} must be a valid decimal."),
            Self::Positive(field) => write!(f, "{field} must be greater than zero."),
            Self::Bounds => f.write_str("Payout minimum amount must not exceed the payout maximum amount."),
            Self::FeeFields => f.write_str(
                "Settlement payout-fee policy value must contain exactly: label, percentageBps, fixedAmount, firstPayoutOfMonthFixedAmount.",
            ),
            Self::LabelType => f.write_str("Payout fee label must be a string."),
            Self::BpsType => f.write_str("Payout fee percentage must be a number."),
            Self::BpsRange => f.write_str("Payout fee percentage must be a whole number between 0 and 1000 basis points."),
            Self::FeeAmountType(field) => write!(f, "{field} must be a money string."),
            Self::FeeAmountRange(field) => write!(f, "{field} cannot exceed 5.00 USD."),
            Self::EmptyLabel => f.write_str("Payout fee label is required."),
            Self::Coercion => f.write_str("Cannot convert object to primitive value"),
        }
    }
}

fn trim_js(input: &str) -> &str {
    input.trim_matches(|c| {
        matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

fn default_text<'a>(value: &'a Value, default: &'static str) -> Result<Cow<'a, str>, DecodeError> {
    // Only the bounds policy coerces input. A multi-element array always has
    // a comma (invalid for both currency and decimal), but join still coerces
    // each element before returning it.
    Ok(match value {
        Value::Null => Cow::Borrowed(default),
        Value::String(text) => Cow::Borrowed(text),
        Value::Bool(true) => Cow::Borrowed("true"),
        Value::Bool(false) => Cow::Borrowed("false"),
        Value::Number(number) => {
            let number = number.as_f64().ok_or(DecodeError::Coercion)?;
            if number == 0.0 {
                Cow::Borrowed("0")
            } else {
                Cow::Owned(number.to_string())
            }
        }
        Value::Array(values) => match values.as_slice() {
            [] => Cow::Borrowed(""),
            [only] => default_text(only, "")?,
            many => {
                for value in many {
                    default_text(value, "")?;
                }
                Cow::Borrowed(",")
            }
        },
        Value::Object(fields) if fields.contains_key("toString") => {
            return Err(DecodeError::Coercion);
        }
        Value::Object(_) => Cow::Borrowed("[object Object]"),
    })
}

fn money(text: &str, field: &'static str, allow_zero: bool) -> Result<u64, DecodeError> {
    fn cents(text: &str) -> Option<u64> {
        let text = trim_js(text);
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
        let fractional = fraction
            .bytes()
            .zip([10, 1])
            .map(|(byte, place)| u64::from(byte - b'0') * place)
            .sum::<u64>();
        whole
            .checked_mul(100)?
            .checked_add(fractional)
            .filter(|value| *value <= MONEY_MAX_CENTS)
    }

    let amount = cents(text).ok_or(DecodeError::Decimal(field))?;
    if amount == 0 && !allow_zero {
        return Err(DecodeError::Positive(field));
    }
    Ok(amount)
}

fn bounded_fee(text: &str, field: &'static str) -> Result<u64, DecodeError> {
    let cents = money(text, field, true)?;
    if cents > FEE_MAX_CENTS {
        return Err(DecodeError::FeeAmountRange(field));
    }
    Ok(cents)
}

fn display_money(cents: u64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

pub struct PayoutPolicyRead(Policy);

impl PayoutPolicyRead {
    pub fn statement(&self) -> &'static str {
        ACTIVE_ORDERED_SQL
    }
    pub fn policy_key(&self) -> &'static str {
        self.0.key()
    }
}

pub trait SettlementPayoutDocuments: Sync {
    type Error: Send;

    /// Execute exactly this read on the Settlement owner pool and preserve row order.
    fn select(
        &self,
        read: PayoutPolicyRead,
    ) -> impl Future<Output = Result<Vec<ActivePolicyRow<Value>>, Self::Error>> + Send;
}

struct Bound<'a, S>(&'a S, Policy);

impl<S: SettlementPayoutDocuments> OrderedActiveDocuments for Bound<'_, S> {
    type Raw = Value;
    type Error = S::Error;

    async fn read_active(&self) -> Result<Vec<ActivePolicyRow<Value>>, S::Error> {
        self.0.select(PayoutPolicyRead(self.1)).await
    }
}

pub async fn read<S: SettlementPayoutDocuments>(
    source: &S,
    policy: Policy,
    at: &str,
) -> Result<FreshWindow<Value>, WindowError<S::Error, DecodeError>> {
    resolve_fresh_window(
        &Bound(source, policy),
        at,
        || policy.launch(),
        |raw| policy.decode(raw),
    )
    .await
}
