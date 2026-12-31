//! How an agent begins, changes, completes and cancels a checkout: `invokeRestWrite`. Whether its platform
//! signed the request is settled before anything is stored, and a request is carried out once under its key.

use super::{
    AgentCommerce, Operation,
    signed::{self, Sent, Verdict},
};
use crate::{
    agent_tools::{
        GRANTED,
        admission::Asker,
        grants::TOO_OFTEN,
        kept::{self, Found, Key},
    },
    config::IDENTITY,
};
use chase_sets_agent_documents_api::envelope::{Message, error};
use chase_sets_api_mounts::{Acting, Answer, Call, Caller, Failed, Setting, coerce, text_of};
use chase_sets_checkout_api::agents::{self as checkouts, Untold};
use chase_sets_event_store::{Trace, room};
use chase_sets_projection_runner::js;
use corten::http::StatusCode;
use opentelemetry::{KeyValue, global, metrics::Counter};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

pub const CREATE: &str = "create_checkout";
pub const UPDATE: &str = "update_checkout";
pub const COMPLETE: &str = "complete_checkout";
pub const CANCEL: &str = "cancel_checkout";

/// What a grant has to have for an agent that signs nothing.
const MANAGE: &str = "dev.ucp.shopping.checkout:manage";

const NOT_SIGNED: &str = "signed_request_required";
const UNKNOWN: &str = "idempotency_outcome_unknown";
const OTHER_REQUEST: &str = "Idempotency-Key was already used with different request parameters.";
const UNDER_WAY: &str = "A matching request is already in progress. Retry later.";

/// How far the time of a signature may be from now, in milliseconds.
const WINDOW: &str = "UCP_SIGNATURE_CREATED_FRESHNESS_WINDOW_MS";
const USUAL_WINDOW: f64 = 300_000.0;

/// What the host may be told of the changes: how often one grant may make them, and how old a signature
/// may be.
pub const SETTINGS: &[Setting] = &{
    let mut all = [Setting {
        name: WINDOW,
        is_needed: false,
    }; GRANTED.len() + 1];
    let mut at = 0;
    while at < GRANTED.len() {
        all[at].name = GRANTED[at];
        at += 1;
    }
    all
};

/// The window as the host's settings have it, or the name of the setting that is no positive number.
pub fn window<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> Result<f64, &'static str> {
    let window = setting(WINDOW).map_or(USUAL_WINDOW, coerce::number_of);
    let is_one = window.is_finite() && window > 0.0;
    is_one.then_some(window).ok_or(WINDOW)
}

/// What is counted of the changes, under the names the TypeScript API has for them.
pub struct Counters {
    rejected: Counter<u64>,
    unverified: Counter<u64>,
    repeated: Counter<u64>,
}

impl Counters {
    pub fn new() -> Self {
        let meter = global::meter("@chase-sets/observability");
        let counter = |name: &'static str| meter.u64_counter(name).build();
        Self {
            rejected: counter("chase_sets_ucp_signed_write_rejected_total"),
            unverified: counter("chase_sets_ucp_signature_verification_failed_total"),
            repeated: counter("chase_sets_ucp_idempotency_total"),
        }
    }
}

/// `normalizeReason`
fn label(reason: &str) -> String {
    let words = reason.split(|c: char| !c.is_ascii_alphanumeric());
    let words: Vec<_> = words.filter(|word| !word.is_empty()).collect();
    let mut label = words.join("_").to_ascii_lowercase();
    label.truncate(80);
    label
}

fn labels<const N: usize>(labels: [(&'static str, String); N]) -> [KeyValue; N] {
    labels.map(|(name, value)| KeyValue::new(name, value))
}

/// An agent's platform, as the request names it, and what it tells of itself.
pub struct Platform<'a> {
    pub address: &'a str,
    pub profile: &'a Value,
}

fn told(status: StatusCode, code: &'static str, words: impl Into<String>) -> Answer {
    Answer::new(status, error(Message::error(code, words.into())))
}

fn is_success(told: &Value) -> bool {
    told["ucp"]["status"] == "success"
}

/// What an operation is asked with.
struct Asked<'a> {
    operation: &'a Operation,
    id: &'a str,
    /// The body, for those that read it.
    body: Value,
    key: &'a str,
    is_signed: bool,
    caller: Option<&'a Caller>,
    trace: Option<Trace>,
    own: &'a str,
}

