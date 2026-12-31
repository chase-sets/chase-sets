//! The other companies' logins that people sign in with here: `GET /social/providers` of
//! `support/api-support/social-login-routes.ts`.

use chase_sets_api_mounts::{Answer, Failed, Hosted, rows};
use serde_json::{Value, json};

/// In the order an answer names them, each with the setting that turns it on: its client id, which
/// anybody who signs in with it is shown. What is secret beside it is never asked for.
pub const KNOWN: [(&str, &str); 2] = [
    ("google", "GOOGLE_SOCIAL_LOGIN_CLIENT_ID"),
    ("facebook", "FACEBOOK_SOCIAL_LOGIN_CLIENT_ID"),
];

/// Those that are on.
pub struct Providers(Vec<&'static str>);

impl Providers {
    pub fn of(hosted: &Hosted) -> Self {
        let on = KNOWN.iter().filter(|(_, id)| hosted.setting(id).is_some());
        Self(on.map(|(name, _)| *name).collect())
    }

    pub fn told(&self) -> Answer {
        let named = self.0.iter().map(|name| json!({ "providerName": name }));
        Answer::ok(json!({ "providers": named.collect::<Vec<_>>() }))
    }

    /// The linked logins that sign a person in, of the providers that are on, in the order of the
    /// links: each with what the provider calls it. What cannot be gone through as a list of logins is a failure, not a person without one.
    /// `proven` is when they first proved an address or a number, if that ended what came before.
    pub fn linked(
        &self,
        links: &Value,
        proven: Option<&str>,
    ) -> Result<Vec<(&'static str, Value)>, Failed> {
        let links = match links {
            // The letters of a text are no logins either.
            Value::Null | Value::String(_) => return Ok(vec![]),
            links => links.as_array().ok_or_else(rows::unread)?,
        };
        if !self.0.is_empty() && links.contains(&Value::Null) {
            return Err(rows::unread());
        }
        let on = |link: &Value| {
            let name = self.0.iter().find(|name| link["providerName"] == **name)?;
            Some((*name, link["providerSubject"].clone()))
        };
        let counts = |link: &&Value| proven.is_none_or(|proven| is_after(links, link, proven));
        Ok(links.iter().filter(counts).filter_map(on).collect())
    }
}

/// `isEndedSocialLogin`, of the logins linked to somebody who has proved an address or a number: whether this one is
/// from before that, and lets them in no more.
pub fn is_ended(links: &Value, provider: &str, subject: &str, proven: &str) -> bool {
    let login = json!({ "providerName": provider, "providerSubject": subject });
    let links = links.as_array().map_or(&[][..], Vec::as_slice);
    !is_after(links, &login, proven)
}

/// Whether a login was linked after a moment, by the first link to it. Both times are written as
/// `toISOString` writes them, whose order is that of their texts. A login without such a time counts
/// as one from before.
fn is_after(links: &[Value], link: &Value, moment: &str) -> bool {
    let login = |of: &Value| ["providerName", "providerSubject"].map(|name| of.get(name).cloned());
    let first = links.iter().find(|each| login(each) == login(link));
    let linked = first.and_then(|first| first["linkedAt"].as_str());
    linked.is_some_and(|at| is_instant(at) && at > moment)
}

/// `2026-12-01T00:00:00.000Z`, of a year with four digits.
fn is_instant(text: &str) -> bool {
    let form = "0000-00-00T00:00:00.000Z";
    text.len() == form.len()
        && text
            .bytes()
            .zip(form.bytes())
            .all(|(is, wanted)| match wanted {
                b'0' => is.is_ascii_digit(),
                wanted => is == wanted,
            })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_login_counts_while_its_provider_is_on() {
        let named = |on: &Providers, links: &Value| {
            let linked = on.linked(links, None).ok()?;
            assert!(linked.iter().all(|(_, subject)| subject == "1"));
            Some(linked.into_iter().map(|(name, _)| name).collect::<Vec<_>>())
        };
        let google = Providers(vec!["google"]);
        let link = |name: &str| json!({ "providerName": name, "providerSubject": "1" });
        for (links, found) in [
            (json!(null), Some(vec![])),
            (json!([]), Some(vec![])),
            (json!([link("google")]), Some(vec!["google"])),
            (
                json!([link("facebook"), link("google")]),
                Some(vec!["google"]),
            ),
            (json!([link("facebook")]), Some(vec![])),
            (json!([link("Google")]), Some(vec![])),
            (json!([{}, "google", 1, ["google"]]), Some(vec![])),
            (json!([link("google"), null]), None),
            (json!({ "providerName": "google" }), None),
            (json!("google"), Some(vec![])),
            (json!(false), None),
        ] {
            assert_eq!(named(&google, &links), found, "{links}");
        }
        let none = Providers(vec![]);
        assert_eq!(named(&none, &json!([null, link("google")])), Some(vec![]));
        let both = Providers(vec!["google", "facebook"]);
        let links = json!([link("facebook"), link("google"), link("facebook")]);
        let found = Some(vec!["facebook", "google", "facebook"]);
        assert_eq!(named(&both, &links), found);
    }

    #[test]
    fn a_login_from_before_a_first_proof_does_not_count() {
        let google = Providers(vec!["google"]);
        let link = |subject: &str, at: Value| json!({ "providerName": "google", "providerSubject": subject, "linkedAt": at });
        let proven = Some("2026-12-02T00:00:00.500Z");
        let [before, after] = ["2026-12-02T00:00:00.500Z", "2026-12-02T00:00:00.501Z"];
        for (links, count) in [
            (json!([link("1", json!(before))]), 0),
            (json!([link("1", json!(after))]), 1),
            // The first link to the same login says when.
            (
                json!([link("1", json!(before)), link("1", json!(after))]),
                0,
            ),
            (
                json!([link("1", json!(after)), link("1", json!(before))]),
                2,
            ),
            (
                json!([link("1", json!(before)), link("2", json!(after))]),
                1,
            ),
            (json!([{ "providerName": "google" }]), 0),
            (json!([link("1", json!(null))]), 0),
            (json!([link("1", json!(""))]), 0),
            (json!([link("1", json!("tomorrow"))]), 0),
        ] {
            let found = google.linked(&links, proven).ok().unwrap();
            assert_eq!(found.len(), count, "{links}");
            assert_eq!(
                google.linked(&links, None).ok().unwrap().len(),
                links.as_array().unwrap().len()
            );
        }
    }

    #[test]
    fn a_login_nobody_linked_since_is_ended() {
        let proven = "2026-12-02T00:00:00.500Z";
        let link = |at: &str| json!([{ "providerName": "google", "providerSubject": "1", "linkedAt": at }]);
        let ended = |links: Value| is_ended(&links, "google", "1", proven);
        assert!(!ended(link("2026-12-02T00:00:00.501Z")));
        for links in [link(proven), json!([]), json!(null), json!({})] {
            assert!(ended(links));
        }
        let later = link("2026-12-03T00:00:00.000Z");
        assert!(
            is_ended(&later, "facebook", "1", proven) && is_ended(&later, "google", "2", proven)
        );
    }

    #[test]
    fn those_that_are_on_are_named_in_order() {
        let told = |on: Vec<&'static str>| Providers(on).told().body.to_string();
        assert_eq!(told(vec![]), r#"{"providers":[]}"#);
        assert_eq!(
            told(vec!["google", "facebook"]),
            r#"{"providers":[{"providerName":"google"},{"providerName":"facebook"}]}"#
        );
    }
}
