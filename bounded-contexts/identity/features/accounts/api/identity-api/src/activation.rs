//! Which text of a consent policy is in force: `consents/api/consent-activation-route.ts`. And whether the caller
//! agreed to the terms of service that are: `consents/api/terms-route.ts`.
//!
//! No text has been published yet that somebody can agree to, so none is put in force here and none is agreed to.
//! `incumbent_tests.rs` fails when one is.

use crate::{changes, consents};
use chase_sets_api_mounts::{
    Acting, Answer, Body, Caller, Commits, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Append, Context, DbError, Expected, Pool, StoreError, append, now};
use chase_sets_policy_documents::{
    SOURCE, Stop,
    consent::{self, Authority},
    governed::{Governed, beside},
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The context the events of an authority belong to.
const POLICIES: &str = "platform-policy";
/// `CONSENT_ACTIVATION_RECENT_AUTH_MAX_AGE_MINUTES`
pub const RECENT: f64 = 15.0;
/// `IDENTITY_CONSENT_POLICY_KEYS`
pub const TEXTS: [&str; 4] = [
    TERMS,
    "privacy-policy",
    "seller-agreement",
    "payments-terms",
];
/// `TERMS_OF_SERVICE_CONSENT_POLICY_KEY`
pub const TERMS: &str = "terms-of-service";
pub const NOT_IN_FORCE: &str = "No Terms of Service version is currently active for acceptance.";

/// `findCurrentConsent`, for a user and an account.
const CURRENT: &str = "SELECT policy_version, recorded_at FROM identity_consent_current_states \
    WHERE policy_key = $1 AND (user_id = $2 OR account_id = $3) \
    ORDER BY updated_at DESC, consent_id DESC LIMIT 1";

/// Which version of the terms of service is named as the one to agree to, as an operator sets it at the policy
/// console. That puts no text in force.
pub static GOVERNED: &[Governed] = &[Governed {
    key: "identity.terms-of-service-active-version",
    source: SOURCE,
    decode: named,
}];

pub const NO_OBJECT: &str = "Consent active-version policy value must be an object.";
pub const NO_VERSION: &str = "Consent active-version policy version must match /^v[1-9][0-9]*$/.";

/// `decodeConsentPolicyVersionValue`
fn named(value: &Value) -> Result<Value, Stop> {
    let fields = value.as_object().ok_or_else(|| Stop::refused(NO_OBJECT))?;
    if let Some(other) = beside(fields, &["version"]) {
        return Err(Stop::Refused(format!(
            "Consent active-version policy value carries unexpected field '{other}'."
        )));
    }
    let version = fields.get("version").and_then(Value::as_str);
    let version = js::trim(version.unwrap_or_default());
    if !is_version(version) {
        return Err(Stop::refused(NO_VERSION));
    }
    Ok(json!({ "version": version }))
}

/// `TERMS_OF_SERVICE_CONSENT_VERSION_PATTERN`
fn is_version(text: &str) -> bool {
    let number = text.strip_prefix('v').unwrap_or_default();
    let is_number = number.bytes().all(|byte| byte.is_ascii_digit());
    is_number && !number.is_empty() && !number.starts_with('0')
}

/// Why nothing was changed.
type Refused = (StatusCode, &'static str);

const UNAVAILABLE: Refused = (StatusCode::SERVICE_UNAVAILABLE, "activation_unavailable");

/// Whoever puts a text in force or takes it out.
pub struct Activation<'a> {
    pub db: &'a Pool,
    pub context: &'a Context,
    pub commits: &'a Commits,
}

impl Activation<'_> {
    /// `POST /admin/consents/:policyKey/activate` and `/deactivate`.
    pub async fn change(
        &self,
        caller: &Caller,
        acting: &Acting,
        text: &str,
        body: Body,
        is_put_in_force: bool,
    ) -> Answer {
        if let Err((status, code)) = is_let(caller, acting) {
            return Answer::refused(status, code, None);
        }
        if !TEXTS.contains(&text) {
            return Answer::refused(StatusCode::BAD_REQUEST, "invalid_policy_key", None);
        }
        let body = match body.read().await {
            Ok(body) => coerce::parse(&body),
            Err(refused) => return refused,
        };
        let fields = body.as_ref().and_then(Value::as_object);
        let done = if is_put_in_force {
            Err(why_not_put_in_force(fields))
        } else if fields.is_some_and(Map::is_empty) {
            self.take_out(text).await
        } else {
            Err((StatusCode::BAD_REQUEST, "invalid_deactivation_input"))
        };
        match done {
            Ok(told) => Answer::ok(told),
            Err((status, code)) => Answer::refused(status, code, None),
        }
    }

    async fn take_out(&self, text: &str) -> Result<Value, Refused> {
        let key = format!("identity.{text}-active-version");
        let mut session = self.db.session().await.map_err(unavailable)?;
        let known = Authority::read(&mut session, &key).await;
        let known = known.map_err(refused)?.ok_or(UNAVAILABLE)?;
        let event = known.deactivated(&key, &self.context.performed_by_user_id, &now());
        let write = Append {
            stream: &consent::stream(&key),
            expected: Expected::Version(known.version),
            context: self.context,
            events: &[event.ok_or((StatusCode::CONFLICT, "invalid_transition"))?],
        };
        let stored = append(&mut session, write).await.map_err(refused)?;
        self.commits.record(POLICIES, &stored);
        let known = Authority::read(&mut session, &key).await;
        Ok(known.map_err(refused)?.ok_or(UNAVAILABLE)?.told(&key))
    }
}

