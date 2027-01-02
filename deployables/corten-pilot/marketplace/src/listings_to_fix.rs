//! Listings to fix (Channels' `listings-to-fix`): every listing of the seller's that is stuck on a
//! sales channel for something they can fix, with what is wrong and the one place that fixes it.
//!
//! Channels decides what is stuck and why, and a row is gone as soon as its cause is. What stops a
//! whole channel, and the cards that were never put on sale, are one line each however many
//! listings they hold. The page changes nothing itself: starting to sync is a choice with
//! consequences, so it stays on the channel's own page, which says what it does.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/channels/listings-to-fix` | the listings to fix, of a channel and a reason when the address says so, fifty at a time |
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde::Deserialize;

use crate::{
    api::{ChannelCalls as _, ChannelSkuReviews as _, ListingToFixCount, ListingsToFix},
    app::{Shared, VIEW, read_failed, url},
    auth::ChannelsMember,
    channels::noindex,
    text::{ChannelsMsg, Pilot},
    views::{Layout, ListingsToFixPage},
};

/// The address: the connection and the reason shown (none: all of them) and the page.
#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct Place {
    pub connection: Option<String>,
    pub reason: Option<String>,
    pub cursor: Option<String>,
}

fn said(text: &Option<String>) -> Option<&str> {
    text.as_deref().map(str::trim).filter(|text| !text.is_empty())
}

impl Place {
    pub fn connection(&self) -> Option<&str> {
        said(&self.connection)
    }

    pub fn reason(&self) -> Option<&str> {
        said(&self.reason)
    }

    /// The first page of these filters.
    pub fn of(connection: Option<&str>, reason: Option<&str>) -> url::ListingsToFix {
        let place = Place { connection: connection.map(str::to_owned), reason: reason.map(str::to_owned), cursor: None };
        url::ListingsToFix { place }
    }

    /// The page after `cursor`, with the same filters.
    pub fn next(&self, cursor: &str) -> url::ListingsToFix {
        url::ListingsToFix { place: Place { cursor: Some(cursor.to_owned()), ..self.clone() } }
    }
}

pub struct Screen {
    pub place: Place,
    pub found: ListingsToFix,
    /// The seller's TCGplayer listings that wait for an answer about which card they are; 0 when
    /// the seller may not see stock, and `None` when that read failed.
    pub unmatched: Option<u64>,
}

impl Screen {
    /// Each channel with something to fix, by its first reason, and how many listings of the
    /// reason shown it has.
    pub fn channels(&self) -> Vec<(&str, &str, u64)> {
        let mut channels: Vec<(&str, &str, u64)> = Vec::new();
        for entry in &self.found.counts {
            let (Some(id), Some(provider)) = (entry.connection_id.as_deref(), entry.provider_key.as_deref()) else { continue };
            let count = if self.place.reason().is_none_or(|reason| reason == entry.reason) { entry.count } else { 0 };
            match channels.iter_mut().find(|(known, ..)| *known == id) {
                Some((.., total)) => *total += count,
                None => channels.push((id, provider, count)),
            }
        }
        channels
    }

    /// Each reason there is, in Channels' order, and how many listings of the channel shown have it.
    pub fn reasons(&self) -> Vec<(&str, u64)> {
        let mut reasons: Vec<(&str, u64)> = Vec::new();
        for entry in &self.found.counts {
            let count = if self.on_channel(entry) { entry.count } else { 0 };
            match reasons.iter_mut().find(|(known, _)| *known == entry.reason) {
                Some((_, total)) => *total += count,
                None => reasons.push((&entry.reason, count)),
            }
        }
        reasons
    }

    fn on_channel(&self, entry: &ListingToFixCount) -> bool {
        self.place.connection().is_none_or(|id| entry.connection_id.as_deref() == Some(id))
    }

    /// Nothing waits for the seller, whatever the page is filtered by.
    pub fn nothing(&self) -> bool {
        self.found.counts.is_empty()
            && self.found.items.is_empty()
            && self.found.drafts == 0
            && self.unmatched == Some(0)
            && self.stopped().next().is_none()
    }

    /// The channels that are stopped as a whole while listings wait for them.
    pub fn stopped(&self) -> impl Iterator<Item = &crate::api::ConnectionToFix> {
        self.found.connections.iter().filter(|stopped| stopped.listings > 0)
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ListingsToFix>,
) -> HtmlResult {
    let place = route.place;
    let caller = config.platform.caller(&headers, config.proto, None);
    let unmatched = async {
        if !viewer.actor.can(VIEW) {
            return Some(0);
        }
        match caller.channel_sku_review().await {
            Ok(review) => Some(review.counts.needs_you + review.counts.awaiting_form),
            Err(error) => {
                tracing::warn!("the TCGplayer listings to match could not be counted: {error}");
                None
            }
        }
    };
    let (found, unmatched) =
        tokio::join!(caller.listings_to_fix(place.connection(), place.reason(), said(&place.cursor)), unmatched);
    let found = match found {
        Ok(found) => found,
        // An address from before the reasons or the order changed: start over.
        Err(error) if error.status() == Some(StatusCode::BAD_REQUEST) && (place.reason.is_some() || place.cursor.is_some()) => {
            return req.redirect(&url::ListingsToFix::default());
        }
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let (t, p): (ChannelsMsg, Pilot) = (req.t(), req.t());
    let screen = Screen { place, found, unmatched };
    let (r, viewer, screen) = (&req, &viewer, &screen);
    let page = html! {
        <Layout req={r} viewer={Some(viewer)} title={p.listings_to_fix_title()} head={noindex()}>
            <ListingsToFixPage t={t} p={p} screen={screen} />
        </Layout>
    };
    req.page(page)
}
