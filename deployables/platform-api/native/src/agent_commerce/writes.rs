//! How what an agent asks for is carried out, whichever way it asks: `invokeRestWrite`, `invokeMcpTool` and
//! `invokeNonIdempotentMcpTool`. Whether its platform signed a change is settled before anything is stored,
//! and a request with a key is carried out once.

use super::{
    AgentCommerce, GET_CHECKOUT, GET_ORDER, GET_PRODUCT, LOOK_UP, Operation, SEARCH_CATALOG,
    signed::{self, Sent, Verdict},
};
use crate::agent_tools::{
    GRANTED,
    admission::Asker,
    grants::TOO_OFTEN,
    kept::{self, Found, Key},
    places::{Kind, Principal, Taken},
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
const SIGNED_OUT: &str = "authentication_required";
const UNKNOWN: &str = "idempotency_outcome_unknown";
const OTHER_REQUEST: &str = "Idempotency-Key was already used with different request parameters.";
pub const TOO_MANY_WRITES: &str = "agent_grant_rate_limited";
const UNDER_WAY: &str = "A matching request is already in progress. Retry later.";
const INVALID: &str = "The UCP request is invalid.";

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

/// The two ways an agent asks.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Via {
    Rest,
    Mcp,
}

impl Via {
    /// As it is counted and logged.
    pub fn name(self) -> &'static str {
        match self {
            Self::Rest => "rest",
            Self::Mcp => "mcp",
        }
    }
}

/// An agent's platform, as the request names it, and what it tells of itself.
pub struct Platform<'a> {
    pub via: Via,
    /// None for a tool of an agent that names none.
    pub address: Option<&'a str>,
    pub profile: &'a Value,
}

fn told(status: StatusCode, code: &'static str, words: impl Into<String>) -> Answer {
    Answer::new(status, error(Message::error(code, words.into())))
}

/// What is said of a request without a key.
pub fn unkeyed(operation: &str) -> String {
    format!("Idempotency-Key is required for {operation}.")
}

fn is_success(told: &Value) -> bool {
    told["ucp"]["status"] == "success"
}

/// What an operation is asked with.
pub struct Asked<'a> {
    pub operation: &'static Operation,
    /// Empty where there is none.
    pub id: &'a str,
    /// What is searched for, or what a checkout is to be of. None for arguments that say something else.
    pub body: Option<Value>,
    pub key: &'a str,
    pub is_signed: bool,
    pub caller: Option<&'a Caller>,
    pub trace: Option<Trace>,
    pub own: &'a str,
    /// For whom it takes one of the places calls have. None for a request that needs none.
    pub place: Option<Principal<'a>>,
}

/// Why a request does not count as signed.
pub enum Unsigned {
    /// And what is said of it.
    For(String),
    /// Only the TypeScript API can say.
    Elsewhere,
}

/// How a request that has a key ends.
pub enum Came {
    Told(Value),
    /// It is not carried out, or nobody knows whether it was: the status of a route, the code and the words.
    Not(StatusCode, &'static str, &'static str),
}

/// Whether it brings a checkout to its end. As a tool only that has to be signed and has a key of its own.
pub fn is_an_end(operation: &str) -> bool {
    [COMPLETE, CANCEL].contains(&operation)
}

/// Whether an agent is let in whose platform signed nothing, or the code of why it is not. None where that is
/// not asked.
pub fn lets_in(
    operation: &str,
    is_signed: bool,
    caller: Option<&Caller>,
    acting: Option<&Acting>,
) -> Option<Result<(), &'static str>> {
    if is_signed || !is_an_end(operation) {
        return None;
    }
    let scopes = acting.and_then(|acting| acting.scopes.as_ref());
    Some(
        if scopes.is_some_and(|scopes| scopes.granted.contains(&MANAGE)) {
            Ok(())
        } else if caller.is_some() {
            Err("authorization_forbidden")
        } else {
            Err(SIGNED_OUT)
        },
    )
}