impl AgentCommerce {
    pub(super) async fn change(
        &self,
        operation: &Operation,
        call: Call,
        acting: Option<&Acting>,
        platform: Platform<'_>,
        own: &str,
    ) -> Result<Answer, Failed> {
        let Call {
            caller,
            params,
            query,
            headers,
            body,
            trace,
            ..
        } = call;
        let caller = caller.as_ref();
        let header = |name: &str| text_of(&headers, name);
        let sent = Sent {
            method: operation.method.as_str(),
            path: params.path(),
            query: query.raw(),
            header: &header,
        };
        let mut asked = Asked {
            operation,
            id: params.get("id"),
            body: Value::Null,
            key: "",
            is_signed: signed::is_tried(&sent),
            caller,
            trace,
            own,
        };
        let name = operation.name;
        let lacking = signed::lacks(&sent);
        if let Some(words) = lacking {
            if !asked.is_signed && [COMPLETE, CANCEL].contains(&name) {
                let scopes = acting.and_then(|acting| acting.scopes.as_ref());
                if scopes.is_some_and(|scopes| scopes.granted.contains(&MANAGE)) {
                    return self.unsigned(asked).await;
                }
                let (status, code) = match caller {
                    Some(_) => (StatusCode::FORBIDDEN, "authorization_forbidden"),
                    None => (StatusCode::UNAUTHORIZED, "authentication_required"),
                };
                return Ok(told(status, code, code));
            }
            return Ok(self.rejected(name, words, &platform));
        }
        let body = match body.read().await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let hash = signed::hash(&body);
        if let Err(words) = signed::is_of(&sent, &hash) {
            return Ok(self.rejected(name, words.to_owned(), &platform));
        }
        match signed::verify(&sent, platform.profile, now_ms(), self.window) {
            Verdict::Right => {}
            Verdict::Wrong(words) => return Ok(self.unverified(name, words, &platform)),
            Verdict::Elsewhere => return Ok(Answer::relayed()),
        }
        let key = header("idempotency-key").unwrap_or_default();
        asked.key = js::trim(&key);
        if asked.key.is_empty() {
            let words = format!("Idempotency-Key is required for {name}.");
            return Ok(told(
                StatusCode::BAD_REQUEST,
                "idempotency_key_required",
                words,
            ));
        }
        if [CREATE, UPDATE].contains(&name) {
            // What does not read as JSON here may in JavaScript.
            match coerce::parse(&body) {
                Some(read) => asked.body = read,
                None => return Ok(Answer::relayed()),
            }
        }
        drop(body);
        let asker = caller.zip(acting);
        let asker = asker.map(|(caller, acting)| Asker { caller, acting });
        if self.grants.refuse(asker, name) {
            tracing::warn!(
                r#type = "ucp.agent_guardrail.triggered",
                kind = "rate-limit",
                grantId = acting.and_then(|acting| acting.grant_id.as_deref()),
                accountId = caller.map(|caller| caller.account_id.as_str()),
                operation = name,
                reason = TOO_OFTEN,
                "Agent grant guardrail triggered."
            );
            let status = StatusCode::TOO_MANY_REQUESTS;
            return Ok(told(status, "agent_grant_rate_limited", TOO_OFTEN));
        }
        if [UPDATE, COMPLETE].contains(&name) {
            if let Some(over) = self.checkouts.is_over(asked.id, caller).await {
                return Ok(Answer::new(StatusCode::BAD_REQUEST, over));
            }
        }
        self.once(asked, hash, &platform).await
    }

