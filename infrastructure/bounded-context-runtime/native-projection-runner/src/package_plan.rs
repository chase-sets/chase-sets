//! `buildPackagePlan` (`contracts/product-measures/index.ts`) over a stored
//! postage policy and the stored product measures. The arithmetic is
//! JavaScript's, on doubles, in its order.
use crate::js;
use serde_json::{Map, Value, json};

/// A policy or measure the incumbent's plan throws over, or one whose types
/// this port does not coerce as JavaScript would.
#[derive(Debug, PartialEq, Eq)]
pub struct Unplanned;

/// `PostagePolicy` with `defaultPostagePolicy` under it.
#[derive(Debug, Clone, PartialEq)]
pub struct Policy {
    max_letter_units: f64,
    max_letter_weight: f64,
    max_letter_thickness: f64,
    max_letter_value: f64,
    envelope_weight: f64,
    packaging_weight: f64,
    version: Value,
    parcel_options: Vec<Value>,
    letter_flags: Vec<Value>,
    parcel_flags: Vec<Value>,
    signature_options: Vec<Value>,
    /// Whether the policy itself names `signature_options`.
    signature_options_named: bool,
    signature_value: Option<f64>,
    signature_flags: Vec<Value>,
    /// Whether the policy itself names `signature_flags`.
    signature_flags_named: bool,
    insurance_value: Option<f64>,
}

impl Policy {
    /// The active policy's stored payload, or none for the default.
    pub fn stored(payload: Option<&Value>) -> Result<Self, Unplanned> {
        let none = Map::new();
        let stored = match payload {
            None => &none,
            Some(payload) => payload.as_object().ok_or(Unplanned)?,
        };
        let number = |name: &str, default: f64| match stored.get(name) {
            None => Ok(default),
            Some(value) => value.as_f64().ok_or(Unplanned),
        };
        // `!= null`: a stored null is no threshold.
        let threshold = |name: &str, default: f64| match stored.get(name) {
            None => Ok(Some(default)),
            Some(Value::Null) => Ok(None),
            Some(value) => value.as_f64().map(Some).ok_or(Unplanned),
        };
        let list = |name: &str, default: &[&str]| match stored.get(name) {
            None => Ok(default.iter().map(|value| json!(value)).collect()),
            Some(value) => value.as_array().cloned().ok_or(Unplanned),
        };
        let named = |name: &str| payload.is_none() || stored.contains_key(name);
        Ok(Self {
            max_letter_units: number("maxLetterUnits", 8.0)?,
            max_letter_weight: number("maxLetterWeightOunces", 3.5)?,
            max_letter_thickness: number("maxLetterThicknessInches", 0.25)?,
            max_letter_value: number("maxLetterDeclaredValueAmount", 50.0)?,
            envelope_weight: number("letterEnvelopeWeightOunces", 0.4)?,
            packaging_weight: number("parcelPackagingWeightOunces", 2.0)?,
            version: match stored.get("policyVersion") {
                None => json!("default-postage-policy-v3"),
                Some(version) => version.clone(),
            },
            parcel_options: list("parcelRequiredShippingOptions", &["expedited", "priority"])?,
            letter_flags: list("letterRequiredPhysicalFlags", &["bendable"])?,
            parcel_flags: list(
                "parcelRequiredPhysicalFlags",
                &["rigid", "metal", "jumbo", "irregular"],
            )?,
            signature_options: list("signatureRequiredShippingOptions", &["priority"])?,
            signature_options_named: named("signatureRequiredShippingOptions"),
            signature_value: threshold("signatureRequiredDeclaredValueAmount", 250.0)?,
            signature_flags: list("signatureRequiredPhysicalFlags", &[])?,
            signature_flags_named: named("signatureRequiredPhysicalFlags"),
            insurance_value: threshold("insuranceRequiredDeclaredValueAmount", 500.0)?,
        })
    }

