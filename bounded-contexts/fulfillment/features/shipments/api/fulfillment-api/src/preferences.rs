//! How an account packs and sends its channel orders: `shipping-preferences.ts`.

use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Pool, now};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Value, json};

const SAVED: &str = "\
SELECT stream_version, event_type, for_account_id, payload
FROM event_store_events
WHERE stream_id = $1
ORDER BY stream_version DESC
LIMIT 1";

/// `getActivePostagePolicy`. The time comes as text, as node-postgres sends it.
const POLICY: &str = "\
SELECT payload
FROM ordering_postage_policy_pages
WHERE status = 'active'
  AND effective_from <= $1::text::timestamptz
  AND (effective_until IS NULL OR effective_until > $1::text::timestamptz)
ORDER BY activated_at DESC NULLS LAST, updated_at DESC
LIMIT 1";

const SET: &str = "fulfillment.channel-shipping-preferences.set";
pub(crate) const UNAVAILABLE: &str = "We couldn't load your shipping settings right now.";
pub(crate) const NEXT: &str = "Try again in a moment.";
const EXPEDITED: [&str; 2] = ["Priority", "GroundAdvantage"];

/// `cardThicknessInches`
const CARD: f64 = 0.012;
/// `letterValueLimit`
const LETTER_VALUE: f64 = 50.0;
/// `envelopeRoomOunces`
const ENVELOPE_ROOM: f64 = 0.5;
/// `minPackingOunces`
const LEAST: f64 = 0.1;
/// `maxParcelPackingOunces`
const MOST_PARCEL: f64 = 32.0;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// What of a postage policy the page is made of.
#[derive(Clone, Debug, PartialEq)]
struct Rules {
    letter_units: f64,
    letter_weight: f64,
    letter_thickness: f64,
    letter_value: f64,
    envelope: f64,
    parcel: f64,
    signature: Option<f64>,
    insurance: Option<f64>,
}

/// `defaultPostagePolicy`
const USUAL: Rules = Rules {
    letter_units: 8.0,
    letter_weight: 3.5,
    letter_thickness: 0.25,
    letter_value: 50.0,
    envelope: 0.4,
    parcel: 2.0,
    signature: Some(250.0),
    insurance: Some(500.0),
};

