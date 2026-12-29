//! What a seller has in stock that is not for sale yet (Marketplace's `unlisted-stock`): Chase Sets
//! works out a price for each item with the seller's own rules, the seller looks them over and
//! changes any, and one button puts them all on sale. Nothing is listed before that button.
//!
//! Pricing and listing run in Marketplace's worker, so the seller may leave; the page reads itself
//! again every two seconds meanwhile (`ReadAgain`), with or without a script. Every rule is the
//! API's: a form sends the revision the page read, and one that changed since draws the page as it
//! is now, with every price the seller typed and could not save, wherever its item is by then.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/inventory/unlisted` | the review, and a page of the items `view` names |
//! | `POST /account/inventory/unlisted` | work out prices, keep the prices typed, or list what is ready |
use corten::{
    http::{HeaderMap, StatusCode},
    i18n::Currency,
    prelude::*,
};
use platform::money::MAX_CENTS;

use crate::{
    api::{ApiError, StockPrice, StockReviewStatus, StockView, UnlistedItem, UnlistedStock, UnlistedStockCalls},
    app::{LISTINGS_MANAGE, Shared, read_failed, sign_in, url},
    auth::{ListingManager, Viewer},
    channels::noindex,
    clock::Clock,
    text::Pilot,
    views::{Layout, UnlistedStockPage},
};

/// The items on one page.
pub const PAGE: u64 = 50;
/// The most prices the API takes at once.
const PRICES: usize = 100;

/// The list the address shows, and where its page starts.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    pub view: Option<String>,
    pub offset: Option<String>,
}

impl Place {
    pub fn of(view: StockView, offset: u64) -> Place {
        Place { view: Some(view.param().to_owned()), offset: (offset > 0).then(|| offset.to_string()) }
    }
}

/// The page's forms: `intent` is `start`, `save` or `confirm`. A button that leaves for another
/// list or page (`go`, `<view>.<offset>`) keeps the prices typed first. `item`, `name`, `currency`, `was`
/// and `price` are one of each for every row, in order: its item, what the page called it, the currency of
/// its price if it has one, the price the page showed and the one typed.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct StockForm {
    pub intent: String,
    pub go: String,
    pub revision: String,
    pub view: String,
    pub offset: String,
    pub item: Vec<String>,
    pub name: Vec<String>,
    pub currency: Vec<String>,
    pub was: Vec<String>,
    pub price: Vec<String>,
}

/// What the page says about the last form.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Notice {
    Saved,
    /// Something changed the review first: the page is drawn as it is now.
    Changed,
    /// A price typed is not one.
    Price,
    /// No answer, so it is not known whether it was done. Sending it again is safe.
    Unconfirmed,
}

/// A price the seller changed that is not known to be saved.
pub struct TypedPrice {
    pub item: String,
    pub name: String,
    /// The currency its item is priced in; empty for one with no price yet.
    pub currency: String,
    pub was: String,
    pub text: String,
    /// The text is a price, or empty to leave the item out.
    pub known: bool,
    /// The price as the API takes it; none for one left out or not known.
    pub amount: Option<String>,
}

pub struct StockScreen {
    pub stock: UnlistedStock,
    pub view: StockView,
    pub offset: u64,
    pub items: Vec<UnlistedItem>,
    /// The seller may change prices and list (`listings.manage`).
    pub manage: bool,
    pub notice: Option<Notice>,
    /// What a form that was not kept had changed.
    pub typed: Vec<TypedPrice>,
}

impl StockScreen {
    /// The seller may type prices now.
    pub fn editable(&self) -> bool {
        self.manage && self.stock.review.as_ref().is_some_and(|r| r.status == StockReviewStatus::Ready && !r.prices_expired)
    }

    /// The items shown have prices to type over.
    pub fn takes_prices(&self) -> bool {
        self.editable() && matches!(self.view, StockView::Ready | StockView::NeedsPrice | StockView::LeftOut)
    }

    /// Listing began, so the review takes no more prices.
    pub fn too_late(&self) -> bool {
        self.stock.review.as_ref().is_some_and(|r| matches!(r.status, StockReviewStatus::Listing | StockReviewStatus::Completed))
    }

    /// The last form got no answer, so what it held may have been saved.
    pub fn unconfirmed(&self) -> bool {
        self.notice == Some(Notice::Unconfirmed)
    }

