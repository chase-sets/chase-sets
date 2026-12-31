//! The photos of a connected seller's own eBay listings in the draft listings of the same cards. Channels asks eBay and
//! stores the photos; here the seller asks for them and says which one shows the front and which the back.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/channels/ebay/{id}/photos` | the cards added from eBay, 25 to a page, with the photos in their drafts |
//! | `POST /account/channels/ebay/{id}/photos` | asks for photos (`bring`), or saves the sides of the ticked cards |
use std::time::Duration;

use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::api::segment;
use serde::Deserialize;

use crate::{
    api::Method,
    app::{Shared, read_failed, sign_in, url::EbayPhotos},
    auth::{ChannelsManager, Viewer},
    channels::noindex,
    ebay_stock::allowed,
    items::Raw,
    listing_new::first,
    text::{ChannelsMsg, Pilot},
    views::{EbayPhotosPage, Layout},
};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Photos {
    /// Whether this deployment offers this at all; everything else is empty when it does not.
    pub enabled: bool,
    pub cards: Vec<Card>,
    pub page: usize,
    pub pages: usize,
    /// The listings whose sides were not saved, because something changed first.
    pub unsaved: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub listing_id: String,
    pub title: Option<String>,
    pub certificate: String,
    pub draft_id: String,
    /// It was found in the seller's last list from eBay, which is too old to ask for photos from.
    #[serde(default)]
    pub list_old: bool,
    /// `none`, `waiting`, `done` or `failed`.
    pub status: String,
    /// Why no photo came in.
    pub reason: Option<String>,
    pub missed: Vec<Missed>,
    /// How many photos on eBay did not fit.
    pub left_out: usize,
    pub draft: Option<CardDraft>,
}

/// A photo that did not come in, by its place on eBay.
#[derive(Deserialize)]
pub struct Missed {
    pub position: usize,
    pub reason: String,
}

#[derive(Deserialize)]
pub struct CardDraft {
    /// It was never on sale, so its photos can still change here.
    pub open: bool,
    /// Its front and back are named.
    pub confirmed: bool,
    pub photos: Vec<Photo>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Photo {
    pub photo_id: String,
    pub side: Option<String>,
    pub url: Option<String>,
    pub large_url: Option<String>,
}

/// What a card waits for.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Its photos are on their way.
    Waiting,
    /// The seller says which photo is which.
    Check,
    /// Its draft has fewer than two photos.
    Photos,
    /// Its sides are named, or it is no longer a draft.
    Done,
}

impl Card {
    pub fn step(&self) -> Step {
        match &self.draft {
            Some(draft) if !draft.open => Step::Done,
            _ if self.status == "waiting" => Step::Waiting,
            Some(draft) if draft.confirmed => Step::Done,
            Some(draft) if draft.photos.len() > 1 => Step::Check,
            _ => Step::Photos,
        }
    }

    /// The photo that starts as `side`: the one named so, else the first or second.
    fn suggested(&self, side: &str) -> &str {
        let Some(draft) = &self.draft else { return "" };
        let named = draft.photos.iter().find(|photo| photo.side.as_deref() == Some(side));
        let photo = named.or_else(|| draft.photos.get(usize::from(side == BACK)));
        photo.map(|photo| photo.photo_id.as_str()).unwrap_or_default()
    }
}

#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    pub page: Option<String>,
}

/// The fields' names. A listing's sides are `front.<listing>` and `back.<listing>`, each a photo.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct PhotoFields {
    /// The listings to get photos for. With one, no side is saved.
    pub bring: Vec<String>,
    /// The cards whose sides are right.
    pub listing: Vec<String>,
}
pub const FRONT: &str = "front";
pub const BACK: &str = "back";

/// How many cards one page shows, and Channels takes at once.
const MOST: usize = 25;
const WAIT: Duration = Duration::from_secs(45);

/// Why nothing happened.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    NothingPicked,
    MissingSide,
    SamePhoto,
    /// Chase Sets may not read the seller's listings.
    Access,
    /// Something changed first.
    Changed,
    /// Channels did not say.
    Unconfirmed,
}

/// What the page shows.
pub struct Screen {
    pub photos: Option<Photos>,
    pub refused: Option<Refused>,
    /// The viewer may change draft listings.
    pub allowed: bool,
    /// The choices of a form that was refused; empty for none.
    pub raw: Raw,
}

impl Screen {
    pub fn cards(&self, step: Step) -> Vec<&Card> {
        let photos = self.photos.as_ref().filter(|photos| photos.enabled);
        photos.map(|photos| photos.cards.iter().filter(|card| card.step() == step).collect()).unwrap_or_default()
    }

