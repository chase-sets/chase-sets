//! The leased passes of Customer Feedback's two case reactions, their
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness or serving change. A low CSAT score opens a feedback case and a
//! redacted response closes its follow-up; a reported notification delivery is
//! recorded on its case or as a digest outcome. Each command reads the case's
//! stream, folds it and decides as `decideFeedbackCase` does, and what it
//! decides is appended. See the README for what it does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBMITTED: &str = "customer-feedback.survey.submitted";
pub const RESPONSE_REDACTED: &str = "customer-feedback.response.redacted";
pub const DELIVERY_REPORTED: &str = "notifications.customer-feedback.delivery-reported";
/// Each subscription's types, in the manifest's order.
pub const OPENING_TYPES: [&str; 2] = [SUBMITTED, RESPONSE_REDACTED];
pub const DELIVERY_TYPES: [&str; 1] = [DELIVERY_REPORTED];
/// Neither reaction writes a table. Their events are their whole output.
pub const OWNED_TABLES: &[&str] = &[];

const OPENED: &str = "customer-feedback.case.opened";
const ATTENTION_REQUESTED: &str = "customer-feedback.case.attention-requested";
const CASE_REDACTED: &str = "customer-feedback.case.response-redacted";
const FOLLOW_UP_OUTCOME: &str = "customer-feedback.case.follow-up-delivery-outcome-recorded";
const ATTENTION_OUTCOME: &str = "customer-feedback.case.attention-delivery-outcome-recorded";
const DIGEST_OUTCOME: &str = "customer-feedback.attention.digest-delivery-outcome-recorded";

const OPENING_ACTOR: &str = "customer-feedback.case-opening-policy";
const DELIVERY_ACTOR: &str = "notifications.delivery-reporter";
const CASE_FOLLOW_UP: &str = "case-specific-follow-up";
const THIS_RESPONSE: &str = "this-response-only";

pub const OPENING_REPLAY: Replay = Replay {
    subscription: "customer-feedback.feedback-case-opening",
    projection: "customer-feedback-feedback-case-opening",
    source: "customer-feedback",
    target: "customer-feedback",
    version: 1,
    revision: 1,
    checkpoint: "customer-feedback-feedback-case-opening:customer-feedback:v1",
    lease: "projection-group:customer-feedback.customer-feedback-feedback-case-opening",
    event_types: &OPENING_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "customer feedback case opening rejected",
    interrupted: "customer feedback case opening transaction interrupted",
};
pub const DELIVERY_REPLAY: Replay = Replay {
    subscription: "customer-feedback.notification-delivery-recording",
    projection: "customer-feedback-notification-delivery-recording",
    source: "notifications",
    checkpoint: "customer-feedback-notification-delivery-recording:notifications:v1",
    lease: "projection-group:customer-feedback.customer-feedback-notification-delivery-recording",
    event_types: &DELIVERY_TYPES,
    rejected: "customer feedback delivery recording rejected",
    interrupted: "customer feedback delivery recording transaction interrupted",
    ..OPENING_REPLAY
};

/// The reaction a pass or command is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Opening,
    Delivery,
}

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// A stored value this port does not evaluate: a time outside the ISO forms
    /// or not text, a rating that is no number, a list or object where a
    /// delivery is compared, or a case event in a shape no command writes.
    Shape,
}

/// An event a command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

/// An object of the members that are not undefined, which JSON omits.
fn object<const N: usize>(members: [(&str, Option<Value>); N]) -> Value {
    let given = members.into_iter();
    Value::Object(
        given
            .filter_map(|(name, value)| Some((name.to_owned(), value?)))
            .collect(),
    )
}

/// JavaScript's falsy values among parsed JSON.
fn falsy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => true,
        Some(Value::Number(n)) => n.as_f64() == Some(0.0),
        Some(Value::String(s)) => s.is_empty(),
        Some(_) => false,
    }
}

/// What `??` takes from its left side.
fn given(value: Option<&Value>) -> Option<Value> {
    value.filter(|value| !value.is_null()).cloned()
}

