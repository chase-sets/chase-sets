//! A report of a review or of a listing, for the operators to look at: `route.ts`, `runtime.ts` and `domain.ts`
//! of the reports.
//!
//! An account reports the same thing once, and so does a visitor a listing. The report is a stream of its own,
//! named after what it is of and who made it, and it is stored before the name its caller gave it. A send that
//! ended between the two is finished by the next one. What enough reports of a listing come to is in
//! `listing_reports.rs`.

use crate::{
    NAME, Row,
    attempts::{Attempt, Done, Kind, LISTING_REPORT, REPORT, Trouble, hashed, history, request},
    changes::{BEHIND, Maker, Stop, event, fields, text, text_of},
    listing::NOT_FOUND,
    listing_reports, streams,
};
use chase_sets_api_mounts::{
    Answer, Body, Call, Commits, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Context, Pool, Session, Stored, create_id, now};
use chase_sets_marketplace_inventory_supply_runner::listing::STREAM;
use chase_sets_marketplace_listing_moderation_runner as moderation;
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
pub const REPORTER_REQUIRED: &str = "Start a new report session before reporting this listing.";

const SUBMITTED: &str = "marketplace.report.submitted";
const DUPLICATE: &str = "This reporter has already reported this content.";
const LONG_DETAILS: &str = "Report details must be 1000 characters or fewer.";
const NO_SOURCE: &str = "Source route path is required.";
const OWN: &str = "Sellers cannot report their own listing.";
const MOST_DETAILS: usize = 1000;

/// The header that names a visitor.
const VISITOR: &str = "x-marketplace-anonymous-report-id";
/// Whom a visitor's report is stored for: `createVisitorReportContext`.
const TENANT: &str = "tnt_marketplace_reports";
const USER: &str = "usr_marketplace_reports";

/// What can be reported.
#[derive(Debug, PartialEq)]
pub struct About {
    kind: &'static Kind,
    pub reasons: [&'static str; 5],
    /// What is said of another reason.
    pub unreasoned: &'static str,
    /// Where a report comes from that does not say.
    source: &'static str,
}

/// `marketplaceReviewReportReasons`
pub static REVIEW: About = About {
    kind: &REPORT,
    reasons: [
        "harassment-or-abuse",
        "hate-or-discrimination",
        "personal-information",
        "spam-or-manipulation",
        "other",
    ],
    unreasoned: "Review report reason is invalid.",
    source: "/reviews",
};
/// `marketplaceListingReportReasons`
pub static LISTING: About = About {
    kind: &LISTING_REPORT,
    reasons: [
        "counterfeit-concern",
        "stolen-photos",
        "prohibited-item",
        "pricing-scam",
        "other",
    ],
    unreasoned: "Report reason is invalid.",
    source: "/listings",
};

impl About {
    fn of(attempt: &Attempt) -> &'static Self {
        match *attempt.kind() == LISTING_REPORT {
            true => &LISTING,
            false => &REVIEW,
        }
    }
}

/// `getReviewModerationTarget`
const TARGET: &str = "SELECT author_account_id, subject_account_id, status, \
    revealed_at IS NOT NULL AS is_revealed, held FROM marketplace_review_pages WHERE review_id = $1";

/// `marketplaceReporterFingerprint`
pub fn fingerprint(kind: &str, name: &str) -> String {
    format!("{kind}:{}", hashed(&json!([kind, js::trim(name)])))
}

/// Who reports something.
pub struct Reporter {
    maker: Maker,
    /// The account, or what the visitor is called by the page.
    name: String,
}

impl Reporter {
    pub fn account(maker: Maker) -> Self {
        let name = maker.account().to_owned();
        Self { maker, name }
    }

