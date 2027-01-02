//! Which text of a consent policy is in force: `consents/api/consent-activation-route.ts`. And whether the caller
//! agreed to the terms of service that are: `consents/api/terms-route.ts`.
//!
//! Which texts are published, and from when on each can be put in force, is in `agreements.rs` of the policy
//! documents. Nobody has to agree to one before an operator has put it in force.

use crate::{
    NAME, agreements, changes,
    commands::Ended,
    consents::{self, FOR_USER},
    owners::event,
    registering::{self, Lost},
};
use chase_sets_api_mounts::{Acting, Answer, Body, Caller, Commits, Failed, coerce};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, StoreError, append, create_id, now,
};
use chase_sets_policy_documents::{
    Maker, SOURCE, Stop,
    agreements::{Standing, TERMS, Text},
    consent::{self, Asked, Authority, Unforced},
    governed::{Governed, beside},
};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The context the events of an authority belong to.
const POLICIES: &str = "platform-policy";
/// `CONSENT_ACTIVATION_RECENT_AUTH_MAX_AGE_MINUTES`
pub const RECENT: f64 = 15.0;
pub const NOT_IN_FORCE: &str = "No Terms of Service version is currently active for acceptance.";
/// The first may be overtaken by an operator who puts another version in force. The second is not tried again.
const TRIES: usize = 2;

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
        let Some(text) = Text::of(text) else {
            return Answer::refused(StatusCode::BAD_REQUEST, "invalid_policy_key", None);
        };
        let body = match body.read().await {
            Ok(body) => coerce::parse(&body),
            Err(refused) => return refused,
        };
        let fields = body.as_ref().and_then(Value::as_object);
        let done = if is_put_in_force {
            self.put_in_force(caller, text, fields).await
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

    async fn put_in_force(
        &self,
        caller: &Caller,
        text: &Text,
        fields: Option<&Map<String, Value>>,
    ) -> Result<Value, Refused> {
        let asked = asked(text, fields, changes::now() as i64)?;
        let maker = Maker::new(caller, self.context.trace.clone(), self.commits.clone());
        let done = maker.put_in_force(self.db, text.definition(), asked, version_of);
        done.await.map_err(|unforced| match unforced {
            Unforced::Refused(code) => (StatusCode::CONFLICT, code),
            Unforced::Failed(_) => UNAVAILABLE,
        })
    }

    async fn take_out(&self, text: &Text) -> Result<Value, Refused> {
        let key = text.policy;
        let mut session = self.db.session().await.map_err(unavailable)?;
        let known = Authority::read(&mut session, key).await;
        let known = known.map_err(refused)?.ok_or(UNAVAILABLE)?;
        let event = known.deactivated(key, &self.context.performed_by_user_id, &now());
        let write = Append {
            stream: &consent::stream(key),
            expected: Expected::Version(known.version),
            context: self.context,
            events: &[event.ok_or((StatusCode::CONFLICT, "invalid_transition"))?],
        };
        let stored = append(&mut session, write).await.map_err(refused)?;
        self.commits.record(POLICIES, &stored);
        let known = Authority::read(&mut session, key).await;
        Ok(known.map_err(refused)?.ok_or(UNAVAILABLE)?.told(key))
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

/// What an operator asks to put in force, if it is the version that is published and the time for it has come. Only
/// here does that time count: a text in force is not asked about it again.
fn asked<'a>(
    text: &Text,
    fields: Option<&'a Map<String, Value>>,
    now: i64,
) -> Result<Asked<'a>, Refused> {
    let conflict = |code| Err((StatusCode::CONFLICT, code));
    let Some([version, document, fingerprint]) = fields.and_then(activation) else {
        return Err((StatusCode::BAD_REQUEST, "invalid_activation_input"));
    };
    let Some(from) = text.starts().filter(|_| text.is_open) else {
        return conflict("publication_not_activatable");
    };
    if now < from {
        return conflict("publication_not_yet_effective");
    }
    if version != text.version {
        return conflict("publication_version_mismatch");
    }
    if fingerprint != text.fingerprint {
        return conflict("publication_fingerprint_mismatch");
    }
    Ok(Asked {
        version,
        document,
        is_next: false,
    })
}

