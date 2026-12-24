//! The worker's `<context>.notification-dispatcher` jobs: each sends what one
//! context's `notification_outbox` holds and records what came of it. See the
//! README for what differs from the incumbent.
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

#[cfg(feature = "native-postgres")]
pub mod postgres;
mod template;
#[cfg(test)]
mod tests;

pub use template::{Rendered, render};

const FOLLOW_UP: &str = "customer-feedback.case.follow-up-requested";

/// A stored notification and the channel this delivery sends it on.
#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    message: Map<String, Value>,
    channel: Map<String, Value>,
}

/// What an email says and to whom, before its template is rendered.
#[derive(Debug, Clone, PartialEq)]
pub struct Mail {
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: String,
    pub template_id: String,
    pub template_version: String,
    pub data: Map<String, Value>,
}

/// One row of the notifications a signed-in person sees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Web<'a> {
    pub user: Option<&'a str>,
    pub account: Option<&'a str>,
    pub title: &'a str,
    pub body: &'a str,
    pub action: Option<&'a str>,
}

/// A feedback follow-up, which its case may have stopped since it was written.
#[derive(Debug, Clone, Copy)]
pub struct FollowUp<'a> {
    pub case: &'a str,
    pub consent_version: &'a str,
    pub recipient: Option<&'a Value>,
    pub channel: Option<&'a Value>,
    pub template: Option<&'a Value>,
}

/// Whether a message needs its feedback case's leave.
#[derive(Debug, Clone, Copy)]
pub enum Leave<'a> {
    NotNeeded,
    /// A follow-up that does not name its case and consent is not sent.
    Refused,
    Asked(FollowUp<'a>),
}

/// `NotificationDeliveryOutcome`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Sent,
    Suppressed,
    Failed,
    Exhausted,
}

impl Outcome {
    pub fn name(self) -> &'static str {
        match self {
            Self::Sent => "sent",
            Self::Suppressed => "suppressed",
            Self::Failed => "failed",
            Self::Exhausted => "retry-exhausted",
        }
    }
}

/// What Customer Feedback is told of a delivery of its own.
#[derive(Debug, Clone, PartialEq)]
pub struct Report {
    pub stream: String,
    pub tenant: String,
    pub account: String,
    pub trace: String,
    pub payload: Value,
}

impl Message {
    /// None for a message no dispatcher can read, which no later attempt can
    /// either.
    pub fn read(message: &str, channel: &str) -> Option<Self> {
        let object = |text: &str| match serde_json::from_str(text) {
            Ok(Value::Object(members)) => Some(members),
            _ => None,
        };
        let (message, channel) = (object(message)?, object(channel)?);
        let texts = [
            "messageType",
            "criticality",
            "title",
            "body",
            "templateId",
            "idempotencyKey",
            "correlationId",
        ];
        (texts
            .iter()
            .all(|name| message.get(*name).is_some_and(Value::is_string))
            && message.get("templateVersion").is_some_and(Value::is_number)
            && message.get("templateData").is_some_and(Value::is_object)
            && channel.get("channel").is_some_and(Value::is_string))
        .then_some(Self { message, channel })
    }

    /// One of the texts `read` found.
    fn text(&self, name: &str) -> &str {
        self.message
            .get(name)
            .and_then(Value::as_str)
            .unwrap_or_default()
    }

    pub fn kind(&self) -> &str {
        self.text("messageType")
    }

    pub fn criticality(&self) -> &str {
        self.text("criticality")
    }

    pub fn idempotency_key(&self) -> &str {
        self.text("idempotencyKey")
    }

    pub fn correlation(&self) -> &str {
        self.text("correlationId")
    }

    pub fn channel(&self) -> &str {
        self.channel
            .get("channel")
            .and_then(Value::as_str)
            .unwrap_or_default()
    }

    /// The channel's own text, or none when it has only blanks.
    fn own(&self, name: &str) -> Option<&str> {
        filled(self.channel.get(name))
    }

    /// `notificationCategory`.
    fn category(&self) -> &str {
        if self.criticality() == "security" {
            return "security";
        }
        match self.message.get("category").and_then(Value::as_str) {
            Some(category) if !category.is_empty() => category,
            _ if self.criticality() == "commerce" => "order-critical",
            _ => "operational",
        }
    }

    /// `isNotificationPreferenceMandatory`: no preference can stop it.
    pub fn mandatory(&self) -> bool {
        matches!(self.category(), "security" | "order-critical" | "legal")
    }

    /// `notificationRecipientAccountId`: whose preferences apply, if anyone's.
    pub fn account(&self) -> Option<&str> {
        if let Some(named) = self.message.get("recipientAccountId") {
            return present(Some(named));
        }
        let actor = self
            .message
            .get("actor")
            .and_then(|actor| actor.get("accountId"));
        present(actor).or_else(|| {
            let channels = self.message.get("channels")?.as_array()?;
            let web = channels
                .iter()
                .find(|channel| channel.get("channel").and_then(Value::as_str) == Some("web"))?;
            present(web.get("recipient")?.get("accountId"))
        })
    }

    /// `applyNotificationChannelPreferences` for this one channel over
    /// `deliveryChannelPreferences`. `saved` is what the account chose, or None
    /// when no account's preferences apply.
    pub fn wanted(&self, saved: Option<&[(String, bool)]>) -> bool {
        let Some(saved) = saved.filter(|_| !self.mandatory()) else {
            return true;
        };
        let on = |key: &str| {
            let chosen = saved.iter().find(|(name, _)| name == key);
            chosen.is_none_or(|(_, enabled)| *enabled)
        };
        if self.category() == "product-alerts" && !on("product-alerts") {
            return false;
        }
        match self.channel() {
            "sms" | "rcs" => false,
            channel @ ("web" | "email") => on(channel),
            _ => true,
        }
    }