    /// A visitor is known by a fingerprint, which stands where the account of anyone else does. `guest` is the
    /// account of a checkout without one of its own, whose holder is a visitor too.
    pub fn visitor(call: &Call, guest: Option<&str>) -> Result<Self, Answer> {
        let header = call.header(VISITOR).unwrap_or_default();
        let name = Some(js::trim(&header)).filter(|name| coerce::is_guest(name));
        let Some(name) = name.or(guest) else {
            let (status, code) = (StatusCode::BAD_REQUEST, "reporter_required");
            return Err(Answer::error(status, code, REPORTER_REQUIRED));
        };
        Ok(Self::called(name, call.commits.clone()))
    }

    fn called(name: &str, commits: Commits) -> Self {
        let context = Context {
            tenant_id: TENANT.into(),
            performed_by_user_id: USER.into(),
            for_account_id: fingerprint("visitor", name),
            trace: None,
        };
        Self {
            maker: Maker { context, commits },
            name: name.to_owned(),
        }
    }

    /// The kind of one, and the name of it as it was stored before attempts had names.
    fn key(&self) -> String {
        format!("{}:{}", kind(self.maker.account()), js::trim(&self.name))
    }

    /// Whose reports are counted together. A visitor chooses the name, and not the address.
    pub fn counted(&self, address: &str) -> String {
        let account = self.maker.account();
        match kind(account) {
            "visitor" => format!("visitor:{address}"),
            kind => format!("{kind}:{account}"),
        }
    }
}

/// `reporterKind` of who an attempt is of.
fn kind(account: &str) -> &'static str {
    match account.starts_with("visitor:") {
        true => "visitor",
        false => "account",
    }
}

/// `reporterKey` of the same.
fn reporter(account: &str) -> String {
    match kind(account) {
        "visitor" => account.to_owned(),
        kind => fingerprint(kind, account),
    }
}

