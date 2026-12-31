//! What became of an attempt, for the party that made it and never read the answer: `lookup` of
//! `participant-runtime.ts`.

use super::{
    ACTIONS, Attempt, History, NO_ACTION, NO_HISTORY, NO_QUERY, NO_TARGET, OUTCOME, Refusal,
    UNREAD, is_id, load,
};
use crate::{
    cases,
    decisions::RESOLVED,
    list::{Row, kept_private},
    saying::{Maker, id_of},
    steps::{
        ACCEPTED, CANCELLED, CLOSED, DECLINED, DISPUTED, ESCALATED, EVIDENCE, OPENED, RESPONSE,
    },
};
use chase_sets_api_mounts::{Answer, Failed, Query, rows};
use chase_sets_event_store::{Pool, Recorded, now};
use chase_sets_support_request_page_runner::value::{Js, is, list, same};
use http::StatusCode;
use serde_json::{Value, json};

const LINES: &str = "support.support-request.affected-line-items-recorded";

/// `GET /support-requests/{id}/participant-attempts/{attemptId}`, and without a request the same of an
/// attempt to open one.
pub async fn find(
    db: &Pool,
    id: Option<&str>,
    attempt: &str,
    query: &Query,
    maker: &Maker,
) -> Answer {
    kept_private(match asked(id, attempt, query, maker) {
        Ok((action, id, attempt)) => {
            let found = outcome(db, action, &id, &attempt, maker).await;
            Answer::ok(found.unwrap_or_else(unfound))
        }
        Err(Refusal(status, code)) => Answer::refused(status, code, None),
    })
}

/// What an attempt that cannot be told of is called.
fn unfound(Refusal(status, code): Refusal) -> Value {
    match status {
        StatusCode::FORBIDDEN | StatusCode::CONFLICT => json!({ "outcome": "not-recorded" }),
        _ if code == NO_HISTORY.1 => json!({ "outcome": "unknown", "reason": code }),
        _ => json!({ "outcome": "unknown", "reason": UNREAD.1 }),
    }
}

/// What was tried, on which request, and the attempt itself.
fn asked(
    id: Option<&str>,
    attempt: &str,
    query: &Query,
    maker: &Maker,
) -> Result<(&'static str, String, Attempt), Refusal> {
    let known = match id {
        None => &["requestHash"][..],
        Some(_) => &["requestHash", "actionKind"],
    };
    let is_known = !query.has_nameless() && query.names().all(|name| known.contains(&name));
    if !is_known || known.iter().any(|name| query.all(name).count() != 1) {
        return Err(NO_QUERY);
    }
    let [opening, others @ ..] = ACTIONS.map(|[name, ..]| name);
    let action = match id {
        None => opening,
        Some(_) => {
            let named = query.get("actionKind");
            let mut others = others.into_iter();
            others.find(|one| Some(*one) == named).ok_or(NO_ACTION)?
        }
    };
    let hash = query.get("requestHash").map(str::to_owned);
    let attempt = Attempt::of(Some(attempt.to_owned()), hash)?;
    let id = match id {
        None => {
            let context = &maker.context;
            let of = json!([context.tenant_id, context.for_account_id, attempt.id]);
            id_of("sup", &of)
        }
        Some(id) if is_id("sup", id) => id.to_owned(),
        Some(_) => return Err(NO_TARGET),
    };
    Ok((action, id, attempt))
}

/// It is committed once the page of the request shows what it left, and is being confirmed until then.
async fn outcome(
    db: &Pool,
    action: &'static str,
    id: &str,
    attempt: &Attempt,
    maker: &Maker,
) -> Result<Value, Refusal> {
    let account = maker.context.for_account_id.as_str();
    let events = {
        let mut session = db.session().await.map_err(|_| UNREAD)?;
        load(&mut session, id, account).await?
    };
    let history = History::of(&events, id).ok_or(NO_HISTORY)?;
    if !events.is_empty() {
        history.role(account)?;
    }
    let Some(done) = history.made(action, attempt, id, maker)? else {
        return Ok(json!({ "outcome": "not-recorded" }));
    };
    let is_shown = is_shown(db, done.facts).await.map_err(|_| UNREAD)?;
    Ok(json!({
        "outcome": if is_shown { "committed" } else { "confirming" },
        "actionKind": action,
        // Nothing was written, so the answer names no write to wait for.
        "result": done.receipt["result"],
    }))
}