    /// The photo chosen as a card's `side`.
    pub fn chosen<'a>(&self, card: &'a Card, side: &str) -> &'a str {
        let sent = first(&self.raw, &format!("{side}.{}", card.listing_id));
        let photos = card.draft.as_ref().map(|draft| &draft.photos[..]).unwrap_or_default();
        match photos.iter().find(|photo| photo.photo_id == sent) {
            Some(photo) => &photo.photo_id,
            None => card.suggested(side),
        }
    }

    pub fn ticked(&self, card: &Card) -> bool {
        picked(&self.raw, PhotoFields::FIELDS.listing.as_str()).contains(&card.listing_id.as_str())
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<EbayPhotos<'_>>,
) -> HtmlResult {
    show(&req, &viewer, &config, &headers, &route.id, &route.place, Raw::new(), None).await
}

pub(crate) async fn write(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<EbayPhotos<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let bring = picked(&raw, PhotoFields::FIELDS.bring.as_str());
    let body = if bring.is_empty() {
        match sides(&raw) {
            Ok(body) => body,
            Err(refused) => return show(&req, &viewer, &config, &headers, &route.id, &route.place, raw, Some(refused)).await,
        }
    } else {
        serde_json::json!({ "intent": "bring", "listingIds": bring })
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let request = caller.request(Method::POST, &path(&route.id), "channels").timeout(WAIT).json(&body);
    let refused = match caller.write::<Photos>(request).await {
        // The page's own address, so Back never sends again.
        Ok((photos, _)) => {
            let p: Pilot = req.t();
            let here = EbayPhotos { id: &route.id, place: route.place.clone() };
            let unsaved = p.ebay_photos_partly_notice(photos.unsaved.len()).to_string();
            let notice = match (bring.is_empty(), photos.unsaved.is_empty()) {
                (false, _) => p.ebay_photos_asked_notice(),
                (_, true) => p.ebay_photos_saved_notice(),
                _ => &unsaved,
            };
            return req.redirect_with_notice(&here, notice);
        }
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => return read_failed(&req, Some(&viewer), error, None),
        Err(error) if error.code() == Some("read-only") => Refused::Access,
        Err(error) if error.status() == Some(StatusCode::CONFLICT) => Refused::Changed,
        Err(error) => {
            tracing::warn!("a request about photos from eBay listings got no answer: {error}");
            Refused::Unconfirmed
        }
    };
    // Where things stand now, not the choices again: some may have been saved.
    show(&req, &viewer, &config, &headers, &route.id, &route.place, Raw::new(), Some(refused)).await
}

/// A field's values, each once.
fn picked<'a>(raw: &'a Raw, field: &str) -> Vec<&'a str> {
    let mut picked: Vec<&str> = Vec::new();
    for value in raw.get(field).map(|values| values.all()).unwrap_or_default() {
        if !value.is_empty() && !picked.contains(&value.as_str()) {
            picked.push(value);
        }
    }
    picked.truncate(MOST);
    picked
}

/// The front and back of every ticked card.
fn sides(raw: &Raw) -> Result<serde_json::Value, Refused> {
    let listings = picked(raw, PhotoFields::FIELDS.listing.as_str());
    if listings.is_empty() {
        return Err(Refused::NothingPicked);
    }
    let cards: Result<Vec<_>, _> = listings
        .into_iter()
        .map(|listing| {
            let [front, back] = [FRONT, BACK].map(|side| first(raw, &format!("{side}.{listing}")));
            match (front.is_empty() || back.is_empty(), front == back) {
                (true, _) => Err(Refused::MissingSide),
                (_, true) => Err(Refused::SamePhoto),
                _ => Ok(serde_json::json!({ "listingId": listing, "front": front, "back": back })),
            }
        })
        .collect();
    Ok(serde_json::json!({ "intent": "confirm", "cards": cards? }))
}

fn path(id: &str) -> String {
    format!("/api/channels/ebay/connections/{}/listing-photos", segment(id))
}

#[allow(clippy::too_many_arguments)]
async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    place: &Place,
    raw: Raw,
    refused: Option<Refused>,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    // Channels answers with its last page for one past it, and with nothing for a page that cannot be.
    let page = place.page.as_deref().and_then(|page| page.parse::<usize>().ok()).unwrap_or(1).clamp(1, 9999);
    let photos = match caller.read::<Photos>(&format!("{}?page={page}", path(id)), "channels").await {
        Ok(photos) => Some(photos),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => return read_failed(req, Some(viewer), error, None),
        Err(error) => {
            tracing::warn!("reading photos from eBay listings failed: {error}");
            None
        }
    };
    let status = if refused.is_some() || photos.is_none() { StatusCode::CONFLICT } else { StatusCode::OK };
    let (t, p): (ChannelsMsg, Pilot) = (req.t(), req.t());
    let screen = Screen { photos, refused, allowed: allowed(viewer), raw };
    if let Some(action) = req.action() {
        return action.patch_with_status(status, html! { <EbayPhotosPage t={t} p={p} id={id} screen={&screen} /> });
    }
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={p.ebay_photos_title()} head={noindex()}>
                <EbayPhotosPage t={t} p={p} id={id} screen={&screen} />
            </Layout>
        },
    )
}
