//! What somebody agrees to who registers by a page: `features/consents/domain/registration-consent.ts` and
//! `support/runtime-support/registration-consent-signing.ts`.
//!
//! The page is told what has to be agreed to, signed by us, and sends that back with whether it was. So nobody
//! agrees to a text they were not shown. What that is now is asked again when they are registered.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::Session;
use chase_sets_policy_documents::agreements::{Guard, REGISTRATION, Standing, Text};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use hmac::{Hmac, KeyInit, Mac};
use http::StatusCode;
use serde_json::{Map, Value, json};
use sha2::Sha256;
use subtle::ConstantTimeEq;

/// `REGISTRATION_CONSENT_BUNDLE_KEY`
const BUNDLE: &str = "registration";
/// `REGISTRATION_CONSENT_FRESHNESS_WINDOW_MS`: a day.
pub const FRESH: i64 = 24 * 60 * 60 * 1000;
/// `REGISTRATION_CONSENT_CLOCK_SKEW_TOLERANCE_MS`
pub const AHEAD: i64 = 5 * 60 * 1000;

pub const NOT_OURS: &str = "registration_consent_not_server_minted";
pub const EXPIRED: &str = "registration_consent_expired";
pub const UNAFFIRMED: &str = "registration_consent_affirmation_required";

/// `REGISTRATION_CONSENT_SIGNING_KEY_LABEL`. With another one, what was signed with a key made of it counts no more.
pub const LABEL: &str = "chase-sets:registration-consent-resolution:v1";

/// Every reason one is refused for, with what whoever sent it is told. A test finds each in the TypeScript.
pub const ABSENT: &str = "A server-minted registration consent resolution is required.";
pub const NO_OBJECT: &str = "The registration consent submission must be an object.";
pub const MORE: &str = "The registration consent submission carries unknown members.";
pub const NO_ANSWER: &str = "The registration consent submission must carry a boolean affirmation.";
pub const NO_RESOLUTION: &str =
    "The registration consent submission must carry a resolution object.";
pub const MORE_RESOLVED: &str = "The registration consent resolution carries unknown members.";
pub const OTHER_BUNDLE: &str = "The registration consent resolution names an unknown bundle.";
pub const NO_TIME: &str =
    "The registration consent resolution must carry a timezone-bearing RFC3339 resolvedAt.";
pub const NO_LIST: &str =
    "The registration consent resolution must carry an ordered requirement list.";
pub const NO_REQUIREMENT: &str = "Every registration consent requirement must be an object.";
pub const MORE_REQUIRED: &str = "A registration consent requirement carries unknown members.";
pub const NOT_WHOLE: &str =
    "Every registration consent requirement needs a policy key, version, and href.";
pub const NO_TEXT: &str = "The registration consent resolution signature must be a string.";
pub const UNSIGNED: &str = "The registration consent resolution carries no signature.";
pub const FORGED: &str = "The registration consent resolution signature does not verify.";
pub const STALE: &str = "The registration consent resolution is older than the freshness window.";
pub const TOO_EARLY: &str =
    "The registration consent resolution is dated beyond the accepted clock skew.";
pub const NOT_AFFIRMED: &str =
    "The registration consent resolution carries requirements that were not affirmed.";
pub const SUPERSEDED: &str =
    "The registration consent resolution no longer matches the current required bundle.";

/// What we sign with, and what we signed with before. Nothing prints them.
pub struct Keys {
    current: String,
    previous: Vec<String>,
}

/// What somebody agreed to, or that nobody asked them. Only this module makes one, so nobody is registered by a
/// page without it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Agreed {
    /// The key and the version of each text they were shown, in that order. None where nobody asked them.
    texts: Option<Vec<[String; 2]>>,
}

impl Agreed {
    /// For whoever registers without a page to agree on, as `resolveUnaffirmedRegistrationConsent` has it. They are
    /// registered as long as nothing has to be agreed to.
    pub const NOTHING: Self = Self { texts: None };

