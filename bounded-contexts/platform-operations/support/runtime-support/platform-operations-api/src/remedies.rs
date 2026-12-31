//! How support pays a decision otherwise than by the usual refund: the `POST` routes below `/support-requests/ops`
//! of `support-requests/api/route.ts` for remedies and for the refund of a return, with the services of `runtime.ts`
//! behind them. Each stores its events in one append, and the money follows from those.

use crate::{
    cases,
    operators::{self, NOT_FOUND, asked, said},
    remedy_policy::{self, Authority, Policy},
    remedy_rules::{Act, Demands, Held, Made, Making, NOT_PROPOSED, refund_made},
    remedy_terms::{Named, Outlook, Terms},
    saying::{self, BEHIND, HOLDS_NULL, Maker, Stop, UNREADABLE},
    steps::check,
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, coerce, instant,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, create_id};
use chase_sets_projection_runner::js;
use chase_sets_support_request_page_runner::{resolution, value::truthy};
use serde_json::{Value, json};

const PAGE: &str =
    "SELECT status, flow_type, resolution, return_refund_gate_status, remedy_approval
  FROM support_request_pages WHERE support_request_id = $1";

pub const NO_DECISION: &str = "A monetary support decision is required before proposing a remedy.";
pub const ONLY_RELEASE: &str = "Owning-context effects must arrive as correlated facts; operators may only record an operator release.";
pub const NO_TIME: &str = "Remedy effect must record a timestamp.";
/// `COMMAND_KEY_MAX_LENGTH`
const KEY: usize = 200;
/// `REMEDY_EFFECT_ACTION_KEY_MAX_LENGTH`: such a key is made around that of the last fact.
const LONG_KEY: usize = 512;

/// What support does about a remedy.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    Preview,
    Propose,
    Approve,
    Retry,
    Correct,
    Release,
    Waive,
}

/// What the path names: the request, its remedy and one of the effects of that.
#[derive(Clone, Copy, Debug)]
pub struct Path<'a> {
    pub request: &'a str,
    pub remedy: &'a str,
    pub effect: &'a str,
}

/// `remedyCommandKey`
fn key(body: &Value, most: usize) -> Result<String, Stop> {
    let key = asked(body, "idempotencyKey")?.and_then(Value::as_str);
    let key = js::trim(key.unwrap_or_default());
    let wrong = match key {
        "" => "is required.".to_owned(),
        key if js::length(key) > most => format!("must be {most} characters or fewer."),
        key if key.contains(char::is_control) => {
            "contains characters that cannot be used.".to_owned()
        }
        key => return Ok(key.to_owned()),
    };
    Err(Stop::Told(format!("The idempotency key {wrong}")))
}

/// `parseTypedIdBoundary` of the remedy in a path.
fn remedy_id(given: &str) -> Result<&str, Stop> {
    let id = js::trim(given);
    if !id.starts_with("rmd_") {
        return Err(Stop::Told("remedyId must start with rmd_.".into()));
    }
    check(!id.contains('\0'), HOLDS_NULL)?;
    Ok(id)
}

/// `stringList`
fn texts(body: &Value, name: &str) -> Result<Vec<String>, Stop> {
    let texts = match asked(body, name)? {
        Some(Value::Array(texts)) => {
            let texts = texts.iter().map(coerce::string);
            texts
                .collect::<Option<Vec<_>>>()
                .ok_or(Stop::Refused(UNREADABLE))?
        }
        _ => said(body, name)?.split('\n').map(str::to_owned).collect(),
    };
    check(!texts.iter().any(|text| text.contains('\0')), HOLDS_NULL)?;
    Ok(texts)
}

/// `remedyTerms`
fn terms(body: &Value) -> Result<Terms, Stop> {
    let part = |name: &str| {
        let part = asked(body, name)?.filter(|part| !part.is_null());
        Ok::<_, Stop>(part.cloned().unwrap_or_else(|| json!({})))
    };
    let (remedy, allocation) = (part("remedy")?, part("allocation")?);
    let exception = body.get("returnExceptionReasonCode");
    let has_exception = exception.is_some_and(|code| !code.is_null());
    Ok(Terms {
        kind: said(&remedy, "kind")?,
        amount: said(&remedy, "amount")?,
        currency: said(&remedy, "currencyCode")?,
        seller: said(&allocation, "sellerFundedAmount")?,
        platform: said(&allocation, "platformFundedAmount")?,
        funding_currency: said(&allocation, "currencyCode")?,
        funding: said(&allocation, "fundingKind")?,
        directive: said(body, "returnDirective")?,
        trigger: said(body, "refundTrigger")?,
        reason: said(body, "reasonCode")?,
        exception: has_exception
            .then(|| said(body, "returnExceptionReasonCode"))
            .transpose()?,
    })
}

