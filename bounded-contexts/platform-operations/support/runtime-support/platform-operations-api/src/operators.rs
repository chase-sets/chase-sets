//! What support does about a request in the name of the site, one at a time or all that are late: the `POST`
//! routes below `/support-requests/ops` of `support-requests/api/route.ts`, with the services of `runtime.ts`
//! behind them.

use crate::{
    NAME, cases, queue,
    saying::{self, BEHIND, HOLDS_NULL, MOST, Maker, Stop, UNREADABLE},
    steps::{self, By, Decided},
};
use chase_sets_api_mounts::{Answer, Failed, coerce, rows};
use chase_sets_event_store::{
    Append, Expected, Pool, Session, StoreError, Type, append, read_stream,
};
use chase_sets_support_request_page_runner::deadlines::Case;
use serde_json::{Value, json};

const IS_THERE: &str = "SELECT 1 FROM support_request_pages WHERE support_request_id = $1";
pub const NOT_FOUND: &str = "Support request not found.";
/// Why a case is taken to support whose time has run out.
pub const LATE: &str = "Support deadline reached.";

/// What support does with one request.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    Escalate,
    Cancel,
    Close,
    Deliver,
}

impl Step {
    const fn done(self) -> &'static str {
        match self {
            Self::Escalate => "escalated",
            Self::Cancel => "cancelled",
            Self::Close => "closed",
            Self::Deliver => "return-delivered",
        }
    }
}

/// `body.reason` and the like, which fails for a body that is `null`.
fn asked<'a>(body: &'a Value, name: &str) -> Result<Option<&'a Value>, Stop> {
    match (body, name) {
        (Value::Null, "reason") => Err(Stop::Refused(NO_REASON)),
        (Value::Null, _) => Err(Stop::Refused(NO_TIME)),
        (body, name) => Ok(body.get(name)),
    }
}

/// What V8 says of a body that is `null`.
const NO_REASON: &str = "Cannot read properties of null (reading 'reason')";
const NO_TIME: &str = "Cannot read properties of null (reading 'deliveredAt')";

fn holdable(text: String) -> Result<String, Stop> {
    match text.contains('\0') {
        true => Err(Stop::Refused(HOLDS_NULL)),
        false => Ok(text),
    }
}

/// `POST /support-requests/ops/{id}/escalate`, `/cancel`, `/close` and `/return-delivery`. `body` is `{}` where
/// the route reads none.
pub async fn step(
    db: &Pool,
    step: Step,
    id: &str,
    body: &Value,
    maker: &Maker,
) -> Result<Answer, Failed> {
    let version = stepped(db, step, id, body, maker)
        .await
        .map_err(|stop| match stop {
            // One who acts on a single request is told so in the words of the store.
            Stop::Overtaken => Stop::Refused(BEHIND),
            stop => stop,
        });
    let told = |version| json!({ "id": id, "version": version, "status": step.done() });
    saying::answered(version.map(|version| Answer::ok(told(version))))
}

async fn stepped(
    db: &Pool,
    step: Step,
    id: &str,
    body: &Value,
    maker: &Maker,
) -> Result<i64, Stop> {
    let said = match step {
        Step::Escalate | Step::Cancel => {
            let reason = coerce::text(asked(body, "reason")?);
            holdable(reason.ok_or(Stop::Refused(UNREADABLE))?)?
        }
        Step::Deliver => match asked(body, "deliveredAt")? {
            Some(Value::String(at)) => at.clone(),
            _ => maker.at.clone(),
        },
        Step::Close => String::new(),
    };
    let mut session = db.session().await?;
    // No text of the database holds a null character, so no request is called that.
    let is_there = !id.contains('\0')
        && !session
            .query(IS_THERE, &[(&id, Type::TEXT)])
            .await?
            .is_empty();
    if !is_there {
        return Err(Stop::Refused(NOT_FOUND));
    }
    let by = By {
        account: &maker.context.for_account_id,
        role: "support",
    };
    let decide = |case: &Case<'_>| match step {
        Step::Escalate => steps::escalate(case, &said, Some(by), &maker.at),
        Step::Cancel => steps::cancel(case, &said, &maker.at),
        Step::Close => steps::close(case, &maker.at),
        Step::Deliver => steps::deliver(case, &said, by),
    };
    let (version, _) = change(&mut session, id, maker, decide).await?;
    Ok(version)
}