    /// What they were shown and agreed to, if somebody asked them.
    pub(crate) fn shown(&self) -> Option<&[[String; 2]]> {
        self.texts.as_deref()
    }
}

/// What a new person has to agree to now: `registrationConsentBundles.resolve`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Required {
    /// In the order they are asked for.
    pub texts: Vec<&'static Text>,
    /// What says so, also of a text nobody has to agree to now.
    pub guards: Vec<Guard>,
}

impl Required {
    pub async fn now(session: &mut Session) -> Result<Self, Failed> {
        let mut required = Self::default();
        for text in REGISTRATION {
            let standing = text.standing(session).await?;
            required.add(text, standing)?;
        }
        Ok(required)
    }

    /// Where nobody can tell what is in force of one, nobody is asked for the rest of them either.
    fn add(&mut self, text: &'static Text, standing: Standing) -> Result<(), Failed> {
        match standing {
            Standing::Closed => {}
            Standing::Inactive(guard) => self.guards.push(guard),
            Standing::Required(guard) => {
                self.texts.push(text);
                self.guards.push(guard);
            }
            Standing::Unresolved => {
                let why = "what a new person has to agree to is not known";
                return Err(Failed(why.into()));
            }
        }
        Ok(())
    }

    /// Whether whoever was not asked can be registered.
    pub(crate) fn lets_go(&self) -> Result<(), Answer> {
        self.texts.is_empty().then_some(()).ok_or_else(unaffirmed)
    }

    /// Whether these are the texts that were shown, in the same order.
    pub fn are(&self, shown: &[[String; 2]]) -> bool {
        let asked = self.texts.iter().map(|text| [text.key, text.version]);
        asked.eq(shown
            .iter()
            .map(|[key, version]| [key.as_str(), version.as_str()]))
    }

    /// The key, the version and the address of each.
    pub fn listed(&self) -> Vec<[&'static str; 3]> {
        let each = self.texts.iter();
        each.map(|text| [text.key, text.version, text.href])
            .collect()
    }
}

/// One signed list as somebody sent it.
struct Sent<'a> {
    requirements: Vec<[&'a str; 3]>,
    resolved_at: &'a str,
    at: i64,
    signature: &'a str,
    is_affirmed: bool,
}

impl Keys {
    /// `resolveRegistrationConsentSigningKeys`: as the two settings hold them, the second with a comma between each.
    /// Without a first, one is made of the secret our own servers send each other. None without either.
    pub fn of(
        current: Option<&str>,
        previous: Option<&str>,
        internal: Option<&str>,
    ) -> Option<Self> {
        let is_set = |it: &&str| !it.is_empty();
        let current = current.map(js::trim).filter(is_set).map(str::to_owned);
        let made = || Some(signed(internal.map(js::trim).filter(is_set)?, LABEL));
        let previous = previous.unwrap_or_default().split(',').map(js::trim);
        Some(Self {
            current: current.or_else(made)?,
            previous: previous.filter(is_set).map(str::to_owned).collect(),
        })
    }

    /// `GET /internal/auth/registration-consent`: what has to be agreed to at this time, signed.
    pub fn mint(&self, required: &Required, now: i64) -> Result<Answer, Failed> {
        let at = time::iso(now).ok_or_else(|| Failed("a time out of its range".into()))?;
        let texts = required.listed();
        let signature = signed(&self.current, &payload(&texts, &at));
        let each = texts.into_iter().map(|[policy, version, href]| {
            json!({ "policyKey": policy, "version": version, "href": href })
        });
        Ok(Answer::ok(json!({
            "bundleKey": BUNDLE,
            "requirements": each.collect::<Vec<_>>(),
            "resolvedAt": at,
            "signature": signature,
        })))
    }

