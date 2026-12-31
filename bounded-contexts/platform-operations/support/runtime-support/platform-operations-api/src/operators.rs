//! What support does about a request in the name of the site, one at a time or all that are late: the `POST`
//! routes below `/support-requests/ops` of `support-requests/api/route.ts`, with the services of `runtime.ts`
//! behind them.

use crate::{
    NAME, cases,
    decisions::{self, Ask, Decisions, Reply, Verdict},
    evidence::{self, Proof, Standing},
    queue,
    saying::{self, BEHIND, HOLDS_NULL, MOST, Maker, Stop, UNREADABLE},
    steps::{self, By},
};
use chase_sets_api_mounts::{Answer, Failed, coerce, rows};
use chase_sets_event_store::{
    Append, Expected, NewEvent, Pool, Session, StoreError, Stored, Type, append, column,
    read_stream,
};
use chase_sets_support_request_page_runner::deadlines::Case;
use serde_json::{Value, json};

const PAGE: &str = "SELECT order_id, buyer_account_id, seller_account_id
  FROM support_request_pages WHERE support_request_id = $1";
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
pub fn asked<'a>(body: &'a Value, name: &str) -> Result<Option<&'a Value>, Stop> {
    // What V8 says of it.
    let reading = || format!("Cannot read properties of null (reading '{name}')");
    match body {
        Value::Null => Err(Stop::Told(reading())),
        body => Ok(body.get(name)),
    }
}

/// `String(body.name ?? "")`
pub fn said(body: &Value, name: &str) -> Result<String, Stop> {
    let text = coerce::text(asked(body, name)?);
    holdable(text.ok_or(Stop::Refused(UNREADABLE))?)
}

/// What is asked to be refunded. An amount or a currency that is no text is none.
fn refund(body: &Value) -> Result<Ask, Stop> {
    let text = |name: &str| body.get(name).and_then(Value::as_str).map(str::to_owned);
    let lines = body.get("affectedLineIds").and_then(Value::as_array);
    let lines = lines.map(|lines| {
        let lines = lines.iter().map(coerce::string);
        lines
            .collect::<Option<_>>()
            .ok_or(Stop::Refused(UNREADABLE))
    });
    Ok(Ask {
        amount: text("refundAmount"),
        lines: lines.transpose()?,
        currency: text("refundCurrencyCode"),
    })
}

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
    let version = stepped(db, step, id, body, maker).await;
    one(id, step.done(), version)
}

/// What one is told who acts on a single request.
fn one(id: &str, status: &str, version: Result<i64, Stop>) -> Result<Answer, Failed> {
    let version = version.map_err(|stop| match stop {
        // Somebody else was first, which is said in the words of the store.
        Stop::Overtaken => Stop::Refused(BEHIND),
        stop => stop,
    });
    let told = |version| json!({ "id": id, "version": version, "status": status });
    saying::answered(version.map(|version| Answer::ok(told(version))))
}

/// The order of a request that has a page, and its buyer and seller.
async fn page(session: &mut Session, id: &str) -> Result<[String; 3], Stop> {
    // No text of the database holds a null character, so no request is called that.
    let rows = match id.contains('\0') {
        true => Vec::new(),
        false => session.query(PAGE, &[(&id, Type::TEXT)]).await?,
    };
    let row = rows.first().ok_or(Stop::Refused(NOT_FOUND))?;
    Ok([column(row, 0)?, column(row, 1)?, column(row, 2)?])
}

fn support(maker: &Maker) -> By<'_> {
    By {
        account: &maker.context.for_account_id,
        role: "support",
    }
}

/// `POST /support-requests/ops/{id}/responses`
pub async fn respond(db: &Pool, id: &str, body: &Value, maker: &Maker) -> Result<Answer, Failed> {
    one(
        id,
        "response-recorded",
        responded(db, id, body, maker).await,
    )
}

async fn responded(db: &Pool, id: &str, body: &Value, maker: &Maker) -> Result<i64, Stop> {
    let kind = said(body, "responseType")?;
    let summary = said(body, "summary")?;
    let refund = refund(body)?;
    let mut session = db.session().await?;
    let [order, ..] = page(&mut session, id).await?;
    let kind = decisions::response(&kind)?;
    let offered = body.get("offerResolutionType").and_then(Value::as_str);
    let resolution = offered.map(decisions::resolution).transpose()?;
    let reply = Reply {
        kind,
        summary,
        resolution,
        refund,
    };
    let basis = decisions::basis(&mut session, &order, resolution).await?;
    let basis = basis.as_ref();
    let decide =
        |case: &Case<'_>| decisions::respond(case, &reply, support(maker), basis, &maker.at);
    let (version, _) = change(&mut session, id, maker, decide).await?;
    Ok(version)
}

/// `POST /support-requests/ops/{id}/resolve`, and `/support-requests/{id}/resolve` where a party tries it.
pub async fn resolve(
    db: &Pool,
    id: &str,
    body: &Value,
    is_party: bool,
    maker: &Maker,
) -> Result<Answer, Failed> {
    one(
        id,
        "resolved",
        resolved(db, id, body, is_party, maker).await,
    )
}