/// `===` of two stored values, either of them undefined. Two lists or objects
/// are equal only when they are one, which is not known here.
fn same(left: Option<&Value>, right: Option<&Value>) -> Result<bool, Stop> {
    let reference = |v: Option<&Value>| matches!(v, Some(Value::Array(_) | Value::Object(_)));
    if reference(left) && reference(right) {
        return Err(Stop::Shape);
    }
    Ok(match (left, right) {
        (Some(Value::Number(left)), Some(Value::Number(right))) => left.as_f64() == right.as_f64(),
        _ => left == right,
    })
}

/// Whether a stored value is this text.
fn is(value: Option<&Value>, text: &str) -> bool {
    value.and_then(Value::as_str) == Some(text)
}

/// `requireText`: a value that is not text has no `trim`.
fn required(value: Option<&Value>) -> Result<String, Stop> {
    match value.and_then(Value::as_str).map(js::trim) {
        None | Some("") => Err(Stop::Poison),
        Some(text) => Ok(text.to_owned()),
    }
}

/// `requireTimestamp`: the time as `toISOString` renders it.
fn timestamp(value: Option<&Value>) -> Result<String, Stop> {
    if falsy(value) {
        return Err(Stop::Poison);
    }
    match time::parse(value.and_then(Value::as_str).ok_or(Stop::Shape)?) {
        Parsed::Ms(ms) => time::iso(ms).ok_or(Stop::Shape),
        Parsed::NaN => Err(Stop::Poison),
        Parsed::Unknown => Err(Stop::Shape),
    }
}