    /// Carries out what is asked, unless its key has been used.
    async fn once(
        &self,
        asked: Asked<'_>,
        hash: String,
        platform: &Platform<'_>,
    ) -> Result<Answer, Failed> {
        let name = asked.operation.name;
        let whose = |id: fn(&Caller) -> &str| asked.caller.map_or("anonymous", id);
        let scope = json!([
            name,
            whose(|caller| &caller.tenant_id),
            whose(|caller| &caller.account_id),
            platform.address,
            asked.key,
        ]);
        let key = Key::as_named(js::stringify(&scope), hash);
        let (code, words) = match self.kept.reserve(&key).await? {
            Found::Free => return self.first(asked, &key, platform).await,
            Found::Answered(answer) => match serde_json::from_str(&answer) {
                Ok(answer) => {
                    self.repeated(name, "replayed", platform);
                    return Ok(Answer::ok(answer));
                }
                Err(_) => (UNKNOWN, kept::UNKNOWN),
            },
            Found::Conflict => {
                self.repeated(name, "conflict", platform);
                ("idempotency_key_conflict", OTHER_REQUEST)
            }
            Found::InProgress => ("idempotency_key_in_progress", UNDER_WAY),
            Found::Unknown => (UNKNOWN, kept::UNKNOWN),
            Found::TooOld => ("idempotency_key_too_old", kept::TOO_OLD),
        };
        Ok(told(StatusCode::CONFLICT, code, words))
    }

    async fn first(
        &self,
        asked: Asked<'_>,
        key: &Key,
        platform: &Platform<'_>,
    ) -> Result<Answer, Failed> {
        let name = asked.operation.name;
        let told = match self.run(asked).await {
            Ok(told) | Err(Untold::Refused(told)) => told,
            // It may have been carried out all the same, so its key stays taken.
            Err(Untold::Failed(why)) => {
                tracing::error!(
                    r#type = "platform-api.native.failed",
                    step = "agent-commerce",
                    operation = name,
                    reason = %why,
                    "Nobody knows what became of an agent's request."
                );
                let status = StatusCode::INTERNAL_SERVER_ERROR;
                return Ok(self::told(status, UNKNOWN, kept::UNKNOWN));
            }
        };
        let status = if is_success(&told) {
            "success"
        } else {
            "error"
        };
        if is_success(&told) {
            self.kept.complete(name, key, &told.to_string()).await;
        } else {
            self.kept.free(key).await.map_err(Failed::from)?;
        }
        self.completed(name, status);
        tracing::info!(
            r#type = "ucp.operation.completed",
            transport = "rest",
            operation = name,
            status,
            agentProfileUrl = platform.address,
            "UCP operation completed."
        );
        Ok(Answer::ok(told))
    }

    /// An agent whose platform signs nothing may still complete and cancel. It is told how the checkout
    /// stands, and nothing changes.
    async fn unsigned(&self, asked: Asked<'_>) -> Result<Answer, Failed> {
        let told = match self.run(asked).await {
            Ok(told) | Err(Untold::Refused(told)) => told,
            Err(Untold::Failed(why)) => return Err(why),
        };
        if room::ran_short() {
            return Err(Failed("a checkout found no connection or no room".into()));
        }
        Ok(Answer::ok(told))
    }

    async fn run(&self, asked: Asked<'_>) -> Result<Value, Untold> {
        let Asked {
            id,
            caller,
            trace,
            own,
            ref body,
            ..
        } = asked;
        let found = match asked.operation.name {
            CREATE => {
                let begin = self.checkouts.wants(body, asked.key, caller)?;
                let caller = caller.ok_or_else(|| Failed("nobody begins a checkout".into()))?;
                match self.checkouts.begun(&begin, caller).await? {
                    Some(found) => found,
                    None => {
                        let listing = self.catalog.listing(begin.listing()).await?;
                        let begun = self.checkouts.begin(begin, listing, caller, trace);
                        let (found, preview) = begun.await?;
                        return self.tell(&found, Some(preview), own).await;
                    }
                }
            }
            UPDATE => self.checkouts.said_again(id, body, caller).await?,
            COMPLETE => self.checkouts.gone_on(id, caller).await?,
            _ => {
                let cancelled = self.checkouts.cancelled(id, asked.is_signed, caller, trace);
                cancelled.await?
            }
        };
        self.tell(&found, None, own).await
    }

