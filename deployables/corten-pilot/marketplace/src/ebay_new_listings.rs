//! What a connected seller has for sale here and eBay does not. Channels decides what can be listed and creates it.
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::api::segment;
use serde::Deserialize;

use crate::{
    api::Method,
    app::{Shared, read_failed, sign_in, url::EbayNewListings},
    auth::{ChannelsManager, Viewer},
    channels::noindex,
    text::{ChannelsMsg, Pilot},
    views::{EbayNewListingsPage, Layout},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewListings {
    /// What the seller does first: `access`, `checking`, `matches`, `review`, `settings` or `setup`.
    pub needs: Option<String>,
    pub ready: Group,
    pub waiting: Group,
    pub refused: Group,
    pub problems: Vec<Problem>,
    pub without_photo: usize,
}

impl NewListings {
    /// Cards that cannot be listed until something changes.
    pub fn blocked(&self) -> usize {
        self.problems.iter().map(|problem| problem.listings.count).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.ready.count + self.waiting.count + self.refused.count + self.blocked() + self.without_photo == 0
    }
}

/// Listings of one kind: how many there are, and the first of them.
#[derive(Deserialize)]
pub struct Group {
    pub count: usize,
    pub items: Vec<Item>,
}

#[derive(Deserialize)]
pub struct Problem {
    /// `matches`, `location`, `setup`, `price`, `condition`, `sealed`, `game` or `settings`.
    pub problem: String,
    #[serde(flatten)]
    pub listings: Group,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub listing_id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub price_minor: Option<i64>,
    pub quantity: Option<i64>,
    /// The eBay listing that had this same slab at the last check.
    pub on_ebay: Option<OnEbay>,
    /// Why eBay has no listing for it: `already-listed`, `refused` or `unanswered`.
    pub reason: Option<String>,
    /// What eBay said, in its own words.
    pub message: Option<String>,
}

#[derive(Deserialize)]
pub struct OnEbay {
    pub certificate: String,
    pub title: Option<String>,
}

/// What to list: `READY`, `REFUSED` or one listing's id.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct NewListingsForm {
    pub listings: String,
}

/// Why a request to list may not have been taken.
#[derive(Clone, Copy)]
pub enum Unsent {
    /// Something changed first, so nothing was listed.
    Changed,
    /// Channels did not say.
    Unconfirmed,
}

pub const READY: &str = "ready";
pub const REFUSED: &str = "refused";

pub(crate) async fn page(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<EbayNewListings<'_>>,
) -> HtmlResult {
    show(&req, &viewer, &config, &headers, &route.id, None).await
}

pub(crate) async fn list(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<EbayNewListings<'_>>,
    Form(form): Form<NewListingsForm>,
) -> HtmlResult {
    let id: &str = &route.id;
    let body = match form.listings.as_str() {
        kind @ (READY | REFUSED) => serde_json::json!({ "listings": kind }),
        listing => serde_json::json!({ "listings": [listing] }),
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let request = caller.request(Method::POST, &path(id), "channels").json(&body);
    match caller.write::<NewListings>(request).await {
        // A plain post answers with the page's address, so Back never lists again.
        Ok(_) if req.action().is_none() => {
            let p: Pilot = req.t();
            req.redirect_with_notice(&EbayNewListings { id }, p.ebay_new_sent())
        }
        Ok((listings, _)) => answer(&req, &viewer, id, Some(&listings), None),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => sign_in(&req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => read_failed(&req, Some(&viewer), error, None),
        // Sold, listed or changed since the page was read: what is there now, and that nothing was sent.
        Err(error) if error.status() == Some(StatusCode::CONFLICT) => {
            show(&req, &viewer, &config, &headers, id, Some(Unsent::Changed)).await
        }
        Err(error) => {
            tracing::warn!("listing cards on eBay got no answer: {error}");
            show(&req, &viewer, &config, &headers, id, Some(Unsent::Unconfirmed)).await
        }
    }
}

fn path(id: &str) -> String {
    format!("/api/channels/ebay/connections/{}/new-listings", segment(id))
}

async fn show(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, id: &str, unsent: Option<Unsent>) -> HtmlResult {
    let read = config.platform.caller(headers, config.proto, None).read::<NewListings>(&path(id), "channels").await;
    match read {
        Ok(listings) => answer(req, viewer, id, Some(&listings), unsent),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => sign_in(req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => read_failed(req, Some(viewer), error, None),
        Err(error) => {
            tracing::warn!("reading new eBay listings failed: {error}");
            answer(req, viewer, id, None, unsent)
        }
    }
}

fn answer(req: &Req, viewer: &Viewer, id: &str, listings: Option<&NewListings>, unsent: Option<Unsent>) -> HtmlResult {
    let (t, p): (ChannelsMsg, Pilot) = (req.t(), req.t());
    let status = if unsent.is_some() || listings.is_none() { StatusCode::CONFLICT } else { StatusCode::OK };
    if let Some(action) = req.action() {
        return action.patch_with_status(
            status,
            html! { <EbayNewListingsPage t={t} p={p} id={id} listings={listings} unsent={unsent} /> },
        );
    }
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={p.ebay_new_title()} head={noindex()}>
                <EbayNewListingsPage t={t} p={p} id={id} listings={listings} unsent={unsent} />
            </Layout>
        },
    )
}
