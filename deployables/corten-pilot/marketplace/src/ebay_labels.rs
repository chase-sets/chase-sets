//! Custom labels (SKUs) for listings a connected seller made on eBay. Channels decides which listings can get one,
//! checks them again and sends the labels the seller confirmed.
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::api::segment;
use serde::Deserialize;

use crate::{
    api::Method,
    app::{Shared, read_failed, sign_in, url::EbayLabels},
    auth::{ChannelsManager, Viewer},
    channels::noindex,
    text::{ChannelsMsg, Pilot},
    views::{EbayLabelsPage, Layout},
};

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Labels {
    /// Whether this deployment offers labels at all; everything else is empty when it does not.
    pub enabled: bool,
    /// What the seller does first: `access`.
    pub needs: Option<String>,
    /// `reading`, `ready`, `confirmed`, `sent`, `done` or `failed`; none before the first list.
    pub stage: Option<String>,
    /// Why there is no list, or why nothing was sent.
    pub reason: Option<String>,
    pub list: Option<List>,
    /// How many listings the seller confirmed last.
    pub chosen: usize,
    /// What became of the labels asked for, the latest first.
    pub labels: Vec<Label>,
    pub counts: Vec<Count>,
}

#[derive(Deserialize)]
pub struct List {
    /// Names exactly this list, so a confirmation cannot mean another one.
    pub proof: String,
    /// Every listing that can get a label, also beyond the ones shown.
    pub total: usize,
    pub choices: Vec<Choice>,
    pub skipped: Vec<Skipped>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub key: String,
    pub listing_id: String,
    pub title: Option<String>,
    pub quantity: Option<i64>,
    pub price_usd: Option<String>,
    pub item_title: String,
    pub item_subtitle: Option<String>,
    pub label: String,
}

/// Listings that get no label for one reason, and the titles of the first of them.
#[derive(Deserialize)]
pub struct Skipped {
    pub reason: String,
    pub count: usize,
    pub titles: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Label {
    pub listing_id: String,
    pub title: Option<String>,
    pub label: String,
    pub status: String,
    /// Why eBay refused it, in its own words.
    pub message: Option<String>,
}

#[derive(Deserialize)]
pub struct Count {
    pub status: String,
    pub count: usize,
}

#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    /// `all` ticks every listing.
    pub pick: Option<String>,
}

#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct LabelsForm {
    /// `READ` or `CONFIRM`.
    pub intent: String,
    pub proof: String,
    pub listings: Vec<String>,
}

pub const READ: &str = "read";
pub const CONFIRM: &str = "confirm";

/// Why a request may have done nothing.
#[derive(Clone, Copy)]
pub enum Refused {
    /// The seller ticked no listing.
    NothingPicked,
    /// Something changed first.
    Changed,
    /// Channels did not say.
    Unconfirmed,
}

pub(crate) async fn page(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<EbayLabels<'_>>,
) -> HtmlResult {
    show(&req, &viewer, &config, &headers, &route.id, route.place.pick.as_deref() == Some("all"), None).await
}

pub(crate) async fn write(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<EbayLabels<'_>>,
    Form(form): Form<LabelsForm>,
) -> HtmlResult {
    let id: &str = &route.id;
    let confirming = form.intent == CONFIRM;
    if confirming && form.listings.is_empty() {
        return show(&req, &viewer, &config, &headers, id, false, Some(Refused::NothingPicked)).await;
    }
    let body = if confirming {
        serde_json::json!({ "intent": CONFIRM, "proof": form.proof, "listings": form.listings })
    } else {
        serde_json::json!({ "intent": READ })
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let request = caller.request(Method::POST, &path(id), "channels").json(&body);
    match caller.write::<Labels>(request).await {
        // A plain post answers with the page's address, so Back never sends again.
        Ok(_) if req.action().is_none() => {
            let p: Pilot = req.t();
            let notice = if confirming { p.ebay_labels_confirmed_notice() } else { p.ebay_labels_reading() };
            req.redirect_with_notice(&EbayLabels { id, place: Place::default() }, notice)
        }
        Ok((labels, _)) => answer(&req, &viewer, id, Some(&labels), false, None),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => sign_in(&req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => read_failed(&req, Some(&viewer), error, None),
        Err(error) if error.status() == Some(StatusCode::CONFLICT) => {
            show(&req, &viewer, &config, &headers, id, false, Some(Refused::Changed)).await
        }
        Err(error) => {
            tracing::warn!("a request for eBay labels got no answer: {error}");
            show(&req, &viewer, &config, &headers, id, false, Some(Refused::Unconfirmed)).await
        }
    }
}

fn path(id: &str) -> String {
    format!("/api/channels/ebay/connections/{}/listing-labels", segment(id))
}

/// Whether the seller can give listings a label from here. A read that fails only leaves the link out.
pub(crate) async fn offered(config: &Shared, headers: &HeaderMap, id: &str) -> bool {
    let caller = config.platform.caller(headers, config.proto, None);
    caller.read::<Labels>(&path(id), "channels").await.is_ok_and(|labels| labels.enabled)
}

async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    all: bool,
    refused: Option<Refused>,
) -> HtmlResult {
    match config.platform.caller(headers, config.proto, None).read::<Labels>(&path(id), "channels").await {
        Ok(labels) => answer(req, viewer, id, Some(&labels), all, refused),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => sign_in(req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => read_failed(req, Some(viewer), error, None),
        Err(error) => {
            tracing::warn!("reading eBay labels failed: {error}");
            answer(req, viewer, id, None, all, refused)
        }
    }
}

fn answer(req: &Req, viewer: &Viewer, id: &str, labels: Option<&Labels>, all: bool, refused: Option<Refused>) -> HtmlResult {
    let (t, p): (ChannelsMsg, Pilot) = (req.t(), req.t());
    let status = if refused.is_some() || labels.is_none() { StatusCode::CONFLICT } else { StatusCode::OK };
    if let Some(action) = req.action() {
        return action.patch_with_status(
            status,
            html! { <EbayLabelsPage t={t} p={p} id={id} labels={labels} all={all} refused={refused} /> },
        );
    }
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={p.ebay_labels_title()} head={noindex()}>
                <EbayLabelsPage t={t} p={p} id={id} labels={labels} all={all} refused={refused} />
            </Layout>
        },
    )
}