/// Stores what `decide` makes of a case, if anything. Tells the version it then has, and whether it changed.
async fn change(
    session: &mut Session,
    id: &str,
    maker: &Maker,
    decide: impl FnOnce(&Case<'_>) -> Decided,
) -> Result<(i64, bool), Stop> {
    let stream = format!("support.support-request-{id}");
    let history = read_stream(session, &stream, MOST).await?;
    let mut case = Case::new();
    for event in &history {
        steps::follow(&mut case, &event.kind, &event.payload)?;
    }
    let version = history.len() as i64;
    let Some(event) = decide(&case)? else {
        return Ok((version, false));
    };
    let appending = Append {
        stream: &stream,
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
    Ok((version + 1, true))
}

/// `POST /support-requests/ops/escalate-overdue`: takes to support the first of what is late.
/// One that ended or was changed after its page was read is passed over.
pub async fn escalate_overdue(db: &Pool, body: &Value, maker: &Maker) -> Result<Answer, Failed> {
    saying::answered(escalated(db, body, maker).await)
}

async fn escalated(db: &Pool, body: &Value, maker: &Maker) -> Result<Answer, Stop> {
    let limit = most(body)?;
    let (page, total) = queue::late(db, &maker.at, limit).await?;
    let now = cases::millis(&maker.at)?;
    let is_capped = total > page.len() as i64;
    let (mut escalated, mut skipped) = (0, 0);
    let mut session = db.session().await?;
    for one in page {
        let text = |name: &str| one.get(name).and_then(Value::as_str);
        let mut is_late = false;
        for due in ["seller_response_due_at", "support_review_due_at"] {
            is_late |= text(due)
                .map(cases::millis)
                .transpose()?
                .is_some_and(|due| due <= now);
        }
        if text("status") == Some("ready-for-support") || !is_late {
            skipped += 1;
            continue;
        }
        let id = text("support_request_id").ok_or_else(rows::unread)?;
        let decide = |case: &Case<'_>| steps::escalate(case, LATE, None, &maker.at);
        match change(&mut session, id, maker, decide).await {
            Ok((_, true)) => escalated += 1,
            Ok((_, false)) | Err(Stop::Refused(_) | Stop::Overtaken) => skipped += 1,
            Err(stop) => return Err(stop),
        }
    }
    Ok(Answer::ok(json!({
        "escalated": escalated,
        "skipped": skipped,
        "capped": is_capped,
        "total": total,
    })))
}

/// `Number(body.limit ?? 100)`, held between 1 and 250. The TypeScript fails where that is no whole number.
fn most(body: &Value) -> Result<i64, Failed> {
    let unread = || Failed("how many to look at is no whole number".into());
    let limit = match (body, body.get("limit")) {
        (Value::Null, _) => return Err(unread()),
        (_, None | Some(Value::Null)) => 100.0,
        (_, Some(limit)) => coerce::number(limit).ok_or_else(unread)?,
    };
    rows::whole(limit.clamp(1.0, 250.0)).ok_or_else(unread)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn so_many_are_looked_at_as_somebody_asks_for() {
        for (body, limit) in [
            (json!({}), 100),
            (json!([]), 100),
            (json!("250"), 100),
            (json!({ "limit": null }), 100),
            (json!({ "limit": "7" }), 7),
            (json!({ "limit": 1e9 }), 250),
            (json!({ "limit": -3 }), 1),
            (json!({ "limit": false }), 1),
            (json!({ "limit": [3] }), 3),
        ] {
            assert_eq!(most(&body).unwrap(), limit, "{body}");
        }
        for body in [
            json!(null),
            json!({ "limit": "ten" }),
            json!({ "limit": 1.5 }),
            json!({ "limit": {} }),
            json!({ "limit": { "toString": 1 } }),
        ] {
            assert!(most(&body).is_err(), "{body}");
        }
    }

    #[test]
    fn a_body_that_is_null_is_refused_as_v8_refuses_it() {
        let null = Value::Null;
        assert_eq!(asked(&null, "reason"), Err(Stop::Refused(NO_REASON)));
        assert_eq!(asked(&null, "deliveredAt"), Err(Stop::Refused(NO_TIME)));
        assert_eq!(asked(&json!(7), "reason"), Ok(None));
    }
}
