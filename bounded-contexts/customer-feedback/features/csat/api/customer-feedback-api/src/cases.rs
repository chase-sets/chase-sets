//! What staff change of a case from the page of those someone has to look at: they ask for a follow-up
//! with the customer, or open a closed case again. The two `POST` routes of `attention/api/route.ts`,
//! with `cases/api/runtime.ts` and `cases/domain/feedback-case-decider.ts`.

use crate::NAME;
use chase_sets_api_mounts::{Answer, Caller, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, StoreError, Trace, Type, append, column, now,
    read_stream,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

const STREAM: &str = "SELECT stream_id FROM customer_feedback_feedback_cases WHERE case_id = $1";
/// More events than one case will ever have.
const MOST: usize = 10_000;

const REQUESTED: &str = "customer-feedback.case.follow-up-requested";
const REOPENED: &str = "customer-feedback.case.reopened";
const RAISED: &str = "customer-feedback.case.attention-requested";

const CHANNELS: [&str; 4] = ["web", "email", "sms", "rcs"];

/// Why a change was not made.
#[derive(Clone, Debug, PartialEq)]
pub enum Stop {
    /// It cannot be, and this is what the caller is told.
    Refused(Answer),
    Failed(Failed),
}

impl Stop {
    fn refused(status: StatusCode, code: &str, message: &str) -> Self {
        Self::Refused(Answer::error(status, code, message))
    }

    /// Another writer was first.
    pub fn second() -> Self {
        Self::refused(
            StatusCode::CONFLICT,
            "conflict",
            "Expected stream version does not match current version.",
        )
    }

    /// The case is not in a state for this.
    fn not_now(message: &str) -> Self {
        Self::refused(StatusCode::CONFLICT, "invalid-transition", message)
    }
}

impl<E: Into<Failed>> From<E> for Stop {
    fn from(error: E) -> Self {
        Self::Failed(error.into())
    }
}

/// `parseTypedIdBoundary` of the case.
pub fn id(text: &str) -> Result<&str, Answer> {
    let case = js::trim(text);
    if case.starts_with("fbcase_") {
        return Ok(case);
    }
    Err(Answer::new(
        StatusCode::BAD_REQUEST,
        json!({ "error": {
            "code": "validation_failed",
            "message": "caseId must start with fbcase_.",
            "details": [{
                "field": "caseId",
                "code": "invalid_id_prefix",
                "message": "Expected an ID starting with fbcase_.",
            }],
        } }),
    ))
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

    pub fn actor(&self) -> &str {
        js::trim(&self.context.performed_by_user_id)
    }

    /// An event of a case, with what every one of them says and what this one says besides.
    fn event(&self, kind: &'static str, case: &Case, own: Value) -> NewEvent {
        let mut payload = json!({ "eventSchemaVersion": 1, "caseId": case.id });
        payload["actorId"] = self.actor().into();
        payload["actedAt"] = self.at.as_str().into();
        if let (Some(payload), Value::Object(own)) = (payload.as_object_mut(), own) {
            payload.extend(own);
        }
        NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        }
    }
}

/// `POST /cases/:caseId/follow-up`
pub async fn follow_up(
    db: &Pool,
    case: &str,
    body: &Value,
    maker: &Maker,
) -> Result<Answer, Failed> {
    if id(case).is_ok() && body.is_null() {
        return Err(Failed("a body that has no fields".into()));
    }
    change(db, case, maker, |case| request(case, body, maker)).await
}

/// `POST /cases/:caseId/reopen`
pub async fn reopen(db: &Pool, case: &str, maker: &Maker) -> Result<Answer, Failed> {
    change(db, case, maker, |case| open_again(case, maker)).await
}

