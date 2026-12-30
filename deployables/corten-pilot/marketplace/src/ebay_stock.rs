//! Inventory from the graded cards in a connected seller's eBay listings. Channels reads the listings, decides which
//! can be added and adds them; this page suggests a card for each from its title and never chooses one.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/channels/ebay/{id}/stock` | the list to pick from and what became of the listings added before |
//! | `GET /account/channels/ebay/{id}/stock?listing=<key>` | those listings, to choose each one's card; one listing also takes `q` |
//! | `POST /account/channels/ebay/{id}/stock` | reads a new list, adds the listings with a card, or goes on with those that wait |
use std::time::Duration;

use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use futures_util::StreamExt as _;
use platform::api::segment;
use serde::Deserialize;

use crate::{
    api::{EbayCalls as _, Method, SetupLocation, Suggestion},
    app::{Shared, read_failed, sign_in, url::EbayStock},
    auth::{ChannelsManager, Viewer},
    channels::noindex,
    ebay_labels::Skipped,
    items::Raw,
    listing_new::{self, Catalog, Draft, first},
    text::{ChannelsMsg, Pilot},
    views::{EbayStockPage, EbayStockResultsId, Layout},
};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Stock {
    /// Whether this deployment offers this at all; everything else is empty when it does not.
    pub enabled: bool,
    /// What the seller does first: `access` or `check`.
    pub needs: Option<String>,
    /// `reading`, `ready`, `expired` or `failed`; none before the first list.
    pub stage: Option<String>,
    /// Why there is no list.
    pub reason: Option<String>,
    pub list: Option<List>,
    /// The storage locations an added card can go to.
    pub storage_location_ids: Vec<String>,
    /// The photos of the listings can come along.
    pub photos: bool,
    /// How many confirmed listings were not added yet.
    pub unfinished: usize,
    /// What became of the others, the latest first.
    pub results: Vec<Added>,
}

#[derive(Deserialize)]
pub struct List {
    /// Names exactly this list, so a confirmation cannot mean another one.
    pub proof: String,
    /// Every listing that can be added, also beyond the ones shown.
    pub total: usize,
    pub choices: Vec<Choice>,
    pub skipped: Vec<Skipped>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub key: String,
    pub listing_id: String,
    pub title: Option<String>,
    pub price_usd: String,
    pub certificate: String,
    pub company: String,
    /// What eBay's grade can mean: two for a 10.
    pub grades: Vec<Grade>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Grade {
    pub option_id: String,
    pub label: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Added {
    pub listing_id: String,
    pub title: Option<String>,
    pub certificate: String,
    pub added: bool,
    /// Why it was not added.
    pub reason: Option<String>,
    pub item_id: Option<String>,
}

/// The fields' names. A listing's card and grade are `card.<key>` and `grade.<key>`.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct StockFields {
    /// `READ`, `ADD` or `FINISH`.
    pub intent: String,
    pub proof: String,
    /// A picked listing's key.
    pub listing: Vec<String>,
    /// The picks were sent, also when there are none.
    pub picked: String,
    pub location: String,
    /// `yes` also gets the photos of the listings.
    pub photos: String,
    /// The words to find one listing's card by, in place of its title.
    pub q: String,
}
pub const CARD: &str = "card.";
pub const GRADE: &str = "grade.";

pub const READ: &str = "read";
pub const ADD: &str = "add";
pub const FINISH: &str = "finish";

/// The most listings Channels adds at once.
pub const MOST: usize = 25;
/// How many titles are looked up at a time.
const AT_ONCE: usize = 5;
/// Channels adds for 20 seconds and then answers with what it did.
const WAIT: Duration = Duration::from_secs(45);

/// Why nothing was added.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    NothingPicked,
    NoCard,
    NoGrade,
    NoLocation,
    /// Something changed first.
    Changed,
    /// Channels did not say.
    Unconfirmed,
}

/// The picked listings with the cards each may be.
pub struct Review {
    pub proof: String,
    pub entries: Vec<Entry>,
    /// More were picked than fit one confirmation.
    pub too_many: bool,
    pub locations: Vec<SetupLocation>,
    /// The location chosen before.
    pub location: String,
    /// Whether the seller wants the photos too; none where that is not offered.
    pub photos: Option<bool>,
    pub q: String,
}