/// `createHash("sha256").update(text).digest("hex")`.
fn sha256(text: &str) -> String {
    Sha256::digest(text)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// `feedbackCaseStreamId`.
pub fn case_stream(invitation: &str) -> String {
    format!("customer-feedback.feedback-case-{}", sha256(invitation))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FollowUp {
    NotRequested,
    Requested,
    Sent,
    Completed,
    Cancelled,
}

impl FollowUp {
    /// A pending follow-up is cancelled; any other keeps its status.
    fn cancelled(self) -> Self {
        match self {
            Self::Requested | Self::Sent => Self::Cancelled,
            other => other,
        }
    }
}

/// What the two reactions and `Delivery` read of `FeedbackCase`. A member that may have been
/// stored undefined is an `Option`.
#[derive(Clone, Debug, PartialEq)]
pub struct Case {
    id: String,
    invitation: Option<Value>,
    subject: Option<Value>,
    consent: Map<String, Value>,
    /// `disposition === "redacted"`
    redacted: bool,
    follow_up: FollowUp,
    delivery_status: Option<Value>,
    delivery_reference: Option<Value>,
    channel: Option<Value>,
    template: Option<Value>,
    attention_status: Option<Value>,
    attention_reference: Option<Value>,
}

/// `repository.load`: `evolveFeedbackCase` over the whole stream, None for a
/// stream with no events.
pub fn fold(history: &[Fact]) -> Result<Option<Case>, Stop> {
    // The stream read throws on a payload that is not an object, whatever its
    // type, before anything is folded.
    if !history.iter().all(|event| event.payload.is_object()) {
        return Err(Stop::Poison);
    }
    let mut case = None;
    for event in history {
        case = Some(evolve(case, event)?);
    }
    Ok(case)
}

fn evolve(case: Option<Case>, event: &Fact) -> Result<Case, Stop> {
    let data = &event.payload;
    if event.kind == OPENED {
        let source = data
            .get("sourceResponse")
            .and_then(Value::as_object)
            .ok_or(Stop::Shape)?;
        return Ok(Case {
            id: data
                .get("caseId")
                .and_then(Value::as_str)
                .ok_or(Stop::Shape)?
                .to_owned(),
            invitation: source.get("invitationId").cloned(),
            subject: source.get("subjectAccountId").cloned(),
            consent: data
                .get("consent")
                .and_then(Value::as_object)
                .ok_or(Stop::Shape)?
                .clone(),
            redacted: false,
            follow_up: FollowUp::NotRequested,
            delivery_status: Some(json!("not-requested")),
            delivery_reference: Some(Value::Null),
            channel: Some(Value::Null),
            template: Some(Value::Null),
            attention_status: Some(json!("not-requested")),
            attention_reference: Some(Value::Null),
        });
    }
    // `requireCase` throws, as `assertNever` does for a type it does not know.
    let mut case = case.ok_or(Stop::Poison)?;
    let withdraw = |case: &mut Case| {
        case.consent.insert("status".to_owned(), json!("withdrawn"));
    };
    let kind = event.kind.strip_prefix("customer-feedback.case.");
    match kind.ok_or(Stop::Poison)? {
        "triaged" | "assigned" | "unassigned" | "priority-set" | "due-date-set" | "closed" => {}
        "work-item-linked" | "work-item-unlinked" => {
            // Unlinking reads the members of every item, so each must be one.
            data.get("workItem")
                .and_then(Value::as_object)
                .ok_or(Stop::Shape)?;
        }
        "disposition-set" => {
            let disposition = data.get("disposition").and_then(Value::as_str);
            case.redacted = disposition == Some("redacted");
            if matches!(disposition, Some("duplicate" | "spam" | "redacted")) {
                case.follow_up = case.follow_up.cancelled();
            }
        }
        "follow-up-requested" => {
            case.follow_up = FollowUp::Requested;
            case.delivery_status = Some(recipient(data.get("recipientAccountId")));
            case.channel = given(data.get("channel")).or(Some(json!("web")));
            case.template = given(data.get("templateVersion")).or(Some(json!(1)));
        }
        "follow-up-sent" => {
            case.follow_up = FollowUp::Sent;
            case.delivery_status = Some(json!("sent"));
            case.delivery_reference = data.get("deliveryReference").cloned();
            case.channel = given(data.get("channel")).or(case.channel);
            case.template = given(data.get("templateVersion")).or(case.template);
        }
        "follow-up-delivery-outcome-recorded" => {
            let outcome = data.get("outcome");
            case.delivery_status = outcome.cloned();
            case.delivery_reference =
                given(data.get("deliveryReference")).or(case.delivery_reference);
            case.channel = given(data.get("channel")).or(case.channel);
            case.template = given(data.get("templateVersion")).or(case.template);
            case.follow_up = match outcome.and_then(Value::as_str) {
                Some("sent") => FollowUp::Sent,
                Some("suppressed" | "retry-exhausted" | "no-recipient") => FollowUp::Cancelled,
                _ => case.follow_up,
            };
        }
        "follow-up-outcome-recorded" => case.follow_up = FollowUp::Completed,
        "attention-delivery-outcome-recorded" => {
            case.attention_status = data.get("outcome").cloned();
            case.attention_reference = data.get("deliveryReference").cloned();
        }
        "follow-up-consent-withdrawn" => {
            withdraw(&mut case);
            case.follow_up = case.follow_up.cancelled();
        }
        "response-redacted" => {
            withdraw(&mut case);
            case.redacted = true;
            case.follow_up = FollowUp::Cancelled;
            if !is(case.delivery_status.as_ref(), "sent") {
                case.delivery_status = Some(json!("suppressed"));
            }
        }
        "reopened" => {
            case.redacted = false;
            if case.follow_up == FollowUp::Cancelled {
                case.follow_up = FollowUp::NotRequested;
            }
        }
        "attention-requested" => {
            case.attention_status = Some(recipient(data.get("ownerId")));
            case.attention_reference = Some(Value::Null);
        }
        _ => return Err(Stop::Poison),
    }
    Ok(case)
}

/// The delivery status a request starts with.
fn recipient(account: Option<&Value>) -> Value {
    json!(if falsy(account) {
        "no-recipient"
    } else {
        "pending"
    })
}

/// A fact about one CSAT response, for the case its invitation names.
#[derive(Clone, Copy, Debug)]
pub struct Response<'a> {
    invitation: &'a str,
    data: &'a Value,
    pub redacted: bool,
}

/// What either opening handler passes on, None for another type or a score
/// that opens no case.
pub fn response(row: &Fact) -> Result<Option<Response<'_>>, Stop> {
    let redacted = match row.kind.as_str() {
        SUBMITTED => false,
        RESPONSE_REDACTED => true,
        _ => return Ok(None),
    };
    let data = &row.payload;
    if !data.is_object() {
        return Err(Stop::Data);
    }
    if !redacted && rating(data)? > 3.0 {
        return Ok(None);
    }
    // The hash that names the case's stream throws on anything but text.
    let invitation = data.get("invitationId").and_then(Value::as_str);
    Ok(Some(Response {
        invitation: invitation.ok_or(Stop::Poison)?,
        data,
        redacted,
    }))
}

