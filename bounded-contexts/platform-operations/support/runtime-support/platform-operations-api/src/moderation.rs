//! What staff do about something that was reported: the `POST` routes of `reported-content/api/http.ts`,
//! with `reported-content/api/runtime.ts`, `acknowledgement.ts`, `contracts.ts` and
//! `runtime-support/operator-action.ts`.

use crate::{
    NAME,
    actions::{self, Action, Late, Recorded, TRIES, Wish, moment, seen, store, text_of, time_of},
    saying::{BEHIND, MOST, Maker, event},
};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{
    Expected, NewEvent, Pool, Session, StoreError, Type, column, is_id, now, read_stream,
};
use chase_sets_projection_runner::js;
use chase_sets_reported_content_facts::{account_id, action_status, listing_id, user_id};
use http::StatusCode;
use serde_json::{Value, json};

/// A row without a report only holds an action until its report comes.
const QUEUED: &str = "SELECT response_open IS TRUE, \
        COALESCE(response_started_at, first_reported_at)::text \
    FROM platform_operations_reported_content_queue_pages \
    WHERE target_type = $1 AND target_id = $2 AND report_count > 0";

const ACTED: &str = "platform-operations.reported-content.action-recorded";
const REMOVED: &str = "platform-operations.reported-content.listing-removal-directed";
const TAKEN: &str = "platform-operations.reported-content.acknowledged";
/// What the ids of these actions begin with.
const KIND: &str = "rca";

/// What can be reported.
pub const TARGETS: [&str; 3] = ["listing", "review", "account-profile"];
/// `platformOperationsReportedContentActionsRequiringNote`
pub const NOTED: [&str; 4] = [
    "withdraw-review",
    "redact-review-feedback",
    "withdraw-review-reply",
    "redact-profile-display-name",
];

/// `ReportedContentActionRejectionCode`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    InvalidRequest,
    UnknownTargetType,
    InvalidTargetId,
    UnknownAction,
    ActionNotAllowed,
    NoteRequired,
    TargetNotQueued,
    TargetDisposed,
    InvalidDirective,
    ActionIdReused,
    ActionOutdated,
}

#[cfg(test)]
pub const REFUSALS: [Refusal; 11] = [
    Refusal::InvalidRequest,
    Refusal::UnknownTargetType,
    Refusal::InvalidTargetId,
    Refusal::UnknownAction,
    Refusal::ActionNotAllowed,
    Refusal::NoteRequired,
    Refusal::TargetNotQueued,
    Refusal::TargetDisposed,
    Refusal::InvalidDirective,
    Refusal::ActionIdReused,
    Refusal::ActionOutdated,
];

impl Refusal {
    /// The reason, and what staff read of it.
    pub const fn told(self) -> (&'static str, &'static str) {
        match self {
            Self::InvalidRequest => (
                "invalid-request",
                "The request was incomplete. Reload the page and choose the action again.",
            ),
            Self::UnknownTargetType => (
                "unknown-target-type",
                "Only listings, reviews and account profiles can be acted on here. Open the item from the \
                moderation queue.",
            ),
            Self::InvalidTargetId => (
                "invalid-target-id",
                "This ID isn't one the queue can act on. Open the item from the moderation queue and try \
                again.",
            ),
            Self::UnknownAction => (
                "unknown-action",
                "The queue doesn't know this action. Reload the page and choose one of the actions shown.",
            ),
            Self::ActionNotAllowed => (
                "action-not-allowed",
                "This action isn't available for this kind of item. Choose one of the actions shown on its \
                page.",
            ),
            Self::NoteRequired => (
                "note-required",
                "This action needs a note. Write why you are doing it, then choose the action again.",
            ),
            Self::TargetNotQueued => (
                "target-not-queued",
                "The moderation queue has no report about this, so there is nothing to act on. Open the item \
                from the queue again.",
            ),
            Self::TargetDisposed => (
                "target-disposed",
                "This was already decided, so there is nothing left to acknowledge. Reload the page to see \
                the decision.",
            ),
            Self::InvalidDirective => (
                "invalid-listing-removal-directive",
                "The marketplace couldn't be told to unlist this listing. Nothing was changed. Send the \
                listing's ID to an engineer.",
            ),
            Self::ActionIdReused => (
                "action-id-reused",
                "Another action was already saved from this page. Check what was saved, then choose again if \
                you still want this one.",
            ),
            Self::ActionOutdated => (
                "action-outdated",
                "Someone took another action on this after you opened the page. Read the latest action, then \
                choose again if you still want this one.",
            ),
        }
    }