pub struct Entry {
    pub choice: Choice,
    pub cards: Cards,
    /// The card and grade chosen before; empty for none.
    pub card: String,
    pub grade: String,
}

pub enum Cards {
    Found(Vec<Suggestion>),
    None,
    /// The catalog did not answer.
    Failed,
}

/// What the page shows.
pub struct Screen {
    pub stock: Option<Stock>,
    pub review: Option<Review>,
    pub refused: Option<Refused>,
    /// The viewer may add inventory and draft listings.
    pub allowed: bool,
}

pub(crate) async fn page(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<EbayStock<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let f = StockFields::FIELDS;
    let none = !first(&raw, f.picked.as_str()).is_empty() && picked(&raw).is_empty();
    show(&req, &viewer, &config, &headers, &route.id, &raw, none.then_some(Refused::NothingPicked)).await
}

pub(crate) async fn write(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<EbayStock<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let id: &str = &route.id;
    let intent = first(&raw, StockFields::FIELDS.intent.as_str());
    let body = match intent.as_str() {
        ADD => match confirmation(&raw) {
            Ok(body) => body,
            Err(refused) => return show(&req, &viewer, &config, &headers, id, &raw, Some(refused)).await,
        },
        FINISH => serde_json::json!({ "intent": FINISH }),
        _ => serde_json::json!({ "intent": READ }),
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let request = caller.request(Method::POST, &path(id), "channels").timeout(WAIT).json(&body);
    let refused = match caller.write::<Stock>(request).await {
        // The page's own address, so Back never sends again.
        Ok((stock, _)) => {
            let p: Pilot = req.t();
            let notice = match intent.as_str() {
                ADD | FINISH if stock.unfinished > 0 => p.ebay_stock_partly_notice(),
                ADD | FINISH => {
                    return req.redirect_with_notice(&EbayStock { id }.at(EbayStockResultsId), p.ebay_stock_done_notice());
                }
                _ => p.ebay_stock_reading(),
            };
            return req.redirect_with_notice(&EbayStock { id }, notice);
        }
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => return read_failed(&req, Some(&viewer), error, None),
        Err(error) if error.status() == Some(StatusCode::CONFLICT) => Refused::Changed,
        Err(error) => {
            tracing::warn!("a request for stock from eBay listings got no answer: {error}");
            Refused::Unconfirmed
        }
    };
    // Where things stand now, not the form again: some listings may have been added.
    show(&req, &viewer, &config, &headers, id, &Raw::new(), Some(refused)).await
}

/// The picked listings' keys, each once.
fn picked(raw: &Raw) -> Vec<&str> {
    let mut keys: Vec<&str> = Vec::new();
    for key in raw.get(StockFields::FIELDS.listing.as_str()).map(|values| values.all()).unwrap_or_default() {
        if !key.is_empty() && !keys.contains(&key.as_str()) {
            keys.push(key);
        }
    }
    keys
}

/// What the seller confirmed: every picked listing with a card. One without stays as it is.
fn confirmation(raw: &Raw) -> Result<serde_json::Value, Refused> {
    let f = StockFields::FIELDS;
    let mut listings = Vec::new();
    for key in picked(raw).into_iter().take(MOST) {
        let card = first(raw, &format!("{CARD}{key}"));
        if card.is_empty() {
            continue;
        }
        let grade = first(raw, &format!("{GRADE}{key}"));
        if grade.is_empty() {
            return Err(Refused::NoGrade);
        }
        listings.push(serde_json::json!({ "key": key, "catalogItemId": card, "gradeId": grade }));
    }
    let location = first(raw, f.location.as_str());
    match (listings.is_empty(), location.is_empty()) {
        (true, _) => Err(Refused::NoCard),
        (_, true) => Err(Refused::NoLocation),
        _ => {
            let mut body = serde_json::json!({
                "intent": ADD, "proof": first(raw, f.proof.as_str()), "storageLocationId": location, "listings": listings,
            });
            if first(raw, f.photos.as_str()) == "yes" {
                body["photos"] = true.into();
            }
            Ok(body)
        }
    }
}

fn path(id: &str) -> String {
    format!("/api/channels/ebay/connections/{}/listing-stock", segment(id))
}

/// Whether the viewer may add inventory with its draft listings.
pub(crate) fn allowed(viewer: &Viewer) -> bool {
    viewer.actor.can("inventory.manage") && viewer.actor.can("listings.manage")
}

/// What the seller can do from here. A read that fails only leaves the links out.
pub(crate) async fn offered(config: &Shared, headers: &HeaderMap, id: &str) -> Option<Stock> {
    let caller = config.platform.caller(headers, config.proto, None);
    caller.read::<Stock>(&path(id), "channels").await.ok().filter(|stock| stock.enabled)
}

async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    raw: &Raw,
    mut refused: Option<Refused>,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let stock = match caller.read::<Stock>(&path(id), "channels").await {
        Ok(stock) => Some(stock),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => return read_failed(req, Some(viewer), error, None),
        Err(error) => {
            tracing::warn!("reading stock from eBay listings failed: {error}");
            None
        }
    };
    let allowed = allowed(viewer);
    let keys = picked(raw);
    let mut review = None;
    if let Some(stock) = stock.as_ref().filter(|stock| allowed && stock.needs.is_none() && !keys.is_empty()) {
        if let Some(list) = &stock.list {
            review = self::review(&caller, stock, list, &keys, raw).await;
        }
        // The listings picked are gone from the list, or the list is.
        if review.is_none() {
            refused = Some(Refused::Changed);
        }
    }
    let status = if refused.is_some() || stock.is_none() { StatusCode::CONFLICT } else { StatusCode::OK };
    let (t, p): (ChannelsMsg, Pilot) = (req.t(), req.t());
    let screen = Screen { stock, review, refused, allowed };
    if let Some(action) = req.action() {
        return action.patch_with_status(status, html! { <EbayStockPage t={t} p={p} id={id} screen={&screen} /> });
    }
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={p.ebay_stock_title()} head={noindex()}>
                <EbayStockPage t={t} p={p} id={id} screen={&screen} />
            </Layout>
        },
    )
}

