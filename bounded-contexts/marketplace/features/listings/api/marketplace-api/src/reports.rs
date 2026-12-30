//! A report of a review, for the operators to look at: `runtime.ts` and `domain.ts` of the reports.
//!
//! An account reports a review once. The report is a stream of its own, named after the review and the
//! account, and it is stored before the name its caller gave it. A send that ended between the two is
//! finished by the next one.

use crate::{
    Row,
    attempts::{Attempt, Done, REPORT, Trouble, hashed, history, request},
    changes::{BEHIND, Maker, Stop, asked, event, sent, text, text_of},
};
use chase_sets_api_mounts::{
    Answer, Body, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Session, Stored, create_id, now};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Value, json};

/// The surface whose limit reports of listings and of reviews share.
pub const SURFACE: &str = "marketplace.report-listing.submit";
/// `rateLimitEnvKey` of it.
pub const LIMIT_KEY: &str = "MARKETPLACE_REPORT_LISTING_SUBMIT";

const SUBMITTED: &str = "marketplace.report.submitted";
const DUPLICATE: &str = "This reporter has already reported this content.";
const NO_REASON: &str = "Review report reason is invalid.";
const LONG_DETAILS: &str = "Report details must be 1000 characters or fewer.";
const NO_SOURCE: &str = "Source route path is required.";
const MOST_DETAILS: usize = 1000;

/// `marketplaceReviewReportReasons`
pub const REASONS: [&str; 5] = [
    "harassment-or-abuse",
    "hate-or-discrimination",
    "personal-information",
    "spam-or-manipulation",
    "other",
];

/// `getReviewModerationTarget`
const TARGET: &str = "SELECT author_account_id, subject_account_id, status, \
    revealed_at IS NOT NULL AS is_revealed, held FROM marketplace_review_pages WHERE review_id = $1";

/// `marketplaceReporterFingerprint` of an account.
fn reporter(account: &str) -> String {
    let named = json!(["account", js::trim(account)]);
    format!("account:{}", hashed(&named))
}

/// `stableReportStreamId` of a review.
fn stream(review: &str, reporter: &str) -> String {
    let kept = |one: char| match one {
        '_' | '.' | ':' | '-' => one,
        one if one.is_ascii_alphanumeric() => one,
        _ => '-',
    };
    let name = format!("marketplace.report-review-{review}-{reporter}");
    name.chars().map(kept).collect()
}

/// What a reporter says.
#[derive(Debug, PartialEq)]
struct Report {
    reason: &'static str,
    details: Option<String>,
    source: String,
}

impl Report {
    /// `reportRequestFields`
    fn read(body: &Value) -> Result<Self, Stop> {
        let given = text(body, "reason")?;
        let given = js::trim(&given);
        let reason = REASONS.into_iter().find(|reason| *reason == given);
        Ok(Self {
            reason: reason.ok_or(Stop::Refused(NO_REASON))?,
            details: text_of(body, "details").map(str::to_owned),
            source: text_of(body, "sourceRoutePath")
                .unwrap_or("/reviews")
                .to_owned(),
        })
    }

    /// The details and the source as they are stored.
    fn told(&self) -> Result<(Option<&str>, &str), Stop> {
        let details = self.details.as_deref().map(js::trim);
        if details.is_some_and(|details| js::length(details) > MOST_DETAILS) {
            return Err(Stop::Refused(LONG_DETAILS));
        }
        match js::trim(&self.source) {
            "" => Err(Stop::Refused(NO_SOURCE)),
            source => Ok((details.filter(|details| !details.is_empty()), source)),
        }
    }
}

/// `POST /reviews/{id}/report`
pub async fn submit(db: &Pool, maker: &Maker, id: &str, body: Body) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        // What cannot be read says nothing.
        Ok(body) => body.unwrap_or_else(|| json!({})),
        Err(refused) => return Ok(refused),
    };
    match submitted(db, maker, id, body).await {
        Ok(done) => {
            let told = json!({
                "id": done.id,
                "version": done.version,
                "status": "submitted",
                "targetType": "review",
                "targetId": id,
            });
            Ok(Answer::new(StatusCode::CREATED, told))
        }
        Err(stop) => refused(stop),
    }
}

/// `reportErrorResponse`. What the reporter did not cause is told as a failure.
fn refused(stop: Stop) -> Result<Answer, Failed> {
    let (status, code, words) = match stop {
        Stop::Refused(words) => (StatusCode::BAD_REQUEST, "validation_failed", words),
        Stop::Reported => (StatusCode::CONFLICT, "report_already_submitted", DUPLICATE),
        Stop::Attempt(trouble) => {
            let (code, words) = trouble.told();
            let status = match code {
                "attempt_conflict" => StatusCode::CONFLICT,
                "history_incomplete" => StatusCode::SERVICE_UNAVAILABLE,
                _ => StatusCode::BAD_REQUEST,
            };
            (status, code, words)
        }
        Stop::Overtaken => return Err(Failed(BEHIND.into())),
        Stop::Failed(failed) => return Err(failed),
        Stop::Told(answer) => return Ok(*answer),
        // A report is not held, and its words are for operators alone.
        Stop::Held | Stop::Unsafe(_) => return Err(Failed("a report has no such refusal".into())),
    };
    Ok(Answer::error(status, code, words))
}