async fn resolved(
    db: &Pool,
    id: &str,
    body: &Value,
    is_party: bool,
    maker: &Maker,
) -> Result<i64, Stop> {
    let kind = said(body, "resolutionType")?;
    let summary = said(body, "summary")?;
    let refund = refund(body)?;
    let responsibility = said(body, "responsibility")?;
    let rests_on = body.get("evidenceBasis").unwrap_or(&Value::Null);
    let rests_on = |name: &str| match rests_on {
        Value::Null => Ok(String::new()),
        rests_on => said(rests_on, name),
    };
    let basis = [rests_on("type")?, rests_on("reference")?];
    let reason = said(body, "responsibilityReasonCode")?;
    let mut session = db.session().await?;
    let [order, buyer, seller] = page(&mut session, id).await?;
    let account = &maker.context.for_account_id;
    let role = match is_party {
        false => "support",
        true if buyer == *account => "buyer",
        true if seller == *account => "seller",
        true => return Err(Stop::Refused(NOT_FOUND)),
    };
    let verdict = Verdict {
        resolution: decisions::resolution(&kind)?,
        summary,
        refund,
        responsibility,
        basis,
        reason,
    };
    let paid = decisions::basis(&mut session, &order, Some(verdict.resolution)).await?;
    let by = By { account, role };
    let decide = |case: &Case<'_>| decisions::resolve(case, &verdict, by, paid.as_ref(), &maker.at);
    let (version, _) = change(&mut session, id, maker, decide).await?;
    Ok(version)
}

/// `POST /support-requests/ops/{id}/evidence`, where it names no files.
pub async fn prove(db: &Pool, id: &str, body: &Value, maker: &Maker) -> Result<Answer, Failed> {
    one(id, "evidence-submitted", proven(db, id, body, maker).await)
}

async fn proven(db: &Pool, id: &str, body: &Value, maker: &Maker) -> Result<i64, Stop> {
    let kind = match body.get("evidenceType") {
        None | Some(Value::Null) => evidence::USUAL.to_owned(),
        Some(_) => said(body, "evidenceType")?,
    };
    let summary = said(body, "summary")?;
    let occurred_at = body.get("occurredAt").and_then(Value::as_str);
    let mut session = db.session().await?;
    page(&mut session, id).await?;
    let proof = Proof {
        kind: evidence::kind(&kind)?,
        summary,
        occurred_at: occurred_at.map(str::to_owned),
    };
    let history = history(&mut session, id).await?;
    let mut standing = Standing::default();
    for event in &history {
        standing.follow(&event.kind, &event.payload);
    }
    let decide = |case: &Case<'_>| {
        let left = evidence::submit(case, &standing, &proof, support(maker), &maker.at)?;
        Ok(left.into_iter().collect())
    };
    let (version, _) = changed(&mut session, id, &history, maker, decide).await?;
    Ok(version)
}

async fn stepped(
    db: &Pool,
    step: Step,
    id: &str,
    body: &Value,
    maker: &Maker,
) -> Result<i64, Stop> {
    let said = match step {
        Step::Escalate | Step::Cancel => said(body, "reason")?,
        Step::Deliver => match asked(body, "deliveredAt")? {
            Some(Value::String(at)) => at.clone(),
            _ => maker.at.clone(),
        },
        Step::Close => String::new(),
    };
    let mut session = db.session().await?;
    page(&mut session, id).await?;
    let by = support(maker);
    let decide = |case: &Case<'_>| {
        let decided = match step {
            Step::Escalate => steps::escalate(case, &said, Some(by), &maker.at),
            Step::Cancel => steps::cancel(case, &said, &maker.at),
            Step::Close => steps::close(case, &maker.at),
            Step::Deliver => steps::deliver(case, &said, by),
        };
        Ok(decided?.into_iter().collect())
    };
    let (version, _) = change(&mut session, id, maker, decide).await?;
    Ok(version)
}

/// Stores what `decide` makes of a case, if anything. Tells the version it then has, and whether it changed.
async fn change(
    session: &mut Session,
    id: &str,
    maker: &Maker,
    decide: impl FnOnce(&Case<'_>) -> Decisions,
) -> Result<(i64, bool), Stop> {
    let history = history(session, id).await?;
    changed(session, id, &history, maker, decide).await
}

/// The same for one whose history is there.
async fn changed(
    session: &mut Session,
    id: &str,
    history: &[Stored],
    maker: &Maker,
    decide: impl FnOnce(&Case<'_>) -> Decisions,
) -> Result<(i64, bool), Stop> {
    let mut case = Case::new();
    for event in history {
        steps::follow(&mut case, &event.kind, &event.payload)?;
    }
    let version = history.len() as i64;
    let events = decide(&case)?;
    store(session, id, version, &events, maker).await?;
    Ok((version + events.len() as i64, !events.is_empty()))
}

/// All that ever happened to a request.
pub async fn history(session: &mut Session, id: &str) -> Result<Vec<Stored>, Stop> {
    // No text of the database holds a null character, so no request is called that.
    if id.contains('\0') {
        return Ok(Vec::new());
    }
    let stream = format!("support.support-request-{id}");
    Ok(read_stream(session, &stream, MOST).await?)
}

/// Stores what happened to a request since it had this many events.
pub async fn store(
    session: &mut Session,
    id: &str,
    version: i64,
    events: &[NewEvent],
    maker: &Maker,
) -> Result<(), Stop> {
    if events.is_empty() {
        return Ok(());
    }
    let stream = format!("support.support-request-{id}");
    let appending = Append {
        stream: &stream,
        expected: Expected::Version(version),
        context: &maker.context,
        events,
    };
    let stored = append(session, appending).await;
    let stored = stored.map_err(|error| match error {
        StoreError::Conflict => Stop::Overtaken,
        error => error.into(),
    })?;
    maker.commits.record(NAME, &stored);
    Ok(())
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
        let decide = |case: &Case<'_>| {
            let decided = steps::escalate(case, LATE, None, &maker.at)?;
            Ok(decided.into_iter().collect())
        };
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
        let words = "Cannot read properties of null (reading 'reason')";
        assert_eq!(asked(&null, "reason"), Err(Stop::Told(words.into())));
        assert_eq!(asked(&json!(7), "reason"), Ok(None));
    }
}