    /// Changed prices with no field among the items shown: the item moved to another list or page, the
    /// prices are being worked out again, or listing began and they can only be read.
    pub fn unsaved(&self) -> Vec<&TypedPrice> {
        let shown = |typed: &TypedPrice| self.takes_prices() && self.items.iter().any(|i| i.inventory_item_id == typed.item);
        self.typed.iter().filter(|typed| self.manage && !shown(typed)).collect()
    }
}

/// The list to open first: what is ready, else what needs the seller; once done, what could not
/// be listed.
fn first_view(stock: &UnlistedStock) -> StockView {
    let Some(review) = &stock.review else { return StockView::Ready };
    let order: &[StockView] = match review.status {
        StockReviewStatus::Completed => {
            &[StockView::NotListed, StockView::Listed, StockView::NeedsPrice, StockView::CannotList, StockView::LeftOut]
        }
        _ => &[StockView::Ready, StockView::NeedsPrice, StockView::LeftOut, StockView::CannotList],
    };
    order.iter().copied().find(|view| review.views.of(*view).items > 0).unwrap_or(StockView::Ready)
}

pub(crate) async fn page(
    req: Req,
    Caller(ListingManager(viewer)): Caller<ListingManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::UnlistedStock>,
) -> HtmlResult {
    show(&req, &viewer, &config, &headers, &route.place, None, Vec::new()).await
}