fn is_let(caller: &Caller, acting: &Acting) -> Result<(), Refused> {
    if !caller.may("platform-policy.manage") {
        return Err((StatusCode::FORBIDDEN, "permission_required"));
    }
    if !acting.signed_in_within(RECENT, changes::now() as i64) {
        return Err((StatusCode::FORBIDDEN, "recent_authentication_required"));
    }
    Ok(())
}

/// A request that names a text is refused because it is not one somebody can agree to.
fn why_not_put_in_force(fields: Option<&Map<String, Value>>) -> Refused {
    match fields.filter(|fields| is_activation(fields)) {
        Some(_) => (StatusCode::CONFLICT, "publication_not_activatable"),
        None => (StatusCode::BAD_REQUEST, "invalid_activation_input"),
    }
}

/// `isActivationInput`
fn is_activation(fields: &Map<String, Value>) -> bool {
    let text = |name: &str| fields.get(name).and_then(Value::as_str);
    let is_document = |text: &str| {
        let is_known = |byte: u8| byte.is_ascii_alphanumeric() || b"._-".contains(&byte);
        let first = text.bytes().next();
        text.len() <= 64
            && first.is_some_and(|byte| byte.is_ascii_alphanumeric())
            && text.bytes().all(is_known)
    };
    fields.len() == 3
        && text("version").is_some_and(|text| text.len() <= 64 && is_version(text))
        && text("documentId").is_some_and(is_document)
        && text("contentFingerprint").is_some_and(crate::is_fingerprint)
}

fn unavailable(_: DbError) -> Refused {
    UNAVAILABLE
}

fn refused(error: StoreError) -> Refused {
    match error {
        StoreError::Conflict => (StatusCode::CONFLICT, "activation_concurrency_conflict"),
        StoreError::TooLong => (StatusCode::CONFLICT, "history_too_long"),
        _ => UNAVAILABLE,
    }
}

/// `GET /consents/terms-of-service`: what the caller agreed to last. None is in force that they had to.
pub async fn terms(db: &Pool, caller: &Caller) -> Result<Answer, Failed> {
    let of = [TERMS, &caller.user_id, &caller.account_id].map(Bind::Text);
    let row = rows::all(db, CURRENT, &of).await?.pop();
    let of = |name: &str| row.as_ref().and_then(|row| row.get(name)).cloned();
    Ok(Answer::ok(json!({
        "policyKey": TERMS,
        "requiredVersion": "",
        "accepted": false,
        "acceptedVersion": of("policy_version"),
        "acceptedAt": of("recorded_at"),
    })))
}