    /// What a channel record asks of any policy: a signature for priority, and
    /// no letter for an order that must be tracked. It spreads the policy's own
    /// shipping options before any default applies, so one that has none throws.
    pub fn for_record(mut self, tracked: bool) -> Result<Self, Unplanned> {
        if !self.signature_options_named {
            return Err(Unplanned);
        }
        self.signature_options.push(json!("priority"));
        if tracked {
            self.max_letter_units = 0.0;
        }
        Ok(self)
    }

    /// Whether a physical flag can require a signature. The record reads the
    /// list from the policy itself, so one that has none throws.
    pub fn signs_for_flags(&self) -> Result<bool, Unplanned> {
        if self.signature_flags_named {
            Ok(!self.signature_flags.is_empty())
        } else {
            Err(Unplanned)
        }
    }
}

/// The members of a stored measure the plan reads.
#[derive(Debug, Clone, PartialEq)]
pub struct Measure {
    length: f64,
    width: f64,
    height: f64,
    weight: f64,
    flags: Vec<Value>,
    non_stackable: bool,
    version: String,
}

impl Measure {
    pub fn stored(value: &Value) -> Result<Self, Unplanned> {
        let number = |name: &str| value[name].as_f64().ok_or(Unplanned);
        Ok(Self {
            length: number("unitLengthInches")?,
            width: number("unitWidthInches")?,
            height: number("unitHeightInches")?,
            weight: number("unitWeightOunces")?,
            flags: value["physicalFlags"]
                .as_array()
                .cloned()
                .ok_or(Unplanned)?,
            non_stackable: value["stackBehavior"] == "non-stackable",
            version: value["measureVersion"]
                .as_str()
                .ok_or(Unplanned)?
                .to_owned(),
        })
    }

    fn has(&self, flag: &Value) -> bool {
        self.flags.contains(flag)
    }
}

#[derive(Debug, Clone)]
pub struct Line {
    pub product: String,
    pub quantity: f64,
    pub measure: Option<Measure>,
}

type Measured<'a> = (&'a Line, &'a Measure);

/// `buildPackagePlan`: the plan as `JSON.stringify` keeps it.
pub fn build(option: &Value, subtotal: f64, policy: &Policy, lines: &[Line]) -> Value {
    let missing: Vec<&str> = lines
        .iter()
        .filter(|line| line.measure.is_none())
        .map(|line| line.product.as_str())
        .collect();
    let measured: Vec<Measured<'_>> = lines
        .iter()
        .filter_map(|line| line.measure.as_ref().map(|measure| (line, measure)))
        .collect();
    let (letter, signature, packages) = if missing.is_empty() {
        let letter = letter_reasons(&measured, option, subtotal, policy);
        let package = if letter.is_empty() {
            letter_package(&measured, policy)
        } else {
            parcel_package(&measured, option, policy)
        };
        let signature = signature_reasons(&measured, option, subtotal, policy);
        (letter, signature, vec![package])
    } else {
        let signature = signature_reasons(&[], option, subtotal, policy);
        (vec!["missing-product-measures"], signature, vec![])
    };
    json!({
        "packagePlanVersion": "measured-package-plan-v1",
        "packageCount": packages.len(),
        "packages": packages,
        "letterEligibility": { "eligible": letter.is_empty(), "reasons": letter },
        "postagePolicySnapshot": snapshot(policy, &letter, &signature, subtotal),
        "missingProductIds": missing,
    })
}

