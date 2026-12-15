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
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    api::{ApiError, Caller as ApiCaller, Method, segment},
    app::{MANAGE, Shared, read_failed, sign_in},
    auth::{Seller, Viewer},
    text::Pilot,
    views::{Layout, SkuReviewPage},
};

const ROOT: &str = "/api/inventory/channel-skus";
const INVENTORY: &str = "inventory";

/// The listing as TCGplayer's export described it: what the seller recognizes.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    #[serde(default)]
    pub product_line: String,
    #[serde(default)]
    pub set_name: String,
    #[serde(default)]
    pub product_name: String,
    #[serde(default)]
    pub number: String,
    #[serde(default)]
    pub condition: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub option_id: String,
    pub label: String,
}

/// The one thing the seller can do about a listing.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Action {
    #[serde(rename_all = "camelCase")]
    ChooseOption {
        dimension_name: String,
        options: Vec<Choice>,
    },
    Ignore,
    IncludeAgain,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub sku_id: String,
    pub revision: u64,
    pub listing: Listing,
    /// A code the page words itself (see `views::sku_review_page::reason`); the API sends no text.
    pub reason: String,
    pub action: Action,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemPage {
    #[serde(default)]
    pub items: Vec<Item>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub matched: u64,
    pub needs_you: u64,
    pub awaiting_form: u64,
    pub excluded: u64,
    pub matching: u64,
}

/// The seller's account-level answer about the form of their TCGplayer listings.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormStatement {
    pub assertion: Option<String>,
    pub asserted_at: Option<String>,
    pub revision: u64,
    pub awaiting: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    /// `nothing-yet`, `matching`, `needs-you` or `all-set`.
    pub status: String,
    pub counts: Counts,
    pub form: FormStatement,
    pub needs_you: ItemPage,
}

#[derive(Deserialize)]
struct ReviewBody {
    review: Review,
}

/// A list the page shows below the questions: the listings waiting on the form answer (while the
/// seller marks slabs), or the ones Chase Sets cannot stock.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Group {
    AwaitingForm,
    Excluded,
}

impl Group {
    fn param(self) -> &'static str {
        match self {
            Group::AwaitingForm => "awaiting-form",
            Group::Excluded => "excluded",
        }
    }
}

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
    pub review: Review,
    pub list: Option<ItemPage>,
    pub group: Option<Group>,
    pub can_manage: bool,
    #[serde(skip)]
    pub place: Place,
    #[serde(skip)]
    pub notice: Option<Notice>,
}

async fn read_review(caller: &ApiCaller<'_>) -> Result<Review, ApiError> {
    let body: ReviewBody = caller.read(ROOT, INVENTORY).await?;
    Ok(body.review)
}

async fn read_items(caller: &ApiCaller<'_>, group: Group, after: Option<&str>) -> Result<ItemPage, ApiError> {
    let mut path = format!("{ROOT}/items?group={}&limit=50", group.param());
    if let Some(after) = after.filter(|a| !a.is_empty()) {
        path.push_str(&format!("&cursor={}", segment(after)));
    }
    caller.read(&path, INVENTORY).await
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
    let review = match read_review(&caller).await {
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
        Some(group) => match read_items(&caller, group, place.after.as_deref()).await {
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
    let Some((path, body)) = request(&input) else {
        return show(&req, &viewer, &config, &headers, place, Some(Notice::Refused)).await;
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let response = match caller.request(Method::POST, &path, INVENTORY).json(&body).send().await {
        Ok(response) => response,
        Err(error) => return read_failed(&req, Some(&viewer), error.into(), None),
    };
    let notice = match response.status() {
        status if status.is_success() => Notice::Saved,
        StatusCode::CONFLICT => Notice::Changed,
        StatusCode::BAD_REQUEST => Notice::Refused,
        StatusCode::UNAUTHORIZED => return sign_in(&req),
        status => {
            return read_failed(&req, Some(&viewer), ApiError::Status { status, code: None, message: String::new() }, None);
        }
    };
    show(&req, &viewer, &config, &headers, place, Some(notice)).await
}

/// The API call an answer makes, or `None` for a form the page never draws.
fn request(input: &ReviewInput) -> Option<(String, serde_json::Value)> {
    let revision: u64 = input.revision.parse().ok()?;
    let sku = || Some(input.sku.as_str()).filter(|s| !s.is_empty() && s.len() <= 16 && s.bytes().all(|b| b.is_ascii_digit()));
    match input.intent.as_str() {
        "form" => {
            let assertion = match input.assertion.as_str() {
                "" => serde_json::Value::Null,
                value @ ("all-raw" | "some-graded" | "raw-except-marked") => json!(value),
                _ => return None,
            };
            Some((format!("{ROOT}/tcgplayer/form"), json!({ "assertion": assertion, "revision": revision })))
        }
        "answer" => {
            let option = Some(input.option.as_str()).filter(|o| !o.is_empty() && o.len() <= 128)?;
            let path = format!("{ROOT}/tcgplayer/{}/answer", segment(sku()?));
            Some((path, json!({ "optionId": option, "revision": revision })))
        }
        intent @ ("ignore" | "include") => {
            let path = format!("{ROOT}/tcgplayer/{}/ignore", segment(sku()?));
            Some((path, json!({ "ignored": intent == "ignore", "revision": revision })))
        }
        _ => None,
    }
}
