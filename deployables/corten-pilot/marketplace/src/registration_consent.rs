//! What a person agrees to when they create an account: the policies the server asks for right now.
//!
//! Identity decides which policies and versions those are and signs the answer
//! (`GET /api/auth/registration-consent`). A page draws exactly that answer: one checkbox naming
//! its policies in its order, a link to each, and the answer itself in a hidden field. What the
//! form sends back is that same answer, so nobody agrees to a version they were not shown. When the
//! policies change while a page is open, Identity refuses the old answer and the page shows the new
//! one, not agreed to yet.
//!
//! With nothing to agree to the page draws no checkbox. An answer the page cannot name or link in
//! full is not drawn at all: the page says the terms could not be shown and has no form.
//!
//! Google, Facebook and an emailed link leave the page before the account is made, so the answer
//! waits in a cookie ([`COOKIE`]) that names the method and the particular sign-up attempt.
use corten::{Local, security::cookie::SetCookie};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    api::{ApiError, Caller, segment},
    text::ConsentsMsg,
    views::on_public,
};

/// The answer to the terms while its person is at Google or Facebook, or in their mailbox: Auth's
/// callback reads it (`readRegistrationConsentCookie`), and the emailed link's page here.
pub const COOKIE: &str = "chase_sets_registration_consent";
/// How long it waits, in seconds.
const COOKIE_SECONDS: i64 = 30 * 60;

/// A policy the pages can name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy {
    Terms,
    Privacy,
    SellerAgreement,
    PaymentsTerms,
}

impl Policy {
    pub fn of(key: &str) -> Option<Policy> {
        Some(match key {
            "terms-of-service" => Policy::Terms,
            "privacy-policy" => Policy::Privacy,
            "seller-agreement" => Policy::SellerAgreement,
            "payments-terms" => Policy::PaymentsTerms,
            _ => return None,
        })
    }

    pub fn name(self, t: ConsentsMsg) -> &'static str {
        match self {
            Policy::Terms => t.policy_terms_of_service(),
            Policy::Privacy => t.policy_privacy_policy(),
            Policy::SellerAgreement => t.policy_seller_agreement(),
            Policy::PaymentsTerms => t.policy_payments_terms(),
        }
    }
}

/// A policy the server asks for, as it names it.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Requirement {
    policy_key: String,
    version: String,
    href: String,
}

#[derive(Deserialize)]
struct Resolution {
    requirements: Vec<Requirement>,
}

fn requirements(resolution: &Value) -> Option<Vec<Requirement>> {
    Resolution::deserialize(resolution).ok().map(|r| r.requirements)
}

/// The server's answer, as a page draws it.
#[derive(Clone, Debug)]
pub struct Shown {
    /// The answer itself, sent back with the form.
    pub raw: String,
    /// Each policy's name and where its text is, in the server's order.
    pub policies: Vec<(&'static str, String)>,
    /// The person agreed to these same policies already.
    pub agreed: bool,
}

/// What a page shows about the terms.
#[derive(Clone, Debug, Default)]
pub enum Terms {
    /// Not asked here.
    #[default]
    None,
    Shown(Shown),
    /// They could not be read, or name a policy this page does not know: no account can be made here now.
    Unavailable,
}

impl Terms {
    fn of(t: ConsentsMsg, resolution: Value, answered: Option<&Value>) -> Terms {
        let Some(asked) = requirements(&resolution) else { return Terms::Unavailable };
        let named = |r: &Requirement| {
            let local = r.href.starts_with('/') && Local::parse(&r.href).is_some();
            Policy::of(&r.policy_key).filter(|_| local && !r.version.trim().is_empty()).map(|p| (p.name(t), on_public(&r.href)))
        };
        let Some(policies) = asked.iter().map(named).collect() else { return Terms::Unavailable };
        let agreed = answered.is_some_and(|sent| {
            sent["affirmed"] == json!(true) && requirements(&sent["resolution"]).is_some_and(|before| before == asked)
        });
        Terms::Shown(Shown { raw: resolution.to_string(), policies, agreed })
    }

