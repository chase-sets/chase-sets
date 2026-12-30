//! What an account writes of another after an order: `runtime.ts` and `domain.ts` of the reviews. Its reader
//! is told of nothing here that `reviews.rs` keeps from it.
//!
//! A review is decided from its own events. The read model says which review an account may change, and
//! whether it may write one at all.

use crate::{
    Row,
    attempts::{Attempt, Done, REPLY, SUBMIT},
    authored_text::rejection,
    changes::{BEHIND, Maker, Stop, UNREADABLE, asked, event, odd, sent, text, text_of},
    reviews::MISSING,
    streams,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Append, Expected, NewEvent, Pool, create_id, now};
use chase_sets_marketplace_listing_command_runner::attempt::derived_id;
use chase_sets_marketplace_review_moderation_runner::{REDACTED, WITHDRAWN, fold};
use chase_sets_marketplace_review_support_runner::{POLICY_VERSION, held_directions};
use chase_sets_marketplace_review_sweeps_runner::{
    Reason, direction, hold_stream, reveal, review_stream,
};
use chase_sets_projection_runner::{Fact, js};
use http::StatusCode;
use serde_json::{Value, json};

/// The surface whose limit all that an account writes in reviews shares. Taking a review back is not limited.
pub const SURFACE: &str = "marketplace.review.authoring";
/// `rateLimitEnvKey` of it.
pub const LIMIT_KEY: &str = "MARKETPLACE_REVIEW_AUTHORING";

const SUBMITTED: &str = "marketplace.review.submitted";
const UPDATED: &str = "marketplace.review.updated";
const REPLIED: &str = "marketplace.review.reply-submitted";

const HELD: &str = "Review is paused while support reviews the order.";
const EXISTS: &str = "An active review already exists for this order and direction.";
const CLOSED: &str = "This transaction's review window has closed.";
const NO_REVIEW: &str = "Review must be submitted first.";
const UNEDITABLE: &str = "Reviews cannot be edited after they are revealed.";
const UNWITHDRAWABLE: &str = "Reviews cannot be withdrawn after they are revealed.";

/// The most UTF-16 units of a review's words, and of a reply's.
const MOST: usize = 1000;

/// `getReviewEligibility`. The deadline is compared as `Date.parse` reads it.
const ELIGIBLE: &str = "SELECT author_role, submission_state, \
    effective_deadline_at::text AS deadline, \
    date_trunc('milliseconds', effective_deadline_at) <= $4::text::timestamptz AS is_over \
    FROM marketplace_review_eligibility_pages \
    WHERE order_id = $1 AND author_account_id = $2 AND subject_account_id = $3";

/// `findActiveReviewForDirection`
const ACTIVE: &str = "SELECT review_id FROM marketplace_review_pages \
    WHERE order_id = $1 AND author_account_id = $2 AND subject_account_id = $3 AND status = 'active' \
    ORDER BY submitted_at ASC, review_id ASC LIMIT 1";

/// `findPendingCounterpartReview`
const COUNTERPART: &str = "SELECT review_id FROM marketplace_review_pages \
    WHERE order_id = $1 AND author_account_id = $2 AND subject_account_id = $3 AND status = 'active' \
    AND revealed_at IS NULL AND held = false LIMIT 1";

/// `requireOwnedReview`
const OWN: &str = "SELECT order_id, author_role, status, revealed_at IS NOT NULL AS is_revealed, held \
    FROM marketplace_review_pages WHERE review_id = $1 AND author_account_id = $2";

/// `POST /reviews`
pub async fn submit(db: &Pool, maker: &Maker, body: Body) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    match submitted(db, maker, body).await {
        Ok(done) => Ok(Answer::new(StatusCode::CREATED, told(&done, "submitted"))),
        Err(stop) => refused(stop),
    }
}

/// `POST /reviews/{id}/update`
pub async fn update(db: &Pool, maker: &Maker, id: &str, body: Body) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    answered(updated(db, maker, id, body).await, id, "updated")
}

/// `POST /reviews/{id}/withdraw`
pub async fn withdraw(db: &Pool, maker: &Maker, id: &str) -> Result<Answer, Failed> {
    answered(withdrawn(db, maker, id).await, id, "withdrawn")
}