async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    place: &Place,
    notice: Option<Notice>,
    typed: Vec<TypedPrice>,
) -> HtmlResult {
    let clock = Clock::of(req);
    let caller = config.platform.caller(headers, config.proto, None);
    let stock = match caller.unlisted_stock().await {
        Ok(stock) => stock,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let working =
        stock.review.as_ref().is_some_and(|r| matches!(r.status, StockReviewStatus::Pricing | StockReviewStatus::Listing));
    let count = |view: StockView| stock.review.as_ref().map_or(0, |r| r.views.of(view).items);
    let view =
        place.view.as_deref().and_then(StockView::parse).filter(|view| count(*view) > 0).unwrap_or_else(|| first_view(&stock));
    // A page whose items were all priced or left out is past the list's end: show its last one.
    let last = count(view).saturating_sub(1) / PAGE * PAGE;
    let offset = place.offset.as_deref().and_then(|o| o.parse::<u64>().ok()).unwrap_or(0).min(last);
    let items = if working || count(view) == 0 {
        Vec::new()
    } else {
        match caller.unlisted_stock_items(view, PAGE, offset).await {
            Ok(items) => items,
            Err(error) => return read_failed(req, Some(viewer), error, None),
        }
    };
    let screen = StockScreen { stock, view, offset, items, manage: viewer.actor.can(LISTINGS_MANAGE), notice, typed };
    let status = match notice {
        None | Some(Notice::Saved) => StatusCode::OK,
        Some(Notice::Changed) => StatusCode::CONFLICT,
        Some(Notice::Price) => StatusCode::UNPROCESSABLE_ENTITY,
        Some(Notice::Unconfirmed) => StatusCode::BAD_GATEWAY,
    };
    let p: Pilot = req.t();
    // Reading itself again would drop prices that are not saved.
    let again = working && screen.unsaved().is_empty();
    // Only a page read whole asks to be read again, so one that does is never a patch.
    if let Some(script) = req.action().filter(|_| !again) {
        return script.patch_with_status(status, html! { <UnlistedStockPage p={p} clock={clock} screen={&screen} /> });
    }
    let head = html! {
        {noindex()}
        if again {
            <ReadAgain after={std::time::Duration::from_secs(2)} />
        }
    };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={p.unlisted_stock_title()} head={head}>
            <UnlistedStockPage p={p} clock={clock} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// The prices a form changed.
fn changed(form: &StockForm, p: Pilot) -> Vec<TypedPrice> {
    let mut typed = Vec::new();
    for (at, ((item, was), text)) in form.item.iter().zip(&form.was).zip(&form.price).enumerate() {
        let text = text.trim();
        let price = p.parse_money(text, Currency::new("USD")).map(|cents| cents.0);
        let price = price.filter(|cents| (1..=MAX_CENTS.unsigned_abs()).contains(cents));
        let known = text.is_empty() || price.is_some();
        let amount = price.map(|cents| format!("{}.{:02}", cents / 100, cents % 100));
        if !known || amount.as_deref().unwrap_or_default() != was {
            let name = form.name.get(at).cloned().unwrap_or_default();
            let currency = form.currency.get(at).cloned().unwrap_or_default();
            typed.push(TypedPrice { item: item.clone(), name, currency, was: was.clone(), text: text.to_owned(), known, amount });
        }
    }
    typed
}

/// Where a `go` button leads (`<view>.<offset>`).
fn destination(go: &str) -> Option<(StockView, u64)> {
    let (view, offset) = go.split_once('.')?;
    Some((StockView::parse(view)?, offset.parse().ok()?))
}

pub(crate) async fn act(
    req: Req,
    Caller(ListingManager(viewer)): Caller<ListingManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(form): Form<StockForm>,
) -> HtmlResult {
    let p: Pilot = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let place = Place { view: Some(form.view.clone()), offset: Some(form.offset.clone()) };
    let refused = |notice, typed| show(&req, &viewer, &config, &headers, &place, Some(notice), typed);
    let go = destination(&form.go);
    if form.intent == "start" {
        return match caller.price_unlisted_stock().await {
            Ok(_) => req.redirect(&url::UnlistedStock::default()),
            Err(error) => match notice_of(&error) {
                Some(notice) => refused(notice, Vec::new()).await,
                None => failed(&req, &viewer, error),
            },
        };
    }
    let rows = form.item.len();
    let (Ok(mut revision), true) = (form.revision.parse::<u64>(), rows == form.was.len() && rows == form.price.len()) else {
        return refused(Notice::Changed, Vec::new()).await;
    };
    let mut typed = changed(&form, p);
    if typed.iter().any(|price| !price.known) {
        return refused(Notice::Price, typed).await;
    }
    let prices: Vec<StockPrice> = typed
        .iter()
        .map(|price| StockPrice { inventory_item_id: price.item.clone(), price_amount: price.amount.clone() })
        .collect();
    for prices in prices.chunks(PRICES) {
        match caller.set_stock_prices(revision, prices).await {
            Ok(stock) => {
                revision = stock.review.map_or(revision, |review| review.revision);
                // These are saved, whatever becomes of the rest.
                typed.drain(..prices.len());
            }
            Err(error) => match notice_of(&error) {
                Some(notice) => return refused(notice, typed).await,
                None => return failed(&req, &viewer, error),
            },
        }
    }
    if let Some((view, offset)) = go {
        // Prices typed or cleared move their items to another list, so this one's next page starts sooner.
        let onward = form.view == view.param() && offset > form.offset.parse().unwrap_or(0);
        let moved = prices.iter().filter(|price| price.price_amount.is_none() == (view == StockView::Ready)).count() as u64;
        return req
            .redirect(&url::UnlistedStock { place: Place::of(view, offset.saturating_sub(if onward { moved } else { 0 })) });
    }
    if form.intent == "confirm" {
        return match caller.list_unlisted_stock(revision).await {
            Ok(_) => req.redirect(&url::UnlistedStock::default()),
            Err(error) => match notice_of(&error) {
                Some(notice) => refused(notice, Vec::new()).await,
                None => failed(&req, &viewer, error),
            },
        };
    }
    if req.action().is_none() {
        let view = StockView::parse(&form.view).unwrap_or(StockView::Ready);
        let place = Place::of(view, form.offset.parse().unwrap_or(0));
        return req.redirect_with_notice(&url::UnlistedStock { place }, p.unlisted_stock_saved());
    }
    refused(Notice::Saved, Vec::new()).await
}

/// What the page says about a refusal, or `None` for one it does not answer itself.
fn notice_of(error: &ApiError) -> Option<Notice> {
    match error.status() {
        Some(StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) => None,
        Some(StatusCode::CONFLICT) => Some(Notice::Changed),
        Some(StatusCode::BAD_REQUEST) => Some(Notice::Price),
        _ => {
            tracing::warn!("listing unlisted stock was not confirmed: {error}");
            Some(Notice::Unconfirmed)
        }
    }
}

fn failed(req: &Req, viewer: &Viewer, error: ApiError) -> HtmlResult {
    if error.status() == Some(StatusCode::UNAUTHORIZED) { sign_in(req) } else { read_failed(req, Some(viewer), error, None) }
}