    /// What the server asks for now. `answered` is what the person last sent: it stands while the
    /// policies are the same ones.
    pub async fn read(caller: &Caller<'_>, t: ConsentsMsg, answered: Option<&Value>) -> Terms {
        match caller.read::<Value>("/api/auth/registration-consent", "auth").await {
            Ok(resolution) => Terms::of(t, resolution, answered),
            Err(error) => {
                tracing::warn!("the registration terms could not be read: {error}");
                Terms::Unavailable
            }
        }
    }

    pub fn shown(&self) -> Option<&Shown> {
        match self {
            Terms::Shown(shown) => Some(shown),
            _ => None,
        }
    }

    /// The person has something to agree to, so leaving for Google or Facebook goes by the form.
    pub fn asks(&self) -> bool {
        self.shown().is_some_and(|shown| !shown.policies.is_empty())
    }
}

/// What a form said about the terms.
#[derive(Clone, Debug, PartialEq)]
pub enum Answer {
    /// Nothing: a page from before the terms were drawn. The server refuses it once there are any.
    Absent,
    /// The terms were shown and not agreed to, or did not come back whole.
    Missing,
    /// The submission Identity verifies: what was shown, with the answer to it.
    Given(Value),
}

impl Answer {
    /// `terms` is the hidden field, `agree` the checkbox's.
    pub fn of(terms: &str, agree: &str) -> Answer {
        if terms.trim().is_empty() {
            return Answer::Absent;
        }
        let Ok(resolution) = serde_json::from_str::<Value>(terms) else { return Answer::Missing };
        match requirements(&resolution) {
            // An empty answer proves nothing. Ask again at creation, even for a day-old form.
            Some(asked) if asked.is_empty() => Answer::Absent,
            Some(_) if !agree.is_empty() => Answer::Given(json!({ "resolution": resolution, "affirmed": true })),
            _ => Answer::Missing,
        }
    }

    pub fn given(&self) -> Option<&Value> {
        match self {
            Answer::Given(submission) => Some(submission),
            _ => None,
        }
    }

