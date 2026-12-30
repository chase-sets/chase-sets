//! What people say of the site, and what staff make of it: the `POST` routes of
//! `platform-feedback/api/http.ts`, with `platform-feedback/api/runtime.ts` and the rules of
//! `platform-feedback/domain`.

use crate::{
    NAME,
    feedback::{self, WORKFLOWS},
};
use chase_sets_api_mounts::{Answer, Caller, Commits, Failed, coerce};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, Session, StoreError, Trace, Type, append, column,
    create_id, now, read_stream,
};
use chase_sets_projection_runner::{js, time};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const STATUS: &str = "SELECT status FROM experience_platform_feedback_pages WHERE feedback_id = $1";
/// More events than one stream will ever have.
pub const MOST: usize = 100_000;

const SUBMITTED: &str = "experience.platform-feedback.submitted";
const DISMISSED: &str = "experience.platform-feedback.prompt-dismissed";
const REVIEWED: &str = "experience.platform-feedback.reviewed";
const ARCHIVED: &str = "experience.platform-feedback.archived";
const NOTED: &str = "experience.platform-feedback.operator-note-recorded";

/// `platformFeedbackTopics`
pub const TOPICS: [&str; 7] = [
    "ease-of-use",
    "pricing-fees",
    "product-data-search",
    "checkout-payment",
    "selling-inventory",
    "performance-reliability",
    "other",
];

/// `CUSTOMER_IDENTITY_OVERRIDE_FIELDS`
pub const IDENTITY: [&str; 14] = [
    "userId",
    "user_id",
    "accountId",
    "account_id",
    "forAccountId",
    "for_account_id",
    "subjectId",
    "subject_id",
    "membershipId",
    "membership_id",
    "invitationId",
    "invitation_id",
    "onBehalfOf",
    "on_behalf_of",
];

pub const NOT_YOURS: &str =
    "Feedback submission may not set account, user, subject, or invitation identifiers.";
pub const NO_TOPIC: &str = "Platform feedback topic is not supported.";
pub const NO_WORKFLOW: &str = "Platform feedback workflow is not supported.";
pub const AGAIN: &str = "Platform feedback has already been submitted for this workflow.";
/// Its events have it already, whether or not its page does.
pub const SAID: &str = "Platform feedback has already been submitted.";
pub const NOT_WHOLE: &str = "Rating must be a whole number.";
pub const OUT_OF_RANGE: &str = "Rating must be between 1 and 5.";
pub const LONG_COMMENT: &str = "Comment must be 1000 characters or fewer.";
pub const NO_PATH: &str = "Source route path is required.";
pub const NOT_FOUND: &str = "Platform feedback not found.";
pub const NONE_CHANGED: &str = "Platform feedback not found. Nothing was changed.";
pub const NOT_SUBMITTED: &str = "Platform feedback must be submitted first.";
pub const IS_ARCHIVED: &str = "Archived platform feedback cannot be reviewed.";
pub const NO_NOTE: &str = "Operator note is required.";
pub const LONG_NOTE: &str = "Operator note must be 2000 characters or fewer.";
/// Somebody else changed the feedback since it was read.
pub const BEHIND: &str = "Expected stream version does not match current version.";
pub const UNREADABLE: &str = "The request body could not be read.";
pub const UNSETTLED: &str = "order-refund-unknown";
pub const TRY_AGAIN: &str =
    "We're still working out what was paid for this order. Try again in a minute.";
pub const HOLDS_NULL: &str = "A text must not hold a null character.";