/// `POST /reviews/{id}/reply`, by the account the review is about.
pub async fn reply(db: &Pool, maker: &Maker, id: &str, body: Body) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        // What cannot be read says nothing.
        Ok(body) => body.unwrap_or_else(|| json!({})),
        Err(refused) => return Ok(refused),
    };
    match replied(db, maker, id, body).await {
        Ok(done) => {
            let told = json!({
                "id": done.id,
                "replyId": done.reply,
                "version": done.version,
                "status": "submitted",
            });
            Ok(Answer::new(StatusCode::CREATED, told))
        }
        Err(stop) => refused(stop),
    }
}

fn told(done: &Done, status: &str) -> Value {
    json!({ "id": done.id, "version": done.version, "status": status })
}

fn answered(version: Result<i64, Stop>, id: &str, status: &str) -> Result<Answer, Failed> {
    match version {
        Ok(version) => {
            let done = json!({ "id": id, "version": version, "status": status });
            Ok(Answer::ok(done))
        }
        Err(stop) => refused(stop),
    }
}

/// `reviewErrorResponse`. A failure that is not the caller's is told as one.
fn refused(stop: Stop) -> Result<Answer, Failed> {
    let (code, words) = match stop {
        Stop::Refused(words) => ("validation_failed", words),
        Stop::Overtaken => {
            return Ok(Answer::error(StatusCode::CONFLICT, "conflict", BEHIND));
        }
        Stop::Held => ("review_held", HELD),
        Stop::Unsafe(rejection) => rejection.told(),
        Stop::Attempt(trouble) => trouble.told(),
        Stop::Failed(failed) => return Err(failed),
        Stop::Reported => return Err(Failed("a review has no such refusal".into())),
    };
    Ok(Answer::error(StatusCode::BAD_REQUEST, code, words))
}

/// `Number(value ?? 0)`
fn number(body: &Value, name: &str) -> Result<f64, Stop> {
    let number = body.get(name).map_or(Some(0.0), coerce::number);
    number.ok_or(Stop::Refused(UNREADABLE))
}

/// `normalizeRating`
fn rating(given: f64) -> Result<i64, Stop> {
    if !given.is_finite() || given.fract() != 0.0 {
        return Err(Stop::Refused("Rating must be a whole number."));
    }
    if !(1.0..=5.0).contains(&given) {
        return Err(Stop::Refused("Rating must be between 1 and 5."));
    }
    Ok(given as i64)
}

/// `normalizeFeedback`, and that a public text may hold what it does. `previous` is what the review says
/// already, which is not judged again.
fn feedback<'a>(given: Option<&'a str>, previous: Option<&str>) -> Result<Option<&'a str>, Stop> {
    let Some(words) = given.map(js::trim).filter(|words| !words.is_empty()) else {
        return Ok(None);
    };
    if js::length(words) > MOST {
        return Err(Stop::Refused("Feedback must be 1000 characters or fewer."));
    }
    if previous == Some(words) {
        return Ok(Some(words));
    }
    match rejection(words) {
        Some(rejection) => Err(Stop::Unsafe(rejection)),
        None => Ok(Some(words)),
    }
}

/// `normalizeReplyFeedback`, and the same.
fn reply_feedback(given: &str) -> Result<&str, Stop> {
    let words = js::trim(given);
    if words.is_empty() {
        return Err(Stop::Refused("Reply feedback is required."));
    }
    if js::length(words) > MOST {
        return Err(Stop::Refused(
            "Reply feedback must be 1000 characters or fewer.",
        ));
    }
    match rejection(words) {
        Some(rejection) => Err(Stop::Unsafe(rejection)),
        None => Ok(words),
    }
}

/// `normalizeRequiredText`
fn required<'a>(given: &'a str, words: &'static str) -> Result<&'a str, Stop> {
    match js::trim(given) {
        "" => Err(Stop::Refused(words)),
        given => Ok(given),
    }
}

/// A text PostgreSQL can hold. What nothing is named has none of what is asked after it.
fn is_name(id: &str) -> bool {
    !id.contains('\0')
}

/// The directions of an order's reviews that support keeps from being written, changed and read.
async fn held(db: &Pool, order: &str) -> Result<Vec<&'static str>, Stop> {
    let history = streams::whole(db, &hold_stream(order), None).await?;
    held_directions(&history.facts).map_err(|_| odd())
}