    /// `body` with the submission, when there is one.
    pub fn with(&self, mut body: Value) -> Value {
        if let (Some(submission), Some(fields)) = (self.given(), body.as_object_mut()) {
            fields.insert("registrationConsent".into(), submission.clone());
        }
        body
    }
}

/// The API asks for an answer to the terms it did not get, or that is not to the current ones.
/// Nothing was made.
pub fn refused(error: &ApiError) -> bool {
    matches!(
        error.code(),
        Some(
            "registration_consent_not_server_minted"
                | "registration_consent_expired"
                | "registration_consent_affirmation_required"
        )
    )
}

/// The agreement belongs only to the provider state or emailed link for which it was given.
pub fn keep(way: &str, attempt: &str, submission: &Value) -> Option<SetCookie> {
    if attempt.is_empty() || submission["affirmed"] != true {
        return None;
    }
    let kept = segment(&json!({ "for": way, "attempt": attempt, "submission": submission }).to_string());
    SetCookie::try_new(COOKIE, &kept).ok().map(|cookie| cookie.max_age(COOKIE_SECONDS))
}

/// The submission a cookie keeps for `way`.
pub fn kept(cookie: Option<&str>, way: &str) -> Option<(String, Value)> {
    let text = percent_encoding::percent_decode_str(cookie?).decode_utf8().ok()?;
    let mut answer: Value = serde_json::from_str(&text).ok()?;
    let attempt = answer["attempt"].as_str().filter(|id| !id.is_empty())?.to_owned();
    (answer["for"] == way && answer["submission"].is_object()).then(|| (attempt, answer["submission"].take()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolution(policies: &[(&str, &str, &str)]) -> Value {
        let requirements: Vec<Value> =
            policies.iter().map(|(key, version, href)| json!({ "policyKey": key, "version": version, "href": href })).collect();
        json!({
            "bundleKey": "registration", "requirements": requirements, "resolvedAt": "2026-12-31T00:00:00.000Z", "signature": "sig",
        })
    }

    fn words() -> ConsentsMsg {
        ConsentsMsg::default()
    }

    const TERMS: (&str, &str, &str) = ("terms-of-service", "v3", "/terms");
    const PRIVACY: (&str, &str, &str) = ("privacy-policy", "v2", "/legal/privacy-notice");

    #[test]
    fn the_page_shows_the_servers_policies_in_its_order_with_its_links() {
        for asked in [vec![], vec![TERMS], vec![TERMS, PRIVACY], vec![PRIVACY, TERMS]] {
            let sent = resolution(&asked);
            let Terms::Shown(shown) = Terms::of(words(), sent.clone(), None) else { panic!("{asked:?}") };
            assert_eq!(serde_json::from_str::<Value>(&shown.raw).unwrap(), sent, "what comes back is what was sent");
            let hrefs: Vec<String> = asked.iter().map(|(.., href)| on_public(href)).collect();
            assert_eq!(shown.policies.iter().map(|(_, href)| href.clone()).collect::<Vec<_>>(), hrefs);
            assert!(!shown.agreed);
        }
    }

    #[test]
    fn terms_the_page_cannot_show_in_full_are_not_shown_at_all() {
        for asked in [
            resolution(&[TERMS, ("a-new-policy", "v1", "/new")]),
            resolution(&[("terms-of-service", " ", "/terms")]),
            resolution(&[("terms-of-service", "v2", "https://elsewhere.test/terms")]),
            resolution(&[("terms-of-service", "v2", "//elsewhere.test/terms")]),
            json!({ "requirements": "none" }),
            json!({ "requirements": [{ "policyKey": "terms-of-service", "version": "v2" }] }),
            json!(null),
        ] {
            assert!(matches!(Terms::of(words(), asked.clone(), None), Terms::Unavailable), "{asked}");
        }
    }

    #[test]
    fn an_agreement_stands_only_for_the_same_policies() {
        let given = |r: Value| Answer::of(&r.to_string(), "on").given().cloned().unwrap();
        let agreed = |sent: Value, now: Value| Terms::of(words(), now, Some(&sent)).shown().unwrap().agreed;
        let mut later = resolution(&[TERMS, PRIVACY]);
        later["resolvedAt"] = json!("2026-12-31T09:00:00.000Z");
        assert!(agreed(given(resolution(&[TERMS, PRIVACY])), later.clone()));
        assert!(!agreed(given(resolution(&[PRIVACY, TERMS])), later.clone()));
        assert!(!agreed(given(resolution(&[TERMS])), later));
        assert!(!agreed(given(resolution(&[TERMS])), resolution(&[("terms-of-service", "v4", "/terms")])));
    }

    #[test]
    fn a_form_answers_what_it_was_shown() {
        let asked = resolution(&[TERMS]);
        assert_eq!(Answer::of("", "on"), Answer::Absent);
        assert_eq!(Answer::of(&asked.to_string(), ""), Answer::Missing);
        assert_eq!(Answer::of("{", "on"), Answer::Missing);
        assert_eq!(Answer::of("{}", "on"), Answer::Missing);
        assert_eq!(Answer::of(&asked.to_string(), "on"), Answer::Given(json!({ "resolution": asked, "affirmed": true })));
        let nothing = resolution(&[]);
        assert_eq!(Answer::of(&nothing.to_string(), ""), Answer::Absent);
        assert_eq!(Answer::Absent.with(json!({ "email": "a" })), json!({ "email": "a" }));
    }

    #[test]
    fn no_cookie_without_an_agreement() {
        let answer = Answer::of(&resolution(&[]).to_string(), "");
        assert!(answer.given().is_none());
    }

    #[test]
    fn a_kept_answer_is_only_for_the_way_it_was_given_for() {
        let answer = Answer::of(&resolution(&[TERMS]).to_string(), "on");
        let cookie = keep("google", "state", answer.given().unwrap()).unwrap().header();
        let value = cookie.to_str().unwrap().strip_prefix("chase_sets_registration_consent=").unwrap().split(';').next().unwrap();
        assert_eq!(kept(Some(value), "google"), Some(("state".to_owned(), answer.given().unwrap().clone())));
        assert_eq!(kept(Some(value), "facebook"), None);
        assert_eq!(kept(Some("%7B"), "google"), None);
        assert_eq!(kept(None, "google"), None);
    }
}
