//! What staff do about something that was reported: the `POST` routes of `reported-content/api/http.ts`,
//! with `reported-content/api/runtime.ts`, `acknowledgement.ts`, `contracts.ts` and
//! `runtime-support/operator-action.ts`.

use crate::{
    NAME,
    saying::{BEHIND, MOST, Maker, event},
};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{
    Append, Expected, NewEvent, Pool, Session, StoreError, Stored, Type, append, column, create_id,
    is_id, now, read_stream,
};
use chase_sets_projection_runner::{js, time};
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
/// `MAX_ATTEMPTS`
const TRIES: usize = 8;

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

/// Why nothing was done.
#[derive(Clone, Debug, PartialEq)]
enum Stop {
    Refused(Refusal),
    /// Another writer was first, and nobody asked to look again.
    Overtaken,
    Failed(Failed),
}

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            error => Self::Failed(error.into()),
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

/// `Date.parse`. None for what is no time.
fn moment(text: &str) -> Result<Option<i64>, Failed> {
    match time::parse(text) {
        time::Parsed::Ms(at) => Ok(Some(at)),
        time::Parsed::NaN => Ok(None),
        time::Parsed::Unknown => Err(Failed("a stored time is in no form anybody writes".into())),
    }
}

/// `Date.parse(String(event.payload.recordedAt))` and the like.
fn time_of(event: &Stored, name: &str) -> Result<Option<i64>, Failed> {
    match &event.payload[name] {
        Value::Null => Ok(None),
        Value::String(text) => moment(text),
        _ => Err(Failed("a stored time is no text".into())),
    }
}

fn text_of(event: &Stored, name: &str) -> Result<String, Failed> {
    let text = event.payload[name].as_str().map(str::to_owned);
    text.ok_or_else(|| Failed("a stored event lacks what it is asked for".into()))
}

