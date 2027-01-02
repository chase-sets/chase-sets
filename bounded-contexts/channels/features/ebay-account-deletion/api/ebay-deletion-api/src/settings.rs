//! What this mount reads of the environment. The names and values are the TypeScript API's
//! (`ebay-account-deletion/domain/configuration.ts`).

use crate::{NOTICES, signature::hex};
use chase_sets_channels_ebay::Keyring;
use reqwest::Url;
use ring::digest::{Context, SHA256};
use zeroize::Zeroizing;

/// Where eBay sends its notices, as eBay has it, and what proves to eBay that this address is ours. A secret.
pub const ENDPOINT: &str = "EBAY_ACCOUNT_DELETION_ENDPOINT";
pub const TOKEN: &str = "EBAY_ACCOUNT_DELETION_VERIFICATION_TOKEN";
/// The deployment's application at eBay, which asks for the keys eBay signs with. The second is a secret.
pub const CLIENT_ID: &str = "EBAY_APPLICATION_CLIENT_ID";
pub const CLIENT_SECRET: &str = "EBAY_APPLICATION_CLIENT_SECRET";
/// The keys sellers' credentials and eBay users' ids are sealed with. A secret.
pub const KEYRING: &str = "CHANNELS_CREDENTIAL_KEYRING_JSON";
/// Stands for eBay in a test. Only this machine can, and only where nothing is deployed.
pub const STAND_IN: &str = "EBAY_KEYS_STAND_IN_ORIGIN";
pub const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";

pub struct Settings {
    pub(crate) told: Option<Told>,
    pub(crate) application: Option<Application>,
    pub(crate) keyring: Option<Keyring>,
}

/// Where eBay tells us.
pub(crate) struct Told {
    endpoint: String,
    token: Zeroizing<String>,
}

pub(crate) struct Application {
    pub id: String,
    pub secret: Zeroizing<String>,
    /// Which eBay it is of, in the words of the rows that are kept of it.
    pub environment: &'static str,
    /// That eBay, or what stands for it.
    pub base: String,
}

impl Settings {
    /// The settings, or the one that cannot be used and why. The reason holds nothing of its value.
    pub fn read<'a>(
        set: impl Fn(&str) -> Option<&'a str>,
    ) -> Result<Self, (&'static str, &'static str)> {
        let told = match (set(ENDPOINT), set(TOKEN)) {
            (None, None) => None,
            (Some(_), None) => return Err((TOKEN, "is needed where eBay's notices are taken")),
            (None, Some(_)) => return Err((ENDPOINT, "is needed where eBay's notices are taken")),
            (Some(endpoint), Some(token)) => {
                if !is_ours(endpoint) {
                    return Err((
                        ENDPOINT,
                        "must be the public address eBay's notices come to",
                    ));
                }
                let is_word = |it: u8| it.is_ascii_alphanumeric() || b"_-".contains(&it);
                if !(32..=80).contains(&token.len()) || !token.bytes().all(is_word) {
                    return Err((TOKEN, "must be 32 to 80 letters, digits, _ or -"));
                }
                Some(Told {
                    endpoint: endpoint.to_owned(),
                    token: Zeroizing::new(token.to_owned()),
                })
            }
        };
        let environment = set(ENVIRONMENT);
        let is = |name: &str| environment.is_some_and(|it| it.eq_ignore_ascii_case(name));
        let stand_in = match set(STAND_IN) {
            None => None,
            Some(_) if ["production", "staging", "preview"].into_iter().any(is) => {
                return Err((STAND_IN, "is for tests alone"));
            }
            Some(given) => Some(stand_in(given).ok_or((STAND_IN, "must be on this machine"))?),
        };
        let application = match (set(CLIENT_ID), set(CLIENT_SECRET)) {
            (None, None) => None,
            (Some(_), None) => return Err((CLIENT_SECRET, "is needed beside the application")),
            (None, Some(_)) => return Err((CLIENT_ID, "is needed beside its secret")),
            (Some(id), Some(secret)) => {
                if !is_printed(id) || id.contains(':') {
                    return Err((CLIENT_ID, "is no application of eBay's"));
                }
                if !is_printed(secret) {
                    return Err((CLIENT_SECRET, "is no secret of eBay's"));
                }
                // Another eBay than the one that sends the notices would know none of their keys.
                let (environment, base) = match environment {
                    None => return Err((ENVIRONMENT, "is needed beside the application")),
                    Some(_) if is("production") => ("production", "https://api.ebay.com"),
                    Some(_) => ("sandbox", "https://api.sandbox.ebay.com"),
                };
                Some(Application {
                    id: id.to_owned(),
                    secret: Zeroizing::new(secret.to_owned()),
                    environment,
                    base: stand_in.unwrap_or_else(|| base.to_owned()),
                })
            }
        };
        Ok(Self {
            told,
            application,
            keyring: Keyring::read(set(KEYRING))
                .map_err(|_| (KEYRING, "is no keyring this host can read"))?,
        })
    }
}

