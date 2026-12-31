//! The accounts whose activity stands out, and what staff do about one. `risk-alerts/api/http.ts` and `runtime.ts`
//! with `risk-alerts/read-model/queries.ts`.

use crate::{
    actions::{self, Action, Late, Recorded, Stop, Wish, moment, seen},
    list::{List, counted, not_found},
    saying::{Maker, event},
};
use chase_sets_api_mounts::{Answer, Failed, Query, rows};
use chase_sets_event_store::{NewEvent, Pool, Type, column, is_id, now};
use chase_sets_policy_documents as documents;
use chase_sets_projection_runner::js;
use chase_sets_settlement_payout_review_hold::{Decider, Decision, LONGEST_REASON, Source, Told};
use http::StatusCode;
use serde_json::{Value, json};

pub const NOT_FOUND: &str =
    "This alert isn't in the queue any more. Go back to Risk Alerts and open it from the list.";

const ALERTS: List = List {
    table: "platform_operations_risk_alert_queue_pages",
    columns: "alert_id, account_id, alert_kind, status, severity, manual_payout_review_candidate, \
        evidence, threshold, first_triggered_at::text AS first_triggered_at, \
        last_triggered_at::text AS last_triggered_at, last_action, \
        last_action_at::text AS last_action_at, last_action_note, last_action_by_user_id, \
        updated_at::text AS updated_at",
    rows: "TRUE",
    order: "CASE WHEN status = 'needs-review' THEN 0 ELSE 1 END, \
        CASE WHEN severity = 'high' THEN 0 ELSE 1 END, last_triggered_at DESC, alert_id ASC",
    filters: &[("status", "status"), ("alertKind", "alert_kind")],
};

/// `GET /risk-alerts`
pub async fn list(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    ALERTS.page(db, query, ALERTS.rows).await
}

/// `GET /risk-alerts/{alertId}`
pub async fn detail(db: &Pool, id: &str) -> Result<Answer, Failed> {
    let alert = ALERTS.one(db, ALERTS.columns, &[("alert_id", id)]).await?;
    let told = alert.map(|alert| Answer::ok(Value::Object(alert)));
    Ok(told.unwrap_or_else(|| not_found(NOT_FOUND)))
}

/// `GET /risk-alerts/metrics`
pub async fn metrics(db: &Pool) -> Result<Answer, Failed> {
    let sql = "SELECT count(*) AS total, count(*) FILTER (WHERE status = 'needs-review') AS open, \
            count(*) FILTER (WHERE manual_payout_review_candidate) AS candidates \
        FROM platform_operations_risk_alert_queue_pages";
    let rows = rows::all(db, sql, &[]).await?;
    let count = |column| counted(rows.first(), column);
    Ok(Answer::ok(json!({
        "total_count": count("total")?,
        "needs_review_count": count("open")?,
        "manual_payout_review_candidate_count": count("candidates")?,
    })))
}

const ACTED: &str = "platform-operations.risk-alert.action-recorded";
/// What the ids of these actions begin with.
const KIND: &str = "raa";
/// Asks Settlement to hold the account's payouts.
pub const REVIEW: &str = "request-manual-payout-review";
pub const ACKNOWLEDGE: &str = "acknowledge";
/// What asking for that takes besides the queue.
pub const HOLDS_MANAGE: &str = "payout-review-holds.manage";
pub const NO_HOLDS: &str = "You don't have permission to hold this account's payouts. Ask someone who does to \
    request the review.";
/// Somebody else decided about the hold each time.
pub const HOLD_CHANGED: &str = "This account's payout hold changed at the same moment. Check the alert, then choose \
    the action again.";

/// How far the queue has read the actions.
pub const CHECKPOINT: &str = "risk-alert-queue-projection:platform-operations:v1";
const READ: &str =
    "SELECT last_global_position FROM event_subscription_checkpoints WHERE checkpoint_key = $1";
const LATEST: &str = "SELECT last_action_at::text FROM platform_operations_risk_alert_queue_pages \
    WHERE alert_id = $1";

/// `RiskAlertActionRejectionCode`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    InvalidRequest,
    AlertNotFound,
    ActionNotAllowed,
    NoteTooLong,
    OwnAccount,
    AccountsUnread,
    ActionIdReused,
    ActionOutdated,
}

