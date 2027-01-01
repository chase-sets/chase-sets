//! What the buyer or the seller of a support request does about it: `executeParticipantCommand` of
//! `support-requests/api/route.ts`, with `participant-runtime.ts` and `domain/participant-attempt.ts`.
//!
//! Every step is an attempt with an id of its own. Its events and the receipt of it are stored together, so
//! the same attempt sent again, to either host, is answered from the receipt.

use crate::{
    NAME,
    decisions::{self, Ask, Reply},
    evidence::{self, Proof, Standing},
    saying::{MOST, Maker, Stop, TRY_AGAIN, UNSETTLED, id_of},
    steps::{
        self, ACCEPTED, By, CANCELLED, CLOSED, DECLINED, DISPUTED, ESCALATED, EVIDENCE, OPENED,
        RESPONSE,
    },
};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{
    Append, Expected, NewEvent, Pool, Recorded, Session, StoreError, Stored, append, read_to_head,
};
use chase_sets_projection_runner::js;
use chase_sets_support_request_page_runner::{
    deadlines::{Basis, Case, cents},
    value::{is, same},
};
use http::StatusCode;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{borrow::Cow, collections::HashSet};

mod found;
pub mod intake;
pub mod opening;
pub use found::find;
pub use opening::{names_photos, open};

const RECEIPT: &str = "support.support-request.participant-attempt-recorded";
const OUTCOME: &str = "platform-operations.csat-outcome-fact.v1";
/// `Number.MAX_SAFE_INTEGER`
const LARGEST: f64 = 9_007_199_254_740_991.0;

/// `participantActions`: what a party can do, the event it leaves and what the answer calls it.
pub const ACTIONS: [[&str; 3]; 9] = [
    ["open-support-request", OPENED, "opened"],
    ["submit-evidence", EVIDENCE, "evidence-submitted"],
    ["record-response", RESPONSE, "response-recorded"],
    ["accept-offer", ACCEPTED, "offer-accepted"],
    ["decline-offer", DECLINED, "offer-declined"],
    ["escalate", ESCALATED, "escalated"],
    ["cancel", CANCELLED, "cancelled"],
    ["close", CLOSED, "closed"],
    [
        "return-condition-dispute",
        DISPUTED,
        "return-condition-disputed",
    ],
];

/// What a party does here.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Act {
    Prove,
    Respond,
    Accept,
    Decline,
    Escalate,
    Cancel,
    Close,
    Dispute,
}

impl Act {
    const fn action(self) -> [&'static str; 3] {
        ACTIONS[match self {
            Self::Prove => 1,
            Self::Respond => 2,
            Self::Accept => 3,
            Self::Decline => 4,
            Self::Escalate => 5,
            Self::Cancel => 6,
            Self::Close => 7,
            Self::Dispute => 8,
        }]
    }

    const fn name(self) -> &'static str {
        self.action()[0]
    }
}

/// `ParticipantAttemptError`: a status and a code, which a 400 tells as its message.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Refusal(StatusCode, &'static str);

const fn bad(code: &'static str) -> Refusal {
    Refusal(StatusCode::BAD_REQUEST, code)
}

const NO_ATTEMPT: Refusal = bad("invalid-participant-attempt");
const NO_BODY: Refusal = bad("invalid-participant-body");
const NO_TARGET: Refusal = bad("invalid-participant-target");
const NO_ORDER: Refusal = bad("invalid-order-id");
const NO_TEXT: Refusal = bad("invalid-participant-text");
const NO_AMOUNT: Refusal = bad("invalid-participant-amount");
const NO_INSTANT: Refusal = bad("invalid-participant-instant");
const NO_CURRENCY: Refusal = bad("invalid-participant-currency");
const NO_LIST: Refusal = bad("invalid-participant-list");
const NO_REFERENCE: Refusal = bad("invalid-participant-reference");
const NO_ROLE: Refusal = bad("invalid-participant-role");
const NO_QUERY: Refusal = bad("invalid-participant-query");
const NO_ACTION: Refusal = bad("invalid-participant-action");
const UNKNOWN_FIELD: Refusal = bad("unknown-participant-field");
const OTHER_HASH: Refusal = bad("participant-hash-mismatch");
const NOT_YOURS: Refusal = Refusal(StatusCode::FORBIDDEN, "support-request-unavailable");
const NOT_OPENER: Refusal = Refusal(StatusCode::FORBIDDEN, "participant-cancel-refused");
const NOT_SELLER: Refusal = Refusal(StatusCode::FORBIDDEN, "participant-dispute-refused");
const OTHER_ROLE: Refusal = Refusal(StatusCode::FORBIDDEN, "participant-role-mismatch");
const REUSED: Refusal = Refusal(StatusCode::CONFLICT, "participant-attempt-conflict");
const NOTHING: Refusal = Refusal(StatusCode::CONFLICT, "participant-command-not-recorded");
const OVERTAKEN: Refusal = Refusal(StatusCode::CONFLICT, "participant-concurrency-unknown");
const UNREAD: Refusal = Refusal(StatusCode::SERVICE_UNAVAILABLE, "authority-unavailable");
const NO_HISTORY: Refusal = Refusal(StatusCode::SERVICE_UNAVAILABLE, "history-invalid");
/// What anything else that goes wrong is called.
const FAILED: Refusal = Refusal(
    StatusCode::SERVICE_UNAVAILABLE,
    "participant-authority-unavailable",
);

#[cfg(test)]
pub const REFUSALS: [Refusal; 25] = [
    NO_ATTEMPT,
    NO_BODY,
    NO_ORDER,
    NO_TARGET,
    NO_TEXT,
    NO_AMOUNT,
    NO_INSTANT,
    NO_CURRENCY,
    NO_LIST,
    NO_REFERENCE,
    NO_ROLE,
    NO_QUERY,
    NO_ACTION,
    UNKNOWN_FIELD,
    OTHER_HASH,
    OTHER_ROLE,
    NOT_YOURS,
    NOT_OPENER,
    NOT_SELLER,
    REUSED,
    NOTHING,
    OVERTAKEN,
    UNREAD,
    NO_HISTORY,
    FAILED,
];

impl Refusal {
    pub fn answer(self) -> Answer {
        let Self(status, code) = self;
        let named = match status {
            StatusCode::BAD_REQUEST => "validation_failed",
            _ => code,
        };
        Answer::error(status, named, code)
    }

    #[cfg(test)]
    pub const fn told(self) -> (StatusCode, &'static str) {
        (self.0, self.1)
    }
}

