//! The seller's offer matches (marketplace's `account-offer-matches` and `account-offer-match`
//! routes, `/account/offers/matches` and `/account/offers/matches/{id}`): the submitted offers
//! that match a listing of the seller's, with how each compares to the listing's price, or an
//! inventory item the seller could list to fill them, and an offer match's page with the fee terms
//! accepting it would be priced with.
//!
//! Reads: the first 100 offer matches, after the write whose receipt the address carries (a read
//! still catching up is read again without it); an offer match and, while it is submitted, its
//! acceptance terms (best-effort: a failed preview shows the page without them). A match from
//! inventory has no listing, so no terms: its page links to Create listing for the item at the
//! offer's price, as marketplace's does. Beside either, whether the account is at its open order
//! limit, where an accepted offer becomes no order (`SellerListingList::reached_order_limit`).
//!
//! Writes, each a form posting an `intent` to the offer match's page, as marketplace's do:
//! `add-selected-offer` (Add to Sell List) reads the offer
//! as Checkout's sell list does and adds its line as the form's attempt (a Sell List command
//! attempt, chase-sets/chase-sets#9995), then goes to the sell list, which reads the write;
//! `decline-offer` declines it as the form's attempt (`attemptId`, a `SubmitKey`; a post without
//! one is still one attempt) and goes back to the list with its receipt. A refusal draws the
//! offer match's page with the API's words; an add not known to have applied draws it saying so
//! (409). Adding the same offer again keeps one line for it, so sending again is safe. Neither is
//! drawn for a match from inventory; an add for one is refused here, and a decline by the API.
//!
//! The list is drawn again on each change to the account's offer matches (`<corten-live>` on
//! `account:{id}:offer-matches`, which needs `offers.view` and `listings.view`, as the list does),
//! which the offers projection writes to every seller with an active listing of the offer's product
//! or available inventory of it.
use crate::recovery::attempt_text;
use corten::{
    ClientIp, LiveResponse,
    extract::State,
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use futures_util::StreamExt;
use platform::{post_write::Surface, receipt::Receipt};

use crate::{
    api::{AcceptanceTerms, ApiError, CartWrite, CommandError, OfferMatch, OfferMatchCalls as _, SellerListingList as _},
    app::{Shared, read_failed, sign_in, url},
    auth::{OfferReviewer, Viewer},
    cart_attempt::{self, State as Attempted},
    clock::Clock,
    marketplace_attempt,
    printing::{self, Printings},
    selling::{SellListLine, sell_list_href},
    text::{OfferMatchesMsg, Pilot, SellListMsg},
    views::{self, Layout},
};

/// The list's address: the write it is read after.
#[derive(Clone, Debug, Default, Fields, Route)]
#[serde(rename_all = "camelCase")]
#[route(query)]
pub struct Place {
    pub after_write: Option<String>,
}

/// An offer match's forms: the intent and its attempt (a `SubmitKey`).
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct OfferForm {
    pub intent: String,
    pub attempt_id: Option<SubmitKey>,
}

/// What an offer match's page shows.
pub struct OfferScreen {
    pub offer: OfferMatch,
    pub terms: Option<AcceptanceTerms>,
    /// Why a write was refused.
    pub refusal: Option<String>,
    /// The account's open order limit, once it is reached.
    pub limit: Option<u64>,
}

/// The list's post-write reports (marketplace's `OFFER_MATCH_LIST_POST_WRITE_TELEMETRY`).
const MATCHES: Surface = Surface {
    context: "marketplace",
    surface: "account-offer-matches",
    route_id: "account-offer-matches",
    route_template: "/account/offers/matches",
};

/// An offer match's (`OFFER_MATCH_POST_WRITE_TELEMETRY`), which Decline reports too.
const MATCH: Surface = Surface {
    context: "marketplace",
    surface: "account-offer-match",
    route_id: "account-offer-match",
    route_template: "/account/offers/matches/:offerId",
};

pub(crate) async fn list(
    req: Req,
    Caller(OfferReviewer(viewer)): Caller<OfferReviewer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::offer_matches::OfferMatches>,
) -> HtmlResult {
    let clock = Clock::of(&req);
    let place = route.place;
    let receipt = Receipt::from_param(place.after_write.as_deref());
    let caller = config.platform.caller(&headers, config.proto, receipt.as_ref());
    let plain = config.platform.caller(&headers, config.proto, None);
    let (read, limit) = tokio::join!(caller.offer_matches(), plain.reached_order_limit());
    MATCHES.read(&read, receipt.is_some());
    let mut matches = match read {
        Ok(matches) => matches,
        Err(error) if receipt.is_some() && error.catching_up() => match plain.offer_matches().await {
            Ok(matches) => matches,
            Err(error) => return read_failed(&req, Some(&viewer), error, None),
        },
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    printing::fill(&config, &mut matches.items).await;
    let req = &req;
    let t: OfferMatchesMsg = req.t();
    req.page(html! {
        <Layout req={req} viewer={Some(&viewer)} title={t.routes_offer_matches_marketplace()} head={()}>
            <views::OfferMatchesPage t={t} p={req.t()} clock={clock} matches={&matches} limit={limit} />
        </Layout>
    })
}

/// The list's parts again as the stream opens and on each change to the account's offer matches.
pub(crate) async fn live(
    req: Req,
    Caller(OfferReviewer(viewer)): Caller<OfferReviewer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    since: corten::LiveSince,
) -> LiveResponse {
    let clock = Clock::of_stream(&req);
    let (t, p): (OfferMatchesMsg, Pilot) = (req.t(), req.t());
    let topic = format!("account:{}:offer-matches", viewer.actor.account_id);
    let changes = config.platform.caller(&headers, config.proto, None).redraws(&[&topic], since.0);
    let fragments = changes
        .then(move |(cursor, _)| {
            let (config, headers) = (config.clone(), headers.clone());
            async move {
                let caller = config.platform.caller(&headers, config.proto, None);
                let (read, limit) = tokio::join!(caller.offer_matches(), caller.reached_order_limit());
                let mut matches = match read {
                    Ok(matches) => matches,
                    Err(error) => {
                        tracing::warn!("the offer matches' read for a change failed: {error}");
                        return None;
                    }
                };
                printing::fill(&config, &mut matches.items).await;
                let html = views::offer_matches_live_parts(clock, t, p, &matches, limit).to_html();
                Some(match cursor {
                    Some(cursor) => corten::Fragment::new(html).cursor(cursor),
                    None => corten::Fragment::new(html),
                })
            }
        })
        .filter_map(std::future::ready);
    corten::live(fragments).ends_with_client()
}

/// An offer match's page, with `refusal` when a write was refused.
#[allow(clippy::too_many_arguments)]
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    refusal: Option<String>,
    status: StatusCode,
) -> HtmlResult {
    let clock = Clock::of(req);
    let caller = config.platform.caller(headers, config.proto, None);
    let (read, limit) = tokio::join!(caller.offer_match(id), caller.reached_order_limit());
    // The page reads after no write of its own: Decline goes to the list.
    MATCH.read_found(&read, false);
    let mut offer = match read {
        Ok(Some(offer)) => offer,
        Ok(None) => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    // Marketplace's page fails when the preview does; the offer is still worth showing. A match
    // from inventory has no listing to price it against.
    let terms = async {
        match offer.status.as_str() {
            "submitted" if !offer.is_from_inventory() => caller
                .acceptance_terms(id, &offer.listing_id)
                .await
                .inspect_err(|error| tracing::warn!("the acceptance terms' read failed: {error}"))
                .ok(),
            _ => None,
        }
    };
    let (terms, printings) = tokio::join!(terms, Printings::of(config, [&offer]));
    printings.fill(std::slice::from_mut(&mut offer));
    let t: OfferMatchesMsg = req.t();
    let screen = OfferScreen { offer, terms, refusal, limit };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.route_offer_match_marketplace()} head={()}>
            <views::OfferMatchPage t={t} p={req.t()} clock={clock} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

pub(crate) async fn page(
    req: Req,
    Caller(OfferReviewer(viewer)): Caller<OfferReviewer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::offer_matches::OfferMatch<'_>>,
) -> HtmlResult {
    let id = route.id;
    render(&req, &viewer, &config, &headers, &id, None, StatusCode::OK).await
}

/// Add to Sell List and Decline.
pub(crate) async fn write(
    req: Req,
    Caller(OfferReviewer(viewer)): Caller<OfferReviewer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<crate::app::url::offer_matches::OfferMatch<'_>>,
    Form(form): Form<OfferForm>,
) -> HtmlResult {
    let id = route.id;
    let t: OfferMatchesMsg = req.t();
    let p: Pilot = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let error = match form.intent.as_str() {
        "add-selected-offer" => {
            let offer = match caller.sell_list_offer(&id).await {
                Ok(Some(offer)) if offer.status == "submitted" && !offer.is_from_inventory() => offer,
                Ok(_) => {
                    let refusal = Some(p.offer_matches_unavailable().to_owned());
                    return render(&req, &viewer, &config, &headers, &id, refusal, StatusCode::CONFLICT).await;
                }
                Err(error) => return read_failed(&req, Some(&viewer), error, None),
            };
            let attempt = cart_attempt::attempt_id(attempt_text(&form.attempt_id));
            let write = CartWrite::sell_list_add(&SellListLine::offer_match(&offer), None);
            let outcome = match cart_attempt::submit(&caller, &attempt, &write, client).await {
                Ok(outcome) => outcome,
                Err(StatusCode::UNAUTHORIZED) => return sign_in(&req),
                Err(status) => return Err(corten::Error::status(status)),
            };
            let s: SellListMsg = req.t();
            let refusal = match outcome.state {
                Attempted::Succeeded => {
                    let receipt = outcome.receipt.as_ref().map(Receipt::param).unwrap_or_default();
                    let to = sell_list_href(&receipt).parse::<corten::http::Uri>().map_err(corten::Error::new)?;
                    return req.redirect(&to);
                }
                Attempted::Ambiguous => (s.attempt_ambiguous().to_owned(), StatusCode::CONFLICT),
                Attempted::Partial | Attempted::FailedSafe => {
                    let message = outcome.message.or_else(|| outcome.not_applied.into_iter().flatten().next());
                    (message.unwrap_or_else(|| s.attempt_failed_safe().to_owned()), StatusCode::UNPROCESSABLE_ENTITY)
                }
            };
            return render(&req, &viewer, &config, &headers, &id, Some(refusal.0), refusal.1).await;
        }
        "decline-offer" => {
            let attempt = cart_attempt::attempt_id(attempt_text(&form.attempt_id));
            let mut declined = caller.decline_offer_match(&id, &attempt).await;
            if let Err(CommandError::Api(error)) = &declined
                && marketplace_attempt::lost(error)
            {
                // The same attempt again answers what the first one did. Any other answer says nothing of the first.
                tracing::warn!("a decline has no known result, sending its attempt again: {error}");
                declined = caller.decline_offer_match(&id, &attempt).await;
                if let Err(error) = &declined {
                    tracing::warn!("a decline sent again could not be confirmed either: {error:?}");
                    // A declined offer leaves the matches, and then this page has nothing left to show.
                    if matches!(caller.offer_match(&id).await, Ok(None)) {
                        return req.redirect(&url::OfferMatches { place: Place { after_write: None } });
                    }
                    let said = Some(p.offer_matches_decline_unconfirmed().to_owned());
                    return render(&req, &viewer, &config, &headers, &id, said, StatusCode::BAD_GATEWAY).await;
                }
            }
            match declined {
                Ok(receipt) => {
                    MATCH.navigated(receipt.as_ref(), None);
                    return req
                        .redirect(&url::OfferMatches { place: Place { after_write: receipt.as_ref().map(Receipt::param) } });
                }
                Err(CommandError::Api(error)) => error,
                Err(other) => {
                    tracing::warn!("a decline was refused with a listing's conflict: {other:?}");
                    let refusal = Some(t.route_request_failed().to_owned());
                    return render(&req, &viewer, &config, &headers, &id, refusal, StatusCode::CONFLICT).await;
                }
            }
        }
        _ => return Err(corten::Error::status(StatusCode::BAD_REQUEST)),
    };
    refused(&req, &viewer, &config, &headers, &id, error, t).await
}

/// A write the API refused (4xx), as the offer match's page with its words; anything else is a 502.
#[allow(clippy::too_many_arguments)]
async fn refused(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    error: ApiError,
    t: OfferMatchesMsg,
) -> HtmlResult {
    let status = match error.status() {
        Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Some(StatusCode::NOT_FOUND) => return Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND)),
        Some(status) if status.is_client_error() => status,
        _ => return Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    };
    let message = error.refusal().unwrap_or(t.route_request_failed()).to_owned();
    let status = if status == StatusCode::CONFLICT { status } else { StatusCode::UNPROCESSABLE_ENTITY };
    render(req, viewer, config, headers, id, Some(message), status).await
}