/// Why a change was not made.
#[derive(Clone, Debug, PartialEq)]
pub enum Stop {
    /// It cannot be, and this is what the caller is told.
    Refused(&'static str),
    /// The same, in words that name an amount.
    Told(String),
    /// What was paid for an order is not known yet, so no refund of it can be worked out.
    Unsettled,
    /// It names who says it, which only the session does.
    NotYours,
    /// Another writer was first.
    Overtaken,
    Failed(Failed),
}

impl<E: Into<Failed>> From<E> for Stop {
    fn from(error: E) -> Self {
        Self::Failed(error.into())
    }
}

pub fn answered(told: Result<Answer, Stop>) -> Result<Answer, Failed> {
    match told {
        Ok(answer) => Ok(answer),
        Err(Stop::Refused(message)) => Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            message,
        )),
        Err(Stop::Told(message)) => Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            &message,
        )),
        Err(Stop::Unsettled) => Ok(Answer::error(StatusCode::CONFLICT, UNSETTLED, TRY_AGAIN)),
        Err(Stop::NotYours) => Ok(Answer::error(
            StatusCode::FORBIDDEN,
            "authorization_forbidden",
            NOT_YOURS,
        )),
        Err(Stop::Overtaken) => Ok(Answer::error(StatusCode::CONFLICT, "conflict", BEHIND)),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// Who changes something, when, and where it is told what was stored.
pub struct Maker {
    pub context: Context,
    pub commits: Commits,
    pub at: String,
}

impl Maker {
    pub fn new(caller: &Caller, trace: Option<Trace>, commits: Commits) -> Self {
        let context = Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: caller.account_id.clone(),
            trace,
        };
        Self {
            context,
            commits,
            at: now(),
        }
    }

    /// Whoever acts, as the session names them.
    pub fn operator(&self) -> &str {
        &self.context.performed_by_user_id
    }

    fn user(&self) -> &str {
        js::trim(&self.context.performed_by_user_id)
    }

    fn account(&self) -> &str {
        js::trim(&self.context.for_account_id)
    }
}

pub fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// A text that is there, without the space around it, which the database can hold.
fn required<'a>(text: &'a str, message: &'static str) -> Result<&'a str, Stop> {
    let text = js::trim(text);
    match text {
        "" => Err(Stop::Refused(message)),
        text => holdable(text),
    }
}

fn holdable(text: &str) -> Result<&str, Stop> {
    match text.contains('\0') {
        true => Err(Stop::Refused(HOLDS_NULL)),
        false => Ok(text),
    }
}

/// `String(value ?? "")` of a part of the body. The TypeScript fails where a value has no text.
fn text(body: &Value, name: &str) -> Result<String, Stop> {
    coerce::text(body.get(name)).ok_or(Stop::Refused(UNREADABLE))
}

/// One of a few words.
pub fn one_of(
    known: &[&'static str],
    text: &str,
    message: &'static str,
) -> Result<&'static str, Stop> {
    let text = js::trim(text);
    let known = known.iter().find(|known| **known == text);
    known.copied().ok_or(Stop::Refused(message))
}