/// `submitReview`
async fn submitted(db: &Pool, maker: &Maker, body: Option<Value>) -> Result<Done, Stop> {
    let body = asked(body)?;
    let author = maker.account();
    let (order_given, subject_given) = (text(&body, "orderId")?, text(&body, "subjectAccountId")?);
    let given = number(&body, "rating")?;
    let words = text_of(&body, "feedback");
    let order = required(&order_given, "Order is required.")?;
    let subject = required(&subject_given, "Review subject is required.")?;
    if subject == author {
        return Err(Stop::Refused("Accounts cannot review themselves."));
    }
    let asked = |order: &str, subject: &str| {
        json!({
            "orderId": order,
            "subjectAccountId": subject,
            "rating": given,
            "feedback": words,
        })
    };
    let name = text_of(&body, "attemptId").unwrap_or_default();
    let attempt = Attempt::named(&SUBMIT, author, order, name, &asked(order, subject))?
        .sent_as(&asked(&order_given, &subject_given));
    if let Some(first) = attempt.read(db, maker).await? {
        return Ok(first);
    }
    let at = now();
    let allowed = eligible(db, [order, author, subject], &at).await?;
    let parties = [Bind::Text(order), Bind::Text(author), Bind::Text(subject)];
    if !rows::all(db, ACTIVE, &parties).await?.is_empty() {
        let first = attempt.read(db, maker).await?;
        return first.ok_or(Stop::Refused(EXISTS));
    }
    // The page can be behind, or hold a review whose id is made of nothing. The stream decides.
    let Some(id) = next_id(db, [order, author, subject]).await? else {
        let first = attempt.read(db, maker).await?;
        return first.ok_or(Stop::Refused(EXISTS));
    };
    let scored = streams::whole(db, &scoring_stream(order), None).await?;
    let rating = rating(given)?;
    let feedback = feedback(words, None)?;
    let mut review = json!({
        "reviewId": id,
        "orderId": order,
        "authorAccountId": author,
        "subjectAccountId": subject,
        "authorRole": allowed.role,
        "rating": rating,
        "feedback": feedback,
        "submittedAt": at,
        "reviewWindowExpiresAt": allowed.deadline,
    });
    for (name, value) in scoring(&scored.facts, allowed.role) {
        review[name] = value;
    }
    let events = [event(SUBMITTED, review)];
    let own = review_stream(&id);
    let change = Append {
        stream: &own,
        expected: Expected::Version(0),
        context: &maker.context,
        events: &events,
    };
    let done = Done {
        id,
        reply: None,
        version: 1,
    };
    let made = attempt.commit(db, maker, &[change], done).await;
    let is_overtaken = matches!(made, Err(Stop::Overtaken));
    if is_overtaken && next_id(db, [order, author, subject]).await?.is_none() {
        // The same was written under another name first.
        return Err(Stop::Refused(EXISTS));
    }
    let done = made?;
    // It is stored, whatever becomes of this.
    if let Err(stop) = reveal_both(db, maker, order, subject, &done.id).await {
        let why = match &stop {
            Stop::Failed(Failed(why)) => why.as_str(),
            _ => BEHIND,
        };
        tracing::warn!(
            r#type = "marketplace.review.not-revealed",
            review = %done.id,
            reason = %why,
            "A stored review was not shown with the other side's. The worker shows both."
        );
    }
    Ok(done)
}

/// `directionReviewId`: the id of the review of an order by one side of the other, so that of two sent at once
/// only one can be stored. A review that is taken back keeps its id, and the next one is of the next generation.
fn review_id([order, author, subject]: [&str; 3], generation: u32) -> String {
    let parts = json!(["review.submit", order, author, subject, generation]);
    derived_id("rev", &parts)
}

/// `nextReviewId`: the id of the next review, or none while there is one.
async fn next_id(db: &Pool, parties: [&str; 3]) -> Result<Option<String>, Stop> {
    let mut generation = 0;
    loop {
        let id = review_id(parties, generation);
        let history = streams::whole(db, &review_stream(&id), None).await?.facts;
        if history.is_empty() {
            return Ok(Some(id));
        }
        // No other events have the name of a review.
        let review = Standing::read(&history).map_err(|_| odd())?;
        if !review.is_withdrawn {
            return Ok(None);
        }
        generation += 1;
    }
}

/// Whether and until when an account may review another for an order.
struct Allowed {
    role: &'static str,
    deadline: String,
}

