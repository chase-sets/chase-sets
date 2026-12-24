//! `decodeSellerComplianceCohortPolicyValue`.
use serde_json::{Map, Value};
use std::sync::Arc;

/// `MONEY_AMOUNT_MAX_CENTS`.
pub(crate) const MAX_CENTS: i128 = 999_999_999_999;
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cancelled {
    Exclude,
    ExcludeIfFullyRefunded,
    Count,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    ProductId,
    CatalogItemId,
    SelectedOptionId,
    GradedCard,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    pub source: Source,
    pub value: String,
}

/// An activated policy. The decoder refuses one with a field left open, so every
/// activated value is what the incumbent calls configured.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    pub currency: String,
    pub transactions: i64,
    pub gross: i128,
    pub disclosure: i128,
    pub window_months: i64,
    pub lookback_months: i64,
    pub inclusive: bool,
    pub adds_shipping: bool,
    pub excludes_refunded: bool,
    pub cancelled: Cancelled,
    pub counts_mixed: bool,
    pub counts_unclassifiable: bool,
    pub rules: Vec<Rule>,
}

/// A stored value that decodes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decoded {
    /// Set on a policy that is not activated too, and read all the same.
    pub lookback_months: Option<i64>,
    /// None: not activated.
    pub policy: Option<Arc<Policy>>,
}

/// The incumbent's decoder throws.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Malformed;

type Read<T> = Result<Option<T>, Malformed>;

struct Fields<'a>(&'a Map<String, Value>);

impl Fields<'_> {
    fn get(&self, key: &str) -> Option<&Value> {
        self.0.get(key).filter(|value| !value.is_null())
    }

    fn read<T>(&self, key: &str, read: impl FnOnce(&Value) -> Option<T>) -> Read<T> {
        self.get(key)
            .map(|value| read(value).ok_or(Malformed))
            .transpose()
    }

    fn integer(&self, key: &str, most: i64) -> Read<i64> {
        self.read(key, |value| {
            let number = value.as_f64()?;
            let whole = number.fract() == 0.0 && (1.0..=most as f64).contains(&number);
            whole.then_some(number as i64)
        })
    }

    fn flag(&self, key: &str) -> Read<bool> {
        self.read(key, Value::as_bool)
    }

    /// Cents as a text of digits or as a number JavaScript holds exactly.
    fn cents(&self, key: &str) -> Read<i128> {
        self.read(key, |value| {
            let cents = match value {
                Value::Number(number) => {
                    let number = number.as_f64()?;
                    let whole = number.fract() == 0.0 && (0.0..=MAX_SAFE).contains(&number);
                    whole.then_some(number as i128)?
                }
                Value::String(text) => {
                    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
                        return None;
                    }
                    match text.trim_start_matches('0') {
                        "" => 0,
                        // One too long for the type is over the bound as well.
                        digits => digits.parse().ok()?,
                    }
                }
                _ => return None,
            };
            (cents <= MAX_CENTS).then_some(cents)
        })
    }

    fn one_of<T: Copy>(&self, key: &str, known: &[(&str, T)]) -> Read<T> {
        self.read(key, |value| {
            let text = value.as_str()?;
            known.iter().find(|(name, _)| *name == text).map(|k| k.1)
        })
    }

    fn rules(&self) -> Read<Vec<Rule>> {
        self.read("classificationRules", |value| {
            let rules = value.as_array().filter(|rules| !rules.is_empty())?;
            rules.iter().map(rule).collect()
        })
    }
}

fn rule(entry: &Value) -> Option<Rule> {
    let entry = entry.as_object()?;
    let source = match entry.get("source")?.as_str()? {
        "productId" => Source::ProductId,
        "catalogItemId" => Source::CatalogItemId,
        "selectedOptionId" => Source::SelectedOptionId,
        "gradedCard" => Source::GradedCard,
        _ => return None,
    };
    let value = entry.get("value")?.as_str().filter(|v| !v.is_empty())?;
    Some(Rule {
        source,
        value: value.to_owned(),
    })
}

pub fn decode(raw: &Value) -> Result<Decoded, Malformed> {
    let fields = Fields(raw.as_object().ok_or(Malformed)?);
    let activated = fields.flag("activated")?.ok_or(Malformed)?;
    let currency = fields.read("currencyCode", |value| {
        let code = value.as_str()?;
        let known = code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase());
        known.then(|| code.to_owned())
    })?;
    let transactions = fields.integer("qualifyingTransactionCount", 1_000_000)?;
    let gross = fields.cents("qualifyingGrossCents")?;
    let disclosure = fields.cents("disclosureGrossCents")?;
    let window_months = fields.integer("windowMonths", 24)?;
    let lookback_months = fields.integer("lookbackMonths", 60)?;
    let inclusive = fields.flag("comparisonIsInclusive")?;
    let unit = fields.one_of("saleUnit", &[("captured-order", ())])?;
    let adds_shipping = fields.one_of(
        "qualifyingGrossBasis",
        &[("item-gross", false), ("item-gross-plus-shipping", true)],
    )?;
    let excludes_refunded = fields.one_of(
        "refundTreatment",
        &[("exclude-refunded", true), ("count-refunded", false)],
    )?;
    let cancelled = fields.one_of(
        "postCaptureCancellationTreatment",
        &[
            ("exclude-cancelled", Cancelled::Exclude),
            (
                "exclude-if-fully-refunded",
                Cancelled::ExcludeIfFullyRefunded,
            ),
            ("count-cancelled", Cancelled::Count),
        ],
    )?;
    let counts_mixed = fields.one_of(
        "mixedLineTreatment",
        &[("exclude-mixed", false), ("count-mixed", true)],
    )?;
    let counts_unclassifiable = fields.one_of(
        "unclassifiableTreatment",
        &[
            ("exclude-unclassifiable", false),
            ("count-unclassifiable", true),
        ],
    )?;
    let rules = fields.rules()?;
    if matches!((lookback_months, window_months), (Some(l), Some(w)) if l < w)
        || matches!((gross, disclosure), (Some(g), Some(d)) if d < g)
    {
        return Err(Malformed);
    }
    let configured = || {
        unit?;
        Some(Policy {
            currency: currency?,
            transactions: transactions?,
            gross: gross?,
            disclosure: disclosure?,
            window_months: window_months?,
            lookback_months: lookback_months?,
            inclusive: inclusive?,
            adds_shipping: adds_shipping?,
            excludes_refunded: excludes_refunded?,
            cancelled: cancelled?,
            counts_mixed: counts_mixed?,
            counts_unclassifiable: counts_unclassifiable?,
            rules: rules?,
        })
    };
    let policy = if activated {
        Some(Arc::new(configured().ok_or(Malformed)?))
    } else {
        None
    };
    Ok(Decoded {
        lookback_months,
        policy,
    })
}
