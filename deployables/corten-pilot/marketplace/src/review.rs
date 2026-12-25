//! A review's own page (Reputation's marketplace `account-review` route): the review as the
//! account sees it, a link to its order and back to the list it is on, Report review, and Respond
//! to this review for the account it reviews, once, while it is active, revealed and not held.
//!
//! Both writes post to the page, as marketplace's form action does, by `intent`. A sent report
//! comes back saying it was received (`?reported={id}`). A posted reply comes back read after its
//! receipt (`?after_write=`); while Reputation has not caught up the page says the review is
//! preparing and reads itself again. A refused reply is the page again with what was typed, and
//! the closed authoring codes (`authoredTextRecoveryCopy`) say how to fix it.
//!
//! Both are sent as their form's attempt (`marketplace_attempt`). A reply whose answer was lost is
//! looked up by its attempt: committed is the review read again, not observed keeps the words to
//! send again, and one that cannot be confirmed, or whose attempt was another reply's, keeps the
//! words without Post response until the page is opened again.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/reviews/{id}?<place>` | the review, read after the reply whose receipt it carries |
//! | `POST /account/reviews/{id}` | Report review (`intent=report-review`) or the reply (`intent=reply`) |
use std::time::Duration;

use corten::{
    extract::State,
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::{post_write::Surface, receipt::Receipt};
use serde::Serialize;
use serde_json::json;

use crate::{
    accounts::{ReviewNotice, Role},
    api::{ApiError, Caller as ApiCaller, ReviewCalls as _, ReviewItem},
    app::{LISTINGS_VIEW, ORDERS_VIEW, Shared, read_failed, sign_in, url},
    auth::{ReviewMember, Viewer},
    clock::Clock,
    marketplace_attempt::{self, Locked, Observed},
    recovery::attempt_text,
    reviews::{self, ReportInput, Reported},
    text::{Pilot, ReviewsMsg},
    views::{self, Layout},
};

/// The most a reply may say (the form's `maxLength`).
pub const MOST_REPLY: usize = 1000;

/// What the address carries: the reply's receipt, and the review a report was just received for.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct ReviewPlace {
    pub after_write: Option<String>,
    pub reported: Option<String>,
}

/// A refused reply: what to say, whether the text itself is at fault (a rate limit is not), what
/// was typed, and why Post response is off, when it is.
#[derive(Clone, Debug)]
pub struct ReplyRefused {
    pub message: String,
    pub field: bool,
    pub draft: String,
    pub locked: Option<Locked>,
}

/// The page: the review, who is looking, and what came of a report or a reply.
#[derive(Serialize, ToJson)]
pub struct ReviewScreen {
    pub review: ReviewItem,
    #[serde(skip)]
    pub viewer_account: String,
    /// Whether the reader may open the order (`opens_order`), so View order is not a refused page.
    #[serde(skip)]
    pub opens_order: bool,
    #[serde(skip)]
    pub report: Option<ReviewNotice>,
    #[serde(skip)]
    pub reply: Option<ReplyRefused>,
}

/// Whether `account` wrote the review.
pub fn owns(review: &ReviewItem, account: &str) -> bool {
    review.author_account_id == account
}

/// The role `account` had in the review's order (`reviewRoleForViewer`).
pub fn role_in(review: &ReviewItem, account: &str) -> Role {
    let author = if review.author_role == "seller" { Role::Seller } else { Role::Buyer };
    if owns(review, account) { author } else { author.other() }
}

/// Whether `viewer` may open the order of a review it had `role` in: a purchase needs `orders.view`, a
/// sale `listings.view` as well (`OrderBuyer`, `OrderSeller`). A reader without it gets no link.
pub fn opens_order(viewer: &Viewer, role: Role) -> bool {
    let actor = &viewer.actor;
    match role {
        Role::Buyer => actor.can(ORDERS_VIEW),
        Role::Seller => actor.can(ORDERS_VIEW) && actor.can(LISTINGS_VIEW),
    }
}

/// The order of a review `account` had `role` in: a purchase for a buyer, a sale for a seller.
pub fn order_href(review: &ReviewItem, role: Role) -> String {
    let id = review.order_id.as_str();
    match role {
        Role::Buyer => url::Purchase { id, after: Default::default() }.href(),
        Role::Seller => url::Sale { id, after: Default::default() }.href(),
    }
}

/// The name of the other person in the review's order, when the API has one.
pub fn other_name<'a>(review: &'a ReviewItem, account: &str) -> Option<&'a str> {
    if owns(review, account) { review.subject_display_name.as_deref() } else { review.author_display_name.as_deref() }
}

impl ReviewScreen {
    /// Whether the account wrote it.
    pub fn owns(&self) -> bool {
        owns(&self.review, &self.viewer_account)
    }

    /// The role the account had in the order.
    pub fn role(&self) -> Role {
        role_in(&self.review, &self.viewer_account)
    }

    /// Back to the list the review is on, in the account's role.
    pub fn back_href(&self) -> String {
        let place = reviews::Place { role: Some(self.role().as_str().to_owned()), reported: None };
        if self.owns() { url::WrittenReviews { place }.href() } else { url::ReceivedReviews { place }.href() }
    }