impl AgentCommerce {
    pub(super) async fn change(
        &self,
        operation: &'static Operation,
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
            body: Some(Value::Null),
            key: "",
            is_signed: signed::is_tried(&sent),
            caller,
            trace,
            own,
            place: None,
        };
        let name = operation.name;
        let unsigned = |words| told(StatusCode::BAD_REQUEST, NOT_SIGNED, words);
        if let Some(words) = signed::lacks(&sent) {
            return match lets_in(name, asked.is_signed, caller, acting) {
                Some(Ok(())) => self.at_once(asked, &platform).await.map(Answer::ok),
                Some(Err(code)) if code == SIGNED_OUT => {
                    Ok(told(StatusCode::UNAUTHORIZED, code, code))
                }
                Some(Err(code)) => Ok(told(StatusCode::FORBIDDEN, code, code)),
                None => Ok(unsigned(self.rejected(name, words, &platform))),
            };
        }
        let body = match body.read().await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let hash = match self.signed(name, &sent, &body, &platform) {
            Ok(hash) => hash,
            Err(Unsigned::For(words)) => return Ok(unsigned(words)),
            Err(Unsigned::Elsewhere) => return Ok(Answer::relayed()),
        };
        let key = header("idempotency-key").unwrap_or_default();
        asked.key = js::trim(&key);
        if asked.key.is_empty() {
            let code = "idempotency_key_required";
            return Ok(told(StatusCode::BAD_REQUEST, code, unkeyed(name)));
        }
        if [CREATE, UPDATE].contains(&name) {
            match coerce::parse(&body) {
                Some(read) => asked.body = Some(read),
                // Then there is no checkout in it either.
                None if coerce::is_no_json(&body) => {}
                // JavaScript reads some that is no JSON here.
                None => return Ok(Answer::relayed()),
            }
        }
        drop(body);
        if self.is_too_often(name, caller, acting) {
            let status = StatusCode::TOO_MANY_REQUESTS;
            return Ok(told(status, TOO_MANY_WRITES, TOO_OFTEN));
        }
        if [UPDATE, COMPLETE].contains(&name)
            && let Some(over) = self.checkouts.is_over(asked.id, caller).await
        {
            return Ok(Answer::new(StatusCode::BAD_REQUEST, over));
        }
        Ok(match self.once(asked, hash, &platform).await? {
            Came::Told(answer) => Answer::ok(answer),
            Came::Not(status, code, words) => told(status, code, words),
        })
    }

    /// `signedWriteFailure` for a request that has the headers, and `verifyHttpMessageSignature`. The hash is
    /// the body's.
    pub fn signed(
        &self,
        operation: &'static str,
        sent: &Sent<'_>,
        body: &[u8],
        platform: &Platform<'_>,
    ) -> Result<String, Unsigned> {
        let hash = signed::hash(body);
        if let Err(words) = signed::is_of(sent, &hash) {
            let words = self.rejected(operation, words.to_owned(), platform);
            return Err(Unsigned::For(words));
        }
        match signed::verify(sent, platform.profile, now_ms(), self.window) {
            Verdict::Right => Ok(hash),
            Verdict::Wrong(words) => {
                Err(Unsigned::For(self.unverified(operation, words, platform)))
            }
            Verdict::Elsewhere => Err(Unsigned::Elsewhere),
        }
    }

    /// `enforceAgentGrantRateLimit`
    pub fn is_too_often(
        &self,
        operation: &'static str,
        caller: Option<&Caller>,
        acting: Option<&Acting>,
    ) -> bool {
        let asker = caller.zip(acting);
        let asker = asker.map(|(caller, acting)| Asker { caller, acting });
        let is_too_often = self.grants.refuse(asker, operation);
        if is_too_often {
            tracing::warn!(
                r#type = "ucp.agent_guardrail.triggered",
                kind = "rate-limit",
                grantId = acting.and_then(|acting| acting.grant_id.as_deref()),
                accountId = caller.map(|caller| caller.account_id.as_str()),
                operation,
                reason = TOO_OFTEN,
                "Agent grant guardrail triggered."
            );
        }
        is_too_often
    }

    /// Carries out what is asked, unless its key has been used.
    pub async fn once(
        &self,
        asked: Asked<'_>,
        hash: String,
        platform: &Platform<'_>,
    ) -> Result<Came, Failed> {
        let name = asked.operation.name;
        let whose = |id: fn(&Caller) -> &str| asked.caller.map_or("anonymous", id);
        let scope = json!([
            name,
            whose(|caller| &caller.tenant_id),
            whose(|caller| &caller.account_id),
            platform.address.unwrap_or("unknown-agent"),
            asked.key,
        ]);
        let key = Key::as_named(js::stringify(&scope), hash);
        let (code, words) = match self.kept.reserve(&key).await? {
            Found::Free => return self.first(asked, &key, platform).await,
            Found::Answered(answer) => match serde_json::from_str(&answer) {
                Ok(answer) => {
                    self.repeated(name, "replayed", platform);
                    return Ok(Came::Told(answer));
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
        Ok(Came::Not(StatusCode::CONFLICT, code, words))
    }

    async fn first(
        &self,
        asked: Asked<'_>,
        key: &Key,
        platform: &Platform<'_>,
    ) -> Result<Came, Failed> {
        let name = asked.operation.name;
        let taken = match self.place(name, Kind::Write, asked.place, platform).await {
            Ok(taken) => taken,
            Err(told) => {
                self.kept.free(key).await.map_err(Failed::from)?;
                return Ok(Came::Told(told));
            }
        };
        let came = self.run(asked).await;
        let came = self.ended(name, came, key, platform).await;
        if let Some(taken) = taken {
            taken.give_back().await;
        }
        came
    }

    async fn ended(
        &self,
        name: &'static str,
        came: Result<Value, Untold>,
        key: &Key,
        platform: &Platform<'_>,
    ) -> Result<Came, Failed> {
        let told = match came {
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
                return Ok(Came::Not(status, UNKNOWN, kept::UNKNOWN));
            }
        };
        let status = if is_success(&told) {
            self.kept.complete(name, key, &told.to_string()).await;
            "success"
        } else {
            self.kept.free(key).await.map_err(Failed::from)?;
            "error"
        };
        self.completed(platform.via, name, status);
        tracing::info!(
            r#type = "ucp.operation.completed",
            transport = platform.via.name(),
            operation = name,
            status,
            agentProfileUrl = platform.address,
            "UCP operation completed."
        );
        Ok(Came::Told(told))
    }

    /// Carries out what is not kept under a key. That is whatever is only read, what else a tool does but bring
    /// a checkout to its end, and what an agent asks whose platform signs nothing: it may still complete and
    /// cancel, but is only told how the checkout stands.
    pub async fn at_once(
        &self,
        asked: Asked<'_>,
        platform: &Platform<'_>,
    ) -> Result<Value, Failed> {
        let name = asked.operation.name;
        let kind = if is_an_end(name) {
            Kind::Write
        } else {
            Kind::Read
        };
        let taken = match self.place(name, kind, asked.place, platform).await {
            Ok(taken) => taken,
            Err(told) => return Ok(told),
        };
        let came = self.run(asked).await;
        if let Some(taken) = taken {
            taken.give_back().await;
        }
        let told = match came {
            Ok(told) => return Ok(told),
            Err(Untold::Refused(told)) => told,
            Err(Untold::Failed(why)) => return Err(why),
        };
        // That it is busy the host tells of itself, so that its caller asks again.
        if room::ran_short() {
            return Err(Failed(
                "an agent's request found no connection or no room".into(),
            ));
        }
        Ok(told)
    }

    /// `acquireUcpMcpToolCallLease`: the place of a call that needs one, or what is said where there is none.
    pub async fn place(
        &self,
        operation: &'static str,
        kind: Kind,
        whose: Option<Principal<'_>>,
        platform: &Platform<'_>,
    ) -> Result<Option<Taken>, Value> {
        let Some((places, whose)) = self.places.as_ref().zip(whose) else {
            return Ok(None);
        };
        places.take(kind, whose).await.map(Some).map_err(|reason| {
            tracing::warn!(
                r#type = "ucp.mcp.tool_call.limited",
                transport = platform.via.name(),
                operation,
                reason,
                limitKind = kind.name(),
                actorId = whose.actor,
                accountId = whose.account,
                agentProfileUrl = whose.platform,
                "UCP MCP tool call limited."
            );
            error(Message::error("tool_call_limited", reason))
        })
    }

    async fn run(&self, asked: Asked<'_>) -> Result<Value, Untold> {
        let Asked {
            id,
            caller,
            trace,
            own,
            body,
            ..
        } = asked;
        let Some(body) = &body else {
            let wrong = error(Message::error("invalid_request", INVALID));
            return Err(Untold::Refused(wrong));
        };
        let found = match asked.operation.name {
            SEARCH_CATALOG => {
                return Ok(self.catalog.search(body, own, trace.as_ref()).await?);
            }
            LOOK_UP => return Ok(self.catalog.look_up(body, own).await?),
            GET_PRODUCT => return Ok(self.catalog.product(body, own).await?),
            GET_ORDER => {
                let id = Some(id).filter(|id| !id.is_empty());
                return Ok(self.orders.order(id, caller, own).await?);
            }
            GET_CHECKOUT => {
                let told = async {
                    let found = self.checkouts.find(id, caller).await?;
                    self.tell(&found, None, own).await
                };
                // Whatever goes wrong, its agent is told so in the form of the protocol.
                return told.await.map_err(|why| Untold::Refused(why.told()));
            }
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

    /// Tells of a request that is not signed, and gives back why.
    pub fn rejected(
        &self,
        operation: &'static str,
        reason: String,
        platform: &Platform<'_>,
    ) -> String {
        let of = [
            ("transport", platform.via.name().into()),
            ("operation", operation.into()),
            ("reason", label(&reason)),
        ];
        self.changes.rejected.add(1, &labels(of));
        tracing::warn!(
            r#type = "ucp.signed_write.rejected",
            transport = platform.via.name(),
            operation,
            reason = &*reason,
            agentProfileUrl = platform.address,
            "UCP signed write rejected."
        );
        reason
    }

    fn unverified(
        &self,
        operation: &'static str,
        reason: String,
        platform: &Platform<'_>,
    ) -> String {
        let of = [
            ("transport", platform.via.name().into()),
            ("operation", operation.into()),
            ("reason", label(&reason)),
        ];
        self.changes.unverified.add(1, &labels(of));
        tracing::warn!(
            r#type = "ucp.signature_verification.failed",
            transport = platform.via.name(),
            operation,
            reason = &*reason,
            agentProfileUrl = platform.address,
            "UCP signature verification failed."
        );
        reason
    }

    fn repeated(&self, operation: &'static str, result: &'static str, platform: &Platform<'_>) {
        let of = [
            ("transport", platform.via.name().into()),
            ("operation", operation.into()),
            ("result", result.into()),
        ];
        self.changes.repeated.add(1, &labels(of));
        if result == "conflict" {
            tracing::warn!(
                r#type = "ucp.idempotency.conflict",
                transport = platform.via.name(),
                operation,
                agentProfileUrl = platform.address,
                "UCP idempotency conflict."
            );
        } else {
            tracing::info!(
                r#type = "ucp.idempotency.replayed",
                transport = platform.via.name(),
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