/// `reportReview`
async fn submitted(db: &Pool, maker: &Maker, id: &str, body: Value) -> Result<Done, Stop> {
    let body = asked(Some(body))?;
    let report = Report::read(&body)?;
    let asked = json!({ "targetId": id, "reason": report.reason, "details": report.details });
    let name = text_of(&body, "attemptId").unwrap_or_default();
    let attempt = Attempt::named(&REPORT, maker.account(), id, name, &asked)?;
    if let Some(first) = attempt.read(db, maker).await? {
        return Ok(first);
    }
    let done = match prior(db, &attempt).await? {
        Some(prior) => prior,
        None => made(db, maker, &attempt, &report).await?,
    };
    attempt.commit(db, maker, &[], done).await
}

async fn prior(db: &Pool, attempt: &Attempt) -> Result<Option<Done>, Stop> {
    let mut session = db.session().await.map_err(Failed::from)?;
    stored(&mut session, attempt).await
}

/// `submitReport`
async fn made(db: &Pool, maker: &Maker, attempt: &Attempt, report: &Report) -> Result<Done, Stop> {
    let (review, account) = (attempt.target(), maker.account());
    let found = rows::all(db, TARGET, &[Bind::Text(review)]).await?;
    let subject = reportable(found.first(), account)?;
    // One stored before attempts had names.
    let older = stream(review, &format!("account:{}", js::trim(account)));
    let older = {
        let mut session = db.session().await.map_err(Failed::from)?;
        history(&mut session, &older).await?
    };
    if older.is_none_or(|older| !older.is_empty()) {
        return Err(Stop::Reported);
    }
    let (details, source) = report.told()?;
    let id = create_id("rpt");
    let reporter = reporter(account);
    let submitted = json!({
        "reportId": id,
        "targetType": "review",
        "targetId": review,
        "targetOwnerAccountId": subject,
        "reporterKind": "account",
        "reporterKey": reporter,
        "reporterAccountId": account,
        "reporterUserId": maker.context.performed_by_user_id,
        "reason": report.reason,
        "details": details,
        "sourceRoutePath": source,
        "submittedAt": now(),
        "recovery": attempt.recovery(),
    });
    let own = stream(review, &reporter);
    // The answer names the event of the attempt alone, which is stored after this one.
    match maker.put(db, &own, 0, &[event(SUBMITTED, submitted)]).await {
        Ok(_) => Ok(Done {
            id,
            version: 1,
            ..Done::default()
        }),
        // Another send of it was first.
        Err(Stop::Overtaken) => prior(db, attempt).await?.ok_or(Stop::Overtaken),
        Err(stop) => Err(stop),
    }
}

/// The account a review is about, where the reporter may report it.
fn reportable<'a>(review: Option<&'a Row>, account: &str) -> Result<&'a str, Stop> {
    let review = review.ok_or(Stop::Refused("Review not found."))?;
    let is = |column: &str| {
        let is = review.get(column).and_then(Value::as_bool);
        is.ok_or_else(rows::unread)
    };
    let refused = if crate::text(review, "status")? != "active" {
        Some("This review is no longer active.")
    } else if !is("is_revealed")? {
        Some("This review has not been revealed yet.")
    } else if is("held")? {
        Some("This review is not publicly available.")
    } else if crate::text(review, "author_account_id")? == account {
        Some("Accounts cannot report a review they wrote.")
    } else {
        None
    };
    match refused {
        Some(words) => Err(Stop::Refused(words)),
        None => Ok(crate::text(review, "subject_account_id")?),
    }
}

/// `readReport`: the report this account made of the review of `attempt`, where it is of this attempt.
pub async fn stored(session: &mut Session, attempt: &Attempt) -> Result<Option<Done>, Stop> {
    let stream = stream(attempt.target(), &reporter(attempt.account()));
    let events = history(session, &stream).await?;
    told(events.as_deref(), attempt)
}