async fn store(
    session: &mut Session,
    stream: &str,
    expected: Expected,
    maker: &Maker,
    events: &[NewEvent],
) -> Result<(), StoreError> {
    let appending = Append {
        stream,
        expected,
        context: &maker.context,
        events,
    };
    let stored = append(session, appending).await?;
    maker.commits.record(NAME, &stored);
    Ok(())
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

/// `readSeenAction`: when the latest action a page showed was recorded. A page that showed none saw what
/// is before every time.
fn seen(header: Option<&str>) -> Result<Option<i64>, Refusal> {
    let Some(header) = header else {
        return Ok(None);
    };
    let inner = header.strip_prefix('"');
    let inner = inner.and_then(|rest| rest.strip_suffix('"'));
    match inner {
        Some("none") => Ok(Some(i64::MIN)),
        Some(text) if tells_seconds(text) => match time::parse(text) {
            time::Parsed::Ms(at) => Ok(Some(at)),
            _ => Err(Refusal::InvalidRequest),
        },
        _ => Err(Refusal::InvalidRequest),
    }
}

/// Whether a text begins like `2026-12-29T10:00:00`, with a space for the `T` or without.
fn tells_seconds(text: &str) -> bool {
    let shape = b"0000-00-00T00:00:00";
    let fits = |(wanted, given): (&u8, &u8)| match wanted {
        b'0' => given.is_ascii_digit(),
        b'T' => matches!(given, b'T' | b' '),
        mark => given == mark,
    };
    text.len() >= shape.len() && shape.iter().zip(text.as_bytes()).all(fits)
}

/// What staff want done, as far as the request alone can tell that it may be.
#[derive(Debug, PartialEq)]
struct Wish {
    action: String,
    note: Option<String>,
    /// The id its page gave it.
    id: Option<String>,
    seen: Option<i64>,
}

impl Wish {
    fn of(
        target: Target<'_>,
        body: Option<&Value>,
        id: Option<String>,
        shown: Option<&str>,
    ) -> Result<Self, Refusal> {
        let (action, note) = asked(body)?;
        if id.as_deref().is_some_and(|id| !is_id(KIND, id)) {
            return Err(Refusal::InvalidRequest);
        }
        let seen = seen(shown)?;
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
        Ok(Self {
            action,
            note,
            id,
            seen,
        })
    }

    /// The action, and for a listing that is taken down what tells the marketplace.
    fn events(&self, target: Target<'_>, id: &str, operator: &str) -> Result<Vec<NewEvent>, Stop> {
        let at = now();
        if operator.is_empty() || js::trim(operator) != operator {
            return Err(Failed("whoever acts has no id".into()).into());
        }
        let action = json!({
            "actionId": id,
            "targetType": target.kind,
            "targetId": target.id,
            "action": self.action,
            "note": self.note,
            "operatorUserId": operator,
            "recordedAt": at,
        });
        let mut events = vec![event(ACTED, action)];
        if target.kind == "listing" && self.action == "unlist" {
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

    /// When this action was recorded already. Its id may not name another one.
    fn recorded(
        &self,
        history: &[Stored],
        id: &str,
        maker: &Maker,
    ) -> Result<Option<String>, Stop> {
        let named = |event: &&Stored| event.payload["actionId"].as_str() == Some(id);
        let recorded: Vec<Stored> = history.iter().filter(named).cloned().collect();
        let Some(first) = recorded.first() else {
            return Ok(None);
        };
        let is = |name: &str, value: Option<&str>| match first.payload.get(name) {
            Some(Value::Null) => value.is_none(),
            Some(Value::String(text)) => value == Some(text),
            _ => false,
        };
        let is_same = is("action", Some(&self.action))
            && is("note", self.note.as_deref())
            && is("operatorUserId", Some(maker.operator()));
        if !is_same {
            return Err(Refusal::ActionIdReused.into());
        }
        let at = text_of(first, "recordedAt")?;
        // A read after a repeat waits for the first one too.
        maker.commits.record(NAME, &recorded);
        Ok(Some(at))
    }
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
    let wish = Wish::of(target, body, id, shown).map_err(Stop::from);
    let done = match wish {
        Ok(wish) => done(db, target, &wish, maker).await,
        Err(stop) => Err(stop),
    };
    answered(done)
}

/// `recordOperatorAction`: an action is recorded once for the id its page gave it, also when it is sent again
/// after a lost answer or twice at once.
async fn done(db: &Pool, target: Target<'_>, wish: &Wish, maker: &Maker) -> Result<Value, Stop> {
    let id = wish.id.clone().unwrap_or_else(|| create_id(KIND));
    let stream = target.stream();
    let mut session = db.session().await.map_err(Failed::from)?;
    let told = |at: &str| json!({ "id": id, "recordedAt": at });
    if wish.id.is_none() && wish.seen.is_none() {
        let events = ready(&mut session, target, wish, &id, maker).await?;
        store(&mut session, &stream, Expected::Any, maker, &events).await?;
        return Ok(told(&at_of(&events)?));
    }
    let mut prepared = None;
    for _ in 0..TRIES {
        let history = read_stream(&mut session, &stream, MOST)
            .await
            .map_err(Failed::from)?;
        if let Some(at) = wish.recorded(&history, &id, maker)? {
            return Ok(told(&at));
        }
        if let Some(seen) = wish.seen {
            let actions = history.iter();
            let actions = actions.filter(|event| event.kind.ends_with(".action-recorded"));
            let actions = actions.map(|event| time_of(event, "recordedAt"));
            if has_unseen(&actions.collect::<Result<Vec<_>, _>>()?, seen) {
                return Err(Refusal::ActionOutdated.into());
            }
        }
        // Checked and dated once, however often another writer is first.
        let events = match &prepared {
            Some(events) => events,
            None => prepared.insert(ready(&mut session, target, wish, &id, maker).await?),
        };
        let expected = Expected::Version(history.len() as i64);
        match store(&mut session, &stream, expected, maker, events).await {
            Err(StoreError::Conflict) => {}
            stored => {
                stored?;
                return Ok(told(&at_of(events)?));
            }
        }
    }
    Err(Failed("others were first each time an action was to be stored".into()).into())
}

async fn ready(
    session: &mut Session,
    target: Target<'_>,
    wish: &Wish,
    id: &str,
    maker: &Maker,
) -> Result<Vec<NewEvent>, Stop> {
    match target.queued(session).await? {
        Some(_) => wish.events(target, id, maker.operator()),
        None => Err(Refusal::TargetNotQueued.into()),
    }
}

fn at_of(events: &[NewEvent]) -> Result<String, Failed> {
    let at = events
        .first()
        .and_then(|event| event.payload["recordedAt"].as_str());
    at.map(str::to_owned)
        .ok_or_else(|| Failed("an action has no time".into()))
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
        Wish::of(target, Some(&body), None, None)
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

    /// The expected times are Node 24's.
    #[test]
    fn a_page_names_the_action_it_showed() {
        for (header, at) in [
            ("\"none\"", i64::MIN),
            ("\"2026-12-29T10:00:00.123Z\"", 1_798_538_400_123),
            ("\"2026-12-29 10:00:00.123456+00\"", 1_798_538_400_123),
            ("\"2026-12-29 10:00:00+00\"", 1_798_538_400_000),
        ] {
            assert_eq!(seen(Some(header)), Ok(Some(at)), "{header}");
        }
        assert_eq!(seen(None), Ok(None));
        for header in [
            "",
            "none",
            "\"\"",
            "\"",
            "*",
            "W/\"none\"",
            "\"None\"",
            "\"2026-12-29\"",
            "\"2026-13-29T10:00:00Z\"",
            "\"2026-12-29T10:00:00Z\", \"none\"",
            "\"29 December 2026 10:00:00\"",
            "\"+002026-12-29T10:00:00Z\"",
            "\"2026-12-29t10:00:00Z\"",
        ] {
            assert_eq!(seen(Some(header)), Err(Refusal::InvalidRequest), "{header}");
        }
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
            let told = Wish::of(LISTING, Some(&body), id.map(str::to_owned), shown);
            assert_eq!(told.is_ok(), is_well, "{id:?} {shown:?}");
        }
    }

    #[test]
    fn a_listing_that_is_taken_down_is_told_to_the_marketplace() {
        let kinds = |target, action: &str, operator: &str| {
            let wish = wish(target, json!({ "action": action, "note": "One." })).unwrap();
            let events = wish.events(target, ID, operator)?;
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