/// Why a party did nothing.
#[derive(Clone, Debug, PartialEq)]
enum Halt {
    Refused(Refusal),
    /// The case does not allow it, in the words of the domain.
    Domain(Cow<'static, str>),
    /// What was paid for the order is not known yet.
    Unsettled,
}

impl Halt {
    fn answer(self) -> Answer {
        match self {
            Self::Refused(refusal) => refusal.answer(),
            Self::Domain(message) => {
                Answer::error(StatusCode::BAD_REQUEST, "validation_failed", &message)
            }
            Self::Unsettled => Answer::error(StatusCode::SERVICE_UNAVAILABLE, UNSETTLED, TRY_AGAIN),
        }
    }
}

impl From<Refusal> for Halt {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<Failed> for Halt {
    fn from(_: Failed) -> Self {
        Self::Refused(FAILED)
    }
}

impl From<Stop> for Halt {
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Refused(message) => Self::Domain(message.into()),
            Stop::Told(message) => Self::Domain(message.into()),
            Stop::Unsettled => Self::Unsettled,
            _ => Self::Refused(FAILED),
        }
    }
}

/// Whether a text is of letters, digits, `_` and `-`, and as long as it should be.
fn is_word(text: &str, lengths: std::ops::RangeInclusive<usize>) -> bool {
    let is_one = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-');
    lengths.contains(&text.len()) && text.bytes().all(is_one)
}

pub fn is_id(prefix: &str, text: &str) -> bool {
    let rest = text.strip_prefix(prefix);
    let rest = rest.and_then(|rest| rest.strip_prefix('_'));
    rest.is_some_and(|rest| is_word(rest, 1..=80))
}

fn is_hash(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn digest(text: &str) -> String {
    let bytes = Sha256::digest(text);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Which attempt this is, and the hash of what it asks.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Attempt {
    id: String,
    hash: String,
}

impl Attempt {
    /// `parseParticipantAttempt`
    pub fn of(id: Option<String>, hash: Option<String>) -> Result<Self, Refusal> {
        let id = id.filter(|id| is_word(id, 22..=128));
        let hash = hash.filter(|hash| is_hash(hash));
        id.zip(hash)
            .map(|(id, hash)| Self { id, hash })
            .ok_or(NO_ATTEMPT)
    }
}

/// `closedObject`
fn closed<'a>(body: &'a Value, known: &[&str]) -> Result<&'a Map<String, Value>, Refusal> {
    let body = body.as_object().ok_or(NO_ATTEMPT)?;
    match body.keys().all(|key| known.contains(&key.as_str())) {
        true => Ok(body),
        false => Err(UNKNOWN_FIELD),
    }
}

fn text(value: Option<&Value>, most: usize) -> Result<&str, Refusal> {
    let text = value.and_then(Value::as_str).ok_or(NO_TEXT)?;
    let trimmed = js::trim(text);
    match !trimmed.is_empty() && js::length(text) <= most {
        true => Ok(trimmed),
        false => Err(NO_TEXT),
    }
}

/// `optionalText`
fn text_or_none(value: Option<&Value>, most: usize) -> Result<Option<&str>, Refusal> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(said)) if said.is_empty() => Ok(None),
        said => text(said, most).map(Some),
    }
}

/// `ids`
fn ids(value: Option<&Value>) -> Result<Option<Vec<String>>, Refusal> {
    let list = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Array(list)) if list.len() <= 100 => list,
        _ => return Err(NO_LIST),
    };
    let is_twice =
        |(at, one): (usize, &Value)| list[..at].iter().any(|other| same(Some(other), Some(one)));
    if list.iter().enumerate().any(is_twice) {
        return Err(NO_LIST);
    }
    let ids = list.iter().map(|one| {
        let id = text(Some(one), 256)?;
        let is_id = is_word(id, 1..=128);
        is_id.then(|| id.to_owned()).ok_or(NO_REFERENCE)
    });
    ids.collect::<Result<_, _>>().map(Some)
}

/// Who a party says to be.
fn party(role: Option<&str>) -> Result<Option<String>, Refusal> {
    match role {
        None | Some("buyer" | "seller") => Ok(role.map(str::to_owned)),
        Some(_) => Err(NO_ROLE),
    }
}

/// What an answer says, and who says to be answering.
fn reply(body: &Map<String, Value>) -> Result<(Reply, Option<String>), Halt> {
    let amount = text_or_none(body.get("refundAmount"), 20)?;
    let amount = amount.map(|amount| {
        let cents = cents(amount).ok_or(NO_AMOUNT)?;
        Ok::<_, Refusal>(decisions::money(cents))
    });
    let amount = amount.transpose()?;
    let currency = text_or_none(body.get("refundCurrencyCode"), 3)?;
    let is_code = |code: &str| code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase());
    if !currency.is_none_or(is_code) {
        return Err(NO_CURRENCY.into());
    }
    let role = text_or_none(body.get("submittedByRole"), 10)?;
    let kind = decisions::response(text(body.get("responseType"), 80)?)?;
    let summary = text(body.get("summary"), 4000)?.to_owned();
    let offered = text_or_none(body.get("offerResolutionType"), 80)?;
    let resolution = offered.map(decisions::resolution).transpose()?;
    let lines = ids(body.get("affectedLineIds"))?;
    let role = party(role)?;
    let currency = currency.map(str::to_owned);
    let reply = Reply {
        kind,
        summary,
        resolution,
        refund: Ask {
            amount,
            lines,
            currency,
        },
    };
    Ok((reply, role))
}

/// What evidence without files says, and who says to be sending it.
fn proof(body: &Map<String, Value>) -> Result<(Proof, Option<String>), Halt> {
    let occurred_at = text_or_none(body.get("occurredAt"), 30)?;
    if !occurred_at.is_none_or(evidence::is_written) {
        return Err(NO_INSTANT.into());
    }
    let role = text_or_none(body.get("submittedByRole"), 10)?;
    let kind = evidence::kind(text(body.get("evidenceType"), 80)?)?;
    let summary = text(body.get("summary"), 4000)?.to_owned();
    ids(body.get("attachments"))?;
    let role = party(role)?;
    let proof = Proof {
        kind,
        summary,
        occurred_at: occurred_at.map(str::to_owned),
    };
    Ok((proof, role))
}

/// What a party asks for, as the hash of it was made: `canonicalParticipantRequest`.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Wish {
    act: Act,
    /// The offer, where one is accepted or declined.
    offer: String,
    /// The reason, or what is said to an offer.
    words: Option<String>,
    /// The answer of a seller, and what they say they are to the request.
    reply: Option<(Reply, Option<String>)>,
    /// Evidence, and what they say they are to the request.
    proof: Option<(Proof, Option<String>)>,
}