#[cfg(test)]
pub const REFUSALS: [Refusal; 8] = [
    Refusal::InvalidRequest,
    Refusal::AlertNotFound,
    Refusal::ActionNotAllowed,
    Refusal::NoteTooLong,
    Refusal::OwnAccount,
    Refusal::AccountsUnread,
    Refusal::ActionIdReused,
    Refusal::ActionOutdated,
];

impl From<Late> for Refusal {
    fn from(late: Late) -> Self {
        match late {
            Late::IdReused => Self::ActionIdReused,
            Late::Outdated => Self::ActionOutdated,
        }
    }
}

impl Refusal {
    /// The reason, and what staff read of it.
    pub const fn told(self) -> (&'static str, &'static str) {
        match self {
            Self::InvalidRequest => (
                "invalid-request",
                "The request was incomplete. Reload the page and choose the action again.",
            ),
            Self::AlertNotFound => ("alert-not-found", NOT_FOUND),
            Self::ActionNotAllowed => (
                "action-not-allowed",
                "This alert doesn't qualify for a manual payout review. Acknowledge it instead.",
            ),
            Self::NoteTooLong => (
                "note-too-long",
                "The note is too long for a payout review. Shorten it to 500 characters or fewer, then choose \
                the action again.",
            ),
            Self::OwnAccount => (
                "own-account",
                "You belong to this account, so you can't hold its payouts. Ask someone who doesn't to request \
                the review.",
            ),
            Self::AccountsUnread => (
                "accounts-unread",
                "We couldn't check which accounts you belong to, so nothing was saved. Try again in a few \
                minutes.",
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

    /// `rejectionAnswer`
    fn answer(self) -> Answer {
        let (reason, message) = self.told();
        let (status, code) = match self {
            Self::AlertNotFound => (StatusCode::NOT_FOUND, "not_found"),
            Self::ActionOutdated => (StatusCode::CONFLICT, "action_outdated"),
            Self::OwnAccount => (StatusCode::FORBIDDEN, "authorization_forbidden"),
            Self::AccountsUnread => (
                StatusCode::SERVICE_UNAVAILABLE,
                "operator_accounts_unavailable",
            ),
            _ => (StatusCode::BAD_REQUEST, "validation_failed"),
        };
        let error = json!({ "code": code, "reason": reason, "message": message });
        Answer::new(status, json!({ "error": error }))
    }
}

/// `normalizeActionBody`: what else a body holds is not looked at, and a note that is no text is none.
fn asked(body: Option<&Value>) -> Option<(String, Option<String>)> {
    let body = body?.as_object()?;
    let action = body.get("action")?.as_str()?;
    if ![REVIEW, ACKNOWLEDGE].contains(&action) {
        return None;
    }
    let note = body.get("note").and_then(Value::as_str).map(js::trim);
    let note = note.filter(|note| !note.is_empty()).map(str::to_owned);
    Some((action.to_owned(), note))
}

fn wanted(body: Option<&Value>, id: Option<String>, shown: Option<&str>) -> Option<Wish> {
    let (action, note) = asked(body)?;
    let is_well = id.as_deref().is_none_or(|id| is_id(KIND, id));
    is_well.then_some(Wish {
        action,
        note,
        id,
        seen: seen(shown).ok()?,
    })
}

/// What a request says of itself.
pub struct Said<'a> {
    pub alert: &'a str,
    pub body: Option<Value>,
    /// The id the page gave the action, and the latest action it showed.
    pub id: Option<String>,
    pub shown: Option<String>,
    pub may_hold: bool,
}

/// `POST /risk-alerts/{alertId}/actions`
pub async fn act(
    db: &Pool,
    said: Said<'_>,
    decider: Decider<'_>,
    maker: &Maker,
) -> Result<Answer, Failed> {
    let wish = wanted(said.body.as_ref(), said.id, said.shown.as_deref());
    let Some(wish) = wish else {
        return Ok(Refusal::InvalidRequest.answer());
    };
    if wish.action == REVIEW && !said.may_hold {
        return Ok(Answer::error(
            StatusCode::FORBIDDEN,
            "authorization_forbidden",
            NO_HOLDS,
        ));
    }
    let alerting = Alerting {
        db,
        decider,
        alert: said.alert,
        wish: &wish,
        operator: maker.operator(),
    };
    match actions::record(db, &alerting, &wish, maker).await {
        Ok(told) => Ok(Answer::ok(told)),
        Err(Stop::Refused(refusal)) => Ok(refusal.answer()),
        Err(Stop::Overtaken) => Ok(Answer::error(
            StatusCode::CONFLICT,
            "conflict",
            HOLD_CHANGED,
        )),
        // The hold may have been placed, so this is no refusal.
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// An action on an alert, by who takes it.
struct Alerting<'a> {
    db: &'a Pool,
    decider: Decider<'a>,
    alert: &'a str,
    wish: &'a Wish,
    operator: &'a str,
}

impl Action for Alerting<'_> {
    type Refusal = Refusal;
    const KIND: &'static str = KIND;

    fn stream(&self) -> String {
        format!("platform-operations.risk-alert-{}", self.alert)
    }

    /// `hasUnseenAlertAction`
    async fn is_behind(&self, actions: &[Recorded], seen: i64) -> Result<bool, Failed> {
        let last = match unseen(actions, seen) {
            Unseen::No => return Ok(false),
            Unseen::Yes => return Ok(true),
            Unseen::After(last) => last,
        };
        // The checkpoint is read first: the row read after it has all that it covers.
        let mut session = self.db.session().await?;
        let rows = session.query(READ, &[(&CHECKPOINT, Type::TEXT)]).await?;
        let read: Option<i64> = rows.first().map(|row| column(row, 0)).transpose()?;
        if read.is_none_or(|read| read < last) {
            return Ok(true);
        }
        let rows = session.query(LATEST, &[(&self.alert, Type::TEXT)]).await?;
        let latest: Option<Option<String>> = rows.first().map(|row| column(row, 0)).transpose()?;
        let latest = match latest.flatten() {
            Some(at) => moment(&at)?,
            None => Some(i64::MIN),
        };
        Ok(latest != Some(seen))
    }

    async fn ready(&self, id: &str) -> Result<Vec<NewEvent>, Stop<Refusal>> {
        let columns = "account_id, manual_payout_review_candidate";
        let named = [("alert_id", self.alert)];
        let alert = ALERTS.one(self.db, columns, &named).await?;
        let alert = alert.ok_or(Stop::Refused(Refusal::AlertNotFound))?;
        if self.wish.action == REVIEW {
            if alert.get("manual_payout_review_candidate") != Some(&Value::Bool(true)) {
                return Err(Stop::Refused(Refusal::ActionNotAllowed));
            }
            let account = alert.get("account_id").and_then(Value::as_str);
            self.hold(account.ok_or_else(rows::unread)?).await?;
        }
        let action = json!({
            "actionId": id,
            "alertId": self.alert,
            "action": self.wish.action,
            "note": self.wish.note,
            "operatorUserId": self.operator,
            "recordedAt": now(),
        });
        Ok(vec![event(ACTED, action)])
    }

    fn acts_first(&self) -> bool {
        self.wish.action == REVIEW
    }
}

impl Alerting<'_> {
    /// `placeRiskAlertHold`: Settlement holds the account's payouts, unless it does so already.
    async fn hold(&self, account: &str) -> Result<(), Stop<Refusal>> {
        let reason = match &self.wish.note {
            Some(note) => note.clone(),
            None => format!("Risk alert {}", self.alert),
        };
        if js::length(&reason) > LONGEST_REASON {
            return Err(Stop::Refused(Refusal::NoteTooLong));
        }
        let words = json!({ "reason": reason, "sourceReference": self.alert });
        let told = self
            .decider
            .decide(account, Decision::Place, Source::RiskAlert, &words);
        match told.await {
            Ok(Told::Placed(_) | Told::Released(_) | Told::Unchanged(_)) => Ok(()),
            Ok(Told::OwnAccount) => Err(Stop::Refused(Refusal::OwnAccount)),
            Ok(Told::AccountsUnread) => Err(Stop::Refused(Refusal::AccountsUnread)),
            Err(documents::Stop::Overtaken) => Err(Stop::Overtaken),
            Err(documents::Stop::Refused(message)) => Err(Failed(message).into()),
            Err(documents::Stop::Failed(failed)) => Err(failed.into()),
        }
    }
}

/// Whether an alert has an action its page did not show, as far as its stream tells.
#[derive(Debug, PartialEq)]
enum Unseen {
    No,
    Yes,
    /// The stream lacks the action the page showed and has a later one. Then it depends on whether the queue has
    /// read as far as this one and still shows what the page does.
    After(i64),
}

/// The queue shows the action that comes last in the stream, whatever its time.
fn unseen(actions: &[Recorded], seen: i64) -> Unseen {
    let Some(last) = actions.last() else {
        return Unseen::No;
    };
    match actions.iter().rposition(|action| action.at == Some(seen)) {
        Some(shown) if shown + 1 == actions.len() => Unseen::No,
        Some(_) => Unseen::Yes,
        None if actions.iter().any(|action| action.at > Some(seen)) => Unseen::After(last.position),
        None => Unseen::No,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_body_names_one_of_two_actions() {
        let some =
            |action: &str, note: Option<&str>| Some((action.into(), note.map(str::to_owned)));
        for (body, wanted) in [
            (json!({ "action": REVIEW }), some(REVIEW, None)),
            (
                json!({ "action": ACKNOWLEDGE, "note": " \u{feff}Seen. ", "more": 1 }),
                some(ACKNOWLEDGE, Some("Seen.")),
            ),
            (
                json!({ "action": ACKNOWLEDGE, "note": " " }),
                some(ACKNOWLEDGE, None),
            ),
            (
                json!({ "action": ACKNOWLEDGE, "note": ["a"] }),
                some(ACKNOWLEDGE, None),
            ),
            (json!({ "action": " acknowledge" }), None),
            (json!({ "action": [ACKNOWLEDGE] }), None),
            (json!({ "note": "a" }), None),
            (json!([ACKNOWLEDGE]), None),
            (json!(null), None),
        ] {
            assert_eq!(asked(Some(&body)), wanted, "{body}");
        }
        assert_eq!(asked(None), None);
    }

    #[test]
    fn a_page_gives_its_action_an_id_of_an_alert_s_actions() {
        let body = json!({ "action": ACKNOWLEDGE });
        for (id, shown, is_well) in [
            (None, None, true),
            (
                Some("raa_01ARZ3NDEKTSV4RRFFQ69G5FAV"),
                Some("\"none\""),
                true,
            ),
            (Some("rca_01ARZ3NDEKTSV4RRFFQ69G5FAV"), None, false),
            (Some(""), None, false),
            (None, Some("none"), false),
        ] {
            let told = wanted(Some(&body), id.map(str::to_owned), shown);
            assert_eq!(told.is_some(), is_well, "{id:?} {shown:?}");
        }
    }

    #[test]
    fn what_a_page_did_not_show_comes_later_in_the_stream() {
        let after = Unseen::After;
        for (times, seen, told) in [
            (&[][..], i64::MIN, Unseen::No),
            (&[Some(5)], 5, Unseen::No),
            (&[Some(5), Some(7)], 5, Unseen::Yes),
            // Later in the stream, and earlier by its server's clock.
            (&[Some(7), Some(5)], 7, Unseen::Yes),
            (&[Some(5), Some(6), Some(5)], 5, Unseen::No),
            // The page showed one that the stream does not hold.
            (&[Some(5)], i64::MIN, after(1)),
            (&[Some(7), Some(5)], 6, after(2)),
            (&[Some(5), Some(7)], 8, Unseen::No),
            (&[None], i64::MIN, Unseen::No),
        ] {
            let actions = times.iter().zip(1..);
            let actions = actions.map(|(at, position)| Recorded { at: *at, position });
            let actions: Vec<Recorded> = actions.collect();
            assert_eq!(unseen(&actions, seen), told, "{times:?} {seen}");
        }
    }

    #[test]
    fn a_refusal_says_why_and_what_to_do() {
        for (refusal, status, code) in [
            (Refusal::InvalidRequest, 400, "validation_failed"),
            (Refusal::AlertNotFound, 404, "not_found"),
            (Refusal::NoteTooLong, 400, "validation_failed"),
            (Refusal::OwnAccount, 403, "authorization_forbidden"),
            (
                Refusal::AccountsUnread,
                503,
                "operator_accounts_unavailable",
            ),
            (Refusal::ActionIdReused, 400, "validation_failed"),
            (Refusal::ActionOutdated, 409, "action_outdated"),
        ] {
            let told = refusal.answer();
            let error = &told.body["error"];
            assert_eq!(
                (told.status.as_u16(), &error["code"]),
                (status, &json!(code))
            );
            assert_eq!(error["reason"], refusal.told().0);
        }
    }
}