    /// `verifyRegistrationConsentSubmission`: what somebody agreed to, or why that does not count.
    pub fn agreed(&self, sent: Option<&Value>, now: i64) -> Result<Agreed, Answer> {
        let sent = sent.filter(|sent| !sent.is_null());
        let sent = sent.ok_or_else(|| refused(NOT_OURS, "absent", ABSENT))?;
        let sent = Sent::read(sent).map_err(|why| refused(NOT_OURS, "malformed", why))?;
        if sent.signature.is_empty() {
            return Err(refused(NOT_OURS, "unsigned", UNSIGNED));
        }
        if !self.is_ours(
            &payload(&sent.requirements, sent.resolved_at),
            sent.signature,
        ) {
            return Err(refused(NOT_OURS, "signature-invalid", FORGED));
        }
        if now - sent.at > FRESH {
            return Err(refused(EXPIRED, "stale", STALE));
        }
        if sent.at - now > AHEAD {
            return Err(refused(EXPIRED, "not-yet-valid", TOO_EARLY));
        }
        if !sent.requirements.is_empty() && !sent.is_affirmed {
            return Err(unaffirmed());
        }
        let each = sent.requirements.iter();
        let each = each.map(|[key, version, _]| [*key, *version].map(str::to_owned));
        Ok(Agreed {
            texts: Some(each.collect()),
        })
    }

    /// Every key is compared, so that the time it takes does not say which one it was.
    fn is_ours(&self, payload: &str, signature: &str) -> bool {
        let keys = [&self.current].into_iter().chain(&self.previous);
        keys.fold(false, |is_ours, key| {
            let own = signed(key, payload);
            is_ours | bool::from(own.as_bytes().ct_eq(signature.as_bytes()))
        })
    }
}

impl<'a> Sent<'a> {
    /// `parseRegistrationConsentSubmission`: nothing may be in it that is not known, at any depth.
    fn read(sent: &'a Value) -> Result<Self, &'static str> {
        let sent = object(sent, &["resolution", "affirmed"], [NO_OBJECT, MORE])?;
        let is_affirmed = sent.get("affirmed").and_then(Value::as_bool);
        let is_affirmed = is_affirmed.ok_or(NO_ANSWER)?;
        let known = ["bundleKey", "requirements", "resolvedAt", "signature"];
        let resolution = sent.get("resolution").unwrap_or(&Value::Null);
        let resolution = object(resolution, &known, [NO_RESOLUTION, MORE_RESOLVED])?;
        let text = |name: &str| resolution.get(name).and_then(Value::as_str);
        if text("bundleKey") != Some(BUNDLE) {
            return Err(OTHER_BUNDLE);
        }
        let resolved_at = text("resolvedAt").ok_or(NO_TIME)?;
        let at = instant(resolved_at).ok_or(NO_TIME)?;
        let list = resolution.get("requirements").and_then(Value::as_array);
        let list = list.ok_or(NO_LIST)?.iter();
        let requirements = list.map(|one| {
            let known = ["policyKey", "version", "href"];
            let one = object(one, &known, [NO_REQUIREMENT, MORE_REQUIRED])?;
            let mut texts = [""; 3];
            for (text, name) in texts.iter_mut().zip(known) {
                let said = one.get(name).and_then(Value::as_str);
                *text = said
                    .filter(|it| !js::trim(it).is_empty())
                    .ok_or(NOT_WHOLE)?;
            }
            Ok(texts)
        });
        let requirements = requirements.collect::<Result<_, &'static str>>()?;
        let signature = match resolution.get("signature") {
            None => "",
            Some(signature) => signature.as_str().ok_or(NO_TEXT)?,
        };
        Ok(Self {
            requirements,
            resolved_at,
            at,
            signature,
            is_affirmed,
        })
    }
}

/// To whoever was not asked, or did not agree.
fn unaffirmed() -> Answer {
    refused(UNAFFIRMED, "unaffirmed", NOT_AFFIRMED)
}

/// To whoever agreed to a text that is not asked for, or no longer.
pub(crate) fn superseded() -> Answer {
    refused(EXPIRED, "superseded", SUPERSEDED)
}

fn refused(code: &str, reason: &str, why: &str) -> Answer {
    let error = json!({ "code": code, "reason": reason, "message": why });
    Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }))
}