impl Wish {
    fn of(act: Act, offer: &str, body: &Value) -> Result<Self, Halt> {
        let known: &[&str] = match act {
            Act::Respond => &[
                "submittedByRole",
                "responseType",
                "summary",
                "offerResolutionType",
                "refundAmount",
                "affectedLineIds",
                "refundCurrencyCode",
            ],
            Act::Prove => &[
                "submittedByRole",
                "evidenceType",
                "summary",
                "occurredAt",
                "attachments",
                "attachmentOperationId",
            ],
            Act::Decline => &["summary"],
            Act::Accept | Act::Close => &[],
            _ => &["reason"],
        };
        let body = closed(body, known)?;
        let offer = match act {
            Act::Accept | Act::Decline => text(Some(&offer.into()), 128)?.to_owned(),
            _ => String::new(),
        };
        let words = match act {
            Act::Prove | Act::Respond | Act::Accept | Act::Close => None,
            Act::Decline => text_or_none(body.get("summary"), 4000)?,
            _ => Some(text(body.get("reason"), 4000)?),
        };
        let words = words.map(str::to_owned);
        let reply = (act == Act::Respond).then(|| reply(body)).transpose()?;
        let proof = (act == Act::Prove).then(|| proof(body)).transpose()?;
        Ok(Self {
            act,
            offer,
            words,
            reply,
            proof,
        })
    }

    /// What they say they are to the request.
    fn role(&self) -> Option<&str> {
        let answering = self.reply.as_ref().and_then(|(_, role)| role.as_deref());
        answering.or_else(|| self.proof.as_ref()?.1.as_deref())
    }

    fn canonical(&self) -> String {
        if let Some((proof, role)) = &self.proof {
            let payload = json!({
                "submittedByRole": role,
                "evidenceType": proof.kind,
                "summary": proof.summary,
                "occurredAt": proof.occurred_at,
                "attachments": [],
            });
            return self.told(&payload);
        }
        let payload = match (self.act, &self.reply) {
            (_, Some((reply, role))) => json!({
                "submittedByRole": role,
                "responseType": reply.kind,
                "summary": reply.summary,
                "offerResolutionType": reply.resolution,
                "refundAmount": reply.refund.amount,
                "affectedLineIds": reply.refund.lines,
                "refundCurrencyCode": reply.refund.currency,
            }),
            (Act::Accept, _) => json!({ "offerId": self.offer }),
            (Act::Decline, _) => json!({ "offerId": self.offer, "summary": self.words }),
            (Act::Close, _) => json!({}),
            _ => json!({ "reason": self.words }),
        };
        self.told(&payload)
    }

    fn told(&self, payload: &Value) -> String {
        js::stringify(&json!({ "version": 1, "actionKind": self.act.name(), "payload": payload }))
    }

    fn said(&self) -> &str {
        self.words.as_deref().unwrap_or_default()
    }
}

/// An attempt that was made, with the events it left.
#[derive(Debug)]
struct Done<'a> {
    receipt: &'a Value,
    facts: &'a [Recorded],
}

/// Everything that happened to a case, after each attempt was compared with what it left.
#[derive(Debug)]
struct History<'a> {
    case: Case<'a>,
    standing: Standing<'a>,
    done: Vec<Done<'a>>,
}

impl<'a> History<'a> {
    /// `validateParticipantHistory`. None where nobody can have stored it like that.
    fn of(events: &'a [Recorded], id: &str) -> Option<Self> {
        let (mut case, mut done) = (Case::new(), Vec::new());
        let mut standing = Standing::default();
        let mut known = HashSet::new();
        // Where the events begin that wait for their receipt.
        let mut open: Option<usize> = None;
        for (n, recorded) in events.iter().enumerate() {
            let event = &recorded.event;
            if event.kind == RECEIPT {
                let facts = &events[open.take()?..n];
                let receipt = &event.payload;
                if !is_receipt(receipt) || !is_of(receipt, facts, recorded, id, &case) {
                    return None;
                }
                let names = ["tenantId", "accountId", "targetId", "attemptId"];
                if !known.insert(names.map(|name| receipt[name].as_str())) {
                    return None;
                }
                done.push(Done { receipt, facts });
                continue;
            }
            let attempt = steps::attempt(&event.metadata);
            if open.is_some() && attempt.is_none() {
                return None;
            }
            let target = match event.kind.as_str() {
                OUTCOME => event.payload.get("subject")?.get("entityId"),
                _ => event.payload.get("supportRequestId"),
            };
            if !is(target, id) || steps::is_opened(&case) == (event.kind == OPENED) {
                return None;
            }
            if attempt.is_some() && open.is_none() {
                // A return can take longer than the week after which its case closes, and its seller may
                // object then.
                let is_late = event.kind == DISPUTED && case.status == "closed";
                if !is_late && ["closed", "cancelled"].contains(&case.status) {
                    return None;
                }
                open = Some(n);
            }
            steps::follow(&mut case, &event.kind, &event.payload).ok()?;
            standing.follow(&event.kind, &event.payload);
        }
        open.is_none().then_some(Self {
            case,
            standing,
            done,
        })
    }

    /// What this account is to the case.
    fn role(&self, account: &str) -> Result<&'static str, Refusal> {
        if is(self.case.buyer, account) {
            Ok("buyer")
        } else if is(self.case.seller, account) {
            Ok("seller")
        } else {
            Err(NOT_YOURS)
        }
    }

    /// The same attempt, where it was made before. Its id may not name another one.
    fn made(
        &self,
        action: &str,
        attempt: &Attempt,
        id: &str,
        maker: &Maker,
    ) -> Result<Option<&Done<'a>>, Refusal> {
        let context = &maker.context;
        let own = [
            ("tenantId", context.tenant_id.as_str()),
            ("accountId", &context.for_account_id),
            ("targetId", id),
            ("attemptId", &attempt.id),
        ];
        let is_own = |done: &&Done<'_>| own.iter().all(|(k, v)| is(done.receipt.get(*k), v));
        let Some(done) = self.done.iter().find(is_own) else {
            return Ok(None);
        };
        let is_same = is(done.receipt.get("actionKind"), action)
            && is(done.receipt.get("requestHash"), &attempt.hash);
        if is_same { Ok(Some(done)) } else { Err(REUSED) }
    }
}