fn letter_reasons(
    lines: &[Measured<'_>],
    option: &Value,
    subtotal: f64,
    policy: &Policy,
) -> Vec<&'static str> {
    let quantity = lines.iter().fold(0.0, |sum, (line, _)| sum + line.quantity);
    let eligible = |(_, measure): &Measured<'_>| {
        policy.letter_flags.iter().all(|flag| measure.has(flag))
            && policy.parcel_flags.iter().all(|flag| !measure.has(flag))
    };
    [
        (
            policy.parcel_options.contains(option),
            "shipping-option-requires-parcel",
        ),
        (
            quantity > policy.max_letter_units,
            "too-many-units-for-letter",
        ),
        (
            weight(lines) + policy.envelope_weight > policy.max_letter_weight,
            "too-heavy-for-letter",
        ),
        (
            stacked(lines) > policy.max_letter_thickness,
            "too-thick-for-letter",
        ),
        (
            subtotal > policy.max_letter_value,
            "declared-value-requires-parcel",
        ),
        (!lines.iter().all(eligible), "product-type-requires-parcel"),
    ]
    .into_iter()
    .filter_map(|(applies, reason)| applies.then_some(reason))
    .collect()
}

fn signature_reasons(
    lines: &[Measured<'_>],
    option: &Value,
    subtotal: f64,
    policy: &Policy,
) -> Vec<&'static str> {
    let flagged =
        |(_, measure): &Measured<'_>| policy.signature_flags.iter().any(|flag| measure.has(flag));
    [
        (
            policy.signature_options.contains(option),
            "shipping-option-requires-signature",
        ),
        (
            policy
                .signature_value
                .is_some_and(|value| subtotal >= value),
            "declared-value-requires-signature",
        ),
        (lines.iter().any(flagged), "product-type-requires-signature"),
    ]
    .into_iter()
    .filter_map(|(applies, reason)| applies.then_some(reason))
    .collect()
}

fn snapshot(policy: &Policy, letter: &[&str], signature: &[&str], subtotal: f64) -> Value {
    let insured = policy
        .insurance_value
        .is_some_and(|value| subtotal >= value);
    let insurance: &[&str] = if insured {
        &["declared-value-requires-insurance"]
    } else {
        &[]
    };
    let tier = if insured {
        "carrier-insured"
    } else if !signature.is_empty() {
        "signature-confirmed"
    } else if !letter.is_empty() {
        "tracked-parcel"
    } else {
        "letter-untracked"
    };
    json!({
        "policyVersion": policy.version,
        "parcelRequired": !letter.is_empty(),
        "parcelReasons": letter,
        "signatureRequired": !signature.is_empty(),
        "signatureReasons": signature,
        "insuranceRequired": insured,
        "insuranceReasons": insurance,
        "insuredValueAmount": insured.then(|| to_fixed_2(subtotal)),
        "shippingEvidenceTier": tier,
    })
}