    /// The page tells an action that came too late with who took the latest one, so that has a code of its own.
    fn answer(self) -> Answer {
        let (reason, message) = self.told();
        let (status, code) = match self {
            Self::ActionOutdated => (StatusCode::CONFLICT, "action_outdated"),
            _ => (StatusCode::BAD_REQUEST, "validation_failed"),
        };
        let error = json!({ "code": code, "reason": reason, "message": message });
        Answer::new(status, json!({ "error": error }))
    }
}

type Stop = actions::Stop<Refusal>;

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<Late> for Refusal {
    fn from(late: Late) -> Self {
        match late {
            Late::IdReused => Self::ActionIdReused,
            Late::Outdated => Self::ActionOutdated,
        }
    }
}

fn answered(told: Result<Value, Stop>) -> Result<Answer, Failed> {
    match told {
        Ok(told) => Ok(Answer::ok(told)),
        Err(Stop::Refused(refusal)) => Ok(refusal.answer()),
        Err(Stop::Overtaken) => Ok(Answer::error(StatusCode::CONFLICT, "conflict", BEHIND)),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// What was reported.
#[derive(Clone, Copy)]
pub struct Target<'a> {
    pub kind: &'a str,
    pub id: &'a str,
}

impl Target<'_> {
    fn stream(&self) -> String {
        let Self { kind, id } = self;
        format!("platform-operations.reported-content-{kind}-{id}")
    }

    /// Whether it waits for an answer, and since when. None where nobody reported it.
    async fn queued(&self, session: &mut Session) -> Result<Option<(bool, String)>, Failed> {
        let named = [(&self.kind as _, Type::TEXT), (&self.id as _, Type::TEXT)];
        let rows = session.query(QUEUED, &named).await?;
        let read = |row| Ok::<_, Failed>((column(row, 0)?, column(row, 1)?));
        rows.first().map(read).transpose()
    }
}

/// `parseActionBody`: a closed body, which names an action somebody knows.
fn asked(body: Option<&Value>) -> Result<(String, Option<String>), Refusal> {
    let body = body.and_then(Value::as_object);
    let body = body.ok_or(Refusal::InvalidRequest)?;
    if body.keys().any(|key| key != "action" && key != "note") {
        return Err(Refusal::InvalidRequest);
    }
    let action = body.get("action").and_then(Value::as_str);
    let action = action.ok_or(Refusal::InvalidRequest)?;
    let note = match body.get("note") {
        None | Some(Value::Null) => None,
        Some(Value::String(note)) => Some(js::trim(note)),
        Some(_) => return Err(Refusal::InvalidRequest),
    };
    if !TARGETS
        .iter()
        .any(|kind| action_status(kind, action).is_some())
    {
        return Err(Refusal::UnknownAction);
    }
    let note = note.filter(|note| !note.is_empty()).map(str::to_owned);
    Ok((action.to_owned(), note))
}

/// What staff want done, as far as the request alone can tell that it may be.
fn wanted(
    target: Target<'_>,
    body: Option<&Value>,
    id: Option<String>,
    shown: Option<&str>,
) -> Result<Wish, Refusal> {
    let (action, note) = asked(body)?;
    if id.as_deref().is_some_and(|id| !is_id(KIND, id)) {
        return Err(Refusal::InvalidRequest);
    }
    let seen = seen(shown).map_err(|_| Refusal::InvalidRequest)?;
    if !TARGETS.contains(&target.kind) {
        return Err(Refusal::UnknownTargetType);
    }
    let is_whole = !target.id.is_empty() && js::trim(target.id) == target.id;
    if !is_whole || (target.kind == "account-profile" && !account_id(target.id)) {
        return Err(Refusal::InvalidTargetId);
    }
    if action_status(target.kind, &action).is_none() {
        return Err(Refusal::ActionNotAllowed);
    }
    if NOTED.contains(&action.as_str()) && note.is_none() {
        return Err(Refusal::NoteRequired);
    }
    Ok(Wish {
        action,
        note,
        id,
        seen,
    })
}