/// The picked listings still in the list, each with the cards its title may mean.
async fn review(caller: &crate::api::Caller<'_>, stock: &Stock, list: &List, keys: &[&str], raw: &Raw) -> Option<Review> {
    let f = StockFields::FIELDS;
    let picked: Vec<&Choice> =
        keys.iter().filter_map(|key| list.choices.iter().find(|choice| choice.key == *key)).take(MOST).collect();
    if picked.is_empty() {
        return None;
    }
    // Only one listing at a time is searched by other words.
    let q = if keys.len() == 1 { first(raw, f.q.as_str()) } else { String::new() };
    let find = |choice: Choice| {
        let words = if q.is_empty() { choice.title.clone().unwrap_or_default() } else { q.clone() };
        let card = first(raw, &format!("{CARD}{}", choice.key));
        let grade = first(raw, &format!("{GRADE}{}", choice.key));
        async move {
            let cards = match listing_new::catalog(caller, &Draft { q: words, ..Draft::default() }).await {
                Catalog::Matches(found) => Cards::Found(found),
                Catalog::Failed => Cards::Failed,
                _ => Cards::None,
            };
            Entry { choice, cards, card, grade }
        }
    };
    let searches: Vec<_> = picked.into_iter().cloned().map(find).collect();
    let entries = futures_util::stream::iter(searches).buffered(AT_ONCE).collect::<Vec<_>>();
    let (entries, locations) = tokio::join!(entries, caller.setup_locations());
    let mut locations = locations.unwrap_or_else(|error| {
        tracing::warn!("the storage locations for stock from eBay could not be read: {error}");
        Vec::new()
    });
    locations.retain(|location| stock.storage_location_ids.contains(&location.storage_location_id));
    Some(Review {
        proof: list.proof.clone(),
        entries,
        too_many: keys.len() > MOST,
        locations,
        location: first(raw, f.location.as_str()),
        photos: stock.photos.then(|| first(raw, f.photos.as_str()) == "yes"),
        q,
    })
}