fn object<'a>(
    value: &'a Value,
    known: &[&str],
    [none, more]: [&'static str; 2],
) -> Result<&'a Map<String, Value>, &'static str> {
    let object = value.as_object().ok_or(none)?;
    let is_known = object.keys().all(|name| known.contains(&name.as_str()));
    is_known.then_some(object).ok_or(more)
}

/// `isTimezoneBearingRfc3339`, and when that is.
fn instant(text: &str) -> Option<i64> {
    let is_one = text.as_bytes().get(10) == Some(&b'T') && !text.ends_with('z');
    match time::parse(text) {
        Parsed::Ms(at) if is_one => Some(at),
        _ => None,
    }
}

/// `registrationConsentSigningPayload`: the names in the order of the alphabet, the texts in the order they are
/// asked in.
fn payload(requirements: &[[&str; 3]], resolved_at: &str) -> String {
    let each = requirements.iter();
    let each = each.map(
        |[policy, version, href]| json!({ "href": href, "policyKey": policy, "version": version }),
    );
    let requirements: Vec<Value> = each.collect();
    let payload = json!({
        "bundleKey": BUNDLE,
        "requirements": requirements,
        "resolvedAt": resolved_at,
    });
    payload.to_string()
}

/// `signCanonicalPayload`
fn signed(key: &str, payload: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("a key of any length");
    mac.update(payload.as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: i64 = 1_767_323_045_678;
    const NONE: Required = Required {
        texts: Vec::new(),
        guards: Vec::new(),
    };

    fn both() -> Required {
        Required {
            texts: REGISTRATION.to_vec(),
            guards: Vec::new(),
        }
    }

    fn keys() -> Keys {
        Keys::of(Some(" new "), Some("old,, older "), Some("between us")).unwrap()
    }

    fn minted(keys: &Keys) -> Value {
        json!({ "resolution": keys.mint(&NONE, AT).unwrap().body, "affirmed": false })
    }

    /// One that asks for something, signed as we would.
    fn asking(texts: &[[&str; 3]], is_affirmed: bool) -> Value {
        let at = time::iso(AT).unwrap();
        let each = texts.iter();
        let each = each.map(
            |[policy, version, href]| json!({ "policyKey": policy, "version": version, "href": href }),
        );
        json!({
            "resolution": {
                "signature": signed("new", &payload(texts, &at)),
                "requirements": each.collect::<Vec<_>>(),
                "bundleKey": BUNDLE,
                "resolvedAt": at,
            },
            "affirmed": is_affirmed,
        })
    }

    fn why(sent: &Value) -> (String, String) {
        let refused = keys().agreed(Some(sent), AT).unwrap_err();
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
        let error = &refused.body["error"];
        let text = |name: &str| error[name].as_str().unwrap().to_owned();
        (text("reason"), text("message"))
    }

    #[test]
    fn there_is_no_key_unless_one_is_set() {
        for none in [None, Some(""), Some("  ")] {
            assert!(Keys::of(none, Some("old"), none).is_none());
        }
        assert_eq!(keys().previous, ["old", "older"]);
    }

    #[test]
    fn without_a_key_one_is_made_of_the_secret_between_our_servers() {
        for none in [None, Some(""), Some("  ")] {
            let keys = Keys::of(none, Some("old"), Some(" between us ")).unwrap();
            assert_eq!(keys.previous, ["old"]);
            // Both made with `createHmac` of Node.
            assert_eq!(keys.current, "BCRNznPDb2h2IFCxDHnyz3WjCOtCpHuJ89O-Pjqm0XE");
            let minted = keys.mint(&NONE, AT).unwrap().body;
            assert_eq!(
                minted["signature"],
                "T-PEQHGdlgwSlP1RccHt8HYQNEcW4gOXJEnIYSNOKsY"
            );
        }
    }

    #[test]
    fn what_is_signed_is_what_node_signs() {
        // Made with `createHmac` of Node.
        let minted = keys().mint(&NONE, AT).unwrap().body;
        assert_eq!(minted["resolvedAt"], "2026-01-02T03:04:05.678Z");
        assert_eq!(
            payload(&[], "2026-01-02T03:04:05.678Z"),
            r#"{"bundleKey":"registration","requirements":[],"resolvedAt":"2026-01-02T03:04:05.678Z"}"#
        );
        assert_eq!(
            minted["signature"],
            "6xtPrCh43nOUPvT4Lp3P5MviPfW6CA4J9y3jkYf0CzA"
        );
        let asked = asking(&[["terms-of-service", "1.0", "/terms"]], true);
        assert_eq!(
            asked["resolution"]["signature"],
            "svjxbyQkpVk0HDkMyrQn9HOkRjxmy1BTAxZ4c2vVQyc"
        );
    }

    #[test]
    fn what_we_signed_counts_for_a_day_under_any_key_of_ours() {
        let nothing = Ok(Agreed {
            texts: Some(Vec::new()),
        });
        for key in ["new", "old", "older"] {
            let sent = minted(&Keys::of(Some(key), None, None).unwrap());
            assert_eq!(keys().agreed(Some(&sent), AT), nothing, "{key}");
        }
        let sent = minted(&keys());
        for (now, reason) in [
            (AT + FRESH, None),
            (AT + FRESH + 1, Some("stale")),
            (AT - AHEAD, None),
            (AT - AHEAD - 1, Some("not-yet-valid")),
        ] {
            let agreed = keys().agreed(Some(&sent), now);
            let told = agreed.err().map(|refused| refused.body["error"].clone());
            assert_eq!(
                told.as_ref().map(|it| &it["reason"]),
                reason.map(Value::from).as_ref()
            );
            assert!(told.is_none_or(|it| it["code"] == EXPIRED));
        }
        let other = minted(&Keys::of(Some("other"), None, None).unwrap());
        assert_eq!(why(&other).0, "signature-invalid");
    }

    #[test]
    fn a_text_that_is_asked_for_has_to_be_agreed_to() {
        let texts = [["terms", "1", "/terms"], ["privacy", "2", "/privacy"]];
        let agreed = keys().agreed(Some(&asking(&texts, true)), AT).unwrap();
        assert_eq!(agreed.shown().unwrap(), [["terms", "1"], ["privacy", "2"]]);
        assert_eq!(why(&asking(&texts, false)).0, "unaffirmed");
        // In another order it is another list.
        let mut turned = asking(&texts, true);
        let list = turned["resolution"]["requirements"].as_array_mut();
        list.unwrap().reverse();
        assert_eq!(why(&turned).0, "signature-invalid");
    }

    #[test]
    fn what_is_asked_for_now_is_signed_and_agreed_to_as_it_was_shown() {
        let minted = keys().mint(&both(), AT).unwrap().body;
        let listed = minted["requirements"].to_string();
        assert_eq!(
            listed,
            format!(
                r#"[{{"policyKey":"terms-of-service","version":"{}","href":"/terms"}},{{"policyKey":"privacy-policy","version":"{}","href":"/privacy"}}]"#,
                REGISTRATION[0].version, REGISTRATION[1].version
            )
        );
        let sent = |is_affirmed: bool| json!({ "resolution": minted, "affirmed": is_affirmed });
        assert_eq!(why(&sent(false)).0, "unaffirmed");
        let agreed = keys().agreed(Some(&sent(true)), AT).unwrap();
        let mut agreed = agreed.shown().unwrap().to_vec();
        assert!(both().are(&agreed) && !NONE.are(&agreed) && NONE.are(&[]));
        agreed.reverse();
        assert!(!both().are(&agreed));
        agreed.reverse();
        agreed[1][1] = "v0".into();
        assert!(!both().are(&agreed));
        assert!(!both().are(&agreed[..1]));
    }

    #[test]
    fn whoever_was_not_asked_is_registered_only_while_nothing_is_asked_for() {
        assert_eq!(Agreed::NOTHING.shown(), None);
        assert_eq!(NONE.lets_go(), Ok(()));
        let refused = both().lets_go().unwrap_err();
        assert_eq!(
            refused.body.to_string(),
            format!(
                r#"{{"error":{{"code":"{UNAFFIRMED}","reason":"unaffirmed","message":"{NOT_AFFIRMED}"}}}}"#
            )
        );
    }

    #[test]
    fn what_nobody_can_tell_of_one_text_is_asked_of_nobody() {
        let mut required = Required::default();
        for text in REGISTRATION {
            required.add(text, Standing::Closed).unwrap();
        }
        assert_eq!(required, NONE);
        assert!(required.add(REGISTRATION[0], Standing::Unresolved).is_err());
    }

    #[test]
    fn what_is_not_ours_is_refused_with_its_reason() {
        for none in [None, Some(&Value::Null)] {
            let refused = keys().agreed(none, AT).unwrap_err();
            assert_eq!(
                refused.body.to_string(),
                format!(
                    r#"{{"error":{{"code":"{NOT_OURS}","reason":"absent","message":"{ABSENT}"}}}}"#
                )
            );
        }
        let with = |change: &dyn Fn(&mut Value)| {
            let mut sent = asking(&[["terms", "1", "/terms"]], true);
            change(&mut sent);
            sent
        };
        type Change = &'static dyn Fn(&mut Value);
        let malformed: [(Change, &str); 16] = [
            (&|it| *it = json!([]), NO_OBJECT),
            (&|it| *it = json!(true), NO_OBJECT),
            (&|it| it["more"] = json!(1), MORE),
            (&|it| it["affirmed"] = json!("true"), NO_ANSWER),
            (&|it| it["resolution"] = json!([]), NO_RESOLUTION),
            (&|it| it["resolution"]["more"] = json!(1), MORE_RESOLVED),
            (
                &|it| it["resolution"]["bundleKey"] = json!("checkout"),
                OTHER_BUNDLE,
            ),
            (&|it| it["resolution"]["resolvedAt"] = json!(AT), NO_TIME),
            (
                &|it| it["resolution"]["resolvedAt"] = json!("2026-01-02T03:04:05"),
                NO_TIME,
            ),
            (
                &|it| it["resolution"]["resolvedAt"] = json!("2026-01-02 03:04:05+00"),
                NO_TIME,
            ),
            (&|it| it["resolution"]["requirements"] = json!({}), NO_LIST),
            (
                &|it| it["resolution"]["requirements"][0] = json!("terms"),
                NO_REQUIREMENT,
            ),
            (
                &|it| it["resolution"]["requirements"][0]["more"] = json!(1),
                MORE_REQUIRED,
            ),
            (
                &|it| it["resolution"]["requirements"][0]["href"] = json!(" "),
                NOT_WHOLE,
            ),
            (
                &|it| it["resolution"]["requirements"][0]["version"] = json!(1),
                NOT_WHOLE,
            ),
            (&|it| it["resolution"]["signature"] = Value::Null, NO_TEXT),
        ];
        for (change, message) in malformed {
            assert_eq!(why(&with(change)), ("malformed".into(), message.into()));
        }
        let unsigned = with(&|it| {
            let resolution = it["resolution"].as_object_mut().unwrap();
            resolution.remove("signature");
        });
        assert_eq!(why(&unsigned).0, "unsigned");
        let changes: [&dyn Fn(&mut Value); 3] = [
            &|it| it["resolution"]["resolvedAt"] = json!("2026-01-02T03:04:05.679Z"),
            &|it| it["resolution"]["requirements"][0]["version"] = json!("2"),
            &|it| it["resolution"]["requirements"] = json!([]),
        ];
        for change in changes {
            assert_eq!(why(&with(change)).0, "signature-invalid");
        }
    }

    #[test]
    fn who_agreed_to_what_nobody_asks_is_told_that_it_is_over() {
        let error = &superseded().body["error"];
        assert_eq!(
            (&error["code"], &error["reason"]),
            (&json!(EXPIRED), &json!("superseded"))
        );
    }
}