async fn eligible(db: &Pool, parties: [&str; 3], at: &str) -> Result<Allowed, Stop> {
    const NOT_YET: &str = "This transaction is not eligible for review yet.";
    let [order, author, subject] = parties;
    if !is_name(subject) {
        return Err(Stop::Refused(NOT_YET));
    }
    let binds = [order, author, subject, at].map(Bind::Text);
    let found = rows::all(db, ELIGIBLE, &binds).await?;
    let row = found.first().ok_or(Stop::Refused(NOT_YET))?;
    // `inferAuthorRoleFromEligibility`
    let role = match crate::text(row, "author_role")? {
        "seller" => "seller",
        _ => "buyer",
    };
    let state = crate::text(row, "submission_state")?;
    if state == "held" || held(db, order).await?.contains(&direction(role)) {
        return Err(Stop::Held);
    }
    if state == "expired" || flag(row, "is_over")? {
        return Err(Stop::Refused(CLOSED));
    }
    Ok(Allowed {
        role,
        deadline: crate::text(row, "deadline")?.to_owned(),
    })
}

fn flag(row: &Row, column: &str) -> Result<bool, Failed> {
    row.get(column)
        .and_then(Value::as_bool)
        .ok_or_else(rows::unread)
}

fn scoring_stream(order: &str) -> String {
    format!("marketplace.review-scoring-{order}")
}

/// What support found counts for or against a review: `reviewScoringForAuthorRole` of the last that was
/// told of the order, as `normalizeMarketplaceReviewSubmittedScoring` keeps it.
fn scoring(facts: &[Fact], role: &str) -> [(&'static str, Value); 5] {
    let told = facts.last().map(|fact| &fact.payload);
    let decision = match (told, role) {
        (None, _) => {
            &json!({ "scoringDisposition": "included", "reasonCode": "normal-completion" })
        }
        (Some(told), "buyer") => &told["buyerToSeller"],
        (Some(told), _) => &told["sellerToBuyer"],
    };
    let disposition = &decision["scoringDisposition"];
    let reason = &decision["reasonCode"];
    let is_one_of =
        |value: &Value, names: &[&str]| value.as_str().is_some_and(|value| names.contains(&value));
    if !is_one_of(disposition, &["included", "context-only"]) || !is_one_of(reason, &REASONS) {
        return [
            ("scoringDisposition", "context-only".into()),
            ("scoringReasonCode", UNRECOGNIZED.into()),
            ("scoringPolicyVersion", "unrecognized".into()),
            ("scoringSourceFactVersions", json!([])),
            ("scoringOperationalSignal", UNRECOGNIZED.into()),
        ];
    }
    let signal = told.map(|told| &told["operationalSignal"]);
    let signal =
        signal.filter(|signal| is_one_of(signal, &["responsibility-missing", UNRECOGNIZED]));
    [
        ("scoringDisposition", disposition.clone()),
        ("scoringReasonCode", reason.clone()),
        ("scoringPolicyVersion", POLICY_VERSION.into()),
        ("scoringSourceFactVersions", versions(told).into()),
        ("scoringOperationalSignal", json!(signal)),
    ]
}

const UNRECOGNIZED: &str = "responsibility-unrecognized";

/// `marketplaceReviewScoringReasonCodes`
pub const REASONS: [&str; 10] = [
    "normal-completion",
    "subject-responsible",
    "reviewer-responsible",
    "external-responsibility",
    "non-directional-responsibility",
    "responsibility-undetermined",
    UNRECOGNIZED,
    "multiple-responsibilities",
    "seller-responsible-cancellation",
    "support-request-open",
];

/// The support requests that were looked at, each at the last version told of it.
fn versions(told: Option<&Value>) -> Vec<Value> {
    let facts = told.and_then(|told| told["supportFacts"].as_array());
    let mut versions: Vec<Value> = Vec::new();
    for fact in facts.into_iter().flatten() {
        let version = json!({
            "supportRequestId": fact["supportRequestId"],
            "sourceStreamVersion": fact["sourceStreamVersion"],
            "status": fact["status"],
        });
        let is_same = |known: &&mut Value| known["supportRequestId"] == version["supportRequestId"];
        match versions.iter_mut().find(is_same) {
            Some(known) => *known = version,
            None => versions.push(version),
        }
    }
    versions
}

/// Once both have written of an order, both reviews are shown. Where the other is not seen here yet, the
/// sweep of the worker shows them.
async fn reveal_both(
    db: &Pool,
    maker: &Maker,
    order: &str,
    subject: &str,
    own: &str,
) -> Result<(), Stop> {
    let counterpart = [order, subject, maker.account()].map(Bind::Text);
    let found = rows::all(db, COUNTERPART, &counterpart).await?;
    let Some(counterpart) = found.first() else {
        return Ok(());
    };
    if !held(db, order).await?.is_empty() {
        return Ok(());
    }
    let at = now();
    for review in [own, crate::text(counterpart, "review_id")?] {
        let stream = review_stream(review);
        let history = streams::whole(db, &stream, None).await?.facts;
        let events = reveal(&history, Reason::CounterpartSubmitted, &at).map_err(|_| odd())?;
        let events: Vec<NewEvent> = events
            .into_iter()
            .map(|(kind, payload)| event(kind, payload))
            .collect();
        maker
            .store(db, &stream, history.len() as i64, &events)
            .await?;
    }
    Ok(())
}

/// A review the caller wrote, as the read model has it.
struct Own {
    is_active: bool,
    is_revealed: bool,
}

/// `requireOwnedReview`, and that support does not hold it.
async fn own(db: &Pool, maker: &Maker, id: &str) -> Result<Own, Stop> {
    if !is_name(id) {
        return Err(Stop::Refused(MISSING));
    }
    let binds = [Bind::Text(id), Bind::Text(maker.account())];
    let found = rows::all(db, OWN, &binds).await?;
    let row = found.first().ok_or(Stop::Refused(MISSING))?;
    let direction = direction(crate::text(row, "author_role")?);
    let order = crate::text(row, "order_id")?;
    if flag(row, "held")? || held(db, order).await?.contains(&direction) {
        return Err(Stop::Held);
    }
    Ok(Own {
        is_active: crate::text(row, "status")? == "active",
        is_revealed: flag(row, "is_revealed")?,
    })
}

/// A review as its events leave it.
#[derive(Debug, PartialEq)]
struct Standing<'a> {
    /// What was said when it was written.
    origin: &'a Value,
    is_withdrawn: bool,
    is_revealed: bool,
    feedback: Option<&'a str>,
    /// Whether there is a reply, or was one.
    is_replied: bool,
}