fn rating(data: &Value) -> Result<f64, Stop> {
    data.get("rating")
        .and_then(Value::as_f64)
        .ok_or(Stop::Shape)
}

impl Response<'_> {
    pub fn stream(&self) -> String {
        case_stream(self.invitation)
    }

    /// Whether `openFromSubmission` opens a case: not one that is open, and it
    /// throws on a stream that belongs to another response.
    pub fn opens(&self, case: Option<&Case>) -> Result<bool, Stop> {
        match case {
            None => Ok(true),
            Some(case) if is(case.invitation.as_ref(), self.invitation) => Ok(false),
            Some(_) => Err(Stop::Poison),
        }
    }

    /// `OpenFeedbackCase` for a low score, under a new case id and the account
    /// the fact was recorded for.
    pub fn open(&self, id: &str, account: &str) -> Result<Vec<Decision>, Stop> {
        let member = |name: &str| self.data.get(name);
        let at = timestamp(member("submittedAt"))?;
        required(member("submissionIdempotencyKey"))?;
        let consented = !falsy(member("followUpConsent"));
        let consented_at = member("followUpConsentAt");
        if consented && consented_at == Some(&Value::Null) {
            return Err(Stop::Poison);
        }
        let statement = consent_text(member("followUpConsentStatement"))?;
        let consenting = consent_text(member("followUpConsentSubjectAccountId"))?;
        let granted = consented
            && statement.is_some()
            && consenting.is_some()
            && is(member("followUpConsentPurpose"), CASE_FOLLOW_UP)
            && is(member("followUpConsentApplicability"), THIS_RESPONSE);
        let consent = object([
            (
                "status",
                Some(json!(if granted { "granted" } else { "not-granted" })),
            ),
            (
                "version",
                Some(json!(required(member("followUpConsentVersion"))?)),
            ),
            (
                "statement",
                Some(json!(statement.unwrap_or_else(|| {
                    "Consent statement unavailable for legacy response.".to_owned()
                }))),
            ),
            (
                "subjectAccountId",
                Some(json!(
                    consenting.unwrap_or_else(|| "[unavailable]".to_owned())
                )),
            ),
            ("purpose", Some(json!(CASE_FOLLOW_UP))),
            ("applicability", Some(json!(THIS_RESPONSE))),
            (
                "grantedAt",
                if granted {
                    consented_at.cloned()
                } else {
                    Some(Value::Null)
                },
            ),
            ("withdrawnAt", Some(Value::Null)),
        ]);
        let subject = given(member("subjectAccountId")).unwrap_or_else(|| json!(account));
        let score = rating(self.data)?;
        let priority = if score == 1.0 {
            "urgent"
        } else if score == 2.0 {
            "high"
        } else {
            "normal"
        };
        let mut decided = vec![Decision {
            kind: OPENED,
            payload: json!({
                "eventSchemaVersion": 1,
                "caseId": id,
                "sourceResponse": object([
                    ("invitationId", Some(json!(self.invitation))),
                    ("subjectAccountId", Some(json!(required(Some(&subject))?))),
                    ("surveyVersion", member("surveyVersion").cloned()),
                    ("rating", member("rating").cloned()),
                    (
                        "submissionIdempotencyKey",
                        member("submissionIdempotencyKey").cloned(),
                    ),
                    ("submittedAt", member("submittedAt").cloned()),
                ]),
                "openReason": "low-score",
                "priority": priority,
                "consent": consent,
                "actorId": OPENING_ACTOR,
                "actedAt": at,
            }),
        }];
        // `classifyFeedbackAttention` under `feedbackAttentionRule`.
        if score <= 2.0 {
            decided.push(Decision {
                kind: ATTENTION_REQUESTED,
                payload: json!({
                    "eventSchemaVersion": 1,
                    "caseId": id,
                    "attentionId": format!("{id}:opened"),
                    "reason": "low-score",
                    "ruleVersion": "low-score-v1",
                    "rating": member("rating"),
                    "priority": priority,
                    "ownerId": null,
                    "dueAt": null,
                    "adminHref": "/support/customer-feedback/attention",
                    "actorId": OPENING_ACTOR,
                    "actedAt": at,
                }),
            });
        }
        Ok(decided)
    }

    /// `protectFromResponseRedaction`: nothing for a response without a case,
    /// or for a case already protected.
    pub fn redact(&self, case: Option<&Case>) -> Result<Vec<Decision>, Stop> {
        let Some(case) = case else {
            return Ok(vec![]);
        };
        let at = timestamp(self.data.get("redactedAt"))?;
        let actor = required(self.data.get("actorId"))?;
        if case.redacted && is(case.consent.get("status"), "withdrawn") {
            return Ok(vec![]);
        }
        Ok(vec![Decision {
            kind: CASE_REDACTED,
            payload: object([
                ("eventSchemaVersion", Some(json!(1))),
                ("caseId", Some(json!(case.id))),
                ("scope", self.data.get("scope").cloned()),
                ("reason", Some(json!(required(self.data.get("reason"))?))),
                ("actorId", Some(json!(actor))),
                ("actedAt", Some(json!(at))),
            ]),
        }])
    }
}

