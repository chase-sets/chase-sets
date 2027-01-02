//! Existing offers on a connected seller's eBay account. Channels supplies the choices and checks them again on submit.
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::api::segment;
use serde::Deserialize;

use crate::{
    api::Method,
    app::{Shared, read_failed, sign_in, url},
    auth::{ChannelsManager, Viewer},
    clock::Clock,
    text::{ChannelsMsg, Pilot},
    views::{EbayCheckPanel, EbayMatchesPage, Layout},
};

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Matches {
    pub state: String,
    pub checked: usize,
    pub total: Option<usize>,
    pub reason: Option<String>,
    pub confirmation_failed: bool,
    /// While confirmed listings go to eBay. Absent from a Channels that moves them in one go.
    pub moving: Option<Moving>,
    pub summary: bool,
    pub proof: String,
    pub held: bool,
    pub pending: usize,
    pub price_changes: usize,
    pub quantity_changes: usize,
    pub unknown: usize,
    pub can_review: bool,
    pub found: usize,
    pub needs_access: bool,
    pub linked: usize,
    pub needs_review: usize,
    pub untouched: usize,
    pub rows: Vec<Listing>,
    /// Listings made outside the Inventory API; absent from a Channels that predates the census.
    pub legacy: Option<Legacy>,
    /// What a confirmed move did, on the screen that confirmed it.
    pub adoption: Option<Adoption>,
    /// Why a requested check did not start (`seller-cooldown`, `seller-daily` or `app-daily`): the
    /// screen is the last result. Absent from a Channels that predates the listing census budget.
    pub deferred: Option<String>,
    /// The first time this request can reserve its next rolling-window census check.
    pub deferred_at: Option<String>,
    /// Whether the deferred scan left the reserved check available for managing matches.
    pub management_available: bool,
    /// Why a move confirmed now would not start. Absent from a Channels that only says so once asked.
    pub move_refused: Option<Refused>,
}

#[derive(Deserialize)]
pub struct Moving {
    /// How many listings eBay has answered for.
    pub done: usize,
    pub of: usize,
}

impl Matches {
    /// A confirmation that failed, beside the list it was about.
    pub fn kept(&self) -> bool {
        self.state == "failed" && self.legacy.is_some()
    }

    /// The seller can answer for unknown listings one by one.
    pub fn answers_each(&self) -> bool {
        let legacy = self.legacy.iter().flat_map(|legacy| &legacy.rows).map(|row| &row.dismiss_key);
        self.rows.iter().map(|row| &row.dismiss_key).chain(legacy).any(Option::is_some)
    }

    /// The seller can confirm something on this list. A kept one may be out of date.
    pub fn confirmable(&self) -> bool {
        self.state.is_empty() || (self.kept() && !self.proof.is_empty())
    }
}

