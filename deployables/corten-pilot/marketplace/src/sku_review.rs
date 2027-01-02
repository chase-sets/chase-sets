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
//! | `POST /account/inventory/tcgplayer-listings` | on success, patch the review or redirect with a notice; show refusals inline |
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde::Serialize;

use crate::{
    api::{
        ChannelSkuAction, ChannelSkuAnswer, ChannelSkuConfirmed, ChannelSkuGroup as Group, ChannelSkuItemPage, ChannelSkuReview,
        ChannelSkuReviews,
    },
    app::{MANAGE, Shared, read_failed, sign_in, url::SkuReview},
    auth::{Seller, Viewer},
    text::Pilot,
    views::{Layout, SkuReviewPage},
};

/// What the page's address asks for. `show=held` opens the listings Chase Sets cannot stock and
/// `show=linked` the linked ones the seller answered anything about, one of them at a time. Each list
/// turns its own pages: `needs` (Needs you), `slabs` (the listings to mark), `held` and `linked`. The
/// seller's look through the listings to mark is the API's, found by who they are, so no address
/// carries one. `looked` names the printing questions the seller's last answer for the whole page
/// could not settle, as `ReviewInput::skus` does: asking them together again changes nothing, until
/// another listing of the card does. Checking again or opening the page anew offers them again.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    pub show: Option<String>,
    pub needs: Option<String>,
    pub slabs: Option<String>,
    pub held: Option<String>,
    pub linked: Option<String>,
    pub looked: Option<String>,
}

impl Place {
    fn opens(&self, list: &str) -> bool {
        self.show.as_deref() == Some(list)
    }

    fn looked(&self) -> Vec<(String, u64)> {
        self.looked.as_deref().and_then(printings).unwrap_or_default()
    }
}

/// The page's forms: `intent` is `form` (with `assertion`, empty to change the answer, and for
/// "the rest are raw" the `look` the API returned with the page), `answer` (with `sku` and
/// `option`), `ignore`, `include` or `start-over` (with `sku`); `revision` is the one the page read. `printings`
/// answers every printing question on the page at once: `skus` names each listing and its revision
/// (`7001001:3 7001002:4`). The other fields keep the lists the seller had open (see `Place`).
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct ReviewInput {
    pub intent: String,
    pub assertion: String,
    pub revision: String,
    pub sku: String,
    pub option: String,
    pub skus: String,
    pub show: String,
    pub needs: String,
    pub slabs: String,
    pub held: String,
    pub linked: String,
    pub look: String,
    pub looked: String,
}

/// What the page says about the seller's last answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Notice {
    Saved,
    /// The listing was decided again without the seller's answers: it is linked, or asks again.
    StartedOver,
    /// Someone or something changed it first: the page is drawn as it is now.
    Changed,
    /// "The rest are raw" before the seller's look reached the list's last page.
    Unseen,
    Refused,
    /// The card holds the seller's listings of another printing.
    AnotherPrinting,
    /// What became of the printings confirmed together.
    Confirmed(ChannelSkuConfirmed),
    /// The answer may have been saved: no reply came, or one that does not say.
    Unknown,
}

impl Notice {
    /// Whether the answer was, or may have been, saved.
    fn wrote(self) -> bool {
        matches!(self, Notice::Saved | Notice::StartedOver | Notice::Confirmed(_) | Notice::Unknown)
    }
}

/// The seller's words for what became of the printings confirmed together.
pub fn confirmed(t: Pilot, told: ChannelSkuConfirmed) -> String {
    let number = |count: u64| t.number(count).to_string();
    let mut said = vec![t.sku_review_printings_confirmed(&number(told.confirmed)).to_string()];
    if told.needs_look > 0 {
        said.push(t.sku_review_printings_need_look(&number(told.needs_look)).to_string());
    }
    if told.changed > 0 {
        said.push(t.sku_review_printings_changed(&number(told.changed)).to_string());
    }
    said.join(" ")
}