/// What the page of a request says of its decision and of the remedy that was proposed.
struct Page {
    is_resolved: bool,
    /// The amount of the decision, or null.
    amount: Value,
    /// Why its refund cannot be paid through a remedy any more.
    made: Option<&'static str>,
    proposal: Value,
}

/// `requireMutableSupportRequest` for support.
async fn page(db: &Pool, id: &str) -> Result<Page, Stop> {
    // No text of the database holds a null character, so no request is called that.
    check(!id.contains('\0'), NOT_FOUND)?;
    let rows = rows::all(db, PAGE, &[Bind::Text(id)]).await?;
    let mut row = rows.into_iter().next().ok_or(Stop::Refused(NOT_FOUND))?;
    let decided = match row.get("resolution") {
        None | Some(Value::Null) => Value::Null,
        stored => {
            resolution::normalize(stored, row.get("flow_type")).map_err(|_| rows::unread())?
        }
    };
    Ok(Page {
        is_resolved: row.get("status").and_then(Value::as_str) == Some("resolved"),
        made: refund_made(
            decided.get("resolutionType"),
            row.get("return_refund_gate_status"),
        ),
        amount: decided.get("refundAmount").cloned().unwrap_or_default(),
        proposal: row.remove("remedy_approval").unwrap_or_default(),
    })
}

/// `evaluatePlatformRemedyProposal`
async fn looked_at(
    db: &Pool,
    id: &str,
    terms: &Terms,
    caller: &Caller,
    at: &str,
) -> Result<(Outlook, Policy), Stop> {
    let page = page(db, id).await?;
    check(page.is_resolved && truthy(Some(&page.amount)), NO_DECISION)?;
    if let Some(made) = page.made
        && page.proposal.is_null()
    {
        return Err(Stop::Refused(made));
    }
    let decided = page.amount.as_str().ok_or_else(rows::unread)?;
    let policy = remedy_policy::in_force(db, at).await?;
    let may = |permission: &str| caller.may(permission);
    let now = cases::millis(at)?;
    let outlook = Outlook::of(terms, decided, &policy, may, id, at, now)?;
    Ok((outlook, policy))
}

/// The routes with a body.
pub async fn step(
    db: &Pool,
    step: Step,
    path: Path<'_>,
    body: &Value,
    caller: &Caller,
    maker: &Maker,
) -> Result<Answer, Failed> {
    let made = match step {
        Step::Preview => return saying::answered(preview(db, path, body, caller, maker).await),
        Step::Propose => propose(db, path, body, caller, maker).await,
        Step::Approve => approve(db, path, body, caller, maker).await,
        Step::Retry => retry(db, path, body, maker).await,
        Step::Correct => correct(db, path, body, maker).await,
        Step::Release => release(db, path, body, maker).await,
        Step::Waive => waive(db, path, body, maker).await,
    };
    told(made, |version, made| {
        json!({
            "id": path.request,
            "remedyId": made.remedy,
            "version": version,
            "status": made.status,
        })
    })
}

/// `POST /support-requests/ops/{id}/return-refund/release`
pub async fn release_return(db: &Pool, id: &str, maker: &Maker) -> Result<Answer, Failed> {
    told(
        released(db, id, maker).await,
        |version, made| json!({ "id": id, "version": version, "status": made.status }),
    )
}

async fn released(db: &Pool, id: &str, maker: &Maker) -> Result<(i64, Made), Stop> {
    page(db, id).await?;
    let account = &maker.context.for_account_id;
    let decide = |held: &Held<'_>| held.release_return(account, &maker.at);
    change(db, id, maker, decide).await
}

fn told(
    made: Result<(i64, Made), Stop>,
    say: impl FnOnce(i64, Made) -> Value,
) -> Result<Answer, Failed> {
    let made = made.map_err(|stop| match stop {
        // Somebody else was first, which is said in the words of the store.
        Stop::Overtaken => Stop::Refused(BEHIND),
        stop => stop,
    });
    saying::answered(made.map(|(version, made)| Answer::ok(say(version, made))))
}