/// `value?.trim()` where a blank text counts as none.
fn consent_text(value: Option<&Value>) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => {
            let text = js::trim(text);
            Ok((!text.is_empty()).then(|| text.to_owned()))
        }
        Some(_) => Err(Stop::Poison),
    }
}

/// The outcome a report carries for one of a case's two deliveries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Purpose {
    FollowUp,
    Attention,
}

/// What a delivery report asks for.
#[derive(Clone, Debug, PartialEq)]
pub enum Report<'a> {
    /// The case is found by its id on the case page, as the incumbent does.
    Case {
        id: &'a str,
        purpose: Purpose,
        data: &'a Value,
    },
    /// An event of its own, appended once to a stream the report names.
    Digest {
        stream: String,
        /// The reported time, or None for the time it is recorded.
        occurred: Option<&'a str>,
        event: Decision,
    },
}

/// What the delivery handler dispatches, None for a report without the ids its
/// purpose needs.
pub fn report(row: &Fact) -> Result<Option<Report<'_>>, Stop> {
    if row.kind != DELIVERY_REPORTED {
        return Ok(None);
    }
    let data = &row.payload;
    if !data.is_object() {
        return Err(Stop::Data);
    }
    let member = |name: &str| data.get(name);
    let purpose = match member("purpose").and_then(Value::as_str) {
        Some("follow-up") => Purpose::FollowUp,
        Some("attention") if !falsy(member("attentionId")) => Purpose::Attention,
        Some("digest") if !falsy(member("digestId")) => {
            let reported = member("reportedAt");
            let occurred = match reported {
                None | Some(Value::Null) => None,
                Some(at) => {
                    let text = at.as_str().ok_or(Stop::Shape)?;
                    // What neither side stores stalls both.
                    if !matches!(time::parse(text), Parsed::Ms(_)) {
                        return Err(Stop::Shape);
                    }
                    Some(text)
                }
            };
            return Ok(Some(Report::Digest {
                stream: format!(
                    "customer-feedback.attention-digest-outcome-{}",
                    sha256(&row.id)
                ),
                occurred,
                event: Decision {
                    kind: DIGEST_OUTCOME,
                    payload: object([
                        ("eventSchemaVersion", Some(json!(1))),
                        ("digestId", member("digestId").cloned()),
                        ("deliveryReference", member("deliveryReference").cloned()),
                        ("outcome", member("outcome").cloned()),
                        ("reportedAt", reported.cloned()),
                    ]),
                },
            }));
        }
        _ => return Ok(None),
    };
    if falsy(member("caseId")) {
        return Ok(None);
    }
    Ok(Some(Report::Case {
        // No case has an id that is not text.
        id: member("caseId")
            .and_then(Value::as_str)
            .ok_or(Stop::Poison)?,
        purpose,
        data,
    }))
}

/// `RecordFeedbackCaseFollowUpDeliveryOutcome` or
/// `RecordFeedbackCaseAttentionDeliveryOutcome` for a case's own report.
pub fn record(purpose: Purpose, data: &Value, case: Option<&Case>) -> Result<Vec<Decision>, Stop> {
    let at = timestamp(data.get("reportedAt"))?;
    let case = case.ok_or(Stop::Poison)?;
    match purpose {
        Purpose::FollowUp => follow_up(data, case, &at),
        Purpose::Attention => attention(data, case, &at),
    }
}