impl<'a> Standing<'a> {
    /// `evolveReview` over the events of a review. A name whose events begin with something else is of no
    /// review.
    fn read(facts: &'a [Fact]) -> Result<Self, Stop> {
        if facts.first().is_none_or(|first| first.kind != SUBMITTED) {
            return Err(Stop::Refused(NO_REVIEW));
        }
        let review = fold(facts).map_err(|_| odd())?;
        let origin = facts.iter().rposition(|fact| fact.kind == SUBMITTED);
        let facts = &facts[origin.unwrap_or_default()..];
        let mut words = None;
        let mut is_replied = false;
        for fact in facts {
            match fact.kind.as_str() {
                SUBMITTED | UPDATED => words = text_of(&fact.payload, "feedback").map(js::trim),
                REDACTED => words = None,
                REPLIED => is_replied = true,
                _ => {}
            }
        }
        Ok(Self {
            origin: &facts[0].payload,
            is_withdrawn: review.withdrawn,
            is_revealed: review.revealed,
            feedback: words.filter(|words| !words.is_empty()),
            is_replied,
        })
    }
}

/// `updateReview`
async fn updated(db: &Pool, maker: &Maker, id: &str, body: Option<Value>) -> Result<i64, Stop> {
    let body = asked(body)?;
    let given = number(&body, "rating")?;
    let own = own(db, maker, id).await?;
    if !own.is_active {
        return Err(Stop::Refused("Only active reviews can be updated."));
    }
    if own.is_revealed {
        return Err(Stop::Refused(UNEDITABLE));
    }
    let rating = rating(given)?;
    let stream = review_stream(id);
    let history = streams::whole(db, &stream, None).await?.facts;
    let review = Standing::read(&history)?;
    if review.is_withdrawn {
        return Err(Stop::Refused("Withdrawn reviews cannot be updated."));
    }
    if review.is_revealed {
        return Err(Stop::Refused(UNEDITABLE));
    }
    let updated = json!({
        "reviewId": review.origin["reviewId"],
        "rating": rating,
        "feedback": feedback(text_of(&body, "feedback"), review.feedback)?,
        "updatedAt": now(),
    });
    let version = history.len() as i64;
    maker
        .store(db, &stream, version, &[event(UPDATED, updated)])
        .await
}