fn told(events: Option<&[Stored]>, attempt: &Attempt) -> Result<Option<Done>, Stop> {
    let incomplete = Stop::Attempt(Trouble::ReportIncomplete);
    let event = match events {
        Some([]) => return Ok(None),
        Some([event]) => event,
        _ => return Err(incomplete),
    };
    let own = attempt.recovery();
    let first = &event.payload["recovery"];
    if !is_report(event, attempt) || !is_of(first, &own) {
        return Err(incomplete);
    }
    if first["attemptKeyFingerprint"] != own["attemptKeyFingerprint"] {
        return Err(Stop::Reported);
    }
    if *first != own {
        return Err(Stop::Attempt(Trouble::ReportReused));
    }
    let id = text_of(&event.payload, "reportId").ok_or(incomplete)?;
    Ok(Some(Done {
        id: id.to_owned(),
        version: event.version,
        ..Done::default()
    }))
}

/// Whether what an attempt stored of itself is of the same kind, account and review as `own`.
fn is_of(first: &Value, own: &Value) -> bool {
    let mut other = own.clone();
    for name in ["attemptKeyFingerprint", "canonicalRequestHash"] {
        match text_of(first, name).filter(|hash| crate::batches::is_hash(hash)) {
            Some(hash) => other[name] = hash.into(),
            None => return false,
        }
    }
    *first == other
}

