//! Which version of the one consent text the offers need is in force, and how an operator puts one in force:
//! `offer-payment-consent/api/activation-route.ts`.

use crate::{NAME, changes::sent};
use chase_sets_api_mounts::{Acting, Answer, Body, Caller, Failed};
use chase_sets_event_store::{Pool, now};
use chase_sets_policy_documents::{
    Definition, Maker, SOURCE, Stop,
    consent::{self, Asked, Authority, Unforced},
    governed::Governed,
};
use chase_sets_projection_runner::time::{self, Parsed};
use http::StatusCode;
use serde_json::{Value, json};

/// `OFFER_PAYMENT_CONSENT_POLICY_KEY`
pub const KEY: &str = "marketplace.offer-payment-consent";
/// The one text there is: `offerPaymentConsentPublications`.
pub const PUBLISHED: &str = "offer-automatic-charge-v1";
/// Of its English words. No approval of them is recorded yet, so production takes no version.
pub const FINGERPRINT: &str =
    "sha256:1c10af9da4e7b3391e1e73592f044923de01305fa9792e4ed26e4dfb2b32f680";
/// Before the number of a version.
const VERSIONS: &str = "offer-automatic-charge-v";
/// How many minutes ago an operator may have signed in.
const RECENT: f64 = 15.0;

/// `marketplaceOfferPaymentConsentPolicy`
pub const POLICY: Definition = Definition {
    context: NAME,
    key: KEY,
    schema: "{ approvedConsentVersion: null or an offer-automatic-charge-v<N> version }",
    source: SOURCE,
};

/// As an operator sets it at the policy console, which puts no version in force.
pub const GOVERNED: Governed = Governed {
    key: KEY,
    source: NAME,
    decode: |value| {
        let fields = value.as_object().filter(|fields| fields.len() == 1);
        let version = fields.and_then(|fields| fields.get("approvedConsentVersion"));
        let is_one =
            |version: &&Value| version.is_null() || version.as_str().is_some_and(is_version);
        let version = version
            .filter(is_one)
            .ok_or_else(|| Stop::refused(NO_CONSENT))?;
        Ok(json!({ "approvedConsentVersion": version }))
    },
};
const NO_CONSENT: &str =
    "Expected an Offer payment consent policy with one approvedConsentVersion field.";

/// The version a buyer can agree to, by what the authority says.
pub fn published(authority: &Authority) -> Option<&'static str> {
    (authority.active.as_deref() == Some(PUBLISHED)).then_some(PUBLISHED)
}

/// The stream of the authority.
pub fn stream() -> String {
    consent::stream(KEY)
}

/// A history no command writes is a failure and not no version.
pub async fn authority(db: &Pool) -> Result<Authority, Failed> {
    consent::authority(db, KEY).await
}

/// The version a buyer can agree to.
pub async fn version(db: &Pool) -> Result<Option<&'static str>, Failed> {
    Ok(published(&authority(db).await?))
}

/// `POST /policies/offer-payment-consent/activate`. Every refusal is a code alone.
pub async fn activate(
    db: &Pool,
    maker: &Maker,
    caller: &Caller,
    acting: Option<&Acting>,
    environment: Option<&str>,
    body: Body,
) -> Answer {
    let refused = |status, code| Answer::refused(status, code, None);
    if let Err(code) = is_let(caller, acting, &now()) {
        return refused(StatusCode::FORBIDDEN, code);
    }
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return refused,
    };
    let asked = match asked(&body, environment) {
        Ok(asked) => asked,
        Err((status, code)) => return refused(status, code),
    };
    match maker.put_in_force(db, POLICY, asked, approved).await {
        Ok(told) => Answer::ok(told),
        Err(Unforced::Refused(code)) => refused(StatusCode::CONFLICT, code),
        Err(Unforced::Failed(Failed(why))) => {
            tracing::warn!(
                r#type = "marketplace.offer-payment-consent.not-activated",
                reason = %why,
                "A consent text was not put in force."
            );
            refused(StatusCode::SERVICE_UNAVAILABLE, "activation_unavailable")
        }
    }
}