#[derive(Serialize, ToJson)]
pub struct ReviewScreen {
    pub review: ChannelSkuReview,
    /// The page of Needs you the address turned to, or the summary's first page.
    pub needs: ChannelSkuItemPage,
    /// The listings to mark while the seller says some are slabs.
    pub slabs: Option<ChannelSkuItemPage>,
    /// The listings Chase Sets cannot stock, once the seller opens them.
    pub held: Option<ChannelSkuItemPage>,
    /// The linked listings the seller answered anything about, once they open them.
    pub linked: Option<ChannelSkuItemPage>,
    pub can_manage: bool,
    /// Only the cursors of the lists on the page, so a list that closes starts again at its top.
    #[serde(skip)]
    pub place: Place,
    #[serde(skip)]
    pub notice: Option<Notice>,
}

impl ReviewScreen {
    /// The listings on the page that one answer may confirm together, as `ReviewInput::skus` sends
    /// them; none unless it saves the seller another.
    pub fn printings(&self) -> Option<(usize, String)> {
        let looked = self.place.looked();
        let asked: Vec<_> = printing_questions(&self.needs).filter(|asked| !looked.contains(asked)).collect();
        (asked.len() > 1).then(|| (asked.len(), named(&asked)))
    }

    /// Whether the seller still has to say which of their listings are raw cards, or to mark slabs.
    pub fn asks_form(&self) -> bool {
        self.slabs.is_some() || (self.review.form.assertion.is_none() && self.review.form.awaiting > 0)
    }

    /// "The rest are raw" covers only listings the seller has seen: it is offered on the list's last
    /// page once the API says their own look shows every listing held (never above "Show more").
    pub fn seen_every_slab(&self) -> bool {
        self.slabs.as_ref().is_some_and(|page| page.look.is_some() && page.look_complete && page.next_cursor.is_none())
    }

    /// Whether to offer the first page again: past it, with no look of the seller's, or at the end
    /// of a list their look does not yet show all of.
    pub fn start_again(&self) -> bool {
        self.place.slabs.is_some()
            && !self.seen_every_slab()
            && self.slabs.as_ref().is_some_and(|page| page.look.is_none() || page.next_cursor.is_none())
    }

    /// The seller's look the slabs page was recorded in, which "the rest are raw" answers with.
    pub fn look(&self) -> Option<&str> {
        self.slabs.as_ref().and_then(|page| page.look.as_deref())
    }
}

/// The listings of `page` that only ask whether they are the card in the printing TCGplayer names.
fn printing_questions(page: &ChannelSkuItemPage) -> impl Iterator<Item = (String, u64)> + '_ {
    let asked = page.items.iter().filter(|item| {
        item.reason == "choose-printing"
            && matches!(&item.action, ChannelSkuAction::ChooseOption { dimension_name, options }
                if dimension_name.is_empty() && options.len() == 1)
    });
    asked.map(|item| (item.sku_id.clone(), item.revision))
}

/// Listings as `printings` reads them back.
fn named(skus: &[(String, u64)]) -> String {
    skus.iter().map(|(sku, revision)| format!("{sku}:{revision}")).collect::<Vec<_>>().join(" ")
}

pub(crate) async fn page(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<SkuReview>,
) -> HtmlResult {
    show(&req, &viewer, &config, &headers, route.place, None).await
}

