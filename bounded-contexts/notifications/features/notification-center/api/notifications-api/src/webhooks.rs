//! The two routes providers tell us through what became of an email or a message:
//! `buildNotificationsProviderWebhookApi`. Nobody signs in to them. What is told counts only with
//! its provider's signature.

mod record;
mod ses;
mod settings;
mod sns;
#[cfg(test)]
mod tests;
mod topic;
mod twilio;

pub use settings::Settings;

use crate::NAME as NOTIFICATIONS;
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Refusals, Rule,
    Setting, Waits, origin,
};
use chase_sets_event_store::{Pool, now};
use http::{Method, StatusCode};
use record::Event;
use serde_json::json;
use sns::Sns;
use std::sync::Arc;
use twilio::Twilio;

/// The mount. Its rows are in the database of Notifications.
pub const NAME: &str = "notification-webhooks";

const EMAIL: &str = "/api/notifications/provider/email/webhooks";
const MESSAGES: &str = "/api/notifications/provider/mobile-messaging/webhooks";
/// What a refused request is told, whatever was wrong with it.
pub(crate) const NOT_AN_EMAIL: &str = "Email webhook failed.";
pub(crate) const NOT_A_MESSAGE: &str = "Mobile message webhook failed.";
/// SNS sends up to 256 KiB, and quoting may double that.
const LARGEST: usize = 512 * 1024;

const fn told_by_a_provider(path: &'static str) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access: Access::Open,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::None,
    }
}

const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[told_by_a_provider(EMAIL), told_by_a_provider(MESSAGES)],
        relayed: &[],
        projections: &[],
    },
    reads: &[NOTIFICATIONS],
    settings: &[
        optional(settings::PROVIDER),
        optional(settings::TOKEN),
        optional(settings::IS_SIGNED),
        optional(settings::TOPIC),
        optional(settings::STAND_IN),
        optional(settings::ENVIRONMENT),
        optional(origin::TRUST_FORWARDED),
    ],
    answers: |hosted| Arc::new(Webhooks::new(hosted)),
};

/// Why nothing was recorded.
#[derive(Debug, Eq, PartialEq)]
enum Stop {
    /// The request says something that is not so or cannot be used, and would be refused again. Only the
    /// log is told what.
    Refused(String),
    /// This host could not do its part. The provider is to send the request again.
    Failed(String),
    /// The host is doing as much of this as it may.
    Busy,
}

impl Stop {
    fn refused(why: &str) -> Self {
        Self::Refused(why.to_owned())
    }

    fn answer(self, rule: &Rule) -> Result<Answer, Failed> {
        match self {
            Self::Refused(why) => {
                tracing::debug!(path = rule.path, %why, "A provider's request was refused.");
                let told = match rule.path {
                    EMAIL => NOT_AN_EMAIL,
                    _ => NOT_A_MESSAGE,
                };
                Ok(Answer::error(
                    StatusCode::BAD_REQUEST,
                    "validation_failed",
                    told,
                ))
            }
            Self::Busy => Ok(Answer::busy()),
            Self::Failed(why) => Err(Failed(why)),
        }
    }
}

struct Webhooks {
    notifications: Pool,
    sns: Sns,
    /// None where no message goes out through Twilio.
    twilio: Option<Twilio>,
    trusts_forwarded: bool,
}

impl Webhooks {
    /// # Panics
    /// On settings the host did not look at before, which it does when it starts.
    fn new(hosted: &Hosted) -> Self {
        let settings = Settings::read(|name| hosted.setting(name));
        let settings = settings.unwrap_or_else(|(name, why)| panic!("{name} {why}"));
        Self {
            notifications: hosted.database(NOTIFICATIONS),
            sns: Sns::new(settings.stand_in, settings.topic),
            twilio: settings.twilio,
            trusts_forwarded: origin::trusts_forwarded(|name| hosted.setting(name)),
        }
    }

    async fn email(&self, sent: &[u8]) -> Result<Option<Event>, Stop> {
        let Some(message) = self.sns.message(sent).await? else {
            return Ok(None);
        };
        ses::event(&message, now())
    }

    fn message(&self, call: &Parts, sent: &[u8]) -> Result<Option<Event>, Stop> {
        let Some(twilio) = &self.twilio else {
            return Ok(None);
        };
        twilio.event(call, sent, now())
    }

    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let parts = Parts {
            origin: origin::of(|name| call.header(name), self.trusts_forwarded),
            path: rule.path,
            query: call.query.raw().to_owned(),
            signature: call.header("x-twilio-signature"),
        };
        let sent = match call.body.read_up_to(LARGEST).await {
            Ok(sent) => sent,
            Err(unread) => return Ok(unread),
        };
        let event = match rule.path {
            EMAIL => self.email(&sent).await,
            _ => self.message(&parts, &sent),
        };
        let event = match event {
            Ok(Some(event)) => event,
            Ok(None) => return Ok(Answer::ok(json!({ "status": "ignored" }))),
            Err(stop) => return stop.answer(rule),
        };
        let mut db = self.notifications.session().await?;
        let is_new = match event.record(&mut db).await {
            Ok(is_new) => is_new,
            Err(stop) => return stop.answer(rule),
        };
        Ok(Answer::ok(json!({
            "status": if is_new { "recorded" } else { "duplicate" },
            "event_kind": event.kind(),
            "provider_message_id": event.message_id(),
        })))
    }
}

/// What a request says beside its body.
struct Parts {
    /// None for a host no address has.
    origin: Option<String>,
    path: &'static str,
    query: String,
    signature: Option<String>,
}

impl Answers for Webhooks {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move { self.handle(rule, call).await })
    }
}