fn is_let(caller: &Caller, acting: Option<&Acting>, now: &str) -> Result<(), &'static str> {
    if !caller.may("platform-policy.manage") {
        return Err("permission_required");
    }
    let is_recent = |acting: &Acting| match time::parse(now) {
        Parsed::Ms(now) => acting.signed_in_within(RECENT, now),
        _ => false,
    };
    let is_let = acting.is_some_and(is_recent);
    is_let.then_some(()).ok_or("recent_authentication_required")
}

/// What an operator asks to put in force, if it is what was published and may be put in force here.
fn asked<'a>(
    body: &'a Value,
    environment: Option<&str>,
) -> Result<Asked<'a>, (StatusCode, &'static str)> {
    let conflict = |code| Err((StatusCode::CONFLICT, code));
    let Some((asked, fingerprint)) = read(body) else {
        return Err((StatusCode::BAD_REQUEST, "invalid_activation_input"));
    };
    if asked.version != PUBLISHED {
        return conflict("publication_version_mismatch");
    }
    if !matches!(environment, Some("test" | "staging")) {
        return conflict("publication_not_activatable");
    }
    if fingerprint != FINGERPRINT {
        return conflict("publication_fingerprint_mismatch");
    }
    Ok(asked)
}

/// `isActivationInput`
fn read(body: &Value) -> Option<(Asked<'_>, &str)> {
    let fields = body.as_object().filter(|fields| fields.len() == 3)?;
    let text = |name: &str| fields.get(name).and_then(Value::as_str);
    let version = text("version").filter(|version| is_version(version))?;
    let document = text("documentId").filter(|id| is_document(id))?;
    let fingerprint = text("contentFingerprint").filter(|text| is_fingerprint(text))?;
    let asked = Asked {
        version,
        document,
        is_next: true,
    };
    Some((asked, fingerprint))
}

/// `isOfferPaymentConsentVersion`
fn is_version(text: &str) -> bool {
    let number = text.strip_prefix(VERSIONS).unwrap_or_default();
    let is_number = number.bytes().all(|byte| byte.is_ascii_digit());
    text.len() <= 64 && is_number && !number.is_empty() && !number.starts_with('0')
}

/// `/^[A-Za-z0-9][A-Za-z0-9._-]*$/`
fn is_document(text: &str) -> bool {
    let is_known = |byte: u8| byte.is_ascii_alphanumeric() || b"._-".contains(&byte);
    let is_begun = text
        .bytes()
        .next()
        .is_some_and(|byte| byte.is_ascii_alphanumeric());
    text.len() <= 64 && is_begun && text.bytes().all(is_known)
}