/// `POST /consents/terms-of-service/accept`
pub fn accept_terms(caller: &Caller) -> Answer {
    match consents::shared(&caller.user_id, &caller.account_id) {
        Some((code, why)) => Answer::error(StatusCode::FORBIDDEN, code, why),
        None => Answer::error(
            StatusCode::CONFLICT,
            "terms_of_service_not_active",
            NOT_IN_FORCE,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked() -> Value {
        json!({
            "version": "v2",
            "documentId": "pol_1.a-b",
            "contentFingerprint": format!("sha256:{}", "a1".repeat(32)),
        })
    }

    #[test]
    fn a_text_is_named_whole_before_it_is_refused() {
        let why = |body: &Value| why_not_put_in_force(body.as_object()).1;
        assert_eq!(why(&asked()), "publication_not_activatable");
        for (name, value) in [
            ("version", json!("2")),
            ("version", json!("v")),
            ("version", json!("v02")),
            ("version", json!("v2 ")),
            ("version", json!(2)),
            ("version", json!(format!("v{}", "1".repeat(64)))),
            ("documentId", json!("")),
            ("documentId", json!("-a")),
            ("documentId", json!("a/b")),
            ("documentId", json!("a".repeat(65))),
            ("contentFingerprint", json!("a1".repeat(32))),
            (
                "contentFingerprint",
                json!(format!("sha256:{}", "A1".repeat(32))),
            ),
            ("contentFingerprint", Value::Null),
            ("more", json!(1)),
        ] {
            let mut body = asked();
            body[name] = value;
            assert_eq!(why(&body), "invalid_activation_input", "{body}");
        }
        assert_eq!(why(&json!([])), "invalid_activation_input");
    }

    #[test]
    fn a_version_is_named_and_nothing_beside_it() {
        let named = |value: Value| named(&value);
        let second = || Ok(json!({ "version": "v2" }));
        assert_eq!(named(json!({ "version": "v2" })), second());
        assert_eq!(named(json!({ "version": "\u{feff} v2\n" })), second());
        let long = format!("v{}", "1".repeat(100));
        assert_eq!(
            named(json!({ "version": long })),
            Ok(json!({ "version": long }))
        );
        for value in [Value::Null, json!([]), json!("v2"), json!(2)] {
            assert_eq!(named(value), Err(Stop::refused(NO_OBJECT)));
        }
        for version in [
            json!(""),
            json!("v"),
            json!("v0"),
            json!("v02"),
            json!("V2"),
            json!("v2.0"),
            json!("2"),
            json!(2),
            json!(["v2"]),
            Value::Null,
        ] {
            let refused = named(json!({ "version": version }));
            assert_eq!(refused, Err(Stop::refused(NO_VERSION)), "{version}");
        }
        assert_eq!(named(json!({})), Err(Stop::refused(NO_VERSION)));
        let other = "Consent active-version policy value carries unexpected field '7'.";
        let refused = named(json!({ "version": 2, "more": 1, "7": 1 }));
        assert_eq!(refused, Err(Stop::refused(other)));
    }

    #[test]
    fn a_guest_and_the_system_agree_to_nothing() {
        let accept = |user: &str| {
            let answer = accept_terms(&Caller {
                tenant_id: "tnt_1".into(),
                user_id: user.into(),
                account_id: "acc_1".into(),
                permissions: Vec::new(),
            });
            let code = answer.body["error"]["code"].as_str().unwrap().to_owned();
            (answer.status.as_u16(), code)
        };
        let shared = "consent_shared_principal_forbidden".to_owned();
        assert_eq!(accept("usr_guest_checkout"), (403, shared.clone()));
        assert_eq!(accept("usr_identity_system"), (403, shared));
        assert_eq!(accept("usr_1"), (409, "terms_of_service_not_active".into()));
    }
}