/// `executeByCaseId`
async fn change(
    db: &Pool,
    case: &str,
    maker: &Maker,
    decide: impl Fn(&Case) -> Result<Vec<NewEvent>, Stop>,
) -> Result<Answer, Failed> {
    let case = match id(case) {
        Ok(case) => case,
        Err(refused) => return Ok(refused),
    };
    match changed(db, case, maker, decide).await {
        Ok(case) => Ok(Answer::ok(case.told())),
        Err(Stop::Refused(answer)) => Ok(answer),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

async fn changed(
    db: &Pool,
    case: &str,
    maker: &Maker,
    decide: impl Fn(&Case) -> Result<Vec<NewEvent>, Stop>,
) -> Result<Case, Stop> {
    let mut session = db.session().await?;
    let rows = session.query(STREAM, &[(&case, Type::TEXT)]).await?;
    let row = rows.first().ok_or_else(missing)?;
    let stream: String = column(row, 0)?;
    let history = read_stream(&mut session, &stream, MOST).await?;
    let events = history.iter().map(|event| (&*event.kind, &event.payload));
    let mut case = Case::of(events)?;
    let events = decide(&case)?;
    let appending = Append {
        stream: &stream,
        expected: Expected::Version(history.len() as i64),
        context: &maker.context,
        events: &events,
    };
    let stored = append(&mut session, appending).await;
    let stored = stored.map_err(|error| match error {
        StoreError::Conflict => Stop::second(),
        error => error.into(),
    })?;
    maker.commits.record(NAME, &stored);
    for event in &events {
        case.take(event.kind, &event.payload)?;
    }
    Ok(case)
}

fn missing() -> Stop {
    Stop::refused(
        StatusCode::NOT_FOUND,
        "case-not-found",
        "Feedback case does not exist.",
    )
}

/// Of a stored event nothing here writes. No value is in it.
fn unknown() -> Failed {
    Failed("a stored event is not one of a feedback case".into())
}

/// What `??` takes from its left side.
fn given<'a>(value: &'a Value, name: &str) -> Option<&'a Value> {
    value.get(name).filter(|value| !value.is_null())
}

/// `RequestFeedbackCaseFollowUp`
fn request(case: &Case, body: &Value, maker: &Maker) -> Result<Vec<NewEvent>, Stop> {
    if !matches!(case.status, "triaged" | "actioned") {
        return Err(Stop::not_now(
            "Follow-up can only be requested for a triaged or actioned feedback case.",
        ));
    }
    let version = given(body, "consentVersion").cloned();
    if !case.consents_to(&version.unwrap_or_else(|| "".into())) {
        return Err(Stop::refused(
            StatusCode::CONFLICT,
            "follow-up-not-consented",
            "Customer follow-up requires applicable affirmative consent for this consent version.",
        ));
    }
    if case.is_set_aside {
        return Err(Stop::not_now(
            "This feedback case disposition does not allow customer follow-up.",
        ));
    }
    let channel = given(body, "channel").map_or(Some("web"), Value::as_str);
    let channel = channel.filter(|channel| CHANNELS.contains(channel));
    let channel = channel.ok_or_else(|| {
        Stop::refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid-field",
            "Unsupported follow-up delivery channel.",
        )
    })?;
    let template = given(body, "templateVersion").map_or(Some(1), template);
    let template = template.ok_or_else(|| {
        Stop::refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid-field",
            "Unsupported follow-up template version.",
        )
    })?;
    if case.follow_up != "not-requested" {
        return Err(Stop::not_now(
            "Follow-up has already been requested for this feedback case.",
        ));
    }
    let own = json!({
        "consentVersion": case.consent["version"],
        "recipientAccountId": case.subject,
        "channel": channel,
        "templateVersion": template,
    });
    Ok(vec![maker.event(REQUESTED, case, own)])
}

/// The number of a template, which the page of the case can hold.
fn template(value: &Value) -> Option<i32> {
    let number = value.as_f64().filter(|number| number.fract() == 0.0)?;
    let is_one = (1.0..=f64::from(i32::MAX)).contains(&number);
    is_one.then_some(number as i32)
}

