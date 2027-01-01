//! The cards a seller added from their own eBay listings whose listing is gone from eBay. Channels keeps them off sale
//! here, because they may have sold there; here the seller says what became of each.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/channels/ebay/cards` | the cards still in stock that wait for the seller's word |
//! | `POST /account/channels/ebay/cards` | the seller still has the card, which may go on sale here again |
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde::Deserialize;

use crate::{
    api::Method,
    app::{Shared, read_failed, sign_in, url::EbayGone},
    auth::{ChannelsManager, Viewer},
    channels::noindex,
    clock::Clock,
    ebay_stock::allowed,
    text::{ChannelsMsg, Pilot},
    views::{EbayGonePage, Layout},
};

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Gone {
    /// How many cards wait; the latest hundred are listed.
    pub total: u64,
    pub cards: Vec<Card>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub item_id: String,
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub certificate: Option<String>,
    /// The eBay listing it was added from, while the seller's eBay account is known.
    pub external_listing_id: Option<String>,
    /// `ended`, or `unknown` once eBay is no longer connected.
    pub state: String,
    pub missing_at: Option<String>,
    /// What the answer repeats, so it counts only for what the seller saw.
    pub seen: Option<String>,
    /// Its listing here: `draft`, `active`, `paused`, or none.
    pub listing_status: Option<String>,
    /// Its eBay sales were counted here until eBay was disconnected, so nothing takes it off sale.
    pub stays_on_sale: bool,
}

/// Where a card stands here.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Here {
    /// On sale, and about to be paused.
    Pausing,
    OnSale,
    /// By us or by the seller, which Channels does not say.
    Paused,
    NotListed,
}

impl Card {
    pub fn here(&self) -> Here {
        match self.listing_status.as_deref() {
            Some("active") if self.stays_on_sale => Here::OnSale,
            Some("active") => Here::Pausing,
            Some("paused") => Here::Paused,
            _ => Here::NotListed,
        }
    }
}

#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct GoneForm {
    pub item_id: String,
    pub seen: String,
    /// `yes`: the card isn't for sale on eBay any more.
    pub off_ebay: String,
}

/// Why nothing happened.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    NotTicked,
    /// Something changed first.
    Changed,
    /// Channels did not say.
    Unconfirmed,
}

/// What the page shows.
pub struct Screen {
    /// `None` when they could not be read.
    pub gone: Option<Gone>,
    pub refused: Option<Refused>,
    /// The viewer may record sales and change listings.
    pub allowed: bool,
}

const PATH: &str = "/api/channels/ebay/missing-cards";

/// How many cards wait for the seller, for the pages that lead here. A read that fails only leaves the link out.
pub(crate) async fn waiting(config: &Shared, headers: &HeaderMap) -> u64 {
    let caller = config.platform.caller(headers, config.proto, None);
    match caller.read::<Gone>(PATH, "channels").await {
        Ok(gone) => gone.total,
        Err(error) => {
            tracing::warn!("the cards that left eBay could not be counted: {error}");
            0
        }
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> HtmlResult {
    show(&req, &viewer, &config, &headers, None).await
}

pub(crate) async fn write(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(form): Form<GoneForm>,
) -> HtmlResult {
    if form.off_ebay != "yes" {
        return show(&req, &viewer, &config, &headers, Some(Refused::NotTicked)).await;
    }
    let caller = config.platform.caller(&headers, config.proto, None);
    let seen = Some(&form.seen).filter(|seen| !seen.is_empty());
    let body = serde_json::json!({ "itemId": form.item_id, "seen": seen, "confirm": true });
    let refused = match caller.write::<Gone>(caller.request(Method::POST, PATH, "channels").json(&body)).await {
        // The page's own address, so Back never sends again.
        Ok(_) => {
            let p: Pilot = req.t();
            return req.redirect_with_notice(&EbayGone, p.ebay_gone_kept_notice());
        }
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => return read_failed(&req, Some(&viewer), error, None),
        Err(error) if error.status() == Some(StatusCode::CONFLICT) => Refused::Changed,
        Err(error) => {
            tracing::warn!("the word that a card is still there got no answer: {error}");
            Refused::Unconfirmed
        }
    };
    show(&req, &viewer, &config, &headers, Some(refused)).await
}

async fn show(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, refused: Option<Refused>) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let gone = match caller.read::<Gone>(PATH, "channels").await {
        Ok(gone) => Some(gone),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => return read_failed(req, Some(viewer), error, None),
        Err(error) => {
            tracing::warn!("reading the cards that left eBay failed: {error}");
            None
        }
    };
    let status = match (refused, &gone) {
        (Some(Refused::NotTicked), _) => StatusCode::UNPROCESSABLE_ENTITY,
        (Some(_), _) => StatusCode::CONFLICT,
        (None, None) => StatusCode::BAD_GATEWAY,
        _ => StatusCode::OK,
    };
    let (t, p): (ChannelsMsg, Pilot) = (req.t(), req.t());
    let screen = Screen { gone, refused, allowed: allowed(viewer) };
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={p.ebay_gone_title()} head={noindex()}>
                <EbayGonePage t={t} p={p} clock={Clock::of(req)} screen={&screen} />
            </Layout>
        },
    )
}