/// The action, and for a listing that is taken down what tells the marketplace.
fn events(
    wish: &Wish,
    target: Target<'_>,
    id: &str,
    operator: &str,
) -> Result<Vec<NewEvent>, Stop> {
    let at = now();
    if operator.is_empty() || js::trim(operator) != operator {
        return Err(Failed("whoever acts has no id".into()).into());
    }
    let action = json!({
        "actionId": id,
        "targetType": target.kind,
        "targetId": target.id,
        "action": wish.action,
        "note": wish.note,
        "operatorUserId": operator,
        "recordedAt": at,
    });
    let mut events = vec![event(ACTED, action)];
    if target.kind == "listing" && wish.action == "unlist" {
        if !listing_id(target.id) || !user_id(operator) {
            return Err(Refusal::InvalidDirective.into());
        }
        let directive = json!({
            "actionId": id,
            "listingId": target.id,
            "operatorUserId": operator,
            "directedAt": at,
        });
        events.push(event(REMOVED, directive));
    }
    Ok(events)
}

/// `hasUnseenModerationAction`: whether something was done that a page which showed the action of `seen` did
/// not show. The queue shows the action that is latest in time, whatever came after it in the stream.
fn has_unseen(actions: &[Option<i64>], seen: i64) -> bool {
    let shown = actions.iter().rposition(|at| *at == Some(seen));
    let after = &actions[shown.map_or(0, |at| at + 1)..];
    after.iter().flatten().any(|at| *at > seen)
}

/// `POST /reported-content/{targetType}/{targetId}/actions`
pub async fn act(
    db: &Pool,
    target: Target<'_>,
    body: Option<&Value>,
    id: Option<String>,
    shown: Option<&str>,
    maker: &Maker,
) -> Result<Answer, Failed> {
    let wish = match wanted(target, body, id, shown) {
        Ok(wish) => wish,
        Err(refusal) => return Ok(refusal.answer()),
    };
    let moderating = Moderating {
        db,
        target,
        wish: &wish,
        operator: maker.operator(),
    };
    answered(actions::record(db, &moderating, &wish, maker).await)
}

/// An action on what was reported, by who takes it.
struct Moderating<'a> {
    db: &'a Pool,
    target: Target<'a>,
    wish: &'a Wish,
    operator: &'a str,
}

impl Action for Moderating<'_> {
    type Refusal = Refusal;
    const KIND: &'static str = KIND;

    fn stream(&self) -> String {
        self.target.stream()
    }

    async fn is_behind(&self, actions: &[Recorded], seen: i64) -> Result<bool, Failed> {
        let times: Vec<Option<i64>> = actions.iter().map(|action| action.at).collect();
        Ok(has_unseen(&times, seen))
    }

    async fn ready(&self, id: &str) -> Result<Vec<NewEvent>, Stop> {
        let mut session = self.db.session().await.map_err(Failed::from)?;
        match self.target.queued(&mut session).await? {
            Some(_) => events(self.wish, self.target, id, self.operator),
            None => Err(Refusal::TargetNotQueued.into()),
        }
    }
}
/// `POST /reported-content/{targetType}/{targetId}/acknowledge`: somebody looks at it. That is said once for
/// each time it was reported anew.
pub async fn acknowledge(db: &Pool, target: Target<'_>, maker: &Maker) -> Result<Answer, Failed> {
    answered(acknowledged(db, target, maker).await)
}