    /// The order the review is about: a purchase for a buyer, a sale for a seller.
    pub fn order_href(&self) -> String {
        order_href(&self.review, self.role())
    }

    /// Report review's place: on someone else's active, revealed review that is not held and whose
    /// feedback was not redacted (`canReportReview`, less the account's own).
    pub fn can_report(&self) -> bool {
        !self.owns() && self.review.reportable() && self.review.feedback_redacted_at.is_none()
    }

    /// Respond to this review: only the account reviewed, once, on an active, revealed review that is
    /// not held (`canComposeReply`). A withdrawn reply keeps its id, so it cannot be posted again.
    pub fn can_reply(&self) -> bool {
        self.review.subject_account_id == self.viewer_account && self.review.reportable() && self.review.reply_id.is_none()
    }
}

/// The page's post-write reports (marketplace's `ACCOUNT_REVIEW_POST_WRITE_TELEMETRY`).
const REVIEW: Surface = Surface {
    context: "marketplace",
    surface: "account-review",
    route_id: "account-review",
    route_template: "/account/reviews/:reviewId",
};

pub(crate) async fn page(
    req: Req,
    Caller(ReviewMember(viewer)): Caller<ReviewMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::reviews::Review<'_>>,
) -> HtmlResult {
    let (id, place) = (route.id, route.place);
    let receipt = Receipt::from_param(place.after_write.as_deref());
    let caller = config.platform.caller(&headers, config.proto, receipt.as_ref());
    let report = place.reported.as_deref().filter(|r| *r == id).map(|_| ReviewNotice::Submitted);
    match read(&caller, &viewer, &id, receipt.is_some()).await {
        Ok(mut screen) => {
            screen.report = report;
            render(&req, &viewer, &screen, StatusCode::OK)
        }
        Err(error) if receipt.is_some() && error.catching_up() => preparing(&req, &viewer, &id, place),
        Err(error) => failed(&req, &viewer, error),
    }
}

/// The review, read after a fresh write (`fresh`) or not.
async fn read(caller: &ApiCaller<'_>, viewer: &Viewer, id: &str, fresh: bool) -> Result<ReviewScreen, ApiError> {
    let review = caller.review(id).await;
    REVIEW.read(&review, fresh);
    let review = review?;
    let account = viewer.actor.account_id.clone();
    let opens_order = opens_order(viewer, role_in(&review, &account));
    Ok(ReviewScreen { review, viewer_account: account, opens_order, report: None, reply: None })
}

/// A review the API does not have is not found; any other failed read is the list's answer.
fn failed(req: &Req, viewer: &Viewer, error: ApiError) -> HtmlResult {
    if error.status() == Some(StatusCode::NOT_FOUND) {
        return Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND));
    }
    read_failed(req, Some(viewer), error, None)
}

fn render(req: &Req, viewer: &Viewer, screen: &ReviewScreen, status: StatusCode) -> HtmlResult {
    let clock = Clock::of(req);
    let t: ReviewsMsg = req.t();
    let view = html! { <views::ReviewPage t={t} p={req.t()} clock={clock} screen={screen} /> };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.route_detail_review_marketplace()} head={()}>{view}</Layout>
    };
    if status == StatusCode::OK { req.screen(screen, page) } else { req.page_with_status(status, page) }
}

/// The review is not readable yet after its reply (`ReviewDetailRecoveryPage`): it says so, reads
/// itself again in two seconds, and offers Check now.
fn preparing(req: &Req, viewer: &Viewer, id: &str, place: ReviewPlace) -> HtmlResult {
    let p: Pilot = req.t();
    let again = url::Review { id, place }.href();
    let head = html! { <ReadAgain after={Duration::from_secs(2)} /> };
    let view = html! { <views::ReviewPreparing p={p} again={&again} /> };
    req.page(html! {
        <Layout req={req} viewer={Some(viewer)} title={p.reviews_updating()} head={head}>{view}</Layout>
    })
}

pub(crate) async fn write(
    req: Req,
    Caller(ReviewMember(viewer)): Caller<ReviewMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::reviews::Review<'_>>,
    Form(input): Form<ReportInput>,
) -> HtmlResult {
    let id = route.id;
    let caller = config.platform.caller(&headers, config.proto, None);
    match input.intent.as_str() {
        "report-review" => {
            let from = url::Review { id: &id, place: ReviewPlace::default() }.href();
            match reviews::send_report(req.t(), &caller, &id, &input, &from).await {
                Reported::Sent => req.redirect(&url::Review {
                    id: &id,
                    place: ReviewPlace { reported: Some(id.clone()), ..ReviewPlace::default() },
                }),
                Reported::Again(notice, status) => again(&req, &viewer, &caller, &id, status, |s| s.report = Some(notice)).await,
                Reported::SignIn => sign_in(&req),
                Reported::Failed(error) => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
            }
        }
        "reply" => {
            let attempt = attempt_text(&input.attempt).to_owned();
            reply(&req, &viewer, &caller, &id, &attempt, input.feedback).await
        }
        // Marketplace's action answers nothing for another intent, and the page is read again.
        _ => req.redirect(&url::Review { id: &id, place: ReviewPlace::default() }),
    }
}

