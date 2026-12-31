//! Auth's `auth.agent-webhook-dispatcher` as a leased job: it sends the order updates that
//! wait in `identity_agent_webhook_deliveries` to the agent platforms that asked for them,
//! each signed with the platform's own secret, and only while a grant it was queued for is
//! active. See the README for what differs from the incumbent.
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

mod destination;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(feature = "native-postgres")]
pub mod send;
#[cfg(test)]
mod tests;

#[cfg(all(feature = "loopback-receiver", not(debug_assertions)))]
compile_error!("loopback-receiver is for tests, and no release build may have it");

/// The headers a webhook carries beside its content type (webhook-signing.ts).
pub const SIGNATURE: &str = "agent-webhook-signature";
pub const ID: &str = "agent-webhook-id";
pub const EVENT_TYPE: &str = "agent-webhook-event-type";

/// `isAcceptedAgentWebhookCallbackUrl`: whether a platform may have its webhooks sent to this address. A
/// sender asks again, and also what its host stands for.
pub fn accepts(address: &str) -> bool {
    let address = url::Url::parse(address);
    address.is_ok_and(|url| destination::Reach::Public.allows(&url))
}

/// `signAgentWebhookPayload`: what a platform checks a webhook of this time against.
pub fn signature(secret: &str, body: &str, seconds: u64) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("a key of any length");
    mac.update(format!("{seconds}.{body}").as_bytes());
    let digest = mac.finalize().into_bytes();
    let digest: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("t={seconds},v1={digest}")
}

/// `defaultAgentWebhookRetryDelayMs`: 30 seconds, twice as long after each attempt, and six
/// hours at the most.
pub fn retry_seconds(attempt: i32) -> i64 {
    (30 << (attempt - 1).clamp(0, 10)).min(6 * 60 * 60)
}

/// Why there is no answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// Nothing was sent: no webhook goes to an address like this.
    Refused,
    /// Nothing was sent: its host has no address, or one that no webhook goes to.
    NoAddress,
    /// Nothing was sent: no header can carry its id or its event type.
    Unsendable,
    /// Nothing was sent: there was no connection, or not one to that host.
    Unreachable,
    /// The receiver may have it.
    NoReply,
}

/// What came of one attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// The receiver answered with this status. A redirect is one, and is not followed.
    Answered(u16),
    /// `permitted` is whether one of its grants was still active after that, as far as
    /// could be told. The next attempt asks again before it sends anything.
    Unanswered { fault: Fault, permitted: bool },
    /// Nothing was sent: none of its grants is active any more.
    Revoked,
    /// Nothing was sent: the platform has no secret to sign with.
    NoSecret,
    /// Nothing was sent: its grants could not be asked about.
    Unchecked,
}

/// What is stored of an attempt (`markDelivered` and `markFailed`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
    /// `sent`, `failed`, or `pending` when there is another attempt.
    pub status: &'static str,
    pub error: Option<String>,
    pub response: Option<u16>,
    pub retry_seconds: Option<i64>,
}

impl Outcome {
    /// Whether the receiver took it.
    pub fn sent(self) -> bool {
        matches!(self, Self::Answered(200..=299))
    }

    /// What is stored of it as the outcome of `attempt`, of `attempts`. The account can read
    /// it, so it does not tell a host that no webhook goes to from one that is not there.
    pub fn record(self, attempt: i32, attempts: i32) -> Record {
        let (error, response, again) = match self {
            Self::Answered(status) if self.sent() => {
                return Record {
                    status: "sent",
                    error: None,
                    response: Some(status),
                    retry_seconds: None,
                };
            }
            Self::Answered(status) => (format!("callback responded {status}"), Some(status), true),
            Self::Unanswered {
                fault: fault @ (Fault::Refused | Fault::NoAddress),
                ..
            } => (REFUSED.into(), None, fault == Fault::NoAddress),
            Self::Unanswered { permitted, .. } if permitted && attempt < attempts => {
                ("delivery_transport_unavailable".into(), None, true)
            }
            Self::Unanswered { .. } => (UNKNOWN.into(), None, false),
            Self::Revoked => ("agent_grant_revoked".into(), None, false),
            Self::NoSecret => ("signing secret unavailable for client".into(), None, false),
            Self::Unchecked => ("delivery_admission_unavailable".into(), None, true),
        };
        let retry_seconds = (again && attempt < attempts).then(|| retry_seconds(attempt));
        Record {
            status: if retry_seconds.is_some() {
                "pending"
            } else {
                "failed"
            },
            error: Some(error),
            response,
            retry_seconds,
        }
    }

    /// Why it was not delivered, in words that are safe to log. None once there is nothing
    /// to look into: it is delivered, or it ended with its grants.
    pub fn code(self) -> Option<String> {
        let code = match self {
            Self::Answered(_) if self.sent() => return None,
            Self::Answered(status) => return Some(format!("callback-responded-{status}")),
            Self::Revoked => return None,
            Self::Unanswered { fault, .. } => match fault {
                Fault::Refused => "destination-refused",
                Fault::NoAddress => "no-usable-address",
                Fault::Unsendable => "not-sendable",
                Fault::Unreachable => "receiver-unreachable",
                Fault::NoReply => "no-reply",
            },
            Self::NoSecret => "no-secret",
            Self::Unchecked => "grants-unchecked",
        };
        Some(code.into())
    }
}

/// What is stored of a delivery that did not go out because of where it was to go.
pub const REFUSED: &str = "callback_destination_refused";
/// What is stored of one that may have been received and is not sent again.
pub const UNKNOWN: &str = "delivery_outcome_unknown";