    /// `createFeedbackNotificationDeliveryGuard`, up to the case itself.
    pub fn leave(&self) -> Leave<'_> {
        if self.kind() != FOLLOW_UP {
            return Leave::NotNeeded;
        }
        match (self.datum("caseId"), self.datum("consentVersion")) {
            (Some(case), Some(consent_version)) => Leave::Asked(FollowUp {
                case,
                consent_version,
                recipient: self.message.get("recipientAccountId"),
                channel: self.channel.get("channel"),
                template: self.message.get("templateVersion"),
            }),
            _ => Leave::Refused,
        }
    }

    /// A text of the template data that is not blank, as it is stored.
    fn datum(&self, name: &str) -> Option<&str> {
        let text = self.message.get("templateData")?.get(name)?.as_str()?;
        (!js::trim(text).is_empty()).then_some(text)
    }

    /// The web feed's row, or None without a user or account to show it to.
    pub fn web(&self) -> Option<Web<'_>> {
        let recipient = self.channel.get("recipient")?;
        let of = |name: &str| recipient.get(name).and_then(Value::as_str);
        let (user, account) = (of("userId"), of("accountId"));
        [user, account]
            .iter()
            .flatten()
            .any(|id| !id.is_empty())
            .then(|| Web {
                user,
                account,
                title: self.own("title").unwrap_or(self.text("title")),
                body: self.own("body").unwrap_or(self.text("body")),
                action: self
                    .own("actionHref")
                    .or_else(|| filled(self.message.get("actionHref"))),
            })
    }

    /// `createSesEmailNotificationAdapter`'s message, or None when an address is
    /// missing.
    pub fn mail(&self) -> Option<Mail> {
        let addresses = |name: &str| match self.channel.get(name) {
            None | Some(Value::Null) => Some(Vec::new()),
            Some(list) => list
                .as_array()?
                .iter()
                .map(|to| to.get("email")?.as_str().map(str::to_owned))
                .collect(),
        };
        let to: Vec<String> = addresses("to")?;
        let mut data = self.message.get("templateData")?.as_object()?.clone();
        if let Some(own) = self.channel.get("templateData").and_then(Value::as_object) {
            data.extend(own.clone());
        }
        let version = self
            .channel
            .get("templateVersion")
            .filter(|version| !version.is_null());
        (!to.is_empty()).then_some(Mail {
            to,
            cc: addresses("cc")?,
            bcc: addresses("bcc")?,
            subject: self.own("subject").unwrap_or(self.text("title")).to_owned(),
            template_id: self
                .own("templateId")
                .unwrap_or(self.text("templateId"))
                .to_owned(),
            template_version: js::stringify(version.or(self.message.get("templateVersion"))?),
            data,
        })
    }

    /// `createCustomerFeedbackNotificationDeliveryOutcomeReporter`'s event, for a
    /// message that is Customer Feedback's.
    pub fn report(
        &self,
        delivery: &str,
        outcome: Outcome,
        attempt: i32,
        attempts: i32,
        at: &str,
    ) -> Option<Report> {
        let tenant = self.datum("sourceTenantId")?.to_owned();
        let (purpose, case, attention, digest) = match self.kind() {
            "customer-feedback.case.attention-requested" => (
                "attention",
                self.datum("caseId"),
                self.datum("attentionId"),
                None,
            ),
            FOLLOW_UP => ("follow-up", self.datum("caseId"), None, None),
            "customer-feedback.case.attention-digest" => {
                ("digest", None, None, self.datum("digestId"))
            }
            _ => return None,
        };
        let outcome = outcome.name();
        let account = self
            .message
            .get("recipientAccountId")
            .and_then(Value::as_str);
        let mut payload = json!({
            "eventSchemaVersion": 1,
            "purpose": purpose,
            "caseId": case,
            "attentionId": attention,
            "digestId": digest,
            "deliveryReference": delivery,
            "outcome": outcome,
            "channel": self.channel(),
            "attemptCount": attempt,
            "maxAttempts": attempts,
            "reportedAt": at,
        });
        // A message without a version reports none, rather than null.
        if let Some(version) = self.message.get("templateVersion") {
            payload["templateVersion"] = version.clone();
        }
        Some(Report {
            stream: format!(
                "notifications.customer-feedback-delivery-{}",
                sha256(&format!("{delivery}\0{attempt}\0{outcome}"))
            ),
            tenant,
            account: account.unwrap_or("acc_platform").to_owned(),
            trace: self.correlation().to_owned(),
            payload,
        })
    }

    /// The message's type where it is safe to log, which every type the platform
    /// writes is.
    pub fn label(&self) -> &str {
        let kind = self.kind();
        let plain = |b: u8| b.is_ascii_alphanumeric() || b".-_".contains(&b);
        if !kind.is_empty() && kind.len() <= 96 && kind.bytes().all(plain) {
            kind
        } else {
            "message"
        }
    }
}

/// How long a delivery waits for its next attempt.
pub fn retry_seconds(attempt: i32) -> i64 {
    (i64::from(attempt) * 30).min(15 * 60)
}

/// A text that is not empty.
fn present(value: Option<&Value>) -> Option<&str> {
    value?.as_str().filter(|text| !text.is_empty())
}

/// A text without the blanks around it, unless it has nothing else.
fn filled(value: Option<&Value>) -> Option<&str> {
    let text = js::trim(value?.as_str()?);
    (!text.is_empty()).then_some(text)
}

fn sha256(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