/// The page again after a refused write, with what came of it.
async fn again(
    req: &Req,
    viewer: &Viewer,
    caller: &ApiCaller<'_>,
    id: &str,
    status: StatusCode,
    said: impl FnOnce(&mut ReviewScreen),
) -> HtmlResult {
    match read(caller, viewer, id, false).await {
        Ok(mut screen) => {
            said(&mut screen);
            render(req, viewer, &screen, status)
        }
        Err(error) => failed(req, viewer, error),
    }
}

/// Respond to this review: the words are needed and at most 1,000 characters (as the form's
/// `maxLength` counts them), sent as typed with the form's attempt; the API decides the rest.
async fn reply(req: &Req, viewer: &Viewer, caller: &ApiCaller<'_>, id: &str, attempt: &str, feedback: String) -> HtmlResult {
    let p: Pilot = req.t();
    let t: ReviewsMsg = req.t();
    let refused = |message: &str, field: bool, status: StatusCode, draft: String| {
        let reply = ReplyRefused { message: message.to_owned(), field, draft, locked: None };
        again(req, viewer, caller, id, status, move |s| s.reply = Some(reply))
    };
    let locked = |locked: Locked, draft: String| {
        let status = ReviewNotice::locked_status(locked);
        let message = views::unsettled(p, locked).1.to_owned();
        let reply = ReplyRefused { message, field: false, draft, locked: Some(locked) };
        again(req, viewer, caller, id, status, move |s| s.reply = Some(reply))
    };
    if feedback.trim().is_empty() {
        return refused(p.reviews_reply_required(), true, StatusCode::UNPROCESSABLE_ENTITY, feedback).await;
    }
    if feedback.encode_utf16().count() > MOST_REPLY {
        return refused(p.reviews_reply_too_long(), true, StatusCode::UNPROCESSABLE_ENTITY, feedback).await;
    }
    let Some(attempt) = marketplace_attempt::presented(attempt) else {
        return refused(p.reviews_not_sent(), false, StatusCode::UNPROCESSABLE_ENTITY, feedback).await;
    };
    match caller.reply_to_review(id, attempt, &feedback).await {
        Ok(receipt) => {
            REVIEW.navigated(receipt.as_ref(), None);
            let after_write = receipt.map(|r| r.param());
            req.redirect(&url::Review { id, place: ReviewPlace { after_write, reported: None } })
        }
        Err(error) if marketplace_attempt::locked_by(&error).is_some() => {
            locked(marketplace_attempt::locked_by(&error).unwrap_or(Locked::Unconfirmed), feedback).await
        }
        Err(error) if marketplace_attempt::lost(&error) => {
            tracing::warn!("a review reply had no answer, looking up its attempt: {error}");
            let request = json!({ "reviewId": id, "feedback": marketplace_attempt::review_text(&feedback) });
            match marketplace_attempt::observe(caller, "review.reply", "review", id, attempt, &request).await {
                Observed::Committed { .. } => req.redirect(&url::Review { id, place: ReviewPlace::default() }),
                Observed::Conflict => locked(Locked::Conflict, feedback).await,
                Observed::Absent => refused(p.reviews_not_found(), false, StatusCode::BAD_GATEWAY, feedback).await,
                Observed::Unsettled => locked(Locked::Unconfirmed, feedback).await,
            }
        }
        Err(error) => match error.status() {
            Some(StatusCode::NOT_FOUND) => Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND)),
            Some(StatusCode::UNAUTHORIZED) => sign_in(req),
            status => {
                let code = error.code().unwrap_or_default();
                if let Some(message) = recovery(t, code) {
                    let status = status.filter(StatusCode::is_client_error).unwrap_or(StatusCode::UNPROCESSABLE_ENTITY);
                    return refused(message, code != "rate_limited", status, feedback).await;
                }
                match status {
                    Some(status) if status.is_client_error() => {
                        let message = error.refusal().unwrap_or(p.reviews_reply_failed()).to_owned();
                        refused(&message, false, StatusCode::UNPROCESSABLE_ENTITY, feedback).await
                    }
                    // The API failed: nothing says it was posted, and the words are kept.
                    _ => {
                        tracing::warn!("a review reply failed: {error}");
                        refused(p.reviews_reply_failed(), false, StatusCode::BAD_GATEWAY, feedback).await
                    }
                }
            }
        },
    }
}

/// The closed authoring codes a reply is refused with, and their words (`authoredTextRecoveryCopy`).
pub(crate) fn recovery(t: ReviewsMsg, code: &str) -> Option<&'static str> {
    Some(match code {
        "text_control_character" => t.recovery_control_character(),
        "text_direction_override" => t.recovery_direction_override(),
        "text_unsafe_link" => t.recovery_unsafe_link(),
        "text_duplicate_link" => t.recovery_duplicate_link(),
        "rate_limited" => t.recovery_rate_limited(),
        _ => return None,
    })
}
