//! How an account packs and sends its channel orders: `shipping-preferences.ts`.

use crate::setup::acting_for;
use chase_sets_api_mounts::{
    Answer, Call, Failed,
    agent_tools::Stopped,
    coerce,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, StoreError, append_all, now,
};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Map, Value, json};

const SAVED: &str = "\
SELECT stream_version, event_type, for_account_id, payload
FROM event_store_events
WHERE stream_id = $1
ORDER BY stream_version DESC
LIMIT 1";

/// `getActivePostagePolicy`. The time comes as text, as node-postgres sends it.
pub const POLICY: &str = "\
SELECT payload
FROM ordering_postage_policy_pages
WHERE status = 'active'
  AND effective_from <= $1::text::timestamptz
  AND (effective_until IS NULL OR effective_until > $1::text::timestamptz)
ORDER BY activated_at DESC NULLS LAST, updated_at DESC
LIMIT 1";

const SET: &str = "fulfillment.channel-shipping-preferences.set";

/// Why there is no page: its status, its code, what is said and what to do next.
pub(crate) type Refusal = (StatusCode, &'static str, &'static str, &'static str);

pub(crate) const INVALID: Refusal = (
    StatusCode::BAD_REQUEST,
    "validation_failed",
    "These shipping settings aren't complete. Nothing was saved.",
    "Enter whole cards, and weights to a tenth of an ounce.",
);
pub(crate) const OVER_LIMIT: Refusal = (
    StatusCode::BAD_REQUEST,
    "over_limit",
    "One of these settings is outside what letters and parcels allow. Nothing was saved.",
    "Check the limits for each setting.",
);
pub(crate) const CHANGED: Refusal = (
    StatusCode::CONFLICT,
    "preferences_changed",
    "Someone else changed these settings. Your change wasn't saved.",
    "Check the current settings, then save again.",
);
pub(crate) const UNAVAILABLE: Refusal = (
    StatusCode::SERVICE_UNAVAILABLE,
    "sources_unavailable",
    "We couldn't load your shipping settings right now.",
    "Try again in a moment.",
);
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
pub(crate) struct Preferences {
    pub letter_cards: f64,
    pub envelope: f64,
    pub parcel: f64,
    pub expedited: &'static str,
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
    pub fn stored(value: &Value) -> Option<Self> {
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

    /// `parseShippingPreferences`: these and nothing else.
    fn asked(value: &Value) -> Option<Self> {
        let is_whole = value.as_object()?.len() == 4;
        Self::stored(value).filter(|_| is_whole)
    }

    /// `overLimit`: the first of them the rules do not allow.
    fn over(&self, rules: &Rules) -> Option<&'static str> {
        let limits = limits(rules);
        let most = |limit: &Value| limit.as_f64().unwrap_or_default();
        let is_outside = |name: &str, weight: f64| {
            weight < most(&limits[name]["min"]) || weight > most(&limits[name]["max"])
        };
        if self.letter_cards > most(&limits["maxLetterCards"]) {
            return Some("maxLetterCards");
        }
        let weights = [
            ("envelopeWeightOunces", self.envelope),
            ("parcelPackingWeightOunces", self.parcel),
        ];
        let mut weights = weights.into_iter();
        let outside = weights.find(|(name, weight)| is_outside(name, *weight));
        outside.map(|(name, _)| name)
    }

    pub fn told(self) -> Value {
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

fn stream(account: &str) -> String {
    format!("fulfillment.channel-shipping-preferences-{account}")
}

/// What the account saved last, with the version it was saved as.
pub(crate) async fn saved(db: &Pool, account: &str) -> Result<Option<(Preferences, i64)>, Failed> {
    let Some(last) = all(db, SAVED, &[Bind::Text(&stream(account))]).await?.pop() else {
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

fn refused((status, code, message, next): Refusal) -> Answer {
    let mut answer = Answer::error(status, code, message);
    answer.body["error"]["nextAction"] = next.into();
    answer
}

fn unavailable() -> Answer {
    refused(UNAVAILABLE).retry_after(5)
}

pub async fn read(db: &Pool, ordering: &Pool, account: &str) -> Result<Answer, Failed> {
    let saved = saved(db, account).await?;
    let rules = active(ordering).await;
    Ok(rules.map_or_else(unavailable, |rules| Answer::ok(told(&rules, saved))))
}

/// An answer as an agent is told it: with the account, and with what to do about a refusal in one text.
pub(crate) fn for_agents(account: String, answer: Answer) -> Result<Value, Stopped> {
    if !answer.status.is_success() {
        let of = |name: &str| answer.body["error"][name].as_str();
        let field = of("field").map(|field| format!("{field}:"));
        let words = [field.as_deref(), of("message"), of("nextAction")];
        let words = words.into_iter().flatten().collect::<Vec<_>>();
        return Err(Stopped::Told(words.join(" ")));
    }
    let mut told = Map::from_iter([("accountId".to_owned(), account.into())]);
    if let Value::Object(read) = answer.body {
        told.extend(read);
    }
    Ok(told.into())
}

/// What a body asks to save, and the version its sender saw.
fn asked(body: &Value) -> Option<(f64, Preferences)> {
    let fields = body.as_object().filter(|fields| fields.len() == 2)?;
    let version = fields.get("version")?.as_f64()?;
    let is_version = version.fract() == 0.0 && (0.0..=MAX_SAFE_INTEGER).contains(&version);
    let preferences = Preferences::asked(fields.get("preferences")?)?;
    is_version.then_some((version, preferences))
}

/// Saves all of them over the ones the caller saw. What is saved already is not saved again, so the same
/// request may be sent twice.
pub async fn save(db: &Pool, ordering: &Pool, call: Call) -> Result<Answer, Failed> {
    let context = acting_for(call.signed_in()?, call.trace.clone());
    match call.body.read().await {
        Ok(body) => saved_as(db, ordering, &context, coerce::parse(&body).as_ref()).await,
        Err(refused) => Ok(refused),
    }
}

/// [`save`] of a body that was read.
pub(crate) async fn saved_as(
    db: &Pool,
    ordering: &Pool,
    context: &Context,
    body: Option<&Value>,
) -> Result<Answer, Failed> {
    let account = &context.for_account_id;
    let Some((seen, preferences)) = body.and_then(asked) else {
        return Ok(refused(INVALID));
    };
    let current = saved(db, account).await?;
    let Some(rules) = active(ordering).await else {
        return Ok(unavailable());
    };
    let is_so = |saved: &(Preferences, i64)| saved.0 == preferences;
    if current.as_ref().is_some_and(is_so) {
        return Ok(Answer::ok(told(&rules, current)));
    }
    if let Some(field) = preferences.over(&rules) {
        let mut answer = refused(OVER_LIMIT);
        answer.body["error"]["field"] = field.into();
        return Ok(answer);
    }
    let version = current.map_or(0, |(_, version)| version);
    if version as f64 != seen {
        return Ok(refused(CHANGED));
    }
    let set = NewEvent {
        kind: SET,
        payload: json!({ "preferences": preferences.told() }),
        metadata: Value::Null,
    };
    let append = Append {
        stream: &stream(account),
        expected: Expected::Version(version),
        context,
        events: &[set],
    };
    let stored = append_all(&mut db.session().await?, &[append]).await;
    match stored {
        // The answer names no commit: only a command handler's does.
        Ok(_) => {
            let now = Some((preferences, version + 1));
            Ok(Answer::ok(told(&rules, now)))
        }
        // Another request saved first. If it saved the same, this one is done too.
        Err(StoreError::Conflict) => {
            let after = saved(db, account).await?.filter(is_so);
            let told = after.map(|after| Answer::ok(told(&rules, Some(after))));
            Ok(told.unwrap_or_else(|| refused(CHANGED)))
        }
        Err(why) => Err(why.into()),
    }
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

    #[test]
    fn a_whole_set_within_the_limits_is_saved() {
        let set = json!({
            "maxLetterCards": 12, "envelopeWeightOunces": 0.7, "parcelPackingWeightOunces": 3,
            "expeditedService": "GroundAdvantage",
        });
        let of =
            |version: Value, set: &Value| asked(&json!({ "version": version, "preferences": set }));
        let (version, preferences) = of(json!(4.0), &set).unwrap();
        assert_eq!(
            (version, stringify(&preferences.told())),
            (4.0, stringify(&set))
        );
        for version in [json!("4"), json!(-1), json!(1.5), json!(1e300), Value::Null] {
            assert_eq!(of(version.clone(), &set), None, "{version}");
        }
        for other in [
            json!([]),
            json!({}),
            json!({ "version": 1 }),
            json!("x"),
            Value::Null,
        ] {
            assert_eq!(asked(&other), None, "{other}");
        }
        let more = json!({ "version": 1, "preferences": set, "later": 1 });
        assert_eq!(asked(&more), None);
        let mut later = set.clone();
        later["later"] = json!(1);
        assert_eq!(of(json!(1), &later), None);

        let over = |field: &str, value: Value| {
            let mut set = set.clone();
            set[field] = value;
            of(json!(0), &set).unwrap().1.over(&USUAL)
        };
        for (field, most, more) in [
            ("maxLetterCards", json!(20), json!(21)),
            ("envelopeWeightOunces", json!(3), json!(3.1)),
            ("parcelPackingWeightOunces", json!(32), json!(32.1)),
        ] {
            assert_eq!(over(field, most), None, "{field}");
            assert_eq!(over(field, more), Some(field));
        }
    }
}