/// The review, with each list at the page the address turned it to, and what the last answer did.
async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    asked: Place,
    notice: Option<Notice>,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    // A page that cannot be read after an answer says that the answer may stand.
    let after_write = notice.filter(|notice| notice.wrote()).map(|_| req.t::<Pilot>().sku_review_unread());
    let review = match caller.channel_sku_review().await {
        Ok(review) => review,
        Err(error) => return read_failed(req, Some(viewer), error, after_write),
    };
    let mut place =
        Place { show: asked.show.clone().filter(|_| asked.opens("held") || asked.opens("linked")), ..Place::default() };
    let needs = match asked.needs.as_deref().filter(|_| review.counts.needs_you > 0) {
        Some(after) => match caller.channel_sku_items(Group::NeedsYou, Some(after)).await {
            Ok(page) => {
                place.needs = Some(after.to_owned());
                page
            }
            Err(error) => return read_failed(req, Some(viewer), error, after_write),
        },
        // The summary carries twenty: where they can be confirmed together, the page shows more of them.
        None if review.needs_you.next_cursor.is_some() && printing_questions(&review.needs_you).count() > 1 => {
            match caller.channel_sku_items(Group::NeedsYou, None).await {
                Ok(page) => page,
                Err(error) => return read_failed(req, Some(viewer), error, after_write),
            }
        }
        None => review.needs_you.clone(),
    };
    // Only what this page still asks, at the revision it was looked at.
    let looked = asked.looked();
    let looked: Vec<_> = printing_questions(&needs).filter(|asked| looked.contains(asked)).collect();
    place.looked = Some(named(&looked)).filter(|looked| !looked.is_empty());
    // While the seller is marking slabs, the listings waiting on that answer are the page's work.
    // Each page read is recorded in the seller's look, which "the rest are raw" covers; the API
    // decides, so a page that continues no look of theirs carries none.
    let slabs = if review.form.assertion.as_deref() == Some("some-graded") {
        let after = asked.slabs.as_deref();
        match caller.channel_sku_items(Group::AwaitingForm, after).await {
            Ok(page) => {
                place.slabs = after.map(str::to_owned);
                Some(page)
            }
            Err(error) => return read_failed(req, Some(viewer), error, after_write),
        }
    } else {
        None
    };
    let held = if place.opens("held") && review.counts.excluded > 0 {
        match caller.channel_sku_items(Group::Excluded, asked.held.as_deref()).await {
            Ok(page) => {
                place.held = asked.held.clone();
                Some(page)
            }
            Err(error) => return read_failed(req, Some(viewer), error, after_write),
        }
    } else {
        None
    };
    let linked = if place.opens("linked") && review.counts.answered > 0 {
        match caller.channel_sku_items(Group::Answered, asked.linked.as_deref()).await {
            Ok(page) => {
                place.linked = asked.linked.clone();
                Some(page)
            }
            Err(error) => return read_failed(req, Some(viewer), error, after_write),
        }
    } else {
        None
    };
    let screen = ReviewScreen { review, needs, slabs, held, linked, can_manage: viewer.actor.can(MANAGE), place, notice };
    let status = match notice {
        Some(Notice::Changed | Notice::Unseen | Notice::AnotherPrinting | Notice::Unknown) => StatusCode::CONFLICT,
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

/// Send the seller's answer with the revision the page read. On success, patch the review or
/// redirect a plain post to the review with a one-time notice.
pub(crate) async fn act(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(input): Form<ReviewInput>,
) -> HtmlResult {
    let kept = |value: &str| Some(value.to_owned()).filter(|v| !v.is_empty());
    let mut place = Place {
        show: kept(&input.show),
        needs: kept(&input.needs),
        slabs: kept(&input.slabs),
        held: kept(&input.held),
        linked: kept(&input.linked),
        looked: kept(&input.looked),
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let saved = if input.intent == "printings" {
        let Some(skus) = printings(&input.skus) else {
            return show(&req, &viewer, &config, &headers, place, Some(Notice::Refused)).await;
        };
        caller.confirm_channel_sku_printings(&skus).await.map(|told| {
            let mut looked = place.looked();
            looked.extend(skus.into_iter().filter(|(sku, _)| {
                // One that waits for a listing we are still matching may be confirmed a moment later.
                told.skus
                    .iter()
                    .any(|one| one.sku_id == *sku && matches!(one.outcome.as_str(), "another-printing" | "other-stock"))
            }));
            // No more than a page holds, the last ones asked about.
            let looked = &looked[looked.len().saturating_sub(MOST)..];
            place.looked = Some(named(looked)).filter(|looked| !looked.is_empty());
            Notice::Confirmed(told.counts)
        })
    } else {
        let Some(answer) = answer(&input) else {
            return show(&req, &viewer, &config, &headers, place, Some(Notice::Refused)).await;
        };
        caller.answer_channel_sku(&answer).await.map(|()| {
            // Only a saved account-level answer changes which lists the page shows.
            if matches!(answer, ChannelSkuAnswer::Form { .. }) {
                place = Place { show: place.show.take(), ..Place::default() };
            }
            if matches!(answer, ChannelSkuAnswer::StartOver { .. }) { Notice::StartedOver } else { Notice::Saved }
        })
    };
    let notice = match saved {
        Ok(notice) => {
            if req.action().is_none() {
                let t: Pilot = req.t();
                let said = match notice {
                    Notice::Confirmed(told) => confirmed(t, told),
                    Notice::StartedOver => t.sku_review_started_over().to_owned(),
                    _ => t.sku_review_saved().to_owned(),
                };
                return req.redirect_with_notice(&SkuReview { place }, said);
            }
            notice
        }
        Err(error) => match error.status() {
            Some(StatusCode::CONFLICT) if error.code() == Some("channel_sku_unseen") => Notice::Unseen,
            Some(StatusCode::CONFLICT) if error.code() == Some("channel_sku_another_printing") => Notice::AnotherPrinting,
            Some(StatusCode::CONFLICT) => Notice::Changed,
            Some(StatusCode::BAD_REQUEST) => Notice::Refused,
            Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
            None => Notice::Unknown,
            Some(status) if status.is_server_error() => Notice::Unknown,
            _ => return read_failed(&req, Some(&viewer), error, None),
        },
    };
    show(&req, &viewer, &config, &headers, place, Some(notice)).await
}

/// The most listings one answer confirms, and a page of them shows.
const MOST: usize = 100;

/// The listings a form confirms together, or `None` for a form the page never draws.
fn printings(skus: &str) -> Option<Vec<(String, u64)>> {
    let skus: Option<Vec<_>> = skus
        .split_ascii_whitespace()
        .map(|entry| {
            let (sku, revision) = entry.split_once(':')?;
            Some((sku_id(sku)?, revision.parse().ok()?))
        })
        .collect();
    skus.filter(|skus| !skus.is_empty() && skus.len() <= MOST)
}

fn sku_id(sku: &str) -> Option<String> {
    (!sku.is_empty() && sku.len() <= 16 && sku.bytes().all(|b| b.is_ascii_digit())).then(|| sku.to_owned())
}

/// The answer a form sends, or `None` for a form the page never draws.
fn answer(input: &ReviewInput) -> Option<ChannelSkuAnswer> {
    let revision: u64 = input.revision.parse().ok()?;
    let sku = || sku_id(&input.sku);
    match input.intent.as_str() {
        "form" => {
            let assertion = match input.assertion.as_str() {
                "" => None,
                value @ ("all-raw" | "some-graded" | "raw-except-marked") => Some(value.to_owned()),
                _ => return None,
            };
            // Only "the rest are raw" names the look it answers for.
            let look = Some(input.look.clone())
                .filter(|look| assertion.as_deref() == Some("raw-except-marked") && !look.is_empty() && look.len() <= 64);
            Some(ChannelSkuAnswer::Form { assertion, revision, look })
        }
        "answer" => {
            let option_id = Some(input.option.clone()).filter(|o| !o.is_empty() && o.len() <= 128)?;
            Some(ChannelSkuAnswer::Choose { sku: sku()?, option_id, revision })
        }
        "start-over" => Some(ChannelSkuAnswer::StartOver { sku: sku()?, revision }),
        intent @ ("ignore" | "include") => Some(ChannelSkuAnswer::Ignore { sku: sku()?, ignored: intent == "ignore", revision }),
        _ => None,
    }
}
