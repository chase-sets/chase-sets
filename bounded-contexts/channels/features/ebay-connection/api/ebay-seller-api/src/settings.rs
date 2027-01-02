//! What this mount reads of the environment. The names and values are the TypeScript API's
//! (`deployables/platform-api/src/config.ts`).

use chase_sets_channels_ebay::{Custody, Ebay, Environment, Keyring};
use chase_sets_projection_runner::js;

/// The deployment's application at eBay, and where eBay sends a seller back to. The second is a secret.
pub const CLIENT_ID: &str = "EBAY_APPLICATION_CLIENT_ID";
pub const CLIENT_SECRET: &str = "EBAY_APPLICATION_CLIENT_SECRET";
pub const RU_NAME: &str = "EBAY_OAUTH_RUNAME";
/// Whether real sellers can sign in at eBay.
pub const PRODUCTION: &str = "EBAY_PRODUCTION_CONNECTION_ENABLED";
pub const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";
/// The keys sellers' credentials are sealed with. A secret.
pub const KEYRING: &str = "CHANNELS_CREDENTIAL_KEYRING_JSON";
/// Stands for eBay in a test. Only this machine can, and only where nothing is deployed.
pub const STAND_IN: &str = "EBAY_STAND_IN_ORIGIN";
pub const LABELS: &str = "EBAY_LISTING_LABELS_ENABLED";
pub const STOCK: &str = "EBAY_LISTING_STOCK_ENABLED";
pub const PHOTOS: &str = "EBAY_LISTING_PHOTOS_ENABLED";

pub struct Settings {
    pub(crate) custody: Custody,
    pub(crate) rest: Rest,
}

/// What is no secret.
pub(crate) struct Rest {
    /// Where eBay sends a seller back to, which each sign-in names.
    pub ru_name: String,
    /// Whether sellers give their listings labels here.
    pub has_labels: bool,
    /// Whether they make stock of the graded cards they have on eBay.
    pub has_stock: bool,
    /// Whether the photos of those come along.
    pub has_photos: bool,
}

impl Settings {
    /// The settings, or the one that cannot be used and why. The reason holds nothing of its value.
    pub fn read<'a>(
        set: impl Fn(&str) -> Option<&'a str>,
    ) -> Result<Self, (&'static str, &'static str)> {
        let is_on = |name| {
            let is = set(name).map_or(Some(false), truth);
            is.ok_or((name, "must be true or false"))
        };
        let named = set(ENVIRONMENT).map(js::trim).unwrap_or_default();
        let environment = match named.eq_ignore_ascii_case("production") {
            true => Environment::Production,
            false => Environment::Sandbox,
        };
        let (id, secret, ru_name) = (set(CLIENT_ID), set(CLIENT_SECRET), set(RU_NAME));
        let ebay = Ebay::read(environment, id, secret, ru_name, is_on(PRODUCTION)?);
        let ebay =
            ebay.map_err(|_| (PRODUCTION, "needs eBay's three other values to be usable"))?;
        let ebay = match set(STAND_IN) {
            None => ebay,
            Some(_)
                if ["production", "staging", "preview"]
                    .iter()
                    .any(|is| named.eq_ignore_ascii_case(is)) =>
            {
                return Err((STAND_IN, "is for tests alone"));
            }
            Some(at) if is_here(at) => ebay.and_then(|ebay| ebay.at(at)),
            Some(_) => return Err((STAND_IN, "must be on this machine")),
        };
        let keyring = Keyring::read(set(KEYRING));
        let keyring = keyring.map_err(|_| (KEYRING, "is no keyring this host can read"))?;
        Ok(Self {
            custody: Custody { ebay, keyring },
            rest: Rest {
                ru_name: ru_name.unwrap_or_default().to_owned(),
                has_labels: is_on(LABELS)?,
                has_stock: is_on(STOCK)?,
                has_photos: is_on(PHOTOS)?,
            },
        })
    }
}

/// An origin on this machine, in plaintext.
fn is_here(origin: &str) -> bool {
    let port = origin.strip_prefix("http://127.0.0.1:");
    port.is_some_and(|port| port.parse::<u16>().is_ok_and(|it| it.to_string() == port))
}

/// `getBooleanEnv`
fn truth(value: &str) -> Option<bool> {
    match js::trim(value).to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "" | "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EBAY: [(&str, &str); 3] = [
        (CLIENT_ID, "client"),
        (CLIENT_SECRET, "secret"),
        (RU_NAME, "ru-name"),
    ];

    /// Which eBay sellers sign in at, or the setting that cannot be used.
    fn told(more: &[(&'static str, &'static str)]) -> Result<Option<&'static str>, &'static str> {
        let all: Vec<_> = EBAY.iter().chain(more).collect();
        let read = Settings::read(|name| {
            let found = all.iter().rev().find(|(given, _)| *given == name);
            found.map(|(_, value)| *value)
        });
        let ebay = read.map_err(|(name, _)| name)?.custody.ebay;
        Ok(ebay.map(|ebay| ebay.environment().as_str()))
    }

    #[test]
    fn real_sellers_sign_in_only_where_that_is_turned_on() {
        let production = (ENVIRONMENT, "production");
        for (more, expected) in [
            (vec![], Ok(Some("sandbox"))),
            (vec![(ENVIRONMENT, "staging")], Ok(Some("sandbox"))),
            (vec![(RU_NAME, " ")], Ok(None)),
            (vec![(CLIENT_SECRET, "PRD-a")], Ok(None)),
            (vec![production], Ok(None)),
            (vec![production, (PRODUCTION, "off")], Ok(None)),
            (
                vec![production, (PRODUCTION, " YES ")],
                Ok(Some("production")),
            ),
            (
                vec![production, (PRODUCTION, "1"), (RU_NAME, "")],
                Err(PRODUCTION),
            ),
            (vec![(PRODUCTION, "maybe")], Err(PRODUCTION)),
            (vec![(LABELS, "maybe")], Err(LABELS)),
            (vec![(STOCK, "maybe")], Err(STOCK)),
            (vec![(PHOTOS, "maybe")], Err(PHOTOS)),
            (vec![(KEYRING, "{}")], Err(KEYRING)),
            (vec![(STAND_IN, "http://127.0.0.1:9")], Ok(Some("sandbox"))),
            (vec![(STAND_IN, "http://ebay.example:9")], Err(STAND_IN)),
            (vec![(STAND_IN, "http://127.0.0.1:9/a")], Err(STAND_IN)),
            (
                vec![(STAND_IN, "http://127.0.0.1:9"), (ENVIRONMENT, " Staging")],
                Err(STAND_IN),
            ),
        ] {
            assert_eq!(told(&more), expected, "{more:?}");
        }
    }
}