/// `withdrawReview`. One that is withdrawn already stays as it is.
async fn withdrawn(db: &Pool, maker: &Maker, id: &str) -> Result<i64, Stop> {
    let own = own(db, maker, id).await?;
    if own.is_active && own.is_revealed {
        return Err(Stop::Refused(UNWITHDRAWABLE));
    }
    let stream = review_stream(id);
    let history = streams::whole(db, &stream, None).await?.facts;
    let review = Standing::read(&history)?;
    let mut events = Vec::new();
    if !review.is_withdrawn {
        if review.is_revealed {
            return Err(Stop::Refused(UNWITHDRAWABLE));
        }
        let withdrawn = json!({ "reviewId": review.origin["reviewId"], "withdrawnAt": now() });
        events.push(event(WITHDRAWN, withdrawn));
    }
    maker
        .store(db, &stream, history.len() as i64, &events)
        .await
}

/// `submitReviewReply`
async fn replied(db: &Pool, maker: &Maker, id: &str, body: Value) -> Result<Done, Stop> {
    let body = asked(Some(body))?;
    let account = maker.account();
    let words = text_of(&body, "feedback").unwrap_or_default();
    let name = text_of(&body, "attemptId").unwrap_or_default();
    let request = json!({ "reviewId": id, "feedback": words });
    let attempt = Attempt::named(&REPLY, account, id, name, &request)?;
    if let Some(first) = attempt.read(db, maker).await? {
        return Ok(first);
    }
    let stream = review_stream(id);
    let history = streams::whole(db, &stream, None).await?.facts;
    let review = Standing::read(&history)?;
    if review.is_replied
        && let Some(first) = attempt.read(db, maker).await?
    {
        return Ok(first);
    }
    let role = text_of(review.origin, "authorRole").ok_or_else(odd)?;
    let order = text_of(review.origin, "orderId").ok_or_else(odd)?;
    if held(db, order).await?.contains(&direction(js::trim(role))) {
        return Err(Stop::Held);
    }
    let feedback = review.answerable(account, words)?;
    let reply = create_id("rvr");
    let submitted = json!({
        "reviewId": review.origin["reviewId"],
        "replyId": reply,
        "subjectAccountId": account,
        "feedback": feedback,
        "submittedAt": now(),
    });
    let version = history.len() as i64;
    let events = [event(REPLIED, submitted)];
    let change = Append {
        stream: &stream,
        expected: Expected::Version(version),
        context: &maker.context,
        events: &events,
    };
    let done = Done {
        id: id.to_owned(),
        reply: Some(reply),
        version: version + 1,
    };
    attempt.commit(db, maker, &[change], done).await
}