impl Told {
    pub fn challenge_response(&self, code: &str) -> String {
        let mut digest = Context::new(&SHA256);
        for part in [code, &self.token, &self.endpoint] {
            digest.update(part.as_bytes());
        }
        hex(digest.finish().as_ref())
    }
}

/// `/^[\x21-\x7e]{1,2048}$/`
fn is_printed(text: &str) -> bool {
    (1..=2048).contains(&text.len()) && text.bytes().all(|it| it.is_ascii_graphic())
}

/// An origin on this machine, in plaintext.
fn stand_in(given: &str) -> Option<String> {
    let port = Url::parse(given).ok()?.port()?;
    let origin = format!("http://127.0.0.1:{port}");
    (origin == given).then_some(origin)
}

/// `parseEbayAccountDeletionConfiguration`: an address of this route on a public host, over HTTPS. eBay's challenge is
/// answered with its text, so it is kept as it is written.
fn is_ours(endpoint: &str) -> bool {
    let is_odd = |it: char| chase_sets_projection_runner::js::is_whitespace(it);
    if endpoint.contains(['\\', '?', '#', '@']) || endpoint.contains(is_odd) {
        return false;
    }
    let Some(before) = endpoint.strip_suffix(NOTICES) else {
        return false;
    };
    let Ok(url) = Url::parse(endpoint) else {
        return false;
    };
    let is_label = |label: &str| {
        let ends = label.starts_with('-') || label.ends_with('-');
        let is_known = |it: u8| it.is_ascii_alphanumeric() || it == b'-';
        (1..=63).contains(&label.len()) && !ends && label.bytes().all(is_known)
    };
    let Some(host) = url.domain() else {
        return false;
    };
    let host = host.strip_suffix('.').unwrap_or(host);
    let has_path = before.chars().skip("https://".len()).any(|it| it == '/');
    url.scheme() == "https"
        && !has_path
        && url.path() == NOTICES
        && host != "localhost"
        && !host.ends_with(".localhost")
        && host.len() <= 253
        && host.split('.').all(is_label)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const AT: &str = "https://api.example.test/api/channels-webhooks/ebay/account-deletion";
    const WORD: &str = "synthetic_verification_token_0123456789";
    const RING: &str = r#"{"activeKeyId":"a","keys":[{"keyId":"a","keyBase64":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="}]}"#;

    fn read(set: &[(&str, &'static str)]) -> Result<Settings, (&'static str, &'static str)> {
        Settings::read(|name| {
            let found = set.iter().find(|(given, _)| *given == name);
            found.map(|(_, value)| *value)
        })
    }

    #[test]
    fn what_it_cannot_use_is_named() {
        let application = [(CLIENT_ID, "client"), (CLIENT_SECRET, "secret")];
        let [id, secret] = application;
        let here = (STAND_IN, "http://127.0.0.1:9");
        for (set, name) in [
            (vec![], None),
            (vec![(ENDPOINT, AT), (TOKEN, WORD)], None),
            (vec![(ENDPOINT, AT)], Some(TOKEN)),
            (vec![(TOKEN, WORD)], Some(ENDPOINT)),
            (vec![(ENDPOINT, AT), (TOKEN, "short")], Some(TOKEN)),
            (
                vec![(ENDPOINT, "https://a.test"), (TOKEN, WORD)],
                Some(ENDPOINT),
            ),
            (vec![id, secret, (ENVIRONMENT, "staging")], None),
            (vec![id, secret], Some(ENVIRONMENT)),
            (vec![id], Some(CLIENT_SECRET)),
            (vec![secret], Some(CLIENT_ID)),
            (
                vec![(CLIENT_ID, "a:b"), secret, (ENVIRONMENT, "dev")],
                Some(CLIENT_ID),
            ),
            (
                vec![id, (CLIENT_SECRET, "a b"), (ENVIRONMENT, "dev")],
                Some(CLIENT_SECRET),
            ),
            (vec![(KEYRING, RING)], None),
            (vec![(KEYRING, "{}")], Some(KEYRING)),
            (vec![here, (ENVIRONMENT, "test")], None),
            (vec![here, (ENVIRONMENT, "Production")], Some(STAND_IN)),
            (vec![(STAND_IN, "http://ebay.example:9")], Some(STAND_IN)),
            (vec![(STAND_IN, "https://127.0.0.1:9")], Some(STAND_IN)),
        ] {
            assert_eq!(read(&set).err().map(|(name, _)| name), name, "{set:?}");
        }
    }

    #[test]
    fn each_deployment_asks_its_own_ebay() {
        for (environment, base, named) in [
            ("production", "https://api.ebay.com", "production"),
            ("staging", "https://api.sandbox.ebay.com", "sandbox"),
            ("dev", "https://api.sandbox.ebay.com", "sandbox"),
        ] {
            let set = [
                (CLIENT_ID, "a"),
                (CLIENT_SECRET, "b"),
                (ENVIRONMENT, environment),
            ];
            let application = read(&set).ok().unwrap().application.unwrap();
            assert_eq!((&*application.base, application.environment), (base, named));
        }
    }

    #[test]
    fn only_a_public_address_of_this_route_is_ours() {
        for (before, is_taken) in [
            ("https://api.example.test", true),
            ("https://Example.com:443", true),
            ("https://example.com.", true),
            ("http://example.com", false),
            ("https://example.com/a", false),
            ("https://a@example.com", false),
            ("https://127.0.0.1", false),
            ("https://127.1", false),
            ("https://[::1]", false),
            ("https://localhost", false),
            ("https://a.localhost.", false),
            ("https://-a.test", false),
            ("https://a_b.test", false),
            ("https://a..test", false),
            (" https://example.com", false),
            ("https:\\\\example.com", false),
            ("", false),
        ] {
            assert_eq!(is_ours(&format!("{before}{NOTICES}")), is_taken, "{before}");
        }
        for after in ["?", "#", "/", " ", "?a=b"] {
            assert!(!is_ours(&format!("{AT}{after}")), "{after}");
        }
    }

    /// What eBay's own library answers.
    #[test]
    fn a_challenge_is_answered_as_ebay_reckons_it() {
        let oracle = include_str!("../../../tests/sdk-oracle.json");
        let oracle: Value = serde_json::from_str(oracle).unwrap();
        let cases = oracle["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let text = |name: &str| case[name].as_str().unwrap().to_owned();
            let told = Told {
                endpoint: text("endpoint"),
                token: Zeroizing::new(text("verificationToken")),
            };
            let response = told.challenge_response(&text("challengeCode"));
            assert_eq!(response, text("challengeResponse"));
        }
    }
}
