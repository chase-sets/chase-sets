//! What the webhooks read of the environment. The names and values are the TypeScript API's.

use super::{sns, topic, twilio::Twilio};
use reqwest::Url;

/// `noop` or `twilio`: who sends our messages. `noop` when it is not set.
pub const PROVIDER: &str = "MOBILE_MESSAGING_PROVIDER";
/// What Twilio signs with. A secret.
pub const TOKEN: &str = "TWILIO_AUTH_TOKEN";
/// Only `true`: a message without a signature is never taken.
pub const IS_SIGNED: &str = "TWILIO_WEBHOOK_SIGNATURE_REQUIRED";
/// The one Amazon SNS topic our email events come from.
pub const TOPIC: &str = "SES_EVENT_TOPIC_ARN";
/// Stands for every address of Amazon SNS in a test. Only this machine can, and only where nothing is deployed.
pub const STAND_IN: &str = "SNS_STAND_IN_ORIGIN";
pub const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";

pub struct Settings {
    pub(super) twilio: Option<Twilio>,
    pub(super) stand_in: Option<Url>,
    pub(super) topic: Option<String>,
}

impl Settings {
    /// The settings, or the one that cannot be used and why. The reason holds nothing of its value.
    pub fn read<'a>(
        set: impl Fn(&str) -> Option<&'a str>,
    ) -> Result<Self, (&'static str, &'static str)> {
        let provider = set(PROVIDER).map(str::to_ascii_lowercase);
        let token = set(TOKEN);
        let twilio = match provider.as_deref() {
            None | Some("noop") => None,
            Some("twilio") => Some(token.ok_or((TOKEN, "is needed where Twilio sends"))?),
            Some(_) => return Err((PROVIDER, "must be noop or twilio")),
        };
        match set(IS_SIGNED).map(str::to_ascii_lowercase).as_deref() {
            None | Some("1" | "true" | "yes" | "on") => {}
            Some(_) => return Err((IS_SIGNED, "can only be true here")),
        }
        let topic = set(TOPIC).map(str::trim).filter(|topic| !topic.is_empty());
        if topic.is_some_and(|topic| !topic::is_one(topic)) {
            return Err((TOPIC, "must be the full ARN of an Amazon SNS topic"));
        }
        let is_deployed = set(ENVIRONMENT).is_some_and(|name| {
            let deployed = ["production", "staging", "preview"];
            deployed.iter().any(|one| name.eq_ignore_ascii_case(one))
        });
        if is_deployed && set(STAND_IN).is_some() {
            return Err((STAND_IN, "is for tests alone"));
        }
        let stand_in = set(STAND_IN).map(|given| {
            sns::stand_in(given).ok_or((STAND_IN, "must be an http address of this machine"))
        });
        Ok(Self {
            twilio: twilio.map(Twilio::new),
            stand_in: stand_in.transpose()?,
            topic: topic.map(str::to_owned),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refused(set: &[(&str, &'static str)]) -> Option<&'static str> {
        let read = Settings::read(|name| {
            let found = set.iter().find(|(given, _)| *given == name);
            found.map(|(_, value)| *value)
        });
        read.err().map(|(name, _)| name)
    }

    #[test]
    fn what_it_cannot_use_is_named() {
        for (set, name) in [
            (&[][..], None),
            (&[(PROVIDER, "NoOp")], None),
            (&[(PROVIDER, "Twilio"), (TOKEN, "a")], None),
            (&[(PROVIDER, "twilio")], Some(TOKEN)),
            (&[(PROVIDER, "other")], Some(PROVIDER)),
            (&[(IS_SIGNED, "YES")], None),
            (&[(IS_SIGNED, "false")], Some(IS_SIGNED)),
            (&[(IS_SIGNED, "maybe")], Some(IS_SIGNED)),
            (
                &[(TOPIC, " arn:aws:sns:us-east-1:000000000000:mail ")],
                None,
            ),
            (&[(TOPIC, "mail")], Some(TOPIC)),
            (&[(STAND_IN, "http://127.0.0.1:9")], None),
            (&[(STAND_IN, "http://sns.example")], Some(STAND_IN)),
            (
                &[(STAND_IN, "http://127.0.0.1:9"), (ENVIRONMENT, "test")],
                None,
            ),
            (
                &[(STAND_IN, "http://127.0.0.1:9"), (ENVIRONMENT, "Preview")],
                Some(STAND_IN),
            ),
            (&[(ENVIRONMENT, "production")], None),
        ] {
            assert_eq!(refused(set), name, "{set:?}");
        }
    }
}