/// `Boolean(value)`
fn is_true(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64() != Some(0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// Where somebody was asked, and of what.
#[derive(Debug, PartialEq)]
struct Asked {
    workflow: &'static str,
    path: String,
    about: Vec<[String; 2]>,
}

impl Asked {
    fn of(body: &Value) -> Result<Self, Stop> {
        let workflow = one_of(&WORKFLOWS, &text(body, "workflow")?, NO_WORKFLOW)?;
        let path = text(body, "sourceRoutePath")?;
        let about = body.get("relatedEntities").and_then(Value::as_array);
        let about = about.into_iter().flatten().map(|one| {
            let named = |name| Ok::<_, Stop>(js::trim(&text(one, name)?).to_owned());
            Ok::<_, Stop>([named("type")?, named("id")?])
        });
        let mut about = about.collect::<Result<Vec<_>, _>>()?;
        about.retain(|[kind, id]| !kind.is_empty() && !id.is_empty());
        for part in about.iter().flatten() {
            holdable(part)?;
        }
        Ok(Self {
            workflow,
            path,
            about,
        })
    }

    /// `relatedEntityKey`
    fn key(&self) -> Option<String> {
        self.about.first().map(|[kind, id]| format!("{kind}:{id}"))
    }

    /// An event of this and what is said besides.
    fn event(&self, kind: &'static str, maker: &Maker, own: Value) -> Result<NewEvent, Stop> {
        let about = self.about.iter();
        let about = about.map(|[kind, id]| json!({ "type": kind, "id": id }));
        let mut payload = own;
        payload["userId"] = maker.user().into();
        payload["accountId"] = maker.account().into();
        payload["workflow"] = self.workflow.into();
        payload["sourceRoutePath"] = required(&self.path, NO_PATH)?.into();
        payload["relatedEntities"] = about.collect();
        payload["relatedEntityKey"] = self.key().into();
        Ok(event(kind, payload))
    }
}

/// `assertNoCustomerIdentityOverride`
fn own(body: &Value) -> Result<(), Stop> {
    let names = |name: &&str| body.get(*name).is_some_and(|value| !value.is_null());
    match IDENTITY.iter().any(names) {
        true => Err(Stop::NotYours),
        false => Ok(()),
    }
}

/// What a customer says.
#[derive(Debug, PartialEq)]
struct Said {
    asked: Asked,
    rating: f64,
    topic: &'static str,
    comment: Option<String>,
    may_ask: bool,
}

impl Said {
    fn of(body: &Value) -> Result<Self, Stop> {
        own(body)?;
        let rating = body.get("rating").unwrap_or(&Value::Null);
        let rating = coerce::number(rating).ok_or(Stop::Refused(UNREADABLE))?;
        let topic = one_of(&TOPICS, &text(body, "topic")?, NO_TOPIC)?;
        let comment = body.get("comment").and_then(Value::as_str).map(js::trim);
        Ok(Self {
            asked: Asked::of(body)?,
            rating,
            topic,
            comment: comment.filter(|text| !text.is_empty()).map(str::to_owned),
            may_ask: is_true(body.get("followUpConsent")),
        })
    }

    /// `SubmitPlatformFeedback`
    fn event(&self, id: &str, maker: &Maker) -> Result<NewEvent, Stop> {
        if self.rating.fract() != 0.0 {
            return Err(Stop::Refused(NOT_WHOLE));
        }
        if !(1.0..=5.0).contains(&self.rating) {
            return Err(Stop::Refused(OUT_OF_RANGE));
        }
        let comment = self.comment.as_deref();
        if comment.is_some_and(|text| js::length(text) > 1000) {
            return Err(Stop::Refused(LONG_COMMENT));
        }
        let own = json!({
            "feedbackId": id,
            "rating": self.rating as i64,
            "topic": self.topic,
            "comment": comment.map(holdable).transpose()?,
            "followUpConsent": self.may_ask,
            "submittedAt": maker.at,
        });
        self.asked.event(SUBMITTED, maker, own)
    }
}

/// `feedbackIdAbout`: the id of the one feedback an account gives about a thing in a workflow. Every host gives it
/// the same one, so the same submission sent again finds what was stored.
fn id_about(account: &str, workflow: &str, key: &str) -> String {
    id_of("pfb", &json!([account, workflow, key]))
}

/// An id that says of what it is, and so is the same one every time: the first 128 bits of the SHA-256 of a
/// list, written as a ULID.
pub fn id_of(prefix: &str, about: &Value) -> String {
    const LETTERS: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let bytes = Sha256::digest(js::stringify(about));
    let bits = bytes
        .iter()
        .take(16)
        .fold(0_u128, |bits, byte| bits << 8 | u128::from(*byte));
    let letters = (0..26)
        .rev()
        .map(|n| LETTERS[(bits >> (5 * n)) as usize & 31]);
    format!("{prefix}_{}", letters.map(char::from).collect::<String>())
}

/// `POST /platform-feedback`
pub async fn submit(db: &Pool, body: Option<&Value>, maker: &Maker) -> Result<Answer, Failed> {
    answered(submitted(db, body, maker).await)
}

async fn submitted(db: &Pool, body: Option<&Value>, maker: &Maker) -> Result<Answer, Stop> {
    let said = Said::of(body.ok_or(Stop::Refused(UNREADABLE))?)?;
    let (account, key) = (&maker.context.for_account_id, said.asked.key());
    if feedback::is_sent(db, account, said.asked.workflow, key.as_deref(), &maker.at).await? {
        return Err(Stop::Refused(AGAIN));
    }
    let id = match &key {
        Some(key) => id_about(maker.account(), said.asked.workflow, key),
        None => create_id("pfb"),
    };
    let decide = |feedback: &Feedback| match feedback.id {
        Some(_) => Err(Stop::Refused(SAID)),
        None => said.event(&id, maker).map(Some),
    };
    let mut session = db.session().await?;
    let version = change(&mut session, &of_feedback(&id), maker, decide).await;
    let version = version.map_err(|stop| match stop {
        Stop::Overtaken => Stop::Refused(AGAIN),
        stop => stop,
    })?;
    let told = json!({ "id": id, "version": version, "status": "submitted" });
    Ok(Answer::new(StatusCode::CREATED, told))
}

/// `snoozedUntil`
fn a_week_after(at: &str) -> Result<String, Failed> {
    let later = match time::parse(at) {
        time::Parsed::Ms(at) => time::iso(time::add_days(at, 7)),
        _ => None,
    };
    later.ok_or_else(|| Failed("a week from now is no time".into()))
}

/// `POST /platform-feedback/dismiss`
pub async fn dismiss(db: &Pool, body: Option<&Value>, maker: &Maker) -> Result<Answer, Failed> {
    answered(dismissed(db, body, maker).await)
}

async fn dismissed(db: &Pool, body: Option<&Value>, maker: &Maker) -> Result<Answer, Stop> {
    let body = body.ok_or(Stop::Refused(UNREADABLE))?;
    own(body)?;
    let asked = Asked::of(body)?;
    let id = prompt(&maker.context.for_account_id, asked.workflow, asked.key());
    let until = a_week_after(&maker.at)?;
    let own = json!({ "promptId": id, "dismissedAt": maker.at, "snoozedUntil": until });
    let event = asked.event(DISMISSED, maker, own)?;
    let stream = format!("platform-operations.platform-feedback-prompt-{id}");
    let mut session = db.session().await?;
    let version = change(&mut session, &stream, maker, |_| Ok(Some(event))).await?;
    let told = json!({ "id": id, "version": version, "snoozedUntil": until });
    Ok(Answer::ok(told))
}

/// `stablePromptId`: whatever is no letter, digit, `_` or `-` is a `-`, and two outside the first plane.
fn prompt(account: &str, workflow: &str, key: Option<String>) -> String {
    let key = key.unwrap_or_else(|| "workflow".into());
    let told = format!("pfp-{account}-{workflow}-{key}");
    let mut id = String::with_capacity(told.len());
    for one in told.chars() {
        match one {
            '_' | '-' => id.push(one),
            one if one.is_ascii_alphanumeric() => id.push(one),
            one => id.extend(std::iter::repeat_n('-', one.len_utf16())),
        }
    }
    id
}

/// What staff do with one feedback, or with many.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    Review,
    Archive,
}

impl Step {
    pub const fn done(self) -> &'static str {
        match self {
            Self::Review => "reviewed",
            Self::Archive => "archived",
        }
    }

    /// `MarkPlatformFeedbackReviewed` and `ArchivePlatformFeedback`. None where it is done already.
    fn event(self, feedback: &Feedback, maker: &Maker) -> Result<Option<NewEvent>, Stop> {
        let id = feedback.id()?;
        if feedback.status == self.done() {
            return Ok(None);
        }
        let (kind, who, at) = match self {
            Self::Review if feedback.status == Self::Archive.done() => {
                return Err(Stop::Refused(IS_ARCHIVED));
            }
            Self::Review => (REVIEWED, "reviewedByUserId", "reviewedAt"),
            Self::Archive => (ARCHIVED, "archivedByUserId", "archivedAt"),
        };
        let told = json!({ "feedbackId": id, who: maker.user(), at: maker.at });
        Ok(Some(event(kind, told)))
    }
}