impl Rules {
    /// A stored policy, which has every rule. None for one that has not.
    fn stored(policy: &Value) -> Option<Self> {
        let number = |name: &str| policy.get(name)?.as_f64();
        let threshold = |name: &str| match policy.get(name)? {
            Value::Null => Some(None),
            value => value.as_f64().map(Some),
        };
        Some(Self {
            letter_units: number("maxLetterUnits")?,
            letter_weight: number("maxLetterWeightOunces")?,
            letter_thickness: number("maxLetterThicknessInches")?,
            letter_value: number("maxLetterDeclaredValueAmount")?,
            envelope: number("letterEnvelopeWeightOunces")?,
            parcel: number("parcelPackagingWeightOunces")?,
            signature: threshold("signatureRequiredDeclaredValueAmount")?,
            insurance: threshold("insuranceRequiredDeclaredValueAmount")?,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Preferences {
    letter_cards: f64,
    envelope: f64,
    parcel: f64,
    expedited: &'static str,
}

impl Preferences {
    /// `standardShippingPreferences`
    fn standard(rules: &Rules) -> Self {
        Self {
            letter_cards: rules.letter_units.floor().max(1.0),
            envelope: packing_weight(rules.envelope),
            parcel: packing_weight(rules.parcel),
            expedited: EXPEDITED[0],
        }
    }

    /// `storedShippingPreferences`: what else is stored with them is left out.
    fn stored(value: &Value) -> Option<Self> {
        let letter_cards = value.get("maxLetterCards")?.as_f64()?;
        let is_whole =
            letter_cards.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(&letter_cards);
        let weight = |name: &str| {
            let weight = value.get(name)?.as_f64()?;
            ((tenths(weight) - weight).abs() < 1e-9 && weight > 0.0).then_some(weight)
        };
        let expedited = value.get("expeditedService")?.as_str()?;
        is_whole.then_some(Self {
            letter_cards,
            envelope: weight("envelopeWeightOunces")?,
            parcel: weight("parcelPackingWeightOunces")?,
            expedited: EXPEDITED.into_iter().find(|known| *known == expedited)?,
        })
    }

    fn told(self) -> Value {
        json!({
            "maxLetterCards": self.letter_cards,
            "envelopeWeightOunces": self.envelope,
            "parcelPackingWeightOunces": self.parcel,
            "expeditedService": self.expedited,
        })
    }
}

/// `Math.round`
fn round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

fn tenths(value: f64) -> f64 {
    round(value * 10.0) / 10.0
}

/// `packingWeight`
fn packing_weight(value: f64) -> f64 {
    ((value * 10.0 - 1e-6).ceil() / 10.0).max(LEAST)
}

/// `shippingLimits`
fn limits(rules: &Rules) -> Value {
    let standard = Preferences::standard(rules);
    let letter_weight = rules.letter_weight.min(USUAL.letter_weight);
    let over = ((rules.letter_value * 100.0 + 1e-6).floor() + 1.0) / 100.0;
    let range = |most: f64| json!({ "min": LEAST, "max": most });
    json!({
        "maxLetterCards": (rules.letter_thickness / CARD).floor().max(standard.letter_cards),
        "envelopeWeightOunces": range(tenths(letter_weight - ENVELOPE_ROOM).max(standard.envelope)),
        "parcelPackingWeightOunces": range(standard.parcel.max(MOST_PARCEL)),
        "letterWeightOunces": letter_weight,
        "letterThicknessInches": rules.letter_thickness,
        "trackedFromAmount": over.min(LETTER_VALUE),
        "signatureFromAmount": rules.signature,
        "insuranceFromAmount": rules.insurance,
    })
}

/// What the account saved last, with the version it was saved as.
async fn saved(db: &Pool, account: &str) -> Result<Option<(Preferences, i64)>, Failed> {
    let stream = format!("fulfillment.channel-shipping-preferences-{account}");
    let Some(last) = all(db, SAVED, &[Bind::Text(&stream)]).await?.pop() else {
        return Ok(None);
    };
    let of = |column: &str| last.get(column).unwrap_or(&Value::Null);
    let version = of("stream_version").as_str().and_then(|it| it.parse().ok());
    let preferences = Preferences::stored(&of("payload")["preferences"]);
    let is_own = of("event_type") == SET && of("for_account_id") == account;
    let saved = preferences.zip(version).filter(|_| is_own);
    saved.map(Some).ok_or_else(unread)
}

/// The rules in force, or none when they cannot be read.
async fn active(ordering: &Pool) -> Option<Rules> {
    let rows = all(ordering, POLICY, &[Bind::Text(&now())]).await.ok()?;
    match rows.first() {
        Some(row) => Rules::stored(row.get("payload")?),
        None => Some(USUAL),
    }
}

fn told(rules: &Rules, saved: Option<(Preferences, i64)>) -> Value {
    let standard = Preferences::standard(rules);
    json!({
        "saved": saved.is_some(),
        "version": saved.map_or(0, |(_, version)| version),
        "preferences": saved.map_or(standard, |(saved, _)| saved).told(),
        "standard": standard.told(),
        "limits": limits(rules),
    })
}

/// Nothing keeps an answer of this route.
pub fn private(mut answer: Answer) -> Answer {
    let private = HeaderValue::from_static("private, no-store");
    answer.headers.push((header::CACHE_CONTROL, private));
    answer
}

pub async fn read(db: &Pool, ordering: &Pool, account: &str) -> Result<Answer, Failed> {
    let saved = saved(db, account).await?;
    let answer = match active(ordering).await {
        Some(rules) => Answer::ok(told(&rules, saved)),
        None => {
            let status = StatusCode::SERVICE_UNAVAILABLE;
            let mut answer = Answer::error(status, "sources_unavailable", UNAVAILABLE);
            answer.body["error"]["nextAction"] = NEXT.into();
            answer.retry_after(5)
        }
    };
    Ok(private(answer))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::js::stringify;

    /// Each text is what the TypeScript answers for the same policy to an account that saved nothing.
    #[test]
    fn a_policy_sets_the_same_limits() {
        let odd = Rules {
            letter_units: 25.9,
            letter_weight: 2.04,
            letter_thickness: 0.1,
            letter_value: 19.99,
            envelope: 1.61,
            parcel: 32.31,
            signature: None,
            insurance: Some(0.5),
        };
        let none = Rules {
            letter_units: 0.0,
            letter_weight: 9.0,
            letter_thickness: 0.0,
            letter_value: 0.0,
            envelope: 0.0,
            parcel: 0.3,
            signature: Some(1.0),
            insurance: None,
        };
        for (rules, text) in [
            (
                USUAL,
                r#"{"saved":false,"version":0,"preferences":{"maxLetterCards":8,"envelopeWeightOunces":0.4,"parcelPackingWeightOunces":2,"expeditedService":"Priority"},"standard":{"maxLetterCards":8,"envelopeWeightOunces":0.4,"parcelPackingWeightOunces":2,"expeditedService":"Priority"},"limits":{"maxLetterCards":20,"envelopeWeightOunces":{"min":0.1,"max":3},"parcelPackingWeightOunces":{"min":0.1,"max":32},"letterWeightOunces":3.5,"letterThicknessInches":0.25,"trackedFromAmount":50,"signatureFromAmount":250,"insuranceFromAmount":500}}"#,
            ),
            (
                odd,
                r#"{"saved":false,"version":0,"preferences":{"maxLetterCards":25,"envelopeWeightOunces":1.7,"parcelPackingWeightOunces":32.4,"expeditedService":"Priority"},"standard":{"maxLetterCards":25,"envelopeWeightOunces":1.7,"parcelPackingWeightOunces":32.4,"expeditedService":"Priority"},"limits":{"maxLetterCards":25,"envelopeWeightOunces":{"min":0.1,"max":1.7},"parcelPackingWeightOunces":{"min":0.1,"max":32.4},"letterWeightOunces":2.04,"letterThicknessInches":0.1,"trackedFromAmount":20,"signatureFromAmount":null,"insuranceFromAmount":0.5}}"#,
            ),
            (
                none,
                r#"{"saved":false,"version":0,"preferences":{"maxLetterCards":1,"envelopeWeightOunces":0.1,"parcelPackingWeightOunces":0.3,"expeditedService":"Priority"},"standard":{"maxLetterCards":1,"envelopeWeightOunces":0.1,"parcelPackingWeightOunces":0.3,"expeditedService":"Priority"},"limits":{"maxLetterCards":1,"envelopeWeightOunces":{"min":0.1,"max":3},"parcelPackingWeightOunces":{"min":0.1,"max":32},"letterWeightOunces":3.5,"letterThicknessInches":0,"trackedFromAmount":0.01,"signatureFromAmount":1,"insuranceFromAmount":null}}"#,
            ),
        ] {
            assert_eq!(stringify(&told(&rules, None)), text);
        }
    }

    #[test]
    fn what_was_saved_is_told_beside_the_standard() {
        let stored = json!({
            "maxLetterCards": 12.0, "envelopeWeightOunces": 0.7, "parcelPackingWeightOunces": 3,
            "expeditedService": "GroundAdvantage", "later": true,
        });
        let saved = Preferences::stored(&stored).unwrap();
        let told = told(&USUAL, Some((saved, 4)));
        assert_eq!(
            stringify(&told["preferences"]),
            "{\"maxLetterCards\":12,\"envelopeWeightOunces\":0.7,\"parcelPackingWeightOunces\":3,\"expeditedService\":\"GroundAdvantage\"}"
        );
        assert_eq!(
            (&told["saved"], &told["version"]),
            (&json!(true), &json!(4))
        );
        for (field, value) in [
            ("maxLetterCards", json!(0)),
            ("maxLetterCards", json!(1.5)),
            ("maxLetterCards", json!("12")),
            ("envelopeWeightOunces", json!(0.75)),
            ("envelopeWeightOunces", json!(0)),
            ("parcelPackingWeightOunces", json!(null)),
            ("expeditedService", json!("Express")),
        ] {
            let mut stored = stored.clone();
            stored[field] = value;
            assert_eq!(Preferences::stored(&stored), None, "{field}");
        }
        assert_eq!(Preferences::stored(&json!([])), None);
    }

    #[test]
    fn a_policy_without_a_rule_is_not_read() {
        let mut policy = json!({
            "maxLetterUnits": 8, "maxLetterWeightOunces": 3.5, "maxLetterThicknessInches": 0.25,
            "maxLetterDeclaredValueAmount": 50, "letterEnvelopeWeightOunces": 0.4,
            "parcelPackagingWeightOunces": 2, "signatureRequiredDeclaredValueAmount": 250,
            "insuranceRequiredDeclaredValueAmount": 500, "policyVersion": "v3",
        });
        assert_eq!(Rules::stored(&policy), Some(USUAL));
        policy["insuranceRequiredDeclaredValueAmount"] = Value::Null;
        let uninsured = Rules {
            insurance: None,
            ..USUAL
        };
        assert_eq!(Rules::stored(&policy), Some(uninsured));
        policy["maxLetterUnits"] = json!("8");
        assert_eq!(Rules::stored(&policy), None);
        assert_eq!(Rules::stored(&json!({})), None);
    }
}