async fn acknowledged(db: &Pool, target: Target<'_>, maker: &Maker) -> Result<Value, Stop> {
    let stream = target.stream();
    let mut session = db.session().await.map_err(Failed::from)?;
    for _ in 0..TRIES {
        let queued = target.queued(&mut session).await?;
        let (is_open, since) = queued.ok_or(Refusal::TargetNotQueued)?;
        let history = read_stream(&mut session, &stream, MOST)
            .await
            .map_err(Failed::from)?;
        let started = moment(&since)?;
        let mut backwards = history.iter().rev();
        let last = match backwards.find(|event| event.kind == ACTED) {
            Some(event) => time_of(event, "recordedAt")?,
            None => None,
        };
        // Neither is after the other where one of them is no time.
        let is_answered = last.is_some() && started.is_some() && last >= started;
        if !is_open || is_answered {
            return Err(Refusal::TargetDisposed.into());
        }
        let started = started.ok_or(Refusal::InvalidRequest)?;
        for event in history.iter().filter(|event| event.kind == TAKEN) {
            if time_of(event, "startedAt")? == Some(started) {
                let at = text_of(event, "acknowledgedAt")?;
                // A read after a repeat waits for the first one too.
                maker.commits.record(NAME, std::slice::from_ref(event));
                return Ok(json!({ "acknowledgedAt": at }));
            }
        }
        if !TARGETS.contains(&target.kind) || js::trim(target.id).is_empty() {
            return Err(Refusal::InvalidRequest.into());
        }
        let at = now();
        let taken = json!({
            "targetType": target.kind,
            "targetId": target.id,
            "operatorUserId": maker.operator(),
            "startedAt": since,
            "acknowledgedAt": at,
        });
        let expected = Expected::Version(history.len() as i64);
        match store(
            &mut session,
            &stream,
            expected,
            maker,
            &[event(TAKEN, taken)],
        )
        .await
        {
            Err(StoreError::Conflict) => {}
            stored => {
                stored?;
                return Ok(json!({ "acknowledgedAt": at }));
            }
        }
    }
    Err(Failed("others were first each time a report was to be taken".into()).into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const LISTING: Target<'static> = Target {
        kind: "listing",
        id: "lst_1",
    };

    fn wish(target: Target<'_>, body: Value) -> Result<Wish, Refusal> {
        wanted(target, Some(&body), None, None)
    }

    #[test]
    fn a_body_names_an_action_and_nothing_else() {
        let told = |body: Value| asked(Some(&body));
        let some = |action: &str, note: Option<&str>| Ok((action.into(), note.map(str::to_owned)));
        for (body, wanted) in [
            (json!({ "action": "dismiss" }), some("dismiss", None)),
            (
                json!({ "action": "dismiss", "note": null }),
                some("dismiss", None),
            ),
            (
                json!({ "action": "unlist", "note": " \u{feff}" }),
                some("unlist", None),
            ),
            (
                json!({ "note": " a ", "action": "unlist" }),
                some("unlist", Some("a")),
            ),
            (json!({ "action": "toString" }), Err(Refusal::UnknownAction)),
            (json!({ "action": " dismiss" }), Err(Refusal::UnknownAction)),
        ] {
            assert_eq!(told(body.clone()), wanted, "{body}");
        }
        for body in [
            json!(null),
            json!([]),
            json!("dismiss"),
            json!({}),
            json!({ "action": null }),
            json!({ "action": ["dismiss"] }),
            json!({ "action": "dismiss", "note": 1 }),
            json!({ "action": "dismiss", "more": null }),
            json!({ "action": "other", "note": false }),
        ] {
            assert_eq!(told(body.clone()), Err(Refusal::InvalidRequest), "{body}");
        }
        assert_eq!(asked(None), Err(Refusal::InvalidRequest));
    }

    #[test]
    fn what_is_wrong_is_told_in_one_order() {
        let account = |id| Target {
            kind: "account-profile",
            id,
        };
        let act = |action: &str| json!({ "action": action });
        for (target, body, refusal) in [
            (
                Target {
                    kind: "offer",
                    id: "",
                },
                act("other"),
                Refusal::UnknownAction,
            ),
            (
                Target {
                    kind: "offer",
                    id: "",
                },
                act("unlist"),
                Refusal::UnknownTargetType,
            ),
            (
                Target {
                    kind: "toString",
                    id: "1",
                },
                act("unlist"),
                Refusal::UnknownTargetType,
            ),
            (
                Target {
                    kind: "listing",
                    id: "",
                },
                act("withdraw-review"),
                Refusal::InvalidTargetId,
            ),
            (
                Target {
                    kind: "listing",
                    id: "lst_1 ",
                },
                act("dismiss"),
                Refusal::InvalidTargetId,
            ),
            (account("usr_1"), act("dismiss"), Refusal::InvalidTargetId),
            (account("acc_1"), act("unlist"), Refusal::ActionNotAllowed),
            (LISTING, act("withdraw-review"), Refusal::ActionNotAllowed),
            (
                account("acc_1"),
                act("redact-profile-display-name"),
                Refusal::NoteRequired,
            ),
        ] {
            assert_eq!(wish(target, body.clone()), Err(refusal), "{body}");
        }
        for (id, shown, is_well) in [
            (Some(ID), Some("\"none\""), true),
            (None, None, true),
            (Some(""), None, false),
            (Some("raa_01ARZ3NDEKTSV4RRFFQ69G5FAV"), None, false),
            (Some(ID), Some("none"), false),
        ] {
            let body = act("dismiss");
            let told = wanted(LISTING, Some(&body), id.map(str::to_owned), shown);
            assert_eq!(told.is_ok(), is_well, "{id:?} {shown:?}");
        }
    }

    #[test]
    fn a_listing_that_is_taken_down_is_told_to_the_marketplace() {
        let kinds = |target, action: &str, operator: &str| {
            let wish = wish(target, json!({ "action": action, "note": "One." })).unwrap();
            let events = events(&wish, target, ID, operator)?;
            Ok::<Vec<_>, Stop>(events.iter().map(|event| event.kind).collect())
        };
        let odd = Target {
            id: "lst_1/2",
            ..LISTING
        };
        assert_eq!(kinds(LISTING, "unlist", "usr_1"), Ok(vec![ACTED, REMOVED]));
        assert_eq!(kinds(LISTING, "dismiss", "usr_1"), Ok(vec![ACTED]));
        assert_eq!(kinds(odd, "dismiss", "usr_1"), Ok(vec![ACTED]));
        let refused = Err(Stop::Refused(Refusal::InvalidDirective));
        assert_eq!(kinds(odd, "unlist", "usr_1"), refused);
        assert_eq!(kinds(LISTING, "unlist", "acc_1"), refused);
        assert!(matches!(
            kinds(LISTING, "dismiss", ""),
            Err(Stop::Failed(_))
        ));
    }

    #[test]
    fn what_a_page_did_not_show_is_later_in_the_stream_and_in_time() {
        for (actions, seen, is_unseen) in [
            (&[][..], i64::MIN, false),
            (&[Some(5)], i64::MIN, true),
            (&[None], i64::MIN, false),
            (&[Some(5)], 5, false),
            (&[Some(5), Some(7)], 5, true),
            // Later in the stream, and earlier by its server's clock.
            (&[Some(5), Some(4)], 5, false),
            (&[Some(7), Some(5)], 5, false),
            (&[Some(5), Some(6), Some(5)], 5, false),
            // The page showed one that the stream does not hold.
            (&[Some(5), Some(7)], 6, true),
            (&[Some(5), Some(7)], 8, false),
        ] {
            assert_eq!(has_unseen(actions, seen), is_unseen, "{actions:?} {seen}");
        }
    }

    #[test]
    fn a_refusal_says_why_and_what_to_do() {
        let told = Refusal::ActionOutdated.answer();
        assert_eq!(told.status, StatusCode::CONFLICT);
        assert_eq!(told.body["error"]["code"], "action_outdated");
        assert_eq!(told.body["error"]["reason"], "action-outdated");
        let told = Refusal::NoteRequired.answer();
        assert_eq!(told.status, StatusCode::BAD_REQUEST);
        assert_eq!(told.body["error"]["code"], "validation_failed");
        assert_eq!(told.body["error"]["reason"], "note-required");
        let sentence =
            "This action needs a note. Write why you are doing it, then choose the action again.";
        assert_eq!(told.body["error"]["message"], sentence);
    }
}