impl Standing<'_> {
    /// `SubmitReviewReply` of `decideReview`: the words as they are stored.
    fn answerable<'a>(&self, account: &str, words: &'a str) -> Result<&'a str, Stop> {
        let refused = if self.is_withdrawn {
            "Withdrawn reviews cannot be replied to."
        } else if !self.is_revealed {
            "Reviews cannot be replied to before they are revealed."
        } else if self.origin["subjectAccountId"] != *account {
            "Only the review subject may reply."
        } else if self.is_replied {
            "A reply already exists for this review."
        } else {
            return reply_feedback(words);
        };
        Err(Stop::Refused(refused))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{attempts::Trouble, authored_text::Rejection, offer::tests::fact};

    fn origin(feedback: Value) -> Fact {
        let origin = json!({
            "reviewId": "rev_1",
            "orderId": "ord_1",
            "authorAccountId": "acc_1",
            "subjectAccountId": "acc_2",
            "authorRole": "buyer",
            "rating": 5,
            "feedback": feedback,
            "submittedAt": "2026-12-01T00:00:00.000Z",
            "reviewWindowExpiresAt": "2027-02-01 00:00:00+00",
        });
        fact(SUBMITTED, 1, origin)
    }

    fn revealed(version: i64) -> Fact {
        let revealed = json!({
            "reviewId": "rev_1",
            "revealedAt": "2026-12-02T00:00:00.000Z",
            "reason": "window-expired",
        });
        fact("marketplace.review.revealed", version, revealed)
    }

    #[test]
    fn a_rating_is_one_of_five_whole_numbers() {
        for (body, told) in [
            (json!({ "rating": 1 }), Ok(1)),
            (json!({ "rating": " 5 " }), Ok(5)),
            (json!({ "rating": [3] }), Ok(3)),
            (json!({ "rating": true }), Ok(1)),
            (json!({}), Err("Rating must be between 1 and 5.")),
            (
                json!({ "rating": null }),
                Err("Rating must be between 1 and 5."),
            ),
            (
                json!({ "rating": 6 }),
                Err("Rating must be between 1 and 5."),
            ),
            (
                json!({ "rating": 4.5 }),
                Err("Rating must be a whole number."),
            ),
            (
                json!({ "rating": "five" }),
                Err("Rating must be a whole number."),
            ),
            (
                json!({ "rating": "Infinity" }),
                Err("Rating must be a whole number."),
            ),
        ] {
            let read = number(&body, "rating").and_then(rating);
            assert_eq!(read, told.map_err(Stop::Refused), "{body}");
        }
    }

    /// The ids are those the TypeScript makes of the same.
    #[test]
    fn a_review_has_the_id_of_its_order_its_direction_and_its_generation() {
        let parties = ["ord_1", "acc_1", "acc_2"];
        assert_eq!(review_id(parties, 0), "rev_0HTYPKM7P31595DH0M6PQ2TYGV");
        assert_eq!(review_id(parties, 1), "rev_0TYXNRVDT6CTNEMGDFMZYGWWKT");
        let [order, author, subject] = parties;
        assert_eq!(
            review_id([order, subject, author], 0),
            "rev_0ATK18NC498QZQKA4RDJSKDABK"
        );
    }

    #[test]
    fn words_are_trimmed_and_measured_as_the_browser_measures_them() {
        assert_eq!(feedback(None, None), Ok(None));
        assert_eq!(feedback(Some(" \n"), None), Ok(None));
        assert_eq!(feedback(Some(" Fast. "), None), Ok(Some("Fast.")));
        let long = "\u{1f600}".repeat(500);
        assert_eq!(feedback(Some(&long), None), Ok(Some(long.as_str())));
        assert!(matches!(
            feedback(Some(&format!("{long}a")), None),
            Err(Stop::Refused(_))
        ));
        assert!(matches!(
            reply_feedback(&format!("{long}a")),
            Err(Stop::Refused(_))
        ));
        assert_eq!(
            reply_feedback(" "),
            Err(Stop::Refused("Reply feedback is required."))
        );
        // What a review says already is not judged again.
        let link = "http://example.test";
        let refused = Err(Stop::Unsafe(Rejection::UnsafeLink));
        assert_eq!(feedback(Some(link), None), refused);
        assert_eq!(feedback(Some(link), Some("another")), refused);
        assert_eq!(feedback(Some(link), Some(link)), Ok(Some(link)));
        assert!(matches!(reply_feedback(link), Err(Stop::Unsafe(_))));
    }

    #[test]
    fn a_review_stands_as_its_last_events_leave_it() {
        let updated = json!({ "reviewId": "rev_1", "rating": 4, "feedback": "Slow." });
        let updated = fact(UPDATED, 2, updated);
        let facts = [origin(json!(" Fast. ")), updated];
        let review = Standing::read(&facts[..1]).unwrap();
        assert_eq!(review.feedback, Some("Fast."));
        assert!(!review.is_revealed && !review.is_withdrawn && !review.is_replied);
        assert_eq!(Standing::read(&facts).unwrap().feedback, Some("Slow."));
        let redacted = json!({ "reviewId": "rev_1", "operatorUserId": "usr_9", "reason": "x" });
        let facts = [
            origin(json!("Fast.")),
            revealed(2),
            fact(REDACTED, 3, redacted),
        ];
        let review = Standing::read(&facts).unwrap();
        assert_eq!(review.feedback, None);
        assert!(review.is_revealed);
        // One of a hold is no review.
        let hold = [fact("marketplace.review-hold.placed", 1, json!({}))];
        assert_eq!(Standing::read(&hold), Err(Stop::Refused(NO_REVIEW)));
        assert_eq!(Standing::read(&[]), Err(Stop::Refused(NO_REVIEW)));
        let odd = [
            origin(Value::Null),
            fact("marketplace.review.odd", 2, json!({})),
        ];
        assert!(matches!(Standing::read(&odd), Err(Stop::Failed(_))));
    }

    #[test]
    fn the_account_a_review_is_about_answers_it_once_it_is_revealed() {
        let told = |facts: &[Fact], account: &str| {
            let review = Standing::read(facts).unwrap();
            review.answerable(account, " Thanks. ").map(str::to_owned)
        };
        let refused = |words| Err(Stop::Refused(words));
        let hidden = [origin(Value::Null)];
        assert_eq!(
            told(&hidden, "acc_2"),
            refused("Reviews cannot be replied to before they are revealed.")
        );
        let shown = [origin(Value::Null), revealed(2)];
        assert_eq!(told(&shown, "acc_2"), Ok("Thanks.".to_owned()));
        assert_eq!(
            told(&shown, "acc_1"),
            refused("Only the review subject may reply.")
        );
        let [origin, revealed] = shown;
        let reply = fact(
            REPLIED,
            3,
            json!({ "reviewId": "rev_1", "replyId": "rvr_1" }),
        );
        let replied = [origin.clone(), revealed.clone(), reply];
        assert_eq!(
            told(&replied, "acc_2"),
            refused("A reply already exists for this review.")
        );
        let withdrawn = fact(WITHDRAWN, 3, json!({ "reviewId": "rev_1" }));
        let withdrawn = [origin, revealed, withdrawn];
        assert_eq!(
            told(&withdrawn, "acc_2"),
            refused("Withdrawn reviews cannot be replied to.")
        );
    }

    #[test]
    fn what_support_found_is_kept_with_a_review() {
        let of = |facts: &[Fact], role| {
            let scoring = scoring(facts, role).map(|(_, value)| value);
            Value::from(scoring.to_vec())
        };
        assert_eq!(
            of(&[], "buyer"),
            json!([
                "included",
                "normal-completion",
                "resolution-aware-v1",
                [],
                null
            ])
        );
        let fact = |payload| {
            [fact(
                "marketplace.review-scoring.disposition-projected.v1",
                1,
                payload,
            )]
        };
        let told = json!({
            "supportFacts": [
                { "supportRequestId": "a", "sourceStreamVersion": 1, "status": "open", "lifecycleAt": "x" },
                { "supportRequestId": "b", "sourceStreamVersion": 4, "status": "resolved" },
                { "supportRequestId": "a", "sourceStreamVersion": 3, "status": "cancelled" },
            ],
            "buyerToSeller": { "scoringDisposition": "included", "reasonCode": "subject-responsible" },
            "sellerToBuyer": { "scoringDisposition": "context-only", "reasonCode": "new" },
            "operationalSignal": "responsibility-missing",
        });
        let told = fact(told);
        let looked_at = json!([
            { "supportRequestId": "a", "sourceStreamVersion": 3, "status": "cancelled" },
            { "supportRequestId": "b", "sourceStreamVersion": 4, "status": "resolved" },
        ]);
        assert_eq!(
            of(&told, "buyer"),
            json!([
                "included",
                "subject-responsible",
                "resolution-aware-v1",
                looked_at,
                "responsibility-missing"
            ])
        );
        assert_eq!(
            of(&told, "seller"),
            json!([
                "context-only",
                UNRECOGNIZED,
                "unrecognized",
                [],
                UNRECOGNIZED
            ])
        );
    }

    #[test]
    fn whatever_the_writer_can_change_is_told_as_that() {
        let of = |stop| {
            let answer = refused(stop).unwrap();
            let code = answer.body["error"]["code"].as_str().unwrap().to_owned();
            (answer.status.as_u16(), code)
        };
        for (stop, code) in [
            (Stop::Refused(CLOSED), "validation_failed"),
            (Stop::Held, "review_held"),
            (
                Stop::Unsafe(Rejection::DuplicateLink),
                "text_duplicate_link",
            ),
            (Stop::Attempt(Trouble::Reused), "attempt_conflict"),
            (Stop::Attempt(Trouble::Unconfirmed), "history_incomplete"),
        ] {
            assert_eq!(of(stop), (400, code.to_owned()));
        }
        // Another writer was first, and it may be sent again.
        assert_eq!(of(Stop::Overtaken), (409, "conflict".to_owned()));
        assert!(refused(odd()).is_err());
    }
}