/// Stores what `decide` makes of a request and its remedy, if anything, and tells the version it then has.
async fn change(
    db: &Pool,
    id: &str,
    maker: &Maker,
    decide: impl FnOnce(&Held<'_>) -> Making,
) -> Result<(i64, Made), Stop> {
    let mut session = db.session().await?;
    let history = operators::history(&mut session, id).await?;
    let mut held = Held::new();
    for event in &history {
        held.follow(&event.kind, &event.payload)?;
    }
    let version = history.len() as i64;
    let made = decide(&held)?;
    operators::store(&mut session, id, version, &made.events, maker).await?;
    Ok((version + made.events.len() as i64, made))
}

async fn preview(
    db: &Pool,
    path: Path<'_>,
    body: &Value,
    caller: &Caller,
    maker: &Maker,
) -> Result<Answer, Stop> {
    let terms = terms(body)?;
    let (outlook, policy) = looked_at(db, path.request, &terms, caller, &maker.at).await?;
    Ok(Answer::ok(outlook.told(&terms, &policy.version)))
}

async fn propose(
    db: &Pool,
    path: Path<'_>,
    body: &Value,
    caller: &Caller,
    maker: &Maker,
) -> Result<(i64, Made), Stop> {
    let id = path.request;
    let account = &maker.context.for_account_id;
    let terms = terms(body)?;
    let rationale = said(body, "rationale")?;
    let evidence = texts(body, "evidenceReferences")?;
    let key = format!("{}:{account}", key(body, KEY)?);
    let (outlook, policy) = looked_at(db, id, &terms, caller, &maker.at).await?;
    let (remedy, coverage) = (create_id("rmd"), create_id("cov"));
    let named = Named {
        request: id,
        remedy: &remedy,
        coverage: terms.is_covered().then_some(&*coverage),
        key: &key,
    };
    let fact = terms.fact(named, &policy.version, &maker.at)?;
    let demands = Demands {
        expires: outlook.expires.as_deref(),
        approvals: outlook.approvals,
        needs_elevated: outlook.needs_elevated,
        is_exception: outlook.is_exception,
        exception: terms.exception.as_deref(),
    };
    let act = Act {
        account,
        user: &maker.context.performed_by_user_id,
        reason: &terms.reason,
        rationale: &rationale,
        evidence: &evidence,
        key: &key,
        at: &maker.at,
    };
    change(db, id, maker, |held| held.propose(&fact, demands, act)).await
}

async fn approve(
    db: &Pool,
    path: Path<'_>,
    body: &Value,
    caller: &Caller,
    maker: &Maker,
) -> Result<(i64, Made), Stop> {
    let account = &maker.context.for_account_id;
    let reason = said(body, "reasonCode")?;
    let rationale = said(body, "rationale")?;
    let evidence = texts(body, "evidenceReferences")?;
    // Every operator is offered the same key, so the person is part of it.
    let user = &maker.context.performed_by_user_id;
    let key = format!("{}:{account}:{user}", key(body, KEY)?);
    let page = page(db, path.request).await?;
    check(!page.proposal.is_null(), NOT_PROPOSED)?;
    let authority = match caller.may(remedy_policy::APPROVE_ELEVATED) {
        true => Authority::ApproveElevated,
        false => Authority::Approve,
    };
    let policy = remedy_policy::in_force(db, &maker.at).await?;
    let amount = page.proposal["terms"]["remedy"]["amount"].as_str();
    let amount = amount.ok_or_else(rows::unread)?;
    let eligible = match &page.amount {
        Value::Null => amount,
        decided => decided.as_str().ok_or_else(rows::unread)?,
    };
    policy.allows(authority, amount, eligible)?;
    let act = Act {
        account,
        user,
        reason: &reason,
        rationale: &rationale,
        evidence: &evidence,
        key: &key,
        at: &maker.at,
    };
    let decide = |held: &Held<'_>| held.approve(authority.permission(), act);
    change(db, path.request, maker, decide).await
}

async fn retry(
    db: &Pool,
    path: Path<'_>,
    body: &Value,
    maker: &Maker,
) -> Result<(i64, Made), Stop> {
    let account = &maker.context.for_account_id;
    let remedy = remedy_id(path.remedy)?;
    let reason = said(body, "reasonCode")?;
    let rationale = said(body, "rationale")?;
    let key = format!("{}:{account}", key(body, LONG_KEY)?);
    let act = Act {
        account,
        user: &maker.context.performed_by_user_id,
        reason: &reason,
        rationale: &rationale,
        evidence: &[],
        key: &key,
        at: &maker.at,
    };
    let decide = |held: &Held<'_>| held.retry(remedy, path.effect, act);
    change(db, path.request, maker, decide).await
}

async fn correct(
    db: &Pool,
    path: Path<'_>,
    body: &Value,
    maker: &Maker,
) -> Result<(i64, Made), Stop> {
    let account = &maker.context.for_account_id;
    let reason = said(body, "reasonCode")?;
    let rationale = said(body, "rationale")?;
    let evidence = texts(body, "evidenceReferences")?;
    let key = format!("{}:{account}", key(body, KEY)?);
    let act = Act {
        account,
        user: &maker.context.performed_by_user_id,
        reason: &reason,
        rationale: &rationale,
        evidence: &evidence,
        key: &key,
        at: &maker.at,
    };
    change(db, path.request, maker, |held| held.correct(act)).await
}

async fn release(
    db: &Pool,
    path: Path<'_>,
    body: &Value,
    maker: &Maker,
) -> Result<(i64, Made), Stop> {
    check(said(body, "effect")? == "operator-release", ONLY_RELEASE)?;
    let at = body.get("occurredAt").and_then(Value::as_str);
    let at = at.unwrap_or(&maker.at);
    check(instant::is_iso(at), NO_TIME)?;
    let key = key(body, KEY)?;
    let remedy = remedy_id(path.remedy)?;
    let reason = said(body, "reasonCode")?;
    let act = Act {
        account: &maker.context.for_account_id,
        user: &maker.context.performed_by_user_id,
        reason: &reason,
        rationale: "",
        evidence: &[],
        key: &key,
        at,
    };
    change(db, path.request, maker, |held| held.release(remedy, act)).await
}

async fn waive(
    db: &Pool,
    path: Path<'_>,
    body: &Value,
    maker: &Maker,
) -> Result<(i64, Made), Stop> {
    let remedy = remedy_id(path.remedy)?;
    let reason = said(body, "reasonCode")?;
    let rationale = said(body, "rationale")?;
    let evidence = texts(body, "evidenceReferences")?;
    let key = key(body, LONG_KEY)?;
    page(db, path.request).await?;
    let act = Act {
        account: &maker.context.for_account_id,
        user: &maker.context.performed_by_user_id,
        reason: &reason,
        rationale: &rationale,
        evidence: &evidence,
        key: &key,
        at: &maker.at,
    };
    let decide = |held: &Held<'_>| held.waive(remedy, path.effect, act);
    change(db, path.request, maker, decide).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told<T: std::fmt::Debug>(result: Result<T, Stop>) -> String {
        match result.unwrap_err() {
            Stop::Refused(message) => message.into(),
            Stop::Told(message) => message,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_key_is_one_the_database_and_the_providers_can_hold() {
        let long = "a".repeat(KEY);
        for (given, read) in [
            (json!(" a b "), "a b"),
            (json!(long), &*long),
            (json!("\u{1f600}"), "\u{1f600}"),
        ] {
            assert_eq!(key(&json!({ "idempotencyKey": given }), KEY).unwrap(), read);
        }
        let halves = "\u{1f600}".repeat(KEY / 2 + 1);
        for (given, message) in [
            (json!(null), "The idempotency key is required."),
            (json!(7), "The idempotency key is required."),
            (json!(" \u{feff}"), "The idempotency key is required."),
            (
                json!(halves),
                "The idempotency key must be 200 characters or fewer.",
            ),
            (
                json!("a\0b"),
                "The idempotency key contains characters that cannot be used.",
            ),
            (
                json!("a\u{85}b"),
                "The idempotency key contains characters that cannot be used.",
            ),
        ] {
            assert_eq!(told(key(&json!({ "idempotencyKey": given }), KEY)), message);
        }
        let given = json!({ "idempotencyKey": "a".repeat(LONG_KEY + 1) });
        assert_eq!(
            told(key(&given, LONG_KEY)),
            "The idempotency key must be 512 characters or fewer."
        );
    }

    #[test]
    fn evidence_is_a_list_or_has_a_line_each() {
        for (given, read) in [
            (
                json!(["a\nb", 1, null, [2, 3]]),
                vec!["a\nb", "1", "null", "2,3"],
            ),
            (json!("a\n b\n\n"), vec!["a", " b", "", ""]),
            (json!(null), vec![""]),
            (json!([]), vec![]),
            (json!(5), vec!["5"]),
        ] {
            assert_eq!(
                texts(&json!({ "of": given }), "of").unwrap(),
                read,
                "{given}"
            );
        }
        assert_eq!(
            texts(&json!({ "of": ["\0"] }), "of"),
            Err(Stop::Refused(HOLDS_NULL))
        );
        let odd = json!({ "of": [{ "toString": 1 }] });
        assert_eq!(texts(&odd, "of"), Err(Stop::Refused(UNREADABLE)));
    }

    #[test]
    fn terms_are_texts_whatever_they_are_sent_as() {
        let read = terms(&json!({
            "remedy": { "kind": "full-refund", "amount": 20 },
            "allocation": "all",
            "reasonCode": ["a"],
            "returnExceptionReasonCode": false,
        }));
        let wanted = Terms {
            kind: "full-refund".into(),
            amount: "20".into(),
            reason: "a".into(),
            exception: Some("false".into()),
            ..Terms::default()
        };
        assert_eq!(read, Ok(wanted));
        assert_eq!(terms(&json!([])), Ok(Terms::default()));
        assert_eq!(
            told(terms(&json!(null))),
            "Cannot read properties of null (reading 'remedy')"
        );
    }

    #[test]
    fn a_remedy_in_a_path_is_of_its_kind() {
        assert_eq!(remedy_id(" rmd_1 "), Ok("rmd_1"));
        assert_eq!(told(remedy_id("rmd1")), "remedyId must start with rmd_.");
        assert_eq!(told(remedy_id("rmd_\0")), HOLDS_NULL);
    }
}
