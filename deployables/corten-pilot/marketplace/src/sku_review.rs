//! The seller's TCGplayer listing review (Inventory's channel SKU links, #12490): the few listings
//! Chase Sets cannot stock without the seller, and one answer for each. Inventory resolves every
//! SKU it can on its own; this page asks only what it cannot know.
//!
//! Most sellers list only raw cards on TCGplayer, so the first question is one account-level answer
//! ("Yes, all raw cards" is the default action), never one per SKU. A seller with graded slabs marks
//! them from a list and confirms the rest are raw. Listings Chase Sets cannot stock at all stay out
//! of the way behind a disclosure. Every rule is the API's; the page only sends the seller's answer
//! with the revision it read, and a refused revision draws the page as it is now.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/inventory/tcgplayer-listings` | the review, and the list `show` opens |
//! | `POST /account/inventory/tcgplayer-listings` | the answer `intent` names, then the review |
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde::Serialize;

use crate::{
    api::{ChannelSkuAnswer, ChannelSkuGroup as Group, ChannelSkuItemPage, ChannelSkuReview, ChannelSkuReviews},
    app::{MANAGE, Shared, read_failed, sign_in},
    auth::{Seller, Viewer},
    text::Pilot,
    views::{Layout, SkuReviewPage},
};

/// What the page's address asks for: `show=held` opens the listings Chase Sets cannot stock,
/// and `after` turns that list's page.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    pub show: Option<String>,
    pub after: Option<String>,
}

impl Place {
    fn held(&self) -> bool {
        self.show.as_deref() == Some("held")
    }
}

/// The page's forms: `intent` is `form` (with `assertion`, empty to change the answer),
/// `answer` (with `sku` and `option`), `ignore` or `include` (with `sku`); `revision` is the
/// one the page read. `show` and `after` keep the list the seller had open.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct ReviewInput {
    pub intent: String,
    pub assertion: String,
    pub revision: String,
    pub sku: String,
    pub option: String,
    pub show: String,
    pub after: String,
}

/// What the page says about the seller's last answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Notice {
    Saved,
    /// Someone or something changed it first: the page is drawn as it is now.
    Changed,
    Refused,
}

#[derive(Serialize, ToJson)]
pub struct ReviewScreen {
    pub review: ChannelSkuReview,
    pub list: Option<ChannelSkuItemPage>,
    pub group: Option<Group>,
    pub can_manage: bool,
    #[serde(skip)]
    pub place: Place,
    #[serde(skip)]
    pub notice: Option<Notice>,
}

pub(crate) async fn page(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::inventory::SkuReview>,
) -> HtmlResult {
    show(&req, &viewer, &config, &headers, route.place, None).await
}

/// The review, with the list the form answer or the address opens, and what the last answer did.
async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    place: Place,
    notice: Option<Notice>,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let review = match caller.channel_sku_review().await {
        Ok(review) => review,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    // While the seller is marking slabs, the listings waiting on that answer are the page's work.
    let group = if review.form.assertion.as_deref() == Some("some-graded") && review.counts.awaiting_form > 0 {
        Some(Group::AwaitingForm)
    } else if place.held() && review.counts.excluded > 0 {
        Some(Group::Excluded)
    } else {
        None
    };
    let list = match group {
        Some(group) => match caller.channel_sku_items(group, place.after.as_deref()).await {
            Ok(page) => Some(page),
            Err(error) => return read_failed(req, Some(viewer), error, None),
        },
        None => None,
    };
    let screen = ReviewScreen { review, list, group, can_manage: viewer.actor.can(MANAGE), place, notice };
    let status = match notice {
        Some(Notice::Changed) => StatusCode::CONFLICT,
        Some(Notice::Refused) => StatusCode::UNPROCESSABLE_ENTITY,
        _ => StatusCode::OK,
    };
    let t: Pilot = req.t();
    if let Some(script) = req.action() {
        return script.patch_with_status(status, html! { <SkuReviewPage t={t} screen={&screen} /> });
    }
    let view = html! { <SkuReviewPage t={t} screen={&screen} /> };
    let page = html! { <Layout req={req} viewer={Some(viewer)} title={t.sku_review_title()} head="">{view}</Layout> };
    if status == StatusCode::OK { req.screen(&screen, page) } else { req.page_with_status(status, page) }
}

/// The seller's answer, sent with the revision the page read; then the review as it is now.
pub(crate) async fn act(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(input): Form<ReviewInput>,
) -> HtmlResult {
    let place = Place {
        show: Some(input.show.clone()).filter(|s| !s.is_empty()),
        after: Some(input.after.clone()).filter(|s| !s.is_empty()),
    };
    let Some(answer) = answer(&input) else {
        return show(&req, &viewer, &config, &headers, place, Some(Notice::Refused)).await;
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let notice = match caller.answer_channel_sku(&answer).await {
        Ok(()) => Notice::Saved,
        Err(error) => match error.status() {
            Some(StatusCode::CONFLICT) => Notice::Changed,
            Some(StatusCode::BAD_REQUEST) => Notice::Refused,
            Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
            _ => return read_failed(&req, Some(&viewer), error, None),
        },
    };
    show(&req, &viewer, &config, &headers, place, Some(notice)).await
}

/// The answer a form sends, or `None` for a form the page never draws.
fn answer(input: &ReviewInput) -> Option<ChannelSkuAnswer> {
    let revision: u64 = input.revision.parse().ok()?;
    let sku = || Some(input.sku.clone()).filter(|s| !s.is_empty() && s.len() <= 16 && s.bytes().all(|b| b.is_ascii_digit()));
    match input.intent.as_str() {
        "form" => {
            let assertion = match input.assertion.as_str() {
                "" => None,
                value @ ("all-raw" | "some-graded" | "raw-except-marked") => Some(value.to_owned()),
                _ => return None,
            };
            Some(ChannelSkuAnswer::Form { assertion, revision })
        }
        "answer" => {
            let option_id = Some(input.option.clone()).filter(|o| !o.is_empty() && o.len() <= 128)?;
            Some(ChannelSkuAnswer::Choose { sku: sku()?, option_id, revision })
        }
        intent @ ("ignore" | "include") => Some(ChannelSkuAnswer::Ignore { sku: sku()?, ignored: intent == "ignore", revision }),
        _ => None,
    }
}