fn letter_package(lines: &[Measured<'_>], policy: &Policy) -> Value {
    let weight = round_up(weight(lines) + policy.envelope_weight, 100.0);
    json!({
        "packageId": "pkg_1",
        "mailpieceClass": "letter",
        "lengthInches": 9.5,
        "widthInches": 4.125,
        "heightInches": round_up(stacked(lines), 1000.0),
        "weightOunces": weight,
        "billableWeightOunces": weight,
        "serviceLevel": "letter",
        "productMeasureVersions": versions(lines),
    })
}

fn parcel_package(lines: &[Measured<'_>], option: &Value, policy: &Policy) -> Value {
    let longest = |side: fn(&Measure) -> f64| {
        lines
            .iter()
            .map(|(_, measure)| side(measure))
            .fold(f64::NEG_INFINITY, f64::max)
    };
    let height = lines.iter().fold(0.0, |sum, (line, measure)| {
        let units = if measure.non_stackable {
            line.quantity
        } else {
            line.quantity.max(1.0)
        };
        sum + measure.height * units
    });
    let weight = (weight(lines) + policy.packaging_weight).max(1.0);
    json!({
        "packageId": "pkg_1",
        "mailpieceClass": "parcel",
        "lengthInches": round_up(longest(|measure| measure.length).max(6.0), 100.0),
        "widthInches": round_up(longest(|measure| measure.width).max(4.0), 100.0),
        "heightInches": round_up(height.max(0.75), 100.0),
        "weightOunces": round_up(weight, 100.0),
        "billableWeightOunces": weight.ceil(),
        "serviceLevel": match option.as_str() {
            Some("priority") => "priority-parcel",
            Some("expedited") => "expedited-parcel",
            _ => "standard-parcel",
        },
        "productMeasureVersions": versions(lines),
    })
}

fn weight(lines: &[Measured<'_>]) -> f64 {
    lines.iter().fold(0.0, |sum, (line, measure)| {
        sum + measure.weight * line.quantity
    })
}

fn stacked(lines: &[Measured<'_>]) -> f64 {
    lines.iter().fold(0.0, |sum, (line, measure)| {
        sum + measure.height * line.quantity
    })
}

fn versions(lines: &[Measured<'_>]) -> Vec<String> {
    let mut versions: Vec<String> = Vec::new();
    for (_, measure) in lines {
        if !versions.contains(&measure.version) {
            versions.push(measure.version.clone());
        }
    }
    js::sort(&mut versions);
    versions
}

fn round_up(value: f64, factor: f64) -> f64 {
    (value * factor).ceil() / factor
}

/// `moneyToNumber`: `Number.parseFloat`, and 0 for what is no finite number.
pub fn money(text: &str) -> f64 {
    let text = text.trim_start_matches(js::is_whitespace);
    let bytes = text.as_bytes();
    let digits = |from: usize| {
        bytes[from..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count()
    };
    let mut end = usize::from(matches!(bytes.first(), Some(b'+' | b'-')));
    let whole = digits(end);
    end += whole;
    let mut fraction = 0;
    if bytes.get(end) == Some(&b'.') {
        fraction = digits(end + 1);
        if whole + fraction > 0 {
            end += 1 + fraction;
        }
    }
    if whole + fraction == 0 {
        return 0.0;
    }
    if matches!(bytes.get(end), Some(b'e' | b'E')) {
        let signed = end + 1 + usize::from(matches!(bytes.get(end + 1), Some(b'+' | b'-')));
        let exponent = bytes.get(signed..).map_or(0, |_| digits(signed));
        if exponent > 0 {
            end = signed + exponent;
        }
    }
    text[..end]
        .parse()
        .ok()
        .filter(|n: &f64| n.is_finite())
        .unwrap_or(0.0)
}

/// `Number.prototype.toFixed(2)` of a value at or over a threshold: the exact
/// binary value, ties away from zero, and plain `ToString` from 1e21.
fn to_fixed_2(value: f64) -> String {
    if value.abs() >= 1e21 {
        return ryu_js::Buffer::new().format_finite(value).to_owned();
    }
    // Rust formats the exact value too, but rounds a tie to even. A tie is an
    // odd multiple of 1/8, so its cents never carry.
    if (value * 8.0).abs() % 2.0 != 1.0 {
        return format!("{value:.2}");
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let (whole, cents) = (value.abs().trunc(), (value.abs().fract() * 100.0).ceil());
    format!("{sign}{whole:.0}.{cents:02.0}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn money_reads_a_number_prefix() {
        for (text, value) in [
            ("12.34", 12.34),
            (" 7", 7.0),
            ("-0.5x", -0.5),
            (".5", 0.5),
            ("5.", 5.0),
            ("1e3", 1000.0),
            ("1e", 1.0),
            ("1e+", 1.0),
            ("", 0.0),
            (".", 0.0),
            ("+", 0.0),
            ("free", 0.0),
            ("Infinity", 0.0),
            ("1e999", 0.0),
        ] {
            assert_eq!(money(text), value, "{text}");
        }
    }

    #[test]
    fn a_tie_rounds_away_from_zero() {
        for (value, text) in [
            (500.0, "500.00"),
            (500.125, "500.13"),
            (500.375, "500.38"),
            (500.25, "500.25"),
            (1.005, "1.00"),
            (612.4, "612.40"),
            (-1.125, "-1.13"),
            (1e21, "1e+21"),
        ] {
            assert_eq!(to_fixed_2(value), text);
        }
    }
}