/// `parseReceipt`
fn is_receipt(receipt: &Value) -> bool {
    let known = [
        "tenantId",
        "accountId",
        "targetId",
        "attemptId",
        "requestHash",
        "actionKind",
        "firstVersion",
        "factsHash",
        "result",
    ];
    let holds = |value: &Value, names: &[&str]| {
        value.as_object().is_some_and(|value| {
            value.len() == names.len() && names.iter().all(|name| value.contains_key(*name))
        })
    };
    let result = &receipt["result"];
    let text = |name: &str| receipt[name].as_str().unwrap_or_default();
    let is_version = |value: &Value| {
        let number = value.as_f64().unwrap_or_default();
        number.fract() == 0.0 && (1.0..=LARGEST).contains(&number)
    };
    let action = ACTIONS
        .iter()
        .find(|[name, ..]| *name == text("actionKind"));
    let names = [
        "id",
        "version",
        "status",
        "evidenceId",
        "responseId",
        "offerId",
    ];
    holds(receipt, &known)
        && is_id("tnt", text("tenantId"))
        && is_id("acc", text("accountId"))
        && is_version(&receipt["firstVersion"])
        && is_hash(text("factsHash"))
        && is_word(text("attemptId"), 22..=128)
        && is_hash(text("requestHash"))
        && holds(result, &names)
        && is_version(&result["version"])
        && action.is_some_and(|[.., status]| result["status"] == *status)
        && is_id("sup", text("targetId"))
        && result["id"] == receipt["targetId"]
        && [
            ("evidenceId", "sev"),
            ("responseId", "srp"),
            ("offerId", "sof"),
        ]
        .iter()
        .all(|(name, prefix)| match &result[*name] {
            Value::Null => true,
            id => id.as_str().is_some_and(|id| is_id(prefix, id)),
        })
}

/// Whether a receipt tells what the events before it are, and of whom.
fn is_of(
    receipt: &Value,
    facts: &[Recorded],
    recorded: &Recorded,
    id: &str,
    case: &Case<'_>,
) -> bool {
    let event = &recorded.event;
    let text = |name: &str| receipt[name].as_str().unwrap_or_default();
    let [action, fact, status] = ACTIONS
        .into_iter()
        .find(|[name, ..]| *name == text("actionKind"))
        .unwrap_or_default();
    let (Some(first), Some(primary)) = (
        facts.first(),
        facts.iter().find(|recorded| recorded.event.kind == fact),
    ) else {
        return false;
    };
    let (tenant, account) = (text("tenantId"), text("accountId"));
    let is_by = |one: &Recorded| one.tenant_id == tenant && one.event.for_account_id == account;
    let attempt = js::identity(&json!({
        "attemptId": text("attemptId"),
        "requestHash": text("requestHash"),
        "actionKind": action,
        "targetId": id,
    }));
    let is_part = |one: &Recorded| {
        let its = steps::attempt(&one.event.metadata);
        is_by(one) && its.is_some_and(|its| js::identity(its) == attempt)
    };
    let facts_told = facts
        .iter()
        .map(|one| (&*one.event.kind, &one.event.payload));
    let result = result(id, event.version, status, facts_told.clone());
    let payload = &primary.event.payload;
    let by = match action {
        "open-support-request" => {
            if id != id_of("sup", &json!([tenant, account, text("attemptId")])) {
                return false;
            }
            payload.get("openedByAccountId")
        }
        "submit-evidence" => payload["evidence"].get("submittedByAccountId"),
        "record-response" => payload["response"].get("submittedByAccountId"),
        "accept-offer" | "decline-offer" => payload["offer"].get("decidedByAccountId"),
        "escalate" => payload.get("escalatedByAccountId"),
        "cancel" => case.opener,
        "return-condition-dispute" => payload.get("disputedByAccountId"),
        // A case that closes does not say who did it.
        _ => receipt.get("accountId"),
    };
    text("targetId") == id
        && is_by(recorded)
        && receipt["firstVersion"].as_f64() == Some(first.event.version as f64)
        && facts.iter().all(is_part)
        && text("factsHash") == facts_hash(facts_told)
        && js::identity(&result) == js::identity(&receipt["result"])
        && is(by, account)
}

/// What the caller is told of these events, and the receipt says.
fn result<'a>(
    id: &str,
    version: i64,
    status: &str,
    facts: impl Iterator<Item = (&'a str, &'a Value)> + Clone,
) -> Value {
    let part = |kind: &str, part: &str, name: &str| {
        let mut facts = facts.clone();
        let its = facts.find(|(its, _)| *its == kind);
        its.map(|(_, payload)| payload[part][name].clone())
    };
    json!({
        "id": id,
        "version": version,
        "status": status,
        "evidenceId": part(EVIDENCE, "evidence", "evidenceId"),
        "responseId": part(RESPONSE, "response", "responseId"),
        "offerId": part(RESPONSE, "offer", "offerId"),
    })
}

/// `factsHash`
fn facts_hash<'a>(facts: impl Iterator<Item = (&'a str, &'a Value)>) -> String {
    let facts = facts.map(|(kind, payload)| json!({ "eventType": kind, "payload": payload }));
    digest(&js::identity(&facts.collect()))
}

fn stream(id: &str) -> String {
    format!("support.support-request-{id}")
}

/// `load`: the events of a case that this account has a part in, or of one that is not there.
async fn load(session: &mut Session, id: &str, account: &str) -> Result<Vec<Recorded>, Refusal> {
    let events = read_to_head(session, &stream(id), MOST).await;
    let events = events.map_err(|_| UNREAD)?;
    let opened = events.first().map(|first| &first.event.payload);
    let is_theirs = |opened: &Value| {
        let names = ["buyerAccountId", "sellerAccountId"];
        names.iter().any(|name| is(opened.get(*name), account))
    };
    if opened.is_none_or(is_theirs) {
        Ok(events)
    } else {
        Err(NOT_YOURS)
    }
}

/// What the caller is told of an attempt that was made, with the writes a later read has to see.
fn told(done: &Done<'_>, maker: &Maker) -> Value {
    let facts: Vec<Stored> = done.facts.iter().map(|one| one.event.clone()).collect();
    maker.commits.record(NAME, &facts);
    done.receipt["result"].clone()
}