#[derive(Deserialize)]
pub struct Refused {
    /// `seller-daily` or `app-daily`.
    pub reason: String,
    /// From when a move can start.
    pub at: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Legacy {
    /// `complete`, `needs-access` (the grant predates the census scope), `unreadable` (eBay answered in a
    /// shape Channels does not read) or `deferred` (the check ran out of reserved census calls).
    pub census: String,
    pub adoptable: usize,
    pub rows: Vec<LegacyListing>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyListing {
    pub title: Option<String>,
    pub price_usd: Option<String>,
    pub quantity: Option<i64>,
    pub certificate: Option<String>,
    #[serde(default)]
    pub items: usize,
    /// `matched`, `missing` (an eBay product the inventory does not have), `unknown` or `unmatched`.
    #[serde(rename = "match")]
    pub identity: String,
    #[serde(default)]
    pub matches: usize,
    /// Why the listing stays on eBay; none when it can move.
    pub blocker: Option<String>,
    pub adopt_key: Option<String>,
    /// The choice that says this unknown listing isn't in Chase Sets. Absent from a Channels that
    /// only takes one answer for all of them.
    pub dismiss_key: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Adoption {
    pub moved: usize,
    pub refused: Vec<Refusal>,
    /// Confirmed listings that eBay was never asked to move. Absent from a Channels that
    /// does not read eBay again after a move, whose list is out of date then.
    pub left: Option<Vec<Named>>,
    /// Those eBay may have moved.
    pub unclear: Vec<Named>,
}

#[derive(Deserialize)]
pub struct Named {
    pub title: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Refusal {
    pub title: Option<String>,
    pub error_id: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub title: Option<String>,
    pub price_usd: Option<String>,
    pub quantity: Option<i64>,
    pub certificate: Option<String>,
    pub status: String,
    /// Why Chase Sets can't manage a listing that is `unsupported`, where the listing says so.
    #[serde(default)]
    pub blocker: Option<String>,
    pub leave_key: Option<String>,
    /// As on a `LegacyListing`.
    pub dismiss_key: Option<String>,
    pub choices: Vec<Choice>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub key: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub price_usd: Option<String>,
    pub quantity: i64,
}

#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    pub compact: Option<String>,
    /// The certificate of a slab just added to the inventory from here.
    pub added: Option<String>,
}

impl LegacyListing {
    /// The certificate of a slab the inventory does not have, which the seller can add from here. A
    /// raw card has nothing a later check would know it by, so adding it could count it twice.
    pub fn missing_slab(&self) -> Option<&str> {
        let certificate = self.certificate.as_deref().filter(|number| number.contains(|c| ('1'..='9').contains(&c)))?;
        (self.items == 1 && self.quantity == Some(1) && self.matches == 0).then_some(certificate)
    }

    /// A graded card the inventory has, in a listing that Chase Sets can never move.
    pub fn unmovable_stock(&self) -> bool {
        let never = ["format", "marketplace", "variations", "lot"];
        self.certificate.is_some() && self.matches > 0 && self.blocker.as_deref().is_some_and(|blocker| never.contains(&blocker))
    }
}

/// The most listings one confirmation moves, as Channels accepts them.
pub const MOST_MOVED: usize = 50;

/// A move the seller confirmed that did not start.
pub struct Unmoved {
    pub words: String,
    /// What they had chosen, so the page keeps it.
    pub chosen: Vec<String>,
}

/// What the page offers for a slab the inventory does not have.
#[derive(Clone, Copy)]
pub struct Adding<'a> {
    /// The viewer may add stock (`inventory.manage`).
    pub allowed: bool,
    /// The certificate of the slab just added, which the last check does not know yet.
    pub added: Option<&'a str>,
    /// The page that adds several at once is offered.
    pub several: bool,
    /// Cards were added from here whose drafts can take the photos on eBay.
    pub photos: bool,
    /// How many cards that left eBay wait for the seller's word (`ebay_gone`).
    pub gone: u64,
}

#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct Choices {
    pub choices: Vec<String>,
    pub intent: String,
    pub proof: String,
    pub confirm_unknown: String,
    pub confirm_move: String,
}

pub(crate) async fn page(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ebay::EbayMatches<'_>>,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, &route.id, &route.place, None).await
}

pub(crate) async fn link(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ebay::EbayMatches<'_>>,
    Form(form): Form<Choices>,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, &route.id, &Place { added: None, ..route.place }, Some(form)).await
}

/// Why listings can't move yet, and from when they can.
pub(crate) fn wait_words(t: ChannelsMsg, p: Pilot, clock: Clock, reason: &str, at: Option<&str>) -> String {
    match (reason, at.map(|at| clock.moment(at))) {
        ("app-daily", Some(time)) => p.ebay_move_wait_all(time).to_string(),
        (_, Some(time)) => p.ebay_move_wait_seller(time).to_string(),
        ("app-daily", None) => t.ebay_matches_deferred_app_daily().to_owned(),
        (_, None) => t.ebay_matches_deferred_seller_daily().to_owned(),
    }
}

pub(crate) fn api_path(id: &str) -> String {
    format!("/api/channels/ebay/connections/{}/listing-matches", segment(id))
}