/// `reportAttemptFactSchema`, and that the report is this account's of this review and says what its attempt
/// asked for.
fn is_report(event: &Stored, attempt: &Attempt) -> bool {
    let fact = &event.payload;
    let is_named = |name| text_of(fact, name).is_some_and(|text| !text.is_empty());
    let is_optional = |name: &str| {
        let value = fact.get(name);
        value.is_some_and(|value| value.is_null() || value.is_string())
    };
    let is_time = |text: &str| {
        text.ends_with('Z') && text.contains('T') && matches!(time::parse(text), Parsed::Ms(_))
    };
    event.kind == SUBMITTED
        && event.for_account_id == attempt.account()
        && fact.as_object().is_some_and(|fact| fact.len() == 13)
        && fact["targetType"] == "review"
        && fact["targetId"] == *attempt.target()
        && fact["reporterKind"] == "account"
        && fact["reporterKey"] == *reporter(attempt.account())
        && fact["reporterAccountId"] == *attempt.account()
        && ["reportId", "sourceRoutePath"].into_iter().all(is_named)
        && ["targetOwnerAccountId", "reporterUserId", "details"]
            .into_iter()
            .all(is_optional)
        && text_of(fact, "details").is_none_or(|details| js::length(details) <= MOST_DETAILS)
        && text_of(fact, "reason").is_some_and(|reason| REASONS.contains(&reason))
        && text_of(fact, "submittedAt").is_some_and(is_time)
        && fact["recovery"]["canonicalRequestHash"] == *hashed(&request(&REPORT, fact))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attempts::tests::{ACCOUNT, NAMED};

    const REVIEW: &str = "rev_1";

    fn attempt(name: &str, details: Option<&str>) -> Attempt {
        let asked = json!({ "targetId": REVIEW, "reason": "other", "details": details });
        Attempt::named(&REPORT, ACCOUNT, REVIEW, name, &asked).unwrap()
    }

    fn report(of: &Attempt) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 7,
            kind: SUBMITTED.into(),
            payload: json!({
                "reportId": "rpt_1",
                "targetType": "review",
                "targetId": REVIEW,
                "targetOwnerAccountId": "acc_2",
                "reporterKind": "account",
                "reporterKey": reporter(ACCOUNT),
                "reporterAccountId": ACCOUNT,
                "reporterUserId": "usr_1",
                "reason": "other",
                "details": null,
                "sourceRoutePath": "/reviews",
                "submittedAt": "2026-12-01T00:00:00.000Z",
                "recovery": of.recovery(),
            }),
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: ACCOUNT.into(),
        }
    }

    #[test]
    fn a_report_has_one_stream_for_a_review_and_an_account() {
        assert_eq!(
            stream("rev=1,%|x", "account:ab"),
            "marketplace.report-review-rev-1---x-account:ab"
        );
        // `marketplaceReporterFingerprint("account", " acc_1 ")` of the TypeScript.
        assert_eq!(
            reporter(" acc_1 "),
            "account:db4de6c972c6072817a949649f79475fddc5b79bfe4f315b885efbc9385be983"
        );
    }

    #[test]
    fn what_a_reporter_says_is_read_as_the_form_sends_it() {
        let read = |body: Value| Report::read(&body);
        let report =
            read(json!({ "reason": " other ", "details": " a ", "sourceRoutePath": "/x " }));
        let report = report.unwrap();
        assert_eq!(report.reason, "other");
        assert_eq!(report.told(), Ok((Some("a"), "/x")));
        let report = read(json!({ "reason": ["other"], "details": 7 })).unwrap();
        assert_eq!(report.told(), Ok((None, "/reviews")));
        for body in [
            json!({}),
            json!([]),
            json!({ "reason": "counterfeit-concern" }),
        ] {
            assert_eq!(read(body), Err(Stop::Refused(NO_REASON)));
        }
        let of = |details: String, source: &str| Report {
            reason: "other",
            details: Some(details),
            source: source.into(),
        };
        assert!(of("a".repeat(1000), "/").told().is_ok());
        assert_eq!(
            of("\u{1f600}".repeat(501), " ").told(),
            Err(Stop::Refused(LONG_DETAILS))
        );
        assert_eq!(of(" ".into(), " ").told(), Err(Stop::Refused(NO_SOURCE)));
    }

    #[test]
    fn a_report_is_read_back_for_the_attempt_that_made_it() {
        let own = attempt(NAMED, None);
        let stored = report(&own);
        let done = Done {
            id: "rpt_1".into(),
            version: 1,
            ..Done::default()
        };
        let told = |events: Option<&[Stored]>, attempt| told(events, attempt);
        assert_eq!(told(Some(&[]), &own), Ok(None));
        assert_eq!(
            told(Some(std::slice::from_ref(&stored)), &own),
            Ok(Some(done))
        );
        let other = attempt("another_name_of_this_one", None);
        assert_eq!(
            told(Some(std::slice::from_ref(&stored)), &other),
            Err(Stop::Reported)
        );
        let changed = attempt(NAMED, Some("more"));
        assert_eq!(
            told(Some(std::slice::from_ref(&stored)), &changed),
            Err(Stop::Attempt(Trouble::ReportReused))
        );
    }

    #[test]
    fn a_report_no_command_writes_is_not_read() {
        let own = attempt(NAMED, None);
        let stored = report(&own);
        let incomplete = Err(Stop::Attempt(Trouble::ReportIncomplete));
        assert_eq!(told(None, &own), incomplete);
        assert_eq!(
            told(Some(&[stored.clone(), stored.clone()]), &own),
            incomplete
        );
        for (name, value) in [
            ("reportId", json!("")),
            ("targetId", json!("rev_2")),
            ("targetOwnerAccountId", json!(1)),
            ("reporterKey", json!("account:x")),
            ("reporterAccountId", json!("acc_9")),
            ("reason", json!("counterfeit-concern")),
            ("details", json!("said later")),
            ("sourceRoutePath", Value::Null),
            ("submittedAt", json!("yesterday")),
            ("more", json!(1)),
        ] {
            let mut stored = stored.clone();
            stored.payload[name] = value;
            assert_eq!(told(Some(&[stored]), &own), incomplete, "{name}");
        }
        for (name, value) in [
            ("ownerStatus", json!("committed")),
            ("attemptKeyFingerprint", json!("x")),
        ] {
            let mut stored = stored.clone();
            stored.payload["recovery"][name] = value;
            assert_eq!(told(Some(&[stored]), &own), incomplete, "{name}");
        }
        let another = Stored {
            for_account_id: "acc_9".into(),
            ..stored
        };
        assert_eq!(told(Some(&[another]), &own), incomplete);
    }

    #[test]
    fn a_review_is_reported_while_anyone_can_read_it() {
        let row = |name: &str, value: Value| {
            let mut row = json!({
                "author_account_id": "acc_2",
                "subject_account_id": ACCOUNT,
                "status": "active",
                "is_revealed": true,
                "held": false,
            });
            row[name] = value;
            row.as_object().unwrap().clone()
        };
        let told = |row: &Row| reportable(Some(row), ACCOUNT).map(str::to_owned);
        assert_eq!(told(&row("held", json!(false))), Ok(ACCOUNT.to_owned()));
        for (name, value, words) in [
            (
                "status",
                json!("withdrawn"),
                "This review is no longer active.",
            ),
            (
                "is_revealed",
                json!(false),
                "This review has not been revealed yet.",
            ),
            (
                "held",
                json!(true),
                "This review is not publicly available.",
            ),
            (
                "author_account_id",
                json!(ACCOUNT),
                "Accounts cannot report a review they wrote.",
            ),
        ] {
            assert_eq!(told(&row(name, value)), Err(Stop::Refused(words)));
        }
        assert_eq!(
            reportable(None, ACCOUNT),
            Err(Stop::Refused("Review not found."))
        );
    }

    #[test]
    fn a_refusal_has_the_status_a_reporter_can_act_on() {
        let status = |stop| refused(stop).map(|answer| answer.status.as_u16());
        assert_eq!(status(Stop::Refused(NO_REASON)), Ok(400));
        assert_eq!(status(Stop::Reported), Ok(409));
        assert_eq!(status(Stop::Attempt(Trouble::Unnamed)), Ok(400));
        assert_eq!(status(Stop::Attempt(Trouble::Reused)), Ok(409));
        assert_eq!(status(Stop::Attempt(Trouble::Unconfirmed)), Ok(503));
        assert!(status(Stop::Overtaken).is_err());
    }
}