/// One step of a party.
pub async fn act(
    db: &Pool,
    act: Act,
    [id, offer]: [&str; 2],
    attempt: &Attempt,
    body: &Value,
    maker: &Maker,
) -> Answer {
    let is_object = body.as_object().is_some_and(|b| !b.contains_key("offerId"));
    if [Act::Accept, Act::Decline].contains(&act) && !is_object {
        return NO_BODY.answer();
    }
    match done(db, act, [id, offer], attempt, body, maker).await {
        Ok(told) => Answer::ok(told),
        Err(halt) => halt.answer(),
    }
}

/// `execute`
async fn done(
    db: &Pool,
    act: Act,
    [id, offer]: [&str; 2],
    attempt: &Attempt,
    body: &Value,
    maker: &Maker,
) -> Result<Value, Halt> {
    if !is_id("sup", id) {
        return Err(NO_TARGET.into());
    }
    let account = maker.context.for_account_id.as_str();
    let mut session = db.session().await.map_err(|_| UNREAD)?;
    let events = load(&mut session, id, account).await?;
    let history = History::of(&events, id).ok_or(NO_HISTORY)?;
    let wish = Wish::of(act, offer, body)?;
    if digest(&wish.canonical()) != attempt.hash {
        return Err(OTHER_HASH.into());
    }
    if let Some(done) = history.made(act.name(), attempt, id, maker)? {
        return Ok(told(done, maker));
    }
    let role = history.role(account)?;
    if wish.role().is_some_and(|own| own != role) {
        return Err(OTHER_ROLE.into());
    }
    let basis = match &wish.reply {
        Some((reply, _)) => {
            let order = history.case.order.and_then(Value::as_str);
            let order = order.ok_or(FAILED)?;
            decisions::basis(&mut session, order, offers(reply)).await?
        }
        None => None,
    };
    let facts = decide(&history, &wish, account, basis.as_ref(), &maker.at)?;
    if facts.is_empty() {
        return Err(NOTHING.into());
    }
    let version = events.len() as i64;
    let (events, result) = recorded(id, version, attempt, facts, act.action(), maker);
    let stream = stream(id);
    let appending = Append {
        stream: &stream,
        expected: Expected::Version(version),
        context: &maker.context,
        events: &events,
    };
    match append(&mut session, appending).await {
        Ok(stored) => {
            maker.commits.record(NAME, &stored[..stored.len() - 1]);
            Ok(result)
        }
        Err(StoreError::Conflict) => {
            let events = load(&mut session, id, account).await?;
            let history = History::of(&events, id).ok_or(NO_HISTORY)?;
            let done = history.made(act.name(), attempt, id, maker)?;
            Ok(told(done.ok_or(OVERTAKEN)?, maker))
        }
        Err(_) => Err(FAILED.into()),
    }
}

/// What an answer offers, which a party may leave to be told by its type.
fn offers(reply: &Reply) -> Option<&'static str> {
    reply.resolution.or_else(|| decisions::offered(reply.kind))
}

/// What the wish makes of the case, if anything. `basis` is there for an answer that refunds something, where the
/// order's own events tell it.
fn decide(
    history: &History<'_>,
    wish: &Wish,
    account: &str,
    basis: Option<&Basis>,
    now: &str,
) -> Result<Vec<NewEvent>, Halt> {
    let case = &history.case;
    let role = history.role(account)?;
    let by = By { account, role };
    if let Some((reply, _)) = &wish.reply {
        let reply = Reply {
            resolution: offers(reply),
            ..reply.clone()
        };
        return Ok(decisions::respond(case, &reply, by, basis, now)?);
    }
    if let Some((proof, _)) = &wish.proof {
        let left = evidence::submit(case, &history.standing, proof, by, now)?;
        return Ok(left.into_iter().collect());
    }
    let decided = match wish.act {
        Act::Accept => return Ok(decisions::accept(case, &wish.offer, by, now)?),
        Act::Decline => steps::decline(case, &wish.offer, wish.words.as_deref(), by, now),
        Act::Escalate => steps::escalate(case, wish.said(), Some(by), now),
        Act::Cancel if !is(case.opener, account) => return Err(NOT_OPENER.into()),
        Act::Cancel => steps::cancel(case, wish.said(), now),
        Act::Close => steps::close(case, now),
        Act::Dispute if role != "seller" => return Err(NOT_SELLER.into()),
        Act::Dispute => steps::dispute(case, wish.said(), by, now),
        Act::Prove | Act::Respond => return Err(FAILED.into()),
    };
    Ok(decided?.into_iter().collect())
}