/// `ReopenFeedbackCase`
fn open_again(case: &Case, maker: &Maker) -> Result<Vec<NewEvent>, Stop> {
    if case.status != "closed" {
        return Err(Stop::not_now(
            "Only a closed feedback case can be reopened.",
        ));
    }
    let own = json!({
        "attentionId": format!("{}:reopened:{}", case.id, maker.at),
        "reason": "reopened",
        "ruleVersion": "low-score-v1",
        "rating": case.rating,
        "priority": case.priority,
        "ownerId": case.owner,
        "dueAt": case.due,
        "adminHref": "/support/customer-feedback/attention",
    });
    Ok(vec![
        maker.event(REOPENED, case, json!({})),
        maker.event(RAISED, case, own),
    ])
}

/// What the two changes read of a case, and what they tell of it.
#[derive(Clone, Debug, PartialEq)]
struct Case {
    id: String,
    subject: Value,
    rating: Value,
    status: &'static str,
    priority: Value,
    owner: Value,
    due: Value,
    /// Whether it was found to be a duplicate, spam or redacted.
    is_set_aside: bool,
    consent: Map<String, Value>,
    follow_up: &'static str,
    delivery: Value,
}

impl Case {
    /// The case a stream holds, which its first event opens.
    fn of<'a>(mut events: impl Iterator<Item = (&'a str, &'a Value)>) -> Result<Self, Stop> {
        let opened = events.next();
        let (_, opened) = opened
            .filter(|(kind, _)| *kind == "customer-feedback.case.opened")
            .ok_or_else(missing)?;
        let mut case = Self::opened(opened).ok_or_else(unknown)?;
        for (kind, event) in events {
            case.take(kind, event)?;
        }
        Ok(case)
    }

    fn opened(event: &Value) -> Option<Self> {
        let source = event["sourceResponse"].as_object()?;
        Some(Self {
            id: event["caseId"].as_str()?.to_owned(),
            subject: source.get("subjectAccountId")?.clone(),
            rating: source.get("rating")?.clone(),
            status: "new",
            priority: event.get("priority")?.clone(),
            owner: Value::Null,
            due: Value::Null,
            is_set_aside: false,
            consent: event["consent"].as_object()?.clone(),
            follow_up: "not-requested",
            delivery: "not-requested".into(),
        })
    }

    /// `evolveFeedbackCase`
    fn take(&mut self, kind: &str, event: &Value) -> Result<(), Failed> {
        let kind = kind.strip_prefix("customer-feedback.case.");
        match kind.ok_or_else(unknown)? {
            "opened" => *self = Self::opened(event).ok_or_else(unknown)?,
            "triaged" => self.status = "triaged",
            "assigned" => self.owner = event["ownerId"].clone(),
            "unassigned" => self.owner = Value::Null,
            "priority-set" => self.priority = event["priority"].clone(),
            "due-date-set" => self.due = event["dueAt"].clone(),
            "disposition-set" => {
                self.status = "actioned";
                let found = event["disposition"].as_str();
                self.is_set_aside = matches!(found, Some("duplicate" | "spam" | "redacted"));
                if self.is_set_aside {
                    self.cancel();
                }
            }
            "work-item-linked"
            | "work-item-unlinked"
            | "attention-requested"
            | "attention-delivery-outcome-recorded" => {}
            "follow-up-requested" => {
                self.follow_up = "requested";
                let is_to_someone = !event["recipientAccountId"]
                    .as_str()
                    .unwrap_or("")
                    .is_empty();
                self.delivery = if is_to_someone {
                    "pending"
                } else {
                    "no-recipient"
                }
                .into();
            }
            "follow-up-sent" => {
                self.follow_up = "sent";
                self.delivery = "sent".into();
            }
            "follow-up-delivery-outcome-recorded" => {
                self.delivery = event["outcome"].clone();
                match self.delivery.as_str() {
                    Some("sent") => self.follow_up = "sent",
                    Some("suppressed" | "retry-exhausted" | "no-recipient") => {
                        self.follow_up = "cancelled";
                    }
                    _ => {}
                }
            }
            "follow-up-outcome-recorded" => self.follow_up = "completed",
            "follow-up-consent-withdrawn" => {
                self.withdraw();
                self.cancel();
            }
            "response-redacted" => {
                self.withdraw();
                self.status = "actioned";
                self.is_set_aside = true;
                self.follow_up = "cancelled";
                if self.delivery != "sent" {
                    self.delivery = "suppressed".into();
                }
            }
            "closed" => self.status = "closed",
            "reopened" => {
                self.status = "triaged";
                self.is_set_aside = false;
                if self.follow_up == "cancelled" {
                    self.follow_up = "not-requested";
                }
            }
            _ => return Err(unknown()),
        }
        Ok(())
    }

    /// Ends a follow-up that is under way.
    fn cancel(&mut self) {
        if matches!(self.follow_up, "requested" | "sent") {
            self.follow_up = "cancelled";
        }
    }

    fn withdraw(&mut self) {
        self.consent.insert("status".into(), "withdrawn".into());
    }

    /// `requireFollowUpConsent`
    fn consents_to(&self, version: &Value) -> bool {
        let is = |name: &str, text: &str| self.consent.get(name).is_some_and(|told| told == text);
        let is_told = |name: &str| {
            let told = self.consent.get(name).and_then(Value::as_str);
            told.is_some_and(|told| !told.is_empty())
        };
        is("status", "granted")
            // An early consent has no time at all, and holds.
            && self.consent.get("grantedAt") != Some(&Value::Null)
            && self.consent.get("version") == Some(version)
            && is_told("statement")
            && is_told("subjectAccountId")
            && is("purpose", "case-specific-follow-up")
            && is("applicability", "this-response-only")
    }

    /// `caseCommandSnapshot`
    fn told(&self) -> Value {
        json!({
            "caseId": self.id,
            "status": self.status,
            "priority": self.priority,
            "ownerId": self.owner,
            "dueAt": self.due,
            "followUpStatus": self.follow_up,
            "followUpDeliveryStatus": self.delivery,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-28T10:00:00.000Z";
    const VERSION: &str = "feedback-follow-up-v1";

    fn opened() -> Value {
        json!({
            "caseId": "fbcase_1",
            "sourceResponse": { "subjectAccountId": "acc_1", "rating": 2 },
            "priority": "high",
            "consent": {
                "status": "granted",
                "version": VERSION,
                "statement": "They may.",
                "subjectAccountId": "acc_1",
                "purpose": "case-specific-follow-up",
                "applicability": "this-response-only",
                "grantedAt": AT,
                "withdrawnAt": null,
            },
        })
    }

    /// A case after some events, each named by the last part of its kind.
    fn after(events: &[(&str, Value)]) -> Case {
        let mut case = Case::opened(&opened()).unwrap();
        for (kind, event) in events {
            let kind = format!("customer-feedback.case.{kind}");
            case.take(&kind, event).unwrap();
        }
        case
    }

    fn maker() -> Maker {
        let context = Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: " usr_1 ".into(),
            for_account_id: "acc_2".into(),
            trace: None,
        };
        Maker {
            context,
            commits: Commits::default(),
            at: AT.into(),
        }
    }

    fn refusal<T: std::fmt::Debug>(told: Result<T, Stop>) -> (u16, String) {
        match told {
            Err(Stop::Refused(answer)) => {
                let code = answer.body["error"]["code"].as_str().unwrap();
                (answer.status.as_u16(), code.to_owned())
            }
            other => panic!("{other:?}"),
        }
    }

    fn found(disposition: &str) -> (&'static str, Value) {
        ("disposition-set", json!({ "disposition": disposition }))
    }

    #[test]
    fn a_case_is_what_its_events_say() {
        let none = || json!({});
        let outcome = |outcome: &str| {
            (
                "follow-up-delivery-outcome-recorded",
                json!({ "outcome": outcome }),
            )
        };
        let asked = || {
            (
                "follow-up-requested",
                json!({ "recipientAccountId": "acc_1" }),
            )
        };
        for (events, status, follow_up, delivery) in [
            (vec![], "new", "not-requested", "not-requested"),
            (
                vec![("triaged", none())],
                "triaged",
                "not-requested",
                "not-requested",
            ),
            (vec![asked()], "new", "requested", "pending"),
            (
                vec![("follow-up-requested", json!({ "recipientAccountId": "" }))],
                "new",
                "requested",
                "no-recipient",
            ),
            (
                vec![asked(), ("follow-up-sent", none())],
                "new",
                "sent",
                "sent",
            ),
            (vec![asked(), outcome("sent")], "new", "sent", "sent"),
            (
                vec![asked(), outcome("failed")],
                "new",
                "requested",
                "failed",
            ),
            (
                vec![asked(), outcome("suppressed")],
                "new",
                "cancelled",
                "suppressed",
            ),
            (
                vec![
                    asked(),
                    outcome("sent"),
                    ("follow-up-outcome-recorded", none()),
                ],
                "new",
                "completed",
                "sent",
            ),
            (
                vec![asked(), found("no-action")],
                "actioned",
                "requested",
                "pending",
            ),
            (
                vec![asked(), found("spam")],
                "actioned",
                "cancelled",
                "pending",
            ),
            (
                vec![asked(), ("follow-up-consent-withdrawn", none())],
                "new",
                "cancelled",
                "pending",
            ),
            (
                vec![("response-redacted", none())],
                "actioned",
                "cancelled",
                "suppressed",
            ),
            (
                vec![asked(), outcome("sent"), ("response-redacted", none())],
                "actioned",
                "cancelled",
                "sent",
            ),
            (
                vec![found("no-action"), ("closed", none())],
                "closed",
                "not-requested",
                "not-requested",
            ),
            (
                vec![
                    asked(),
                    found("duplicate"),
                    ("closed", none()),
                    ("reopened", none()),
                ],
                "triaged",
                "not-requested",
                "pending",
            ),
            (
                vec![
                    ("work-item-linked", none()),
                    ("work-item-unlinked", none()),
                    ("attention-requested", none()),
                    ("attention-delivery-outcome-recorded", none()),
                ],
                "new",
                "not-requested",
                "not-requested",
            ),
        ] {
            let told = after(&events).told();
            assert_eq!(told["status"], status, "{events:?}");
            assert_eq!(told["followUpStatus"], follow_up, "{events:?}");
            assert_eq!(told["followUpDeliveryStatus"], delivery, "{events:?}");
        }
        let taken = after(&[
            ("assigned", json!({ "ownerId": "usr_9" })),
            ("priority-set", json!({ "priority": "low" })),
            ("due-date-set", json!({ "dueAt": AT })),
        ]);
        assert_eq!(
            (&taken.owner, &taken.priority, &taken.due),
            (&json!("usr_9"), &json!("low"), &json!(AT))
        );
        let left = after(&[
            ("assigned", json!({ "ownerId": "usr_9" })),
            ("unassigned", none()),
        ]);
        assert_eq!(left.owner, Value::Null);
    }

    #[test]
    fn a_history_nobody_writes_is_no_case() {
        let (first, open) = ("customer-feedback.case.opened", opened());
        let none = json!({});
        assert_eq!(
            Case::of([(first, &open)].into_iter()),
            Ok(Case::opened(&open).unwrap())
        );
        for history in [vec![], vec![("customer-feedback.case.triaged", &none)]] {
            assert_eq!(
                refusal(Case::of(history.into_iter())),
                (404, "case-not-found".into())
            );
        }
        for history in [
            vec![(first, &none)],
            vec![(first, &open), ("customer-feedback.case.parked", &none)],
            vec![
                (first, &open),
                ("customer-feedback.survey.submitted", &none),
            ],
        ] {
            assert_eq!(Case::of(history.into_iter()), Err(unknown().into()));
        }
    }

    #[test]
    fn a_follow_up_is_asked_for_once_and_with_consent() {
        let maker = maker();
        let ask = |case: &Case, body: Value| request(case, &body, &maker);
        let good = || json!({ "consentVersion": VERSION });
        let triaged = after(&[("triaged", json!({}))]);
        let events = ask(&triaged, good()).unwrap();
        let [event] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(event.kind, REQUESTED);
        let wanted = json!({
            "eventSchemaVersion": 1,
            "caseId": "fbcase_1",
            "consentVersion": VERSION,
            "recipientAccountId": "acc_1",
            "channel": "web",
            "templateVersion": 1,
            "actorId": "usr_1",
            "actedAt": AT,
        });
        assert_eq!(event.payload, wanted);
        let more = json!({ "consentVersion": VERSION, "channel": "sms", "templateVersion": 3 });
        let events = ask(&triaged, more).unwrap();
        assert_eq!(events[0].payload["channel"], "sms");
        assert_eq!(events[0].payload["templateVersion"], 3);

        let not_now = || (409, "invalid-transition".to_owned());
        let without = || (409, "follow-up-not-consented".to_owned());
        assert_eq!(refusal(ask(&after(&[]), good())), not_now());
        for body in [
            json!({}),
            json!([]),
            json!("x"),
            json!({ "consentVersion": 1 }),
        ] {
            assert_eq!(refusal(ask(&triaged, body)), without());
        }
        let channel = json!({ "consentVersion": VERSION, "channel": "post" });
        assert_eq!(
            refusal(ask(&triaged, channel)),
            (422, "invalid-field".into())
        );
        for template in [json!("3"), json!(1.5), json!(0), json!(1e10), json!([1])] {
            let body = json!({ "consentVersion": VERSION, "templateVersion": template });
            assert_eq!(refusal(ask(&triaged, body)), (422, "invalid-field".into()));
        }
        let asked = after(&[("triaged", json!({})), ("follow-up-requested", json!({}))]);
        assert_eq!(refusal(ask(&asked, good())), not_now());
        assert_eq!(refusal(ask(&after(&[found("spam")]), good())), not_now());
        assert!(ask(&after(&[found("no-action")]), good()).is_ok());

        for (name, value) in [
            ("status", json!("withdrawn")),
            ("grantedAt", Value::Null),
            ("statement", json!("")),
            ("subjectAccountId", json!("")),
            ("purpose", json!("marketing")),
            ("applicability", json!("always")),
        ] {
            let mut case = triaged.clone();
            case.consent.insert(name.into(), value);
            assert_eq!(refusal(ask(&case, good())), without(), "{name}");
        }
        let mut early = triaged.clone();
        early.consent.remove("grantedAt");
        assert!(ask(&early, good()).is_ok());
    }

    #[test]
    fn a_closed_case_is_opened_again_and_shown_to_someone() {
        let maker = maker();
        assert_eq!(
            refusal(open_again(&after(&[found("no-action")]), &maker)),
            (409, "invalid-transition".into())
        );
        let owner = ("assigned", json!({ "ownerId": "usr_9" }));
        let closed = after(&[owner, found("no-action"), ("closed", json!({}))]);
        let events = open_again(&closed, &maker).unwrap();
        let kinds: Vec<_> = events.iter().map(|event| event.kind).collect();
        assert_eq!(kinds, [REOPENED, RAISED]);
        let own = json!({
            "eventSchemaVersion": 1, "caseId": "fbcase_1", "actorId": "usr_1", "actedAt": AT,
        });
        assert_eq!(events[0].payload, own);
        let wanted = json!({
            "eventSchemaVersion": 1,
            "caseId": "fbcase_1",
            "attentionId": format!("fbcase_1:reopened:{AT}"),
            "reason": "reopened",
            "ruleVersion": "low-score-v1",
            "rating": 2,
            "priority": "high",
            "ownerId": "usr_9",
            "dueAt": null,
            "adminHref": "/support/customer-feedback/attention",
            "actorId": "usr_1",
            "actedAt": AT,
        });
        assert_eq!(events[1].payload, wanted);
    }
}