/// `POST /platform-feedback/{id}/review` and `/archive`
pub async fn step(db: &Pool, step: Step, id: &str, maker: &Maker) -> Result<Answer, Failed> {
    let stepped = async {
        let mut session = db.session().await?;
        status(&mut session, id).await?;
        let decide = |feedback: &Feedback| step.event(feedback, maker);
        let version = change(&mut session, &of_feedback(id), maker, decide).await?;
        let told = json!({ "id": id, "version": version, "status": step.done() });
        Ok(Answer::ok(told))
    };
    answered(stepped.await)
}

/// `POST /platform-feedback/bulk/review` and `/bulk/archive`. All of them are looked for before the first is
/// changed, so where one is not there nothing is.
pub async fn step_all(
    db: &Pool,
    step: Step,
    body: Option<&Value>,
    maker: &Maker,
) -> Result<Answer, Failed> {
    answered(stepped_all(db, step, body, maker).await)
}

async fn stepped_all(
    db: &Pool,
    step: Step,
    body: Option<&Value>,
    maker: &Maker,
) -> Result<Answer, Stop> {
    let ids = named(body.ok_or(Stop::Refused(UNREADABLE))?)?;
    let mut session = db.session().await?;
    let mut found = Vec::new();
    for id in ids {
        let status = status(&mut session, &id).await.map_err(|stop| match stop {
            Stop::Refused(_) => Stop::Refused(NONE_CHANGED),
            stop => stop,
        })?;
        found.push((id, status));
    }
    let (mut items, mut skipped) = (Vec::new(), 0);
    for (id, status) in found {
        if status == step.done() || status == Step::Archive.done() {
            skipped += 1;
            continue;
        }
        let maker = Maker {
            at: now(),
            commits: maker.commits.clone(),
            context: maker.context.clone(),
        };
        let decide = |feedback: &Feedback| step.event(feedback, &maker);
        match change(&mut session, &of_feedback(&id), &maker, decide).await {
            Ok(version) => {
                items.push(json!({ "id": id, "version": version, "status": step.done() }));
            }
            // It was put away after its page was read, and nothing is left to do with it.
            Err(Stop::Refused(_)) => skipped += 1,
            Err(stop) => return Err(stop),
        }
    }
    Ok(Answer::ok(json!({
        "action": step.done(),
        "updated": items.len(),
        "skipped": skipped,
        "items": items,
    })))
}