    /// A checkout as an agent is told of it, with what Ordering says of it unless that is known.
    pub(super) async fn tell(
        &self,
        found: &checkouts::Found,
        known: Option<Value>,
        own: &str,
    ) -> Result<Value, Untold> {
        let buyer = found.buyer();
        let purchases = self.orders.purchases(&found.orders(), buyer).await?;
        let preview = match (self.checkouts.asks(found)?, known) {
            (None, _) => None,
            (Some(_), Some(known)) => Some(known),
            (Some(body), None) => match self.orders.preview(&body, buyer).await {
                Ok(Some(preview)) => Some(preview),
                Ok(None) => return Err(Untold::Refused(checkouts::refused())),
                Err(why) => return Err(Untold::Refused(checkouts::failed(&why))),
            },
        };
        let told = self
            .checkouts
            .told(found, &purchases, preview.as_ref(), own);
        told.await
    }

    fn rejected(&self, operation: &'static str, reason: String, platform: &Platform<'_>) -> Answer {
        let of = [
            ("transport", "rest".into()),
            ("operation", operation.into()),
            ("reason", label(&reason)),
        ];
        self.changes.rejected.add(1, &labels(of));
        tracing::warn!(
            r#type = "ucp.signed_write.rejected",
            transport = "rest",
            operation,
            reason,
            agentProfileUrl = platform.address,
            "UCP signed write rejected."
        );
        told(StatusCode::BAD_REQUEST, NOT_SIGNED, reason)
    }

    fn unverified(
        &self,
        operation: &'static str,
        reason: String,
        platform: &Platform<'_>,
    ) -> Answer {
        let of = [
            ("transport", "rest".into()),
            ("operation", operation.into()),
            ("reason", label(&reason)),
        ];
        self.changes.unverified.add(1, &labels(of));
        tracing::warn!(
            r#type = "ucp.signature_verification.failed",
            transport = "rest",
            operation,
            reason,
            agentProfileUrl = platform.address,
            "UCP signature verification failed."
        );
        told(StatusCode::BAD_REQUEST, NOT_SIGNED, reason)
    }

    fn repeated(&self, operation: &'static str, result: &'static str, platform: &Platform<'_>) {
        let of = [
            ("transport", "rest".into()),
            ("operation", operation.into()),
            ("result", result.into()),
        ];
        self.changes.repeated.add(1, &labels(of));
        if result == "conflict" {
            tracing::warn!(
                r#type = "ucp.idempotency.conflict",
                transport = "rest",
                operation,
                agentProfileUrl = platform.address,
                "UCP idempotency conflict."
            );
        } else {
            tracing::info!(
                r#type = "ucp.idempotency.replayed",
                transport = "rest",
                operation,
                agentProfileUrl = platform.address,
                "UCP idempotent response replayed."
            );
        }
    }
}

fn now_ms() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| since.as_millis() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reason_is_counted_under_a_short_name() {
        for (reason, expected) in [
            (
                "Content-Digest did not match the request body.",
                "content_digest_did_not_match_the_request_body",
            ),
            (" --A  b", "a_b"),
            (&"ab ".repeat(40), &"ab_".repeat(27)[..80]),
        ] {
            assert_eq!(label(reason), expected);
        }
    }

    #[test]
    fn a_signature_may_be_as_old_as_the_settings_say() {
        assert_eq!(window(|_| None), Ok(USUAL_WINDOW));
        assert_eq!(
            window(|name| (name == WINDOW).then_some("1e3")),
            Ok(1_000.0)
        );
        for wrong in ["0", "-1", "soon", "Infinity"] {
            assert_eq!(window(|_| Some(wrong)), Err(WINDOW), "{wrong}");
        }
    }
}