async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    place: &Place,
    form: Option<Choices>,
) -> HtmlResult {
    let t: ChannelsMsg = req.t();
    let compact = place.compact.as_deref() == Some("yes");
    let mut adding = Adding {
        allowed: viewer.actor.can("inventory.manage"),
        added: place.added.as_deref().filter(|n| !n.is_empty()),
        several: false,
        photos: false,
        gone: 0,
    };
    let caller = config.platform.caller(headers, config.proto, None);
    let path = api_path(id);
    let clock = Clock::of(req);
    let p: Pilot = req.t();
    let mut unmoved = None;
    let answer = if let Some(form) = form {
        let choices: Vec<_> = form.choices.into_iter().filter(|value| !value.is_empty()).collect();
        let moving = form.intent == "adopt";
        // Channels answers each of these with the same error, and the seller's choices would be gone.
        let problem = match choices.len() {
            _ if !moving => None,
            0 => Some(p.ebay_move_none().to_owned()),
            count if count > MOST_MOVED => Some(p.ebay_move_over_limit(count).to_string()),
            _ if form.confirm_move != "yes" => Some(t.ebay_matches_legacy_unconfirmed().to_owned()),
            _ => None,
        };
        let body = if form.intent == "review" {
            serde_json::json!({"intent":form.intent,"proof":form.proof,"choices":choices,"confirmUnknown":form.confirm_unknown=="yes"})
        } else if form.intent == "manage" {
            serde_json::json!({"intent":form.intent,"proof":form.proof,"choices":choices})
        } else if form.intent == "adopt" {
            serde_json::json!({"intent":form.intent,"proof":form.proof,"choices":choices,"confirm":form.confirm_move=="yes"})
        } else {
            serde_json::json!({"intent":"scan"})
        };
        if let Some(words) = problem {
            unmoved = Some(Unmoved { words, chosen: choices });
            caller.read::<Matches>(&path, "channels").await
        } else {
            let request = caller.request(Method::POST, &path, "channels").json(&body);
            let answer = caller.write::<Matches>(request).await.map(|(screen, _)| screen);
            if let (true, Ok(screen)) = (moving, &answer)
                && let Some(reason) = screen.deferred.as_deref()
            {
                let words =
                    format!("{} {}", p.ebay_move_nothing(), wait_words(t, p, clock, reason, screen.deferred_at.as_deref()));
                unmoved = Some(Unmoved { words, chosen: choices });
            }
            answer
        }
    } else {
        caller.read::<Matches>(&path, "channels").await
    };
    let (screen, status, reason) = match answer {
        Ok(screen) if unmoved.is_some() => (Some(screen), StatusCode::CONFLICT, None),
        Ok(screen) => (Some(screen), StatusCode::OK, None),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => return read_failed(req, Some(viewer), error, None),
        Err(error) => {
            let reason = match error.code() {
                Some("generation-conflict") => t.ebay_matches_stale(),
                Some("incomplete") => t.ebay_matches_incomplete(),
                Some("read-only") => t.ebay_matches_read_only(),
                Some("move-unconfirmed") => t.ebay_matches_legacy_unconfirmed(),
                _ => t.ebay_matches_failed(),
            };
            (None, StatusCode::CONFLICT, Some(reason))
        }
    };
    // Only listings without a custom label lead there, so the other pages wait for no second read.
    let unlabelled = |legacy: &Legacy| legacy.rows.iter().any(|row| row.blocker.as_deref() == Some("missing-sku"));
    let labels = !compact
        && screen.as_ref().and_then(|screen| screen.legacy.as_ref()).is_some_and(unlabelled)
        && crate::ebay_labels::offered(config, headers, id).await;
    // Only cards the inventory lacks lead to the page that adds them, and only added ones to their photos.
    let rows = screen.as_ref().and_then(|screen| screen.legacy.as_ref()).map(|legacy| &legacy.rows[..]).unwrap_or_default();
    let missing = rows.iter().any(|row| row.missing_slab().is_some());
    if !compact && crate::ebay_stock::allowed(viewer) && rows.iter().any(|row| row.certificate.is_some()) {
        let stock = crate::ebay_stock::offered(config, headers, id).await;
        adding.several = missing && stock.is_some();
        adding.photos = stock.is_some_and(|stock| stock.photos && stock.results.iter().any(|result| result.added));
    }
    if !compact && screen.as_ref().is_some_and(|screen| screen.state.is_empty()) {
        adding.gone = crate::ebay_gone::waiting(config, headers).await;
    }
    if let Some(action) = req.action() {
        if compact {
            return action.patch_with_status(
                status,
                html! { <EbayCheckPanel t={t} p={p} clock={clock} id={id} screen={screen.as_ref()} reason={reason} /> },
            );
        }
        return action.patch_with_status(
            status,
            html! {
                <EbayMatchesPage
                    t={t}
                    p={p}
                    clock={clock}
                    id={id}
                    screen={screen.as_ref()}
                    reason={reason}
                    unmoved={unmoved.as_ref()}
                    adding={adding}
                    labels={labels}
                />
            },
        );
    }
    req.page_with_status(
        status,
        html! {
            <Layout
                req={req}
                viewer={Some(viewer)}
                title={t.ebay_matches_title()}
                head={html! { <meta name="robots" content="noindex"> }}
            >
                <EbayMatchesPage
                    t={t}
                    p={p}
                    clock={clock}
                    id={id}
                    screen={screen.as_ref()}
                    reason={reason}
                    unmoved={unmoved.as_ref()}
                    adding={adding}
                    labels={labels}
                />
            </Layout>
        },
    )
}