/// The feedback a body names, each once.
fn named(body: &Value) -> Result<Vec<String>, Stop> {
    let mut ids: Vec<String> = Vec::new();
    for id in body
        .get("feedbackIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let id = coerce::string(id).ok_or(Stop::Refused(UNREADABLE))?;
        ids.push(js::trim(&id).to_owned());
    }
    let mut seen = std::collections::HashSet::new();
    ids.retain(|id| !id.is_empty() && seen.insert(id.clone()));
    Ok(ids)
}

/// `POST /platform-feedback/{id}/notes`
pub async fn note(
    db: &Pool,
    id: &str,
    body: Option<&Value>,
    maker: &Maker,
) -> Result<Answer, Failed> {
    answered(noted(db, id, body, maker).await)
}

async fn noted(db: &Pool, id: &str, body: Option<&Value>, maker: &Maker) -> Result<Answer, Stop> {
    let body = body.filter(|body| !body.is_null());
    let body = body.ok_or(Stop::Refused(UNREADABLE))?;
    let words = text(body, "body")?;
    let mut session = db.session().await?;
    status(&mut session, id).await?;
    let note = create_id("pfn");
    let decide = |feedback: &Feedback| {
        let told = json!({
            "feedbackId": feedback.id()?,
            "noteId": note,
            "body": worded(&words)?,
            "recordedByUserId": maker.user(),
            "recordedAt": maker.at,
        });
        Ok(Some(event(NOTED, told)))
    };
    let version = change(&mut session, &of_feedback(id), maker, decide).await?;
    let told = json!({ "id": id, "version": version, "noteId": note });
    Ok(Answer::ok(told))
}

/// `normalizeOperatorNoteBody`
fn worded(text: &str) -> Result<&str, Stop> {
    let text = js::trim(text);
    match js::length(text) {
        0 => Err(Stop::Refused(NO_NOTE)),
        1..=2000 => holdable(text),
        _ => Err(Stop::Refused(LONG_NOTE)),
    }
}

fn of_feedback(id: &str) -> String {
    format!("platform-operations.platform-feedback-{id}")
}

/// What the page of a feedback says of it, which has to be there before anyone changes it.
async fn status(session: &mut Session, id: &str) -> Result<String, Stop> {
    // No text of the database holds this one, so no feedback is called that.
    if id.contains('\0') {
        return Err(Stop::Refused(NOT_FOUND));
    }
    let rows = session.query(STATUS, &[(&id, Type::TEXT)]).await?;
    let row = rows.first().ok_or(Stop::Refused(NOT_FOUND))?;
    Ok(column(row, 0)?)
}