/// `decodeConsentPolicyVersionValue`, of the value of a policy document.
fn version_of(value: &Value) -> Option<&str> {
    let fields = value.as_object().filter(|fields| fields.len() == 1)?;
    let version = js::trim(fields.get("version")?.as_str()?);
    is_version(version).then_some(version)
}

/// `isActivationInput`: the version, the document and the fingerprint.
fn activation(fields: &Map<String, Value>) -> Option<[&str; 3]> {
    let text = |name: &str| fields.get(name).and_then(Value::as_str);
    let is_document = |text: &str| {
        let is_known = |byte: u8| byte.is_ascii_alphanumeric() || b"._-".contains(&byte);
        let first = text.bytes().next();
        text.len() <= 64
            && first.is_some_and(|byte| byte.is_ascii_alphanumeric())
            && text.bytes().all(is_known)
    };
    let version = text("version").filter(|text| text.len() <= 64 && is_version(text))?;
    let document = text("documentId").filter(|text| is_document(text))?;
    let fingerprint = text("contentFingerprint").filter(|text| crate::is_fingerprint(text))?;
    (fields.len() == 3).then_some([version, document, fingerprint])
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

/// When somebody agrees: now, and later than what they said of the text last. What a person said last is found by its
/// time, also where two hosts disagree about the clock.
pub fn next_time(last: &Value) -> Result<String, Failed> {
    let now = changes::now() as i64;
    let at = match last.as_str().map(time::parse) {
        Some(Parsed::Ms(last)) => now.max(last + 1),
        _ => now,
    };
    time::iso(at).ok_or_else(|| Failed("the time cannot be told".into()))
}

/// Agents do not agree to anything.
pub const NOT_A_PERSON: (&str, &str) = (
    "agreement_forbidden",
    "An agent can't agree for you. Sign in yourself to review Your agreements.",
);
/// The version and the fingerprint that were shown are not those in force.
pub const OTHER_TEXT: (&str, &str) = (
    "agreement_changed",
    "Review the current Terms of Service on Your agreements.",
);

/// `GET /consents/terms-of-service`: which version the caller has to agree to, and what they agreed to last.
pub async fn terms(db: &Pool, caller: &Caller) -> Result<Answer, Failed> {
    let (user, account) = (&caller.user_id, &caller.account_id);
    let acceptance = TERMS.acceptance(db, user, account).await?;
    let mut told = acceptance.told();
    if acceptance.is_required() {
        told["contentFingerprint"] = TERMS.fingerprint.into();
    }
    Ok(Answer::ok(told))
}

/// `POST /consents/terms-of-service/accept`: that the caller agrees to the version in force, which has to be the one
/// they were shown. It is stored only while that one still is.
pub async fn accept_terms(
    db: &Pool,
    (caller, is_agent): (&Caller, bool),
    body: Body,
    context: &Context,
    commits: &Commits,
) -> Result<Answer, Ended> {
    if is_agent {
        let (code, why) = NOT_A_PERSON;
        return Ok(Answer::error(StatusCode::FORBIDDEN, code, why));
    }
    let shown = match body.read().await {
        Ok(body) => coerce::parse(&body).unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let (user, account) = (caller.user_id.as_str(), caller.account_id.as_str());
    if let Some((code, why)) = consents::shared(user, account) {
        return Ok(Answer::error(StatusCode::FORBIDDEN, code, why));
    }
    let id = create_id("cns");
    let scope = [FOR_USER, user, TERMS.key];
    let scope = changes::consent_scope(&caller.tenant_id, scope);
    let mut tried = 0;
    loop {
        tried += 1;
        let before = TERMS.acceptance(db, user, account).await?;
        if before.is_given() {
            return Ok(Answer::ok(before.told()));
        }
        let Standing::Required(guard) = &before.standing else {
            let code = "terms_of_service_not_active";
            return Ok(Answer::error(StatusCode::CONFLICT, code, NOT_IN_FORCE));
        };
        if !agreements::is_shown(&TERMS, &shown) {
            let (code, why) = OTHER_TEXT;
            return Ok(Answer::error(StatusCode::CONFLICT, code, why));
        }
        let at = next_time(&before.told()["acceptedAt"]).map_err(Ended::from)?;
        let agreed = [recorded(
            &id,
            FOR_USER,
            [user, account],
            [TERMS.key, TERMS.version],
            &at,
        )];
        let writes = [
            Append {
                stream: &format!("{NAME}.consent-{id}"),
                expected: Expected::Version(0),
                context,
                events: &agreed,
            },
            guard.append(context),
        ];
        let stored = registering::store_with(db, std::slice::from_ref(&scope), false, &writes);
        match stored.await {
            Ok(stored) => commits.record(NAME, &stored.concat()),
            Err(Lost::Overtaken) if tried < TRIES => continue,
            Err(Lost::Overtaken) => return Err(StoreError::Conflict.into()),
            Err(Lost::Ended(ended)) => return Err(ended),
        }
        let after = TERMS.acceptance(db, user, account).await?;
        return Ok(Answer::new(StatusCode::CREATED, after.told()));
    }
}

/// `RecordConsent`: that a user agreed for themselves or for the account they act in.
pub fn recorded(
    id: &str,
    sort: &str,
    [user, account]: [&str; 2],
    [policy, version]: [&str; 2],
    at: &str,
) -> NewEvent {
    let recorded = json!({
        "consentId": id,
        "subjectType": sort,
        "userId": user,
        "accountId": account,
        "policyKey": policy,
        "policyVersion": version,
        "recordedAt": at,
    });
    event(consents::RECORDED, recorded)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn whole() -> Value {
        json!({
            "version": TERMS.version,
            "documentId": "pol_1.a-b",
            "contentFingerprint": TERMS.fingerprint,
        })
    }

    fn why(text: &Text, body: &Value, now: i64) -> &'static str {
        asked(text, body.as_object(), now)
            .err()
            .map_or("", |it| it.1)
    }

    #[test]
    fn a_text_is_put_in_force_as_it_is_published_and_not_before_its_time() {
        let from = TERMS.starts().unwrap();
        assert_eq!(why(&TERMS, &whole(), from), "");
        assert_eq!(why(&TERMS, &whole(), from + 1), "");
        let closed = Text {
            is_open: false,
            ..*TERMS
        };
        let timeless = Text {
            from: None,
            ..*TERMS
        };
        for text in [closed, timeless] {
            assert_eq!(why(&text, &whole(), from), "publication_not_activatable");
        }
        for (name, other, code) in [
            ("version", "v1000", "publication_version_mismatch"),
            (
                "contentFingerprint",
                &format!("sha256:{}", "a1".repeat(32)),
                "publication_fingerprint_mismatch",
            ),
        ] {
            let mut body = whole();
            body[name] = other.into();
            assert_eq!(why(&TERMS, &body, from), code);
            // That it is too early is said first.
            assert_eq!(
                why(&TERMS, &body, from - 1),
                "publication_not_yet_effective"
            );
        }
    }

    #[test]
    fn a_document_names_one_version() {
        for (value, version) in [
            (json!({ "version": "v3" }), Some("v3")),
            (json!({ "version": " v3 " }), Some("v3")),
            (json!({ "version": "3" }), None),
            (json!({ "version": 3 }), None),
            (json!({ "version": "v3", "more": 1 }), None),
            (json!({}), None),
            (json!("v3"), None),
            (Value::Null, None),
        ] {
            assert_eq!(version_of(&value), version, "{value}");
        }
    }

    #[test]
    fn a_text_is_named_whole_before_it_is_refused() {
        let closed = Text {
            is_open: false,
            ..*TERMS
        };
        let why = |body: &Value| why(&closed, body, 0);
        assert_eq!(why(&whole()), "publication_not_activatable");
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
            let mut body = whole();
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
    fn what_a_user_agreed_to_is_told() {
        let recorded = recorded(
            "cns_1",
            FOR_USER,
            ["usr_1", "acc_1"],
            ["terms-of-service", "v3"],
            "at",
        );
        assert_eq!(recorded.kind, consents::RECORDED);
        assert_eq!(
            recorded.payload.to_string(),
            r#"{"consentId":"cns_1","subjectType":"user","userId":"usr_1","accountId":"acc_1","policyKey":"terms-of-service","policyVersion":"v3","recordedAt":"at"}"#
        );
        let about = consents::about(&recorded.payload);
        assert_eq!(about, Some(["user", "usr_1", "terms-of-service"]));
    }
}