/// `requireFollowUpConsent` for the case's own consent version.
fn usable(consent: &Map<String, Value>) -> bool {
    is(consent.get("status"), "granted")
        && consent.get("grantedAt") != Some(&Value::Null)
        && !falsy(consent.get("statement"))
        && !falsy(consent.get("subjectAccountId"))
        && is(consent.get("purpose"), CASE_FOLLOW_UP)
        && is(consent.get("applicability"), THIS_RESPONSE)
}

/// A follow-up's notification, about to be sent.
#[derive(Clone, Copy, Debug)]
pub struct Delivery<'a> {
    pub recipient: Option<&'a Value>,
    pub channel: Option<&'a Value>,
    pub template: Option<&'a Value>,
    pub consent_version: &'a str,
}

impl Delivery<'_> {
    /// `createFeedbackNotificationDeliveryGuard` for the case as it is now. It
    /// also asks for a disposition that allows a follow-up, which one that is
    /// still requested has: setting any other cancels it, and none is requested
    /// under one.
    pub fn allowed(&self, case: &Case) -> Result<bool, Stop> {
        Ok(is(case.consent.get("status"), "granted")
            && is(case.consent.get("version"), self.consent_version)
            && case.consent.get("grantedAt") != Some(&Value::Null)
            && case.follow_up == FollowUp::Requested
            && same(self.recipient, case.subject.as_ref())?
            && same(self.channel, case.channel.as_ref())?
            && same(self.template, case.template.as_ref())?)
    }
}

fn follow_up(data: &Value, case: &Case, at: &str) -> Result<Vec<Decision>, Stop> {
    let outcome = data.get("outcome");
    if is(outcome, "sent") && !usable(&case.consent) {
        return Err(Stop::Poison);
    }
    if matches!(case.follow_up, FollowUp::NotRequested | FollowUp::Completed) {
        return Err(Stop::Poison);
    }
    let reported = |name: &str, held: &Option<Value>| given(data.get(name)).or(held.clone());
    let reference = reported("deliveryReference", &case.delivery_reference);
    let channel = reported("channel", &case.channel);
    let template = reported("templateVersion", &case.template);
    if same(case.delivery_status.as_ref(), outcome)?
        && same(case.delivery_reference.as_ref(), reference.as_ref())?
        && same(case.channel.as_ref(), channel.as_ref())?
        && same(case.template.as_ref(), template.as_ref())?
    {
        return Ok(vec![]);
    }
    if is(case.delivery_status.as_ref(), "sent") && !is(outcome, "sent") {
        return Ok(vec![]);
    }
    Ok(vec![Decision {
        kind: FOLLOW_UP_OUTCOME,
        payload: object([
            ("eventSchemaVersion", Some(json!(1))),
            ("caseId", Some(json!(case.id))),
            ("deliveryReference", reference),
            ("outcome", outcome.cloned()),
            ("channel", channel),
            ("templateVersion", template),
            ("actorId", Some(json!(DELIVERY_ACTOR))),
            ("actedAt", Some(json!(at))),
        ]),
    }])
}

fn attention(data: &Value, case: &Case, at: &str) -> Result<Vec<Decision>, Stop> {
    required(data.get("attentionId"))?;
    let reference = if falsy(data.get("deliveryReference")) {
        Value::Null
    } else {
        json!(required(data.get("deliveryReference"))?)
    };
    let outcome = data.get("outcome");
    if same(case.attention_status.as_ref(), outcome)?
        && same(case.attention_reference.as_ref(), Some(&reference))?
    {
        return Ok(vec![]);
    }
    if is(case.attention_status.as_ref(), "sent") && !is(outcome, "sent") {
        return Ok(vec![]);
    }
    Ok(vec![Decision {
        kind: ATTENTION_OUTCOME,
        payload: object([
            ("eventSchemaVersion", Some(json!(1))),
            ("caseId", Some(json!(case.id))),
            ("attentionId", data.get("attentionId").cloned()),
            ("deliveryReference", Some(reference)),
            ("outcome", outcome.cloned()),
            ("actorId", Some(json!(DELIVERY_ACTOR))),
            ("actedAt", Some(json!(at))),
        ]),
    }])
}