/// What a change reads of a feedback. A question that was put off has events of its own, and is none.
#[derive(Clone, Debug, Default, PartialEq)]
struct Feedback {
    /// None until it was submitted.
    id: Option<String>,
    status: &'static str,
}

impl Feedback {
    /// `evolvePlatformFeedback`
    fn of<'a>(events: impl IntoIterator<Item = (&'a str, &'a Value)>) -> Result<Self, Failed> {
        let unknown = || Failed("a stored event is not one of platform feedback".into());
        let mut feedback = Self::default();
        for (kind, event) in events {
            match kind {
                SUBMITTED => {
                    let id = event["feedbackId"].as_str().ok_or_else(unknown)?;
                    feedback = Self {
                        id: Some(id.to_owned()),
                        status: "new",
                    };
                }
                REVIEWED => feedback.status = Step::Review.done(),
                ARCHIVED => feedback.status = Step::Archive.done(),
                DISMISSED | NOTED => {}
                _ => return Err(unknown()),
            }
        }
        Ok(feedback)
    }

    fn id(&self) -> Result<&str, Stop> {
        self.id.as_deref().ok_or(Stop::Refused(NOT_SUBMITTED))
    }
}

/// Stores what `decide` makes of the events of a stream, if anything, and tells the version it then has.
async fn change(
    session: &mut Session,
    stream: &str,
    maker: &Maker,
    decide: impl FnOnce(&Feedback) -> Result<Option<NewEvent>, Stop>,
) -> Result<i64, Stop> {
    let history = read_stream(session, stream, MOST).await?;
    let events = history.iter().map(|event| (&*event.kind, &event.payload));
    let version = history.len() as i64;
    let Some(event) = decide(&Feedback::of(events)?)? else {
        return Ok(version);
    };
    let appending = Append {
        stream,
        expected: Expected::Version(version),
        context: &maker.context,
        events: &[event],
    };
    let stored = append(session, appending).await;
    let stored = stored.map_err(|error| match error {
        StoreError::Conflict => Stop::Overtaken,
        error => error.into(),
    })?;
    maker.commits.record(NAME, &stored);
    Ok(stored.last().map_or(version, |event| event.version))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-29T10:00:00.000Z";

    fn maker() -> Maker {
        let context = Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: " usr_1 ".into(),
            for_account_id: "acc_1".into(),
            trace: None,
        };
        Maker {
            context,
            commits: Commits::default(),
            at: AT.into(),
        }
    }

    fn good() -> Value {
        json!({
            "rating": 4,
            "topic": "other",
            "comment": " Fine. ",
            "followUpConsent": 1,
            "workflow": " offer-submit ",
            "sourceRoutePath": " /offers ",
            "relatedEntities": [{ "type": " offer ", "id": 7 }, { "id": "none" }, null, [], "x"],
        })
    }

    fn with(name: &str, value: Value) -> Value {
        let mut body = good();
        body[name] = value;
        body
    }

    fn said(body: &Value) -> Result<Value, Stop> {
        Ok(Said::of(body)?.event("pfb_1", &maker())?.payload)
    }

    #[test]
    fn what_a_customer_says_is_kept_as_the_typescript_keeps_it() {
        let told = said(&good()).unwrap();
        let wanted = json!({
            "feedbackId": "pfb_1",
            "userId": "usr_1",
            "accountId": "acc_1",
            "rating": 4,
            "topic": "other",
            "comment": "Fine.",
            "followUpConsent": true,
            "workflow": "offer-submit",
            "sourceRoutePath": "/offers",
            "relatedEntities": [{ "type": "offer", "id": "7" }],
            "relatedEntityKey": "offer:7",
            "submittedAt": AT,
        });
        assert_eq!(told, wanted);
        for (rating, kept) in [
            (json!("5"), 5),
            (json!([3]), 3),
            (json!(true), 1),
            (json!(2.0), 2),
        ] {
            let told = said(&with("rating", rating)).unwrap();
            assert_eq!(told["rating"].to_string(), kept.to_string());
        }
        for comment in [json!(null), json!(3), json!(" "), json!(["a"])] {
            let told = said(&with("comment", comment)).unwrap();
            assert_eq!(told["comment"], Value::Null);
        }
        let told = said(&with("comment", json!("\u{1f409}".repeat(500)))).unwrap();
        assert!(told["comment"].is_string());
        for (consent, kept) in [
            (json!(null), false),
            (json!(0), false),
            (json!(""), false),
            (json!("no"), true),
            (json!([]), true),
        ] {
            let told = said(&with("followUpConsent", consent)).unwrap();
            assert_eq!(told["followUpConsent"], kept);
        }
        for none in [
            json!(null),
            json!([]),
            json!("offer"),
            json!({ "type": "offer" }),
        ] {
            let told = said(&with("relatedEntities", none)).unwrap();
            assert_eq!(told["relatedEntities"], json!([]));
            assert_eq!(told["relatedEntityKey"], Value::Null);
        }
    }

    #[test]
    fn what_cannot_be_said_is_refused_with_the_first_reason() {
        let odd = json!({ "toString": 1 });
        for (body, refusal) in [
            (json!(null), NO_TOPIC),
            (json!("x"), NO_TOPIC),
            (json!([]), NO_TOPIC),
            (json!({}), NO_TOPIC),
            (with("rating", odd.clone()), UNREADABLE),
            (with("rating", json!(null)), OUT_OF_RANGE),
            (with("rating", json!(6)), OUT_OF_RANGE),
            (with("rating", json!(-1)), OUT_OF_RANGE),
            (with("rating", json!(4.5)), NOT_WHOLE),
            (with("rating", json!("four")), NOT_WHOLE),
            (with("rating", json!("Infinity")), NOT_WHOLE),
            (with("topic", json!("Other")), NO_TOPIC),
            (with("workflow", json!("offer")), NO_WORKFLOW),
            (with("workflow", odd.clone()), UNREADABLE),
            (with("sourceRoutePath", json!(null)), NO_PATH),
            (with("sourceRoutePath", json!("\n")), NO_PATH),
            (with("sourceRoutePath", odd.clone()), UNREADABLE),
            (with("sourceRoutePath", json!("/\0")), HOLDS_NULL),
            (with("comment", json!("a".repeat(1001))), LONG_COMMENT),
            (with("comment", json!("a\0")), HOLDS_NULL),
            (
                with("relatedEntities", json!([{ "type": odd }])),
                UNREADABLE,
            ),
            (
                with("relatedEntities", json!([{ "type": "a", "id": "\0" }])),
                HOLDS_NULL,
            ),
        ] {
            assert_eq!(said(&body), Err(Stop::Refused(refusal)), "{body}");
        }
    }

    #[test]
    fn nobody_says_who_they_are() {
        for name in IDENTITY {
            for value in [json!("acc_2"), json!(""), json!(false)] {
                assert_eq!(said(&with(name, value)), Err(Stop::NotYours), "{name}");
            }
            assert!(said(&with(name, Value::Null)).is_ok(), "{name}");
        }
        // This comes before everything else that is wrong with a body.
        assert_eq!(own(&json!({ "userId": 1 })), Err(Stop::NotYours));
        assert_eq!(own(&json!(["userId"])), Ok(()));
        assert_eq!(own(&json!("userId")), Ok(()));
        assert_eq!(own(&Value::Null), Ok(()));
    }

    /// The expected values are Node 24's.
    #[test]
    fn what_is_said_of_one_thing_has_one_id() {
        for (key, id) in [
            ("offer:7", "pfb_4CDTGSV8G9T3MM3N78673VKPRR"),
            (
                "offer:\u{e9}\u{1f409}\"\\\u{2028}",
                "pfb_41N7RJ0YAS37RQMZZHYBF0C04F",
            ),
        ] {
            assert_eq!(id_about("acc_1", "offer-submit", key), id);
        }
    }

    #[test]
    fn another_writer_is_no_mistake_of_the_caller() {
        let answer = answered(Err(Stop::Overtaken)).unwrap();
        assert_eq!(answer.status, StatusCode::CONFLICT);
        assert_eq!(answer.body["error"]["code"], "conflict");
        assert_eq!(answer.body["error"]["message"], BEHIND);
    }

    #[test]
    fn a_question_is_put_off_for_a_week() {
        assert_eq!(a_week_after(AT).unwrap(), "2027-01-05T10:00:00.000Z");
    }

    /// The expected values are Node 24's.
    #[test]
    fn a_question_is_known_by_whom_it_was_put_to_and_of_what() {
        for (key, id) in [
            (None, "pfp-acc_1-offer-submit-workflow"),
            (Some("offer:off_1"), "pfp-acc_1-offer-submit-offer-off_1"),
            (
                Some("offer:\u{e9}\u{1f409} \0"),
                "pfp-acc_1-offer-submit-offer------",
            ),
        ] {
            assert_eq!(prompt("acc_1", "offer-submit", key.map(str::to_owned)), id);
        }
    }

    fn after(kinds: &[&str]) -> Feedback {
        let event = json!({ "feedbackId": "pfb_1" });
        Feedback::of(kinds.iter().map(|kind| (*kind, &event))).unwrap()
    }

    #[test]
    fn a_feedback_is_looked_at_and_put_away_once() {
        let maker = maker();
        let told = |step: Step, feedback: &Feedback| step.event(feedback, &maker);
        let new = after(&[SUBMITTED, NOTED]);
        let reviewed = after(&[SUBMITTED, REVIEWED, NOTED]);
        let archived = after(&[SUBMITTED, REVIEWED, ARCHIVED]);
        let event = told(Step::Review, &new).unwrap().unwrap();
        assert_eq!(event.kind, REVIEWED);
        let wanted =
            json!({ "feedbackId": "pfb_1", "reviewedByUserId": "usr_1", "reviewedAt": AT });
        assert_eq!(event.payload, wanted);
        for feedback in [&new, &reviewed] {
            let event = told(Step::Archive, feedback).unwrap().unwrap();
            assert_eq!(event.kind, ARCHIVED);
            let wanted =
                json!({ "feedbackId": "pfb_1", "archivedByUserId": "usr_1", "archivedAt": AT });
            assert_eq!(event.payload, wanted);
        }
        assert_eq!(told(Step::Review, &reviewed), Ok(None));
        assert_eq!(told(Step::Archive, &archived), Ok(None));
        let refused = |message| Err(Stop::Refused(message));
        assert_eq!(told(Step::Review, &archived), refused(IS_ARCHIVED));
        for feedback in [after(&[]), after(&[DISMISSED])] {
            assert_eq!(told(Step::Review, &feedback), refused(NOT_SUBMITTED));
            assert_eq!(told(Step::Archive, &feedback), refused(NOT_SUBMITTED));
        }
    }

    #[test]
    fn a_history_nobody_writes_is_no_feedback() {
        let none = json!({});
        for kind in [SUBMITTED, "experience.platform-feedback.parked"] {
            assert!(Feedback::of([(kind, &none)]).is_err(), "{kind}");
        }
    }

    #[test]
    fn many_are_named_once_each_in_their_order() {
        for (body, ids) in [
            (
                json!({ "feedbackIds": [" b ", "a", "b", "", 7, null, ["a"]] }),
                vec!["b", "a", "7", "null"],
            ),
            (json!({ "feedbackIds": "a" }), vec![]),
            (json!({}), vec![]),
            (json!(null), vec![]),
            (json!(["a"]), vec![]),
        ] {
            assert_eq!(named(&body).unwrap(), ids, "{body}");
        }
        let odd = json!({ "feedbackIds": ["a", { "toString": 1 }] });
        assert_eq!(named(&odd), Err(Stop::Refused(UNREADABLE)));
    }

    #[test]
    fn a_note_has_words_and_not_too_many() {
        assert_eq!(worded(" a "), Ok("a"));
        assert!(worded(&"\u{1f409}".repeat(1000)).is_ok());
        for (text, refusal) in [
            ("\u{feff}", NO_NOTE),
            (&"a".repeat(2001), LONG_NOTE),
            ("a\0", HOLDS_NULL),
        ] {
            assert_eq!(worded(text), Err(Stop::Refused(refusal)));
        }
    }
}