/// `stableReportStreamId`
fn stream(of: &str, target: &str, reporter: &str) -> String {
    let kept = |one: char| match one {
        '_' | '.' | ':' | '-' => one,
        one if one.is_ascii_alphanumeric() => one,
        _ => '-',
    };
    let name = format!("marketplace.report-{of}-{target}-{reporter}");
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
    fn read(about: &About, body: &Value) -> Result<Self, Stop> {
        let given = text(body, "reason")?;
        let given = js::trim(&given);
        let reason = about.reasons.into_iter().find(|reason| *reason == given);
        Ok(Self {
            reason: reason.ok_or(Stop::Refused(about.unreasoned))?,
            details: text_of(body, "details").map(str::to_owned),
            source: text_of(body, "sourceRoutePath")
                .unwrap_or(about.source)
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

/// `POST /reviews/{id}/report` and `POST /listings/{id}/report`
pub async fn submit(
    db: &Pool,
    about: &'static About,
    by: &Reporter,
    id: &str,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match fields(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    match submitted(db, about, by, id, body).await {
        Ok(done) => {
            let mut told = json!({
                "id": done.id,
                "version": done.version,
                "status": "submitted",
                "targetType": about.kind.of,
                "targetId": id,
            });
            for name in COUNTED {
                if let Some(value) = done.whole.as_ref().and_then(|whole| whole.get(name)) {
                    told[name] = value.clone();
                }
            }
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

/// What is told of a listing's reports beside the report itself.
const COUNTED: [&str; 3] = ["reportCount", "threshold", "autoUnlisted"];

/// `listingReportAttemptResultSchema`: what a report of a listing came to, as its attempt stored it.
pub fn result(result: &Value) -> Option<Value> {
    let is_whole = |name: &str, least| result[name].as_i64().is_some_and(|number| number >= least);
    let is_one = result.as_object()?.len() == 5
        && result["reportId"].as_str().is_some_and(|id| !id.is_empty())
        && is_whole("version", 1)
        && is_whole("reportCount", 0)
        && is_whole("threshold", 1)
        && result["autoUnlisted"].is_boolean();
    is_one.then(|| result.clone())
}

/// `reportReview` and `reportListing`
async fn submitted(
    db: &Pool,
    about: &'static About,
    by: &Reporter,
    id: &str,
    body: Value,
) -> Result<Done, Stop> {
    let report = Report::read(about, &body)?;
    let asked = json!({ "targetId": id, "reason": report.reason, "details": report.details });
    let name = text_of(&body, "attemptId").unwrap_or_default();
    let maker = &by.maker;
    let attempt = Attempt::named(about.kind, maker.account(), id, name, &asked)?;
    if let Some(first) = attempt.read(db, maker).await? {
        return Ok(first);
    }
    if *about == LISTING {
        let owner = seller(db, by, id).await?;
        let kept = match prior(db, &attempt).await? {
            Some(prior) => prior,
            None => made(db, by, &attempt, &report, owner.as_deref()).await?,
        };
        // It is stored, and counts whatever keeps the listing on sale now.
        let counted = listing_reports::settle(db, maker, id, &kept).await?;
        let result = json!({
            "reportId": kept.id,
            "version": kept.version,
            "reportCount": counted.reporters,
            "threshold": counted.enough,
            "autoUnlisted": counted.is_unlisted,
        });
        let done = Done {
            whole: Some(result),
            ..kept.done()
        };
        let done = attempt.commit(db, maker, &[], done).await;
        // The answer names the attempt first, and then what the report did to the listing, also where
        // the attempt fails.
        maker.commits.record(NAME, &counted.stored);
        return done;
    }
    let kept = match prior(db, &attempt).await? {
        Some(prior) => prior,
        None => {
            let found = rows::all(db, TARGET, &[Bind::Text(id)]).await?;
            let subject = reportable(found.first(), maker.account())?;
            made(db, by, &attempt, &report, Some(subject)).await?
        }
    };
    attempt.commit(db, maker, &[], kept.done()).await
}

/// Whose the listing `id` is, where the reporter may report it.
async fn seller(db: &Pool, by: &Reporter, id: &str) -> Result<Option<String>, Stop> {
    let history = streams::whole(db, &format!("{STREAM}{id}"), None).await?;
    let listing = moderation::fold(&history.facts).map_err(listing_reports::unread)?;
    if !listing.created {
        return Err(Stop::Refused(NOT_FOUND));
    }
    let owner = listing.account.as_ref().and_then(Value::as_str);
    match owner == Some(by.maker.account()) {
        true => Err(Stop::Refused(OWN)),
        false => Ok(owner.map(str::to_owned)),
    }
}

async fn prior(db: &Pool, attempt: &Attempt) -> Result<Option<Kept>, Stop> {
    let mut session = db.session().await.map_err(Failed::from)?;
    stored(&mut session, attempt).await
}

/// `submitReport`, of something of `owner`'s.
async fn made(
    db: &Pool,
    by: &Reporter,
    attempt: &Attempt,
    report: &Report,
    owner: Option<&str>,
) -> Result<Kept, Stop> {
    let (of, target, account) = (attempt.kind().of, attempt.target(), attempt.account());
    // One stored before attempts had names.
    let older = stream(of, target, &by.key());
    let older = {
        let mut session = db.session().await.map_err(Failed::from)?;
        history(&mut session, &older).await?
    };
    if older.is_none_or(|older| !older.is_empty()) {
        return Err(Stop::Reported);
    }
    let (details, source) = report.told()?;
    let kept = Kept {
        id: create_id("rpt"),
        version: 1,
        at: now(),
    };
    let (kind, reporter) = (kind(account), reporter(account));
    let by_account = kind == "account";
    let user = &by.maker.context.performed_by_user_id;
    let owner = owner.map(js::trim).filter(|owner| !owner.is_empty());
    let submitted = json!({
        "reportId": kept.id,
        "targetType": of,
        "targetId": target,
        "targetOwnerAccountId": owner,
        "reporterKind": kind,
        "reporterKey": reporter,
        "reporterAccountId": by_account.then_some(account),
        "reporterUserId": by_account.then_some(user),
        "reason": report.reason,
        "details": details,
        "sourceRoutePath": source,
        "submittedAt": kept.at,
        "recovery": attempt.recovery(),
    });
    let own = stream(of, target, &reporter);
    let events = [event(SUBMITTED, submitted)];
    // The answer does not name this event, but the one of the attempt.
    match by.maker.put(db, &own, 0, &events).await {
        Ok(_) => Ok(kept),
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

/// A report as it is stored.
#[derive(Debug, PartialEq)]
pub struct Kept {
    pub id: String,
    pub version: i64,
    /// When it was made.
    pub at: String,
}

impl Kept {
    fn done(self) -> Done {
        Done {
            id: self.id,
            version: self.version,
            ..Done::default()
        }
    }
}

/// `readReport`: the report this reporter made of what `attempt` is of, where it is of this attempt.
pub async fn stored(session: &mut Session, attempt: &Attempt) -> Result<Option<Kept>, Stop> {
    let (of, reporter) = (attempt.kind().of, reporter(attempt.account()));
    let stream = stream(of, attempt.target(), &reporter);
    let events = history(session, &stream).await?;
    told(events.as_deref(), attempt)
}

fn told(events: Option<&[Stored]>, attempt: &Attempt) -> Result<Option<Kept>, Stop> {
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
    // A visitor has no account.
    let is_known = |name| !event.payload[name].is_null();
    if kind(attempt.account()) == "visitor"
        && (is_known("reporterAccountId") || is_known("reporterUserId"))
    {
        return Err(incomplete);
    }
    let said = |name| text_of(&event.payload, name).map(str::to_owned);
    match (said("reportId"), said("submittedAt")) {
        (Some(id), Some(at)) => Ok(Some(Kept {
            id,
            version: event.version,
            at,
        })),
        _ => Err(incomplete),
    }
}

/// Whether what an attempt stored of itself is of the same kind, reporter and target as `own`.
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

/// `reportAttemptFactSchema`, and that the report is this reporter's of what `attempt` is of and says what its
/// attempt asked for.
fn is_report(event: &Stored, attempt: &Attempt) -> bool {
    let (fact, account) = (&event.payload, attempt.account());
    let about = About::of(attempt);
    let own = (kind(account) == "account").then_some(account);
    let is_named = |name| text_of(fact, name).is_some_and(|text| !text.is_empty());
    let is_optional = |name: &str| {
        let value = fact.get(name);
        value.is_some_and(|value| value.is_null() || value.is_string())
    };
    let is_time = |text: &str| {
        text.ends_with('Z') && text.contains('T') && matches!(time::parse(text), Parsed::Ms(_))
    };
    event.kind == SUBMITTED
        && event.for_account_id == account
        && fact.as_object().is_some_and(|fact| fact.len() == 13)
        && fact["targetType"] == *about.kind.of
        && fact["targetId"] == *attempt.target()
        && fact["reporterKind"] == *kind(account)
        && fact["reporterKey"] == *reporter(account)
        && (own.is_none() || text_of(fact, "reporterAccountId") == own)
        && ["reportId", "sourceRoutePath"].into_iter().all(is_named)
        && [
            "targetOwnerAccountId",
            "reporterAccountId",
            "reporterUserId",
            "details",
        ]
        .into_iter()
        .all(is_optional)
        && text_of(fact, "details").is_none_or(|details| js::length(details) <= MOST_DETAILS)
        && text_of(fact, "reason").is_some_and(|reason| about.reasons.contains(&reason))
        && text_of(fact, "submittedAt").is_some_and(is_time)
        && fact["recovery"]["canonicalRequestHash"] == *hashed(&request(about.kind, fact))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attempts::tests::{ACCOUNT, NAMED};

    const ONE: &str = "rev_1";

    fn attempt(name: &str, details: Option<&str>) -> Attempt {
        let asked = json!({ "targetId": ONE, "reason": "other", "details": details });
        Attempt::named(&REPORT, ACCOUNT, ONE, name, &asked).unwrap()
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
                "targetId": ONE,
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
            stream("review", "rev=1,%|x", "account:ab"),
            "marketplace.report-review-rev-1---x-account:ab"
        );
        // `marketplaceReporterFingerprint("account", " acc_1 ")` of the TypeScript.
        assert_eq!(
            reporter(" acc_1 "),
            "account:db4de6c972c6072817a949649f79475fddc5b79bfe4f315b885efbc9385be983"
        );
    }

    /// The hash is that of `marketplaceReporterFingerprint("visitor", "anon_1")`.
    #[test]
    fn a_visitor_is_known_by_a_fingerprint_alone() {
        let by = Reporter::called("anon_1", Commits::default());
        let account = by.maker.account();
        assert_eq!(
            account,
            "visitor:9c02968d4bd113d023a85f9ec41284276a4948fd45e9cff008d3e28bd493b8bf"
        );
        assert_eq!((kind(account), &*reporter(account)), ("visitor", account));
        assert_eq!(by.key(), "visitor:anon_1");
        assert_eq!(by.counted("203.0.113.7"), "visitor:203.0.113.7");
        assert_eq!(by.maker.context.tenant_id, TENANT);

        let asked = json!({ "targetId": "lst_1", "reason": "other", "details": null });
        let own = Attempt::named(&LISTING_REPORT, account, "lst_1", NAMED, &asked).unwrap();
        let mut stored = report(&own);
        for (name, value) in [
            ("targetType", json!("listing")),
            ("targetId", json!("lst_1")),
            ("reporterKind", json!("visitor")),
            ("reporterKey", json!(account)),
            ("reporterAccountId", Value::Null),
            ("reporterUserId", Value::Null),
        ] {
            stored.payload[name] = value;
        }
        stored.for_account_id = account.into();
        let is_kept = |stored: &Stored| told(Some(std::slice::from_ref(stored)), &own).is_ok();
        assert!(is_kept(&stored));
        for name in ["reporterAccountId", "reporterUserId"] {
            let mut stored = stored.clone();
            stored.payload[name] = "usr_1".into();
            assert!(!is_kept(&stored), "{name}");
        }
    }

    #[test]
    fn what_reports_of_a_listing_came_to_is_read_as_it_was_stored() {
        let whole = json!({
            "reportId": "rpt_1",
            "version": 1,
            "reportCount": 3,
            "threshold": 3,
            "autoUnlisted": true,
        });
        assert_eq!(result(&whole).as_ref(), Some(&whole));
        for (name, value) in [
            ("reportId", json!("")),
            ("version", json!(0)),
            ("reportCount", json!(-1)),
            ("threshold", json!(0)),
            ("autoUnlisted", json!("yes")),
            ("more", json!(1)),
        ] {
            let mut whole = whole.clone();
            whole[name] = value;
            assert_eq!(result(&whole), None, "{name}");
        }
    }

    #[test]
    fn what_a_reporter_says_is_read_as_the_form_sends_it() {
        let read = |body: Value| Report::read(&REVIEW, &body);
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
            assert_eq!(read(body), Err(Stop::Refused(REVIEW.unreasoned)));
        }
        let of_listing =
            Report::read(&LISTING, &json!({ "reason": "counterfeit-concern" })).unwrap();
        assert_eq!(of_listing.told(), Ok((None, "/listings")));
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
        let kept = Kept {
            id: "rpt_1".into(),
            version: 1,
            at: "2026-12-01T00:00:00.000Z".into(),
        };
        let told = |events: Option<&[Stored]>, attempt| told(events, attempt);
        assert_eq!(told(Some(&[]), &own), Ok(None));
        assert_eq!(
            told(Some(std::slice::from_ref(&stored)), &own),
            Ok(Some(kept))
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
        assert_eq!(status(Stop::Refused(REVIEW.unreasoned)), Ok(400));
        assert_eq!(status(Stop::Reported), Ok(409));
        assert_eq!(status(Stop::Attempt(Trouble::Unnamed)), Ok(400));
        assert_eq!(status(Stop::Attempt(Trouble::Reused)), Ok(409));
        assert_eq!(status(Stop::Attempt(Trouble::Unconfirmed)), Ok(503));
        assert!(status(Stop::Overtaken).is_err());
    }
}