async fn is_shown(db: &Pool, facts: &[Recorded]) -> Result<bool, Failed> {
    let first = &facts.first().ok_or_else(rows::unread)?.event;
    let id = first.payload.get("supportRequestId");
    let id = id.and_then(Value::as_str).ok_or_else(rows::unread)?;
    let Some(row) = cases::of_party(db, id, &first.for_account_id).await? else {
        return Ok(false);
    };
    let row = cases::compatible(row, cases::millis(&now())?)?;
    for fact in facts {
        if !shows(&row, &fact.event.kind, &fact.event.payload)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// `isReflected`, of one event.
fn shows(row: &Row, kind: &str, payload: &Value) -> Result<bool, Failed> {
    let column = |name: &str| row.get(name);
    let of = |name: &str| payload.get(name);
    let has = |entries: &str, part: &str, id: &str, status: Option<&str>| -> Result<bool, Failed> {
        let entries = list(column(entries)).map_err(|_| rows::unread())?;
        let own = payload[part].get(id);
        let is_it = |entry: &&Value| {
            same(entry.get(id), own) && status.is_none_or(|status| is(entry.get("status"), status))
        };
        Ok(entries.iter().any(|entry| is_it(&entry)))
    };
    Ok(match kind {
        OPENED => {
            is_same_instant(column("opened_at"), of("openedAt"))
                && same(column("order_id"), of("orderId"))
        }
        EVIDENCE => has("evidence", "evidence", "evidenceId", None)?,
        RESPONSE => has("responses", "response", "responseId", None)?,
        ACCEPTED => has("offers", "offer", "offerId", Some("accepted"))?,
        DECLINED => has("offers", "offer", "offerId", Some("declined"))?,
        ESCALATED => is_same_instant(column("escalated_at"), of("escalatedAt")),
        CANCELLED => {
            is(column("status"), "cancelled") && same(column("cancellation_reason"), of("reason"))
        }
        CLOSED => is_same_instant(column("closed_at"), of("closedAt")),
        RESOLVED => {
            let shown = column("resolution").and_then(|it| it.get("resolvedAt"));
            same(shown, payload["resolution"].get("resolvedAt"))
        }
        LINES => true,
        DISPUTED => is_same_instant(column("return_condition_disputed_at"), of("disputedAt")),
        OUTCOME => {
            let subject = &payload["subject"];
            same(subject.get("entityId"), column("support_request_id"))
        }
        _ => false,
    })
}

/// `isSameInstant`, down to the millisecond. The page has the time as the database writes it.
fn is_same_instant(shown: Js<'_>, told: Js<'_>) -> bool {
    let millis = |time: Js<'_>| cases::millis(time?.as_str()?).ok();
    millis(shown).is_some_and(|shown| millis(told) == Some(shown))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::participants::NO_ATTEMPT;
    use chase_sets_api_mounts::{Caller, Commits};

    const KEY: &str = "0123456789-0123456789_";

    fn maker() -> Maker {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: Vec::new(),
        };
        Maker::new(&caller, None, Commits::default())
    }

    fn named(id: Option<&str>, attempt: &str, query: &str) -> Result<(String, String), Refusal> {
        let query = Query::parse(Some(query));
        let asked = asked(id, attempt, &query, &maker());
        asked.map(|(action, id, _)| (action.to_owned(), id))
    }

    #[test]
    fn a_question_is_closed_and_says_everything_once() {
        let hash = "0".repeat(64);
        let below = |query: &str| named(Some("sup_1"), KEY, query);
        let close = format!("requestHash={hash}&actionKind=close");
        assert_eq!(below(&close), Ok(("close".into(), "sup_1".into())));
        for query in [
            String::new(),
            format!("requestHash={hash}"),
            "actionKind=close".into(),
            format!("{close}&actionKind=close"),
            format!("{close}&more=1"),
            format!("{close}&=1"),
        ] {
            assert_eq!(below(&query), Err(NO_QUERY), "{query}");
        }
        for action in ["", "open-support-request", "toString"] {
            let query = format!("requestHash={hash}&actionKind={action}");
            assert_eq!(below(&query), Err(NO_ACTION), "{action}");
        }
        assert_eq!(below("requestHash=0&actionKind=close"), Err(NO_ATTEMPT));
        assert_eq!(named(Some("sup_1"), "short", &close), Err(NO_ATTEMPT));
        assert_eq!(named(Some("ord_1"), KEY, &close), Err(NO_TARGET));
    }

    #[test]
    fn a_request_that_was_opened_is_named_by_who_opened_it_and_the_attempt() {
        let query = format!("requestHash={}", "0".repeat(64));
        let (action, id) = named(None, KEY, &query).unwrap();
        assert_eq!(action, "open-support-request");
        assert_eq!(id, id_of("sup", &json!(["tnt_1", "acc_1", KEY])));
        let both = format!("{query}&actionKind=open-support-request");
        assert_eq!(named(None, KEY, &both), Err(NO_QUERY));
    }

    #[test]
    fn who_may_not_know_is_told_that_nothing_is_recorded() {
        let none = json!({ "outcome": "not-recorded" });
        assert_eq!(unfound(super::super::NOT_YOURS), none);
        assert_eq!(unfound(super::super::REUSED), none);
        let unknown = |reason: &str| json!({ "outcome": "unknown", "reason": reason });
        assert_eq!(unfound(NO_HISTORY), unknown("history-invalid"));
        assert_eq!(unfound(UNREAD), unknown("authority-unavailable"));
    }

    #[test]
    fn a_step_is_shown_once_the_page_has_it() {
        let row = json!({
            "support_request_id": "sup_1",
            "order_id": "ord_1",
            "status": "cancelled",
            "opened_at": "2026-12-01 10:00:00.5+00",
            "closed_at": null,
            "escalated_at": "2026-12-01 10:00:00+00",
            "cancellation_reason": "Found it.",
            "evidence": [{ "evidenceId": "sev_1" }],
            "responses": [{ "responseId": "srp_1" }],
            "offers": [{ "offerId": "sof_1", "status": "accepted" }],
            "resolution": { "resolvedAt": "2026-12-01T10:00:00.000Z" },
        });
        let row = row.as_object().unwrap();
        let at = |fraction: &str| format!("2026-12-01T10:00:00.{fraction}Z");
        for (kind, payload, is_there) in [
            (
                OPENED,
                json!({ "openedAt": at("500"), "orderId": "ord_1" }),
                true,
            ),
            (
                OPENED,
                json!({ "openedAt": at("501"), "orderId": "ord_1" }),
                false,
            ),
            (
                OPENED,
                json!({ "openedAt": at("500"), "orderId": "ord_2" }),
                false,
            ),
            (
                EVIDENCE,
                json!({ "evidence": { "evidenceId": "sev_1" } }),
                true,
            ),
            (
                EVIDENCE,
                json!({ "evidence": { "evidenceId": "sev_2" } }),
                false,
            ),
            (
                RESPONSE,
                json!({ "response": { "responseId": "srp_1" } }),
                true,
            ),
            (ACCEPTED, json!({ "offer": { "offerId": "sof_1" } }), true),
            (DECLINED, json!({ "offer": { "offerId": "sof_1" } }), false),
            (ESCALATED, json!({ "escalatedAt": at("000") }), true),
            (CANCELLED, json!({ "reason": "Found it." }), true),
            (CANCELLED, json!({ "reason": "Another." }), false),
            (CLOSED, json!({ "closedAt": at("000") }), false),
            (
                RESOLVED,
                json!({ "resolution": { "resolvedAt": at("000") } }),
                true,
            ),
            (LINES, json!({}), true),
            (OUTCOME, json!({ "subject": { "entityId": "sup_1" } }), true),
            ("support.support-request.return-decided", json!({}), false),
        ] {
            assert_eq!(shows(row, kind, &payload), Ok(is_there), "{kind} {payload}");
        }
        assert_eq!(
            shows(&Row::new(), EVIDENCE, &json!({})),
            Err(rows::unread())
        );
    }
}