/// The events of an attempt with its receipt after them, and what its caller is told.
fn recorded(
    id: &str,
    version: i64,
    attempt: &Attempt,
    facts: Vec<NewEvent>,
    [name, _, status]: [&str; 3],
    maker: &Maker,
) -> (Vec<NewEvent>, Value) {
    let told = facts.iter().map(|fact| (fact.kind, &fact.payload));
    let after = version + facts.len() as i64 + 1;
    let result = result(id, after, status, told.clone());
    let receipt = json!({
        "tenantId": maker.context.tenant_id,
        "accountId": maker.context.for_account_id,
        "targetId": id,
        "attemptId": attempt.id,
        "requestHash": attempt.hash,
        "actionKind": name,
        "firstVersion": version + 1,
        "factsHash": facts_hash(told),
        "result": result,
    });
    let own = json!({
        "attemptId": attempt.id,
        "requestHash": attempt.hash,
        "actionKind": name,
        "targetId": id,
    });
    let mut events: Vec<NewEvent> = facts
        .into_iter()
        .map(|fact| NewEvent {
            metadata: json!({ "participantAttempt": own }),
            ..fact
        })
        .collect();
    events.push(crate::saying::event(RECEIPT, receipt));
    (events, result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::Commits;
    use chase_sets_event_store::Context;

    const NOW: &str = "2026-12-30T10:00:00.000Z";
    const KEY: &str = "aaaaaaaaaaaaaaaaaaaaaa";

    fn maker(account: &str) -> Maker {
        let context = Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: "usr_1".into(),
            for_account_id: account.into(),
            trace: None,
        };
        Maker {
            context,
            commits: Commits::default(),
            at: NOW.into(),
        }
    }

    fn stored(kind: &str, payload: Value, metadata: Value, account: &str) -> Recorded {
        let event = Stored {
            id: "evt_1".into(),
            version: 0,
            position: 1,
            kind: kind.into(),
            payload,
            metadata,
            performed_by_user_id: "usr_1".into(),
            for_account_id: account.into(),
        };
        Recorded {
            event,
            tenant_id: "tnt_1".into(),
            occurred_at: NOW.into(),
            recorded_at: NOW.into(),
        }
    }

    fn numbered(mut events: Vec<Recorded>) -> Vec<Recorded> {
        for (event, version) in events.iter_mut().zip(1..) {
            event.event.version = version;
        }
        events
    }

    /// A case that support opened for its buyer, so nothing says it was an attempt.
    fn first() -> Recorded {
        let payload = json!({
            "supportRequestId": "sup_1",
            "orderId": "ord_1",
            "buyerAccountId": "acc_buyer",
            "sellerAccountId": "acc_seller",
            "openedByAccountId": "acc_buyer",
            "flowType": "product-damaged",
            "status": "waiting-on-seller",
            "checklist": [],
        });
        stored(OPENED, payload, json!({}), "acc_support")
    }

    /// What a party does to a history, as the next host reads it.
    fn after(mut events: Vec<Recorded>, act: Act, account: &str, body: Value) -> Vec<Recorded> {
        let maker = maker(account);
        let wish = Wish::of(act, "sof_1", &body).unwrap();
        let attempt = Attempt {
            id: format!("{KEY}{}", events.len()),
            hash: digest(&wish.canonical()),
        };
        let version = events.len() as i64;
        let made = {
            let history = History::of(&events, "sup_1").unwrap();
            let facts = decide(&history, &wish, account, None, NOW).unwrap();
            recorded("sup_1", version, &attempt, facts, act.action(), &maker).0
        };
        let made = made.into_iter();
        events.extend(made.map(|event| stored(event.kind, event.payload, event.metadata, account)));
        numbered(events)
    }

    fn reason() -> Value {
        json!({ "reason": "It is bent." })
    }

    #[test]
    fn an_attempt_names_itself_and_what_it_asks() {
        let hash = || Some("0123456789abcdef".repeat(4));
        assert!(Attempt::of(Some(KEY.into()), hash()).is_ok());
        for (id, hash) in [
            (None, hash()),
            (Some(KEY.into()), None),
            (Some("a".repeat(21)), hash()),
            (Some("a".repeat(129)), hash()),
            (Some(format!("{KEY}.")), hash()),
            (Some(format!("{KEY}, {KEY}")), hash()),
            (Some(KEY.into()), Some("0123456789ABCDEF".repeat(4))),
            (Some(KEY.into()), Some("0".repeat(63))),
        ] {
            assert_eq!(Attempt::of(id, hash), Err(NO_ATTEMPT));
        }
    }

    /// The expected hashes are Node 24's.
    #[test]
    fn what_is_asked_has_the_hash_its_page_gave_it() {
        let said = json!({ "reason": " Carte ab\u{ee}m\u{e9}e \u{1f409} \u{2028} \"x\"\n" });
        for (act, body, hash) in [
            (
                Act::Escalate,
                said,
                "629a3c23aaa5ebe4aad6e805ad0238891b90c2161c555e128e23053decfb78c8",
            ),
            (
                Act::Decline,
                json!({}),
                "14d8f0fdf670236945768f74faecfd43a9ff81b6092b07c9ea47f9f6f714f727",
            ),
            (
                Act::Decline,
                json!({ "summary": "" }),
                "14d8f0fdf670236945768f74faecfd43a9ff81b6092b07c9ea47f9f6f714f727",
            ),
            (
                Act::Close,
                json!({}),
                "8fde87f000fb3654965cdc6c572416cf80e56d37d5fcb105f7f49aec919686b8",
            ),
        ] {
            let wish = Wish::of(act, " sof_1 ", &body).unwrap();
            assert_eq!(digest(&wish.canonical()), hash, "{act:?}");
        }
        let closed = json!({ "supportRequestId": "sup_1", "orderId": "ord_1", "closedAt": NOW });
        assert_eq!(
            facts_hash([(CLOSED, &closed)].into_iter()),
            "44c2d137ac009d1016bbe343a414827aad8c4aae5854f910510886c6f54ec893"
        );
        let opened = id_of("sup", &json!(["tnt_1", "acc_buyer", KEY]));
        assert_eq!(opened, "sup_2H7DAQZJPB3EHGK019CS6AW76T");
    }

    #[test]
    fn what_cannot_be_asked_is_refused() {
        for (act, offer, body, refusal) in [
            (Act::Escalate, "", json!(null), NO_ATTEMPT),
            (Act::Escalate, "", json!([]), NO_ATTEMPT),
            (Act::Cancel, "", json!({}), NO_TEXT),
            (Act::Cancel, "", json!({ "reason": " \u{feff}" }), NO_TEXT),
            (Act::Dispute, "", json!({ "reason": 7 }), NO_TEXT),
            (
                Act::Dispute,
                "",
                json!({ "reason": "a", "more": 1 }),
                UNKNOWN_FIELD,
            ),
            (Act::Close, "", json!({ "reason": "a" }), UNKNOWN_FIELD),
            (Act::Close, "", json!("a"), NO_ATTEMPT),
            (Act::Decline, " ", json!({}), NO_TEXT),
            (Act::Decline, "sof_1", json!({ "summary": " " }), NO_TEXT),
            (Act::Decline, "sof_1", json!({ "summary": false }), NO_TEXT),
            (
                Act::Decline,
                "sof_1",
                json!({ "reason": "a" }),
                UNKNOWN_FIELD,
            ),
        ] {
            assert_eq!(
                Wish::of(act, offer, &body),
                Err(refusal.into()),
                "{act:?} {body}"
            );
        }
        // The space around a text counts, and a dragon is two units.
        let long = |text: String| Wish::of(Act::Cancel, "", &json!({ "reason": text }));
        assert!(long("\u{1f409}".repeat(2000)).is_ok());
        assert_eq!(long(format!("{} ", "a".repeat(4000))), Err(NO_TEXT.into()));
        assert!(Wish::of(Act::Decline, &"a".repeat(128), &json!({})).is_ok());
        assert_eq!(
            Wish::of(Act::Decline, &"a".repeat(129), &json!({})),
            Err(NO_TEXT.into())
        );
    }

    #[test]
    fn an_answer_and_a_yes_have_the_hash_their_page_gave_them() {
        for (act, body, hash) in [
            (
                Act::Respond,
                json!({
                    "responseType": " offer-partial-refund",
                    "summary": " Carte ab\u{ee}m\u{e9}e \u{1f409}\n",
                    "refundAmount": "05.5",
                    "refundCurrencyCode": "USD",
                    "offerResolutionType": "",
                    "affectedLineIds": ["oli_1 ", "oli-2"],
                }),
                "25b799be27cf607fcbb61677e8aafbfadc54a5358702ca62679d7b99f5385373",
            ),
            (
                Act::Respond,
                json!({
                    "submittedByRole": "seller",
                    "responseType": "request-support-review",
                    "summary": "a",
                    "offerResolutionType": "no-action",
                }),
                "2fe9684f59dd30f8d61a8fc40364f28df3e4697b3fdd815680a9b6c031b5c97e",
            ),
            (
                Act::Accept,
                json!({}),
                "41f46ac63d078a3c2322ca008adb7c7fa8ae840b56ddafd5a85be997b219f004",
            ),
        ] {
            let wish = Wish::of(act, "sof_1", &body).unwrap();
            assert_eq!(digest(&wish.canonical()), hash, "{act:?}");
        }
    }

    #[test]
    fn an_answer_that_cannot_be_read_is_refused_with_the_first_reason() {
        let good = json!({ "responseType": "issue-refund", "summary": "a" });
        for (name, value, halt) in [
            ("orderId", json!("ord_1"), UNKNOWN_FIELD.into()),
            ("refundAmount", json!(5), NO_TEXT.into()),
            ("refundAmount", json!("5,00"), NO_AMOUNT.into()),
            ("refundAmount", json!("0".repeat(21)), NO_TEXT.into()),
            ("refundCurrencyCode", json!("usd"), NO_CURRENCY.into()),
            ("refundCurrencyCode", json!("US"), NO_CURRENCY.into()),
            ("refundCurrencyCode", json!("USDT"), NO_TEXT.into()),
            ("responseType", json!(null), NO_TEXT.into()),
            (
                "responseType",
                json!("refund"),
                Halt::Domain(decisions::NO_RESPONSE_TYPE.into()),
            ),
            ("summary", json!(" "), NO_TEXT.into()),
            (
                "offerResolutionType",
                json!("refund"),
                Halt::Domain(decisions::NO_RESOLUTION_TYPE.into()),
            ),
            ("affectedLineIds", json!("oli_1"), NO_LIST.into()),
            ("affectedLineIds", json!(["a", "a"]), NO_LIST.into()),
            ("affectedLineIds", json!([7, 7.0]), NO_LIST.into()),
            ("affectedLineIds", json!([7]), NO_TEXT.into()),
            ("affectedLineIds", json!([[], []]), NO_TEXT.into()),
            ("affectedLineIds", json!(["a.b"]), NO_REFERENCE.into()),
            ("submittedByRole", json!("support"), NO_ROLE.into()),
            ("submittedByRole", json!("the seller of it"), NO_TEXT.into()),
        ] {
            let mut body = good.clone();
            body[name] = value;
            assert_eq!(Wish::of(Act::Respond, "", &body), Err(halt), "{name}");
        }
        let many: Vec<String> = (0..101).map(|n| format!("oli_{n}")).collect();
        for (lines, is_read) in [(&many[..100], true), (&many[..], false)] {
            let mut body = good.clone();
            body["affectedLineIds"] = json!(lines);
            assert_eq!(Wish::of(Act::Respond, "", &body).is_ok(), is_read);
        }
        let more = json!({ "offerId": "sof_1" });
        let tried = Wish::of(Act::Accept, "sof_1", &more);
        assert_eq!(tried, Err(UNKNOWN_FIELD.into()));
    }

    /// An answer names its response and its offer, and the end of a request comes with what ended it.
    #[test]
    fn an_offer_and_its_acceptance_are_told_again_as_they_were() {
        let body = json!({
            "responseType": "offer-partial-refund",
            "summary": "a",
            "refundAmount": "5",
        });
        let mut first = first();
        first.event.payload["orderTotalAmount"] = json!("40.00");
        let offered = after(vec![first], Act::Respond, "acc_seller", body);
        let offer = offered[1].event.payload["offer"]["offerId"].clone();
        let result = &offered[2].event.payload["result"];
        assert_eq!(result["offerId"], offer);
        assert_eq!(result["version"], 3);
        let response = &offered[1].event.payload["response"]["responseId"];
        assert_eq!(&result["responseId"], response);
        let history = History::of(&offered, "sup_1").unwrap();
        let wish = Wish::of(Act::Accept, offer.as_str().unwrap(), &json!({})).unwrap();
        let attempt = Attempt {
            id: KEY.into(),
            hash: digest(&wish.canonical()),
        };
        let facts = decide(&history, &wish, "acc_buyer", None, NOW).unwrap();
        let maker = maker("acc_buyer");
        let (made, told) = recorded("sup_1", 3, &attempt, facts, Act::Accept.action(), &maker);
        assert_eq!((made.len(), &told["version"]), (3, &json!(6)));
        assert_eq!(told["offerId"], Value::Null);
        let made = made.into_iter();
        let made = made.map(|event| stored(event.kind, event.payload, event.metadata, "acc_buyer"));
        let all = numbered(offered.iter().cloned().chain(made).collect());
        let history = History::of(&all, "sup_1").unwrap();
        assert_eq!(history.case.status, "resolved");
        assert_eq!(history.done.len(), 2);
        // One of the two events alone is none of it.
        let mut half = all.clone();
        half.remove(5);
        assert!(History::of(&numbered(half), "sup_1").is_none());
    }

    #[test]
    fn an_attempt_is_found_again_by_whom_it_was_made() {
        let events = after(vec![first()], Act::Escalate, "acc_seller", reason());
        let history = History::of(&events, "sup_1").unwrap();
        let hash = events[2].event.payload["requestHash"].as_str().unwrap();
        let attempt = |id: &str, hash: &str| Attempt {
            id: id.into(),
            hash: hash.into(),
        };
        let its = attempt(&format!("{KEY}1"), hash);
        let made = |act: Act, attempt: &Attempt, account| {
            let found = history.made(act.name(), attempt, "sup_1", &maker(account));
            found.map(|done| done.map(|done| done.receipt["result"]["version"].clone()))
        };
        assert_eq!(made(Act::Escalate, &its, "acc_seller"), Ok(Some(json!(3))));
        assert_eq!(made(Act::Escalate, &its, "acc_buyer"), Ok(None));
        assert_eq!(made(Act::Cancel, &its, "acc_seller"), Err(REUSED));
        let other = attempt(&its.id, &"0".repeat(64));
        assert_eq!(made(Act::Escalate, &other, "acc_seller"), Err(REUSED));
        assert_eq!(
            made(Act::Escalate, &attempt(KEY, hash), "acc_seller"),
            Ok(None)
        );
    }

    #[test]
    fn a_step_is_for_those_it_belongs_to() {
        let events = numbered(vec![first()]);
        let history = History::of(&events, "sup_1").unwrap();
        let tried = |act, account| {
            let wish = Wish::of(act, "sof_1", &json!({ "reason": "a" }));
            let wish = wish.unwrap_or(Wish {
                act,
                offer: "sof_1".into(),
                words: None,
                reply: None,
                proof: None,
            });
            decide(&history, &wish, account, None, NOW)
        };
        for (act, account, halt) in [
            (Act::Cancel, "acc_seller", NOT_OPENER),
            (Act::Dispute, "acc_buyer", NOT_SELLER),
            (Act::Escalate, "acc_other", NOT_YOURS),
            (Act::Close, "acc_other", NOT_YOURS),
        ] {
            assert_eq!(tried(act, account), Err(halt.into()), "{act:?}");
        }
        assert_eq!(
            tried(Act::Close, "acc_buyer"),
            Err(Halt::Domain(steps::NOT_RESOLVED.into()))
        );
        assert_eq!(
            tried(Act::Decline, "acc_buyer"),
            Err(Halt::Domain(steps::NO_OFFER.into()))
        );
        assert!(!tried(Act::Cancel, "acc_buyer").unwrap().is_empty());
        let events = after(events.clone(), Act::Escalate, "acc_buyer", reason());
        let history = History::of(&events, "sup_1").unwrap();
        let again = Wish::of(Act::Escalate, "", &reason()).unwrap();
        assert_eq!(
            decide(&history, &again, "acc_seller", None, NOW),
            Ok(vec![])
        );
    }

    /// Anything that was changed after it was stored, or left out, ends every step of the case.
    #[test]
    fn a_history_that_does_not_hold_together_is_refused() {
        let good = after(vec![first()], Act::Escalate, "acc_buyer", reason());
        let good = after(good, Act::Cancel, "acc_buyer", reason());
        assert!(History::of(&good, "sup_1").is_some());
        assert!(History::of(&good, "sup_2").is_none());
        assert!(History::of(&[], "sup_1").is_some());
        let changed = |change: &dyn Fn(&mut Vec<Recorded>)| {
            let mut events = good.clone();
            change(&mut events);
            History::of(&events, "sup_1").is_none()
        };
        let receipt = |name: &'static str, value: Value| {
            changed(&move |events| events[2].event.payload[name] = value.clone())
        };
        for (name, value) in [
            ("tenantId", json!("tnt_2")),
            ("accountId", json!("acc_seller")),
            ("targetId", json!("sup_2")),
            ("attemptId", json!("b".repeat(22))),
            ("requestHash", json!("0".repeat(64))),
            ("actionKind", json!("cancel")),
            ("actionKind", json!(" escalate")),
            ("firstVersion", json!(1)),
            ("firstVersion", json!("2")),
            ("factsHash", json!("0".repeat(64))),
            ("result", json!(null)),
            ("more", json!(1)),
        ] {
            assert!(receipt(name, value), "{name}");
        }
        for (name, value) in [
            ("version", json!(4)),
            ("status", json!("cancelled")),
            ("offerId", json!("sof_1")),
            ("more", json!(1)),
        ] {
            let is_refused =
                changed(&|events| events[2].event.payload["result"][name] = value.clone());
            assert!(is_refused, "{name}");
        }
        assert!(changed(
            &|events| events[1].event.payload["reason"] = json!("Another.")
        ));
        assert!(changed(&|events| events[1].event.metadata = json!({})));
        assert!(changed(&|events| events[1].tenant_id = "tnt_2".into()));
        assert!(changed(
            &|events| events[2].event.for_account_id = "acc_seller".into()
        ));
        assert!(changed(&|events| events[3].event.kind = OPENED.into()));
        // An attempt without its receipt, a receipt without its attempt, and one attempt twice.
        assert!(changed(&|events| events.truncate(4)));
        assert!(changed(&|events| drop(events.remove(2))));
        assert!(changed(&|events| drop(events.remove(1))));
        assert!(changed(&|events| {
            let id = events[2].event.payload["attemptId"].clone();
            events[4].event.payload["attemptId"] = id.clone();
            events[3].event.metadata["participantAttempt"]["attemptId"] = id;
        }));
        assert!(changed(&|events| drop(events.remove(0))));
    }

    #[test]
    fn nothing_is_tried_after_the_end() {
        let begun = after(vec![first()], Act::Escalate, "acc_buyer", reason());
        let over = after(begun.clone(), Act::Cancel, "acc_buyer", reason());
        for (mut events, is_refused) in [(begun.clone(), false), (over, true)] {
            // The first attempt once more, under a name of its own.
            let version = events.len() as i64;
            let (mut fact, mut receipt) = (begun[1].clone(), begun[2].clone());
            let name = json!("b".repeat(22));
            fact.event.metadata["participantAttempt"]["attemptId"] = name.clone();
            let told = &mut receipt.event.payload;
            told["attemptId"] = name;
            told["firstVersion"] = json!(version + 1);
            told["result"]["version"] = json!(version + 2);
            events.extend([fact, receipt]);
            let events = numbered(events);
            assert_eq!(History::of(&events, "sup_1").is_none(), is_refused);
        }
    }

    #[test]
    fn a_seller_disputes_a_return_after_the_case_closed() {
        let resolution = json!({ "resolutionType": "return-for-refund", "resolvedAt": NOW });
        let own = |mut payload: Value| {
            payload["supportRequestId"] = json!("sup_1");
            payload
        };
        let mut events = vec![first()];
        for (kind, payload) in [
            (
                "support.support-request.resolved",
                json!({ "flowType": "product-damaged", "resolution": resolution }),
            ),
            (CLOSED, json!({ "closedAt": NOW })),
            (
                "support.support-request.return-delivered",
                json!({ "returnRefundReleaseDueAt": NOW }),
            ),
        ] {
            events.push(stored(kind, own(payload), json!({}), "acc_support"));
        }
        let events = after(numbered(events), Act::Dispute, "acc_seller", reason());
        assert!(History::of(&events, "sup_1").is_some());
    }

    #[test]
    fn a_refusal_of_what_was_sent_has_one_code() {
        for (refusal, code) in [
            (OTHER_HASH, "validation_failed"),
            (REUSED, "participant-attempt-conflict"),
            (UNREAD, "authority-unavailable"),
        ] {
            let answer = refusal.answer();
            assert_eq!(answer.status, refusal.0);
            assert_eq!(answer.body["error"]["code"], code);
            assert_eq!(answer.body["error"]["message"], refusal.1);
        }
    }
}