/// `/^sha256:[a-f0-9]{64}$/`
fn is_fingerprint(text: &str) -> bool {
    let digits = text.strip_prefix("sha256:").unwrap_or_default();
    digits.len() == 64
        && digits
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// `decodeValue`: the version a document approves, if that one was published.
fn approved(value: &Value) -> Option<&str> {
    let fields = value.as_object().filter(|fields| fields.len() == 1)?;
    let version = fields.get("approvedConsentVersion")?.as_str()?;
    (version == PUBLISHED).then_some(version)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn whole() -> Value {
        json!({ "documentId": "pol_1.a-b", "version": PUBLISHED, "contentFingerprint": FINGERPRINT })
    }

    #[test]
    fn a_version_is_asked_for_by_its_words_and_its_document() {
        let why =
            |body: &Value, environment| asked(body, environment).map_err(|(_, code)| code).err();
        assert_eq!(why(&whole(), Some("test")), None);
        assert_eq!(why(&whole(), Some("staging")), None);
        for elsewhere in [None, Some("production"), Some("preview"), Some("dev")] {
            assert_eq!(
                why(&whole(), elsewhere),
                Some("publication_not_activatable")
            );
        }
        for (name, value, code) in [
            (
                "version",
                json!("offer-automatic-charge-v2"),
                "publication_version_mismatch",
            ),
            (
                "contentFingerprint",
                json!(format!("sha256:{}", "a".repeat(64))),
                "publication_fingerprint_mismatch",
            ),
        ] {
            let mut body = whole();
            body[name] = value;
            assert_eq!(why(&body, Some("test")), Some(code));
        }
        for (name, value) in [
            ("version", json!("offer-automatic-charge-v")),
            ("version", json!("offer-automatic-charge-v01")),
            ("version", json!("offer-automatic-charge-v1 ")),
            ("version", json!(format!("{VERSIONS}{}", "1".repeat(41)))),
            ("version", json!(1)),
            ("documentId", json!("")),
            ("documentId", json!("-a")),
            ("documentId", json!("a/b")),
            ("documentId", json!("a".repeat(65))),
            ("contentFingerprint", json!(FINGERPRINT.to_uppercase())),
            ("contentFingerprint", json!(&FINGERPRINT[7..])),
            ("contentFingerprint", Value::Null),
            ("note", json!(1)),
        ] {
            let mut body = whole();
            body[name] = value;
            assert_eq!(why(&body, None), Some("invalid_activation_input"), "{body}");
        }
        assert_eq!(why(&Value::Null, None), Some("invalid_activation_input"));
    }

    #[test]
    fn the_console_takes_any_version_or_none() {
        let judged = GOVERNED.decode;
        for version in [
            Value::Null,
            PUBLISHED.into(),
            "offer-automatic-charge-v27".into(),
        ] {
            let value = json!({ "approvedConsentVersion": version });
            assert_eq!(judged(&value), Ok(value));
        }
        for other in [
            json!({}),
            json!([]),
            Value::Null,
            json!({ "approvedConsentVersion": "v1" }),
            json!({ "approvedConsentVersion": 1 }),
            json!({ "approvedConsentVersion": null, "note": 1 }),
            json!({ "version": null }),
        ] {
            assert_eq!(judged(&other), Err(Stop::refused(NO_CONSENT)), "{other}");
        }
    }

    #[test]
    fn a_document_approves_what_was_published() {
        assert_eq!(
            approved(&json!({ "approvedConsentVersion": PUBLISHED })),
            Some(PUBLISHED)
        );
        for other in [
            json!({ "approvedConsentVersion": null }),
            json!({ "approvedConsentVersion": "offer-automatic-charge-v2" }),
            json!({ "approvedConsentVersion": PUBLISHED, "note": 1 }),
            json!([PUBLISHED]),
        ] {
            assert_eq!(approved(&other), None, "{other}");
        }
    }

    #[test]
    fn an_operator_signed_in_a_moment_ago() {
        let caller = |permissions| Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions,
        };
        let acting = |at: Option<&str>| Acting {
            membership_id: "mbr_1".into(),
            role_key: "platform-admin".into(),
            session_id: Some("ses_1".into()),
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: at.map(str::to_owned),
            scopes: None,
        };
        let operator = caller(vec!["platform-policy.manage"]);
        let told = |caller: &Caller, at| {
            is_let(caller, Some(&acting(at)), "2026-12-01T00:15:00.000Z").err()
        };
        assert_eq!(told(&operator, Some("2026-12-01T00:00:00.000Z")), None);
        for late in [
            Some("2026-11-30T23:59:59.999Z"),
            Some("2026-12-01T00:15:00.001Z"),
            None,
        ] {
            assert_eq!(
                told(&operator, late),
                Some("recent_authentication_required")
            );
        }
        let none = is_let(&operator, None, "2026-12-01T00:15:00.000Z");
        assert_eq!(none, Err("recent_authentication_required"));
        let other = caller(vec!["platform-policy.view"]);
        assert_eq!(told(&other, None), Some("permission_required"));
    }
}
