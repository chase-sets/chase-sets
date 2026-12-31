//! A listing's public page, to anyone: `/listings/{slug}`, the listing, Buy this listing, its
//! seller and a form to report it.
//!
//! | Form | Posts to | Then |
//! |---|---|---|
//! | Buy this listing | `/listings/{slug}/buy` | a checkout session for the listing, then the checkout (a guest: checkout start's Continue) |
//! | Report listing | `/listings/{slug}/report` | the page, saying the report was received (`?reported=1`) |
//!
//! An old slug moves to the listing's own for good, with the address's query. A listing the API
//! does not have is a 404 and a failed read a 502. A second report says it was already reported
//! (409) and a rate-limited one to try again later (429), as marketplace's page does.
//!
//! A report is sent as its form's attempt, and an answer lost on the way is settled as
//! `marketplace_attempt` says: sent once more as the same attempt, as the same reporter, and a
//! result that cannot be confirmed keeps the form open without its send.
//!
//! On the production marketplace, a listing whose Google Shopping payload is eligible and matches
//! it writes its Product JSON-LD (`views::listing_json_ld`), as marketplace's page does.
//!
//! The header, the purchase column and the seller's card are drawn again on each change to the
//! listing (`live`), as marketplace's page follows the listing's realtime topic.
use corten::{
    LiveResponse,
    http::{HeaderMap, StatusCode, Uri, header},
    prelude::*,
    security::cookie,
};
use futures_util::StreamExt;
use serde_json::json;

use crate::{
    api::{Caller, Checkout as _, Discovery as _, ListingReport, Marketplace as _, PublicListing},
    app::{Shared, marketplace_origin, sign_in_at, url},
    auth::Session,
    buying::{guest_checkout, is_guest},
    cart_attempt,
    items::{Raw, available},
    marketplace_attempt::{self, Locked},
    text::{ListingMsg, Pilot},
    views::{self, ListingNotice},
};

/// Marketplace's cookie for a visitor who reports (`MARKETPLACE_ANONYMOUS_REPORT_COOKIE_NAME`).
pub const ANONYMOUS_REPORT_COOKIE: &str = "chase_sets_anonymous_reports";
/// How long the browser keeps it (thirty days, as marketplace's).
const ANONYMOUS_REPORT_SECONDS: i64 = 30 * 24 * 60 * 60;
/// The reasons a listing is reported for (`marketplaceListingReportReasons`), in the form's order.
pub const REASONS: [&str; 5] = ["counterfeit-concern", "stolen-photos", "prohibited-item", "pricing-scam", "other"];
/// The most a report's details may say (the form's `maxLength`).
pub const MOST_DETAILS: usize = 1000;

/// The page's forms' fields, for their names: Buy this listing's attempt, and the report.
#[derive(Fields)]
#[allow(dead_code)]
pub struct ListingFields {
    attempt: Option<SubmitKey>,
    reason: String,
    details: String,
}

const ATTEMPT: &str = ListingFields::FIELDS.attempt.as_str();
const REASON: &str = ListingFields::FIELDS.reason.as_str();
const DETAILS: &str = ListingFields::FIELDS.details.as_str();

/// The page's own parameter: `reported`, after a report was received.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Reported {
    pub reported: Option<String>,
}

pub(crate) async fn page(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    Params(route): Params<crate::app::url::listings::PublicListing<'_>>,
) -> HtmlResult {
    let (slug, reported) = (route.slug, route.reported);
    let session = session.as_deref();
    let caller = config.platform.caller(&headers, config.proto, None);
    let mut listing = read(&caller, &slug).await?;
    if !listing.listing_slug.is_empty() && listing.listing_slug != slug {
        let to = url::PublicListing { slug: &listing.listing_slug, reported: Reported::default() }.href();
        let to = match uri.query() {
            Some(query) if !query.is_empty() => format!("{to}?{query}"),
            _ => to,
        };
        let to: Uri = to.parse().map_err(corten::Error::new)?;
        return req.moved(&to);
    }
    listing.listing.load_evidence(&caller).await;
    let notice = reported.reported.is_some().then_some(ListingNotice::Received);
    render(&req, session, &listing, notice.as_ref(), StatusCode::OK)
}

/// The page's parts for `<corten-live>` (discovery's `useRealtimePatchedSnapshot` on the listing's
/// topics): as the stream opens and on each change to the listing (`listing:{id}`, which its patches name), the listing is
/// read again and its header, purchase column and seller's card are drawn again. Report Listing is
/// not: it holds what the user typed. A listing the read no longer finds, or whose slug now names
/// another listing than the one the page was drawn for, says it is not found, as marketplace's page
/// does once a patch removes it, and the stream ends. Each fragment carries the realtime stream's
/// cursor, so a reconnect goes on from there. Marketplace also listens to `public:market`, every
/// change in the marketplace; the listing's own topic carries every change the page shows.
pub(crate) async fn live(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<corten::ClientIp>,
    since: corten::LiveSince,
    Params(route): Params<crate::app::url::listings::PublicListingLive<'_>>,
) -> LiveResponse {
    let (t, p): (ListingMsg, Pilot) = (req.t(), req.t());
    let (slug, id) = (route.slug.to_owned(), route.id.to_owned());
    let topic = format!("listing:{id}");
    let mut redraw = crate::items::MarketRedraw::of_stream(&req, &since);
    let changes = config.platform.caller(&headers, config.proto, None).client(client).redraws(&[&topic], since.0);
    let fragments = changes
        .then(move |(cursor, change)| {
            let (config, headers, slug, id) = (config.clone(), headers.clone(), slug.clone(), id.clone());
            async move {
                let caller = config.platform.caller(&headers, config.proto, None);
                let (parts, ends) = match caller.public_listing(&slug).await {
                    Ok(Some(mut listing)) if listing.listing.listing_id == id => {
                        listing.listing.load_evidence(&caller).await;
                        (views::listing_live_parts(t, p, &listing), false)
                    }
                    Ok(_) => {
                        let fresh = views::ListingGone { t }.to_html();
                        (crate::items::MarketParts { fresh, ..Default::default() }, true)
                    }
                    Err(error) => {
                        tracing::warn!("the listing's read for a change failed: {error}");
                        return None;
                    }
                };
                Some((cursor, change.sync, parts, ends))
            }
        })
        .filter_map(std::future::ready)
        .map(move |(cursor, sync, parts, ends)| (redraw.fragment(cursor, sync, parts), ends))
        // The part that says the listing is not found is the last: the stream ends after it.
        .flat_map(|(part, ends)| futures_util::stream::iter(std::iter::once(Some(part)).chain(ends.then_some(None))))
        .take_while(|part| std::future::ready(part.is_some()))
        .filter_map(std::future::ready);
    corten::live(fragments).ends_with_client()
}

/// The page, with what happened to a form it was sent from.
fn render(
    req: &Req,
    session: Option<&Session>,
    listing: &PublicListing,
    notice: Option<&ListingNotice>,
    status: StatusCode,
) -> HtmlResult {
    let t: ListingMsg = req.t();
    let p: Pilot = req.t();
    let title_name = listing.item_title.as_deref().unwrap_or(t.page_marketplace_listing());
    let title = format!("{title_name} | Marketplace");
    let price = views::listing_price(t, listing);
    let seller = listing.listing.seller_display_name.as_deref().unwrap_or(t.page_a_marketplace_seller());
    let description = format!("{price} from {seller}.");
    let canonical = format!(
        "{}{}",
        marketplace_origin(),
        url::PublicListing { slug: &listing.listing_slug, reported: Reported::default() }.href()
    );
    let product = views::listing_json_ld(listing, &canonical);
    let (og_title, og_description) = (title.as_str(), description.as_str());
    let head = html! {
        <meta name="description" content={og_description}>
        <link rel="canonical" href={&canonical}>
        <meta property="og:title" content={og_title}>
        <meta property="og:description" content={og_description}>
        <meta property="og:type" content="product">
        if let Some(ld) = &product {
            <JsonLd value={ld} />
        }
    };
    let viewer = session.and_then(Session::viewer);
    req.page_with_status(
        status,
        html! {
            <views::Layout req={req} viewer={viewer} title={&title} head={head}>
                <views::ListingPage t={t} p={p} listing={listing} notice={notice} />
            </views::Layout>
        },
    )
}

async fn read(caller: &Caller<'_>, slug: &str) -> Result<PublicListing, corten::Error> {
    match caller.public_listing(slug).await {
        Ok(Some(listing)) => Ok(listing),
        Ok(None) => Err(corten::Error::status(StatusCode::NOT_FOUND)),
        Err(error) => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    }
}

/// The value a form sent as `name`, trimmed.
fn field<'a>(raw: &'a Raw, name: &str) -> &'a str {
    raw.get(name).and_then(|v| v.all().first()).map_or("", |v| v.trim())
}

/// Marketplace's sign-in, back to the listing: the session ended between the page and the post.
fn sign_in(req: &Req, slug: &str) -> HtmlResult {
    match sign_in_at(&url::PublicListing { slug, reported: Reported::default() }.href()) {
        Some(to) => req.redirect(&to),
        None => Err(corten::Error::status(StatusCode::INTERNAL_SERVER_ERROR)),
    }
}

/// Can the listing be bought now (`canPurchase`): its seller is not away or at capacity.
pub fn can_purchase(listing: &PublicListing) -> bool {
    listing.seller_listing_availability_status.as_deref().unwrap_or("available") == "available"
        && !listing.listing.seller_at_capacity
}

/// Buy this listing: a checkout session for it, started once per form (its `SubmitKey` is the
/// entry key), then the checkout; a guest's or a visitor's is checkout start's Continue for the
/// listing, as marketplace's form posts there (`checkoutStartHref`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn buy(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<corten::ClientIp>,
    uri: Uri,
    Params(route): Params<crate::app::url::listings::PublicListingBuy<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let slug = route.slug;
    let session = session.as_deref();
    let t: ListingMsg = req.t();
    let p: Pilot = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let listing = read(&caller, &slug).await?;
    let attempt = field(&raw, ATTEMPT);
    let refuse = async |message: String| {
        let mut listing = listing.clone();
        listing.listing.load_evidence(&caller).await;
        render(&req, session, &listing, Some(&ListingNotice::BuyRefused(message)), StatusCode::UNPROCESSABLE_ENTITY)
    };
    if attempt.is_empty() || cart_attempt::attempt_id(attempt) != attempt {
        return refuse(p.check_attempt().to_owned()).await;
    }
    if !can_purchase(&listing) {
        let (_, description) = views::unbuyable(t, &listing).unwrap_or_default();
        return refuse(description).await;
    }
    let l = &listing.listing;
    let title = listing.item_title.as_deref().unwrap_or(t.page_marketplace_listing());
    let source = json!({
        "type": "buy-now",
        "listingId": l.listing_id,
        "catalogItemId": l.catalog_catalog_item_id,
        "productId": l.product_id,
        "itemTitle": title,
        "itemSubtitle": listing.item_subtitle,
        "selectedOptions": l.selected_options,
        "productSummary": l.product_summary,
        "quantity": 1,
        "fulfillmentMode": "locked-listing",
        "lockedListingId": l.listing_id,
    });
    if is_guest(session) {
        let quantity = t.page_available_quantity(views::grouped(available(l))).to_string();
        let availability = match views::purchase_limit(l) {
            Some(limit) => format!("{quantity} | {limit}"),
            None => quantity,
        };
        let fulfillment = views::fulfillment(t, listing.ship_from_code.as_deref());
        let entry = guest_checkout(&source, l, &availability, &fulfillment);
        return crate::checkout_start::buy_as_guest(&req, session, &config, &headers, client, &uri, &entry, attempt).await;
    }
    match caller.buy_now(attempt, &source).await {
        Ok((started, receipt)) => {
            let place = crate::checkout::Place::started(receipt.as_ref());
            req.redirect(&crate::app::url::BuyCheckout { id: &started.session_id, place })
        }
        Err(error) => match error.status() {
            Some(StatusCode::UNAUTHORIZED) => sign_in(&req, &slug),
            Some(StatusCode::FORBIDDEN) => Err(crate::app::api_refused(error)),
            Some(status) if status.is_client_error() => {
                refuse(error.refusal().map_or_else(|| p.listing_buy_refused().to_owned(), str::to_owned)).await
            }
            _ => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
        },
    }
}

/// Report listing: the report, as the account signed in or as the visitor marketplace's cookie
/// names (a new one when there is none, kept thirty days), then the page saying it was received.
pub(crate) async fn report(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<corten::ClientIp>,
    Params(route): Params<crate::app::url::listings::PublicListingReport<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let slug = route.slug;
    let session = session.as_deref();
    let p: Pilot = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let listing = read(&caller, &slug).await?;
    let (reason, details) = (field(&raw, REASON), field(&raw, DETAILS));
    let again = async |notice: ListingNotice, status: StatusCode| {
        let mut listing = listing.clone();
        listing.listing.load_evidence(&caller).await;
        render(&req, session, &listing, Some(&notice), status)
    };
    let refused = |message: &str| ListingNotice::ReportRefused {
        message: message.to_owned(),
        reason: reason.to_owned(),
        details: details.to_owned(),
    };
    if !REASONS.contains(&reason) {
        return again(refused(p.listing_report_reason_required()), StatusCode::UNPROCESSABLE_ENTITY).await;
    }
    if details.chars().count() > MOST_DETAILS {
        return again(refused(p.listing_report_details_too_long()), StatusCode::UNPROCESSABLE_ENTITY).await;
    }
    let kept = cookie::get(&headers, ANONYMOUS_REPORT_COOKIE).filter(|id| crate::cart::is_guest(id)).map(str::to_owned);
    let anonymous = kept.clone().unwrap_or_else(|| format!("anon_cmd_{}", uuid::Uuid::new_v4().simple()));
    let Some(attempt) = marketplace_attempt::presented(field(&raw, ATTEMPT)) else {
        let t: ListingMsg = req.t();
        return again(refused(t.attempt_report_not_sent()), StatusCode::UNPROCESSABLE_ENTITY).await;
    };
    let path = format!("/listings/{slug}");
    let body = ListingReport {
        attempt_id: attempt,
        reason,
        details: (!details.is_empty()).then_some(details),
        source_route_path: &path,
    };
    let id = &listing.listing.listing_id;
    match marketplace_attempt::report(|| caller.report_listing(id, &anonymous, &body, client)).await {
        marketplace_attempt::Reported::Sent => {
            let to = url::PublicListing { slug: &slug, reported: Reported { reported: Some("1".to_owned()) } };
            let mut res = req.redirect(&to)?;
            if kept.is_none() {
                let keep = cookie::SetCookie::new(ANONYMOUS_REPORT_COOKIE, &anonymous).max_age(ANONYMOUS_REPORT_SECONDS);
                let keep = if config.proto == "https" { keep } else { keep.insecure() };
                res.headers_mut().append(header::SET_COOKIE, keep.header());
            }
            Ok(res)
        }
        marketplace_attempt::Reported::Locked(locked) => {
            let status = if locked == Locked::Conflict { StatusCode::CONFLICT } else { StatusCode::BAD_GATEWAY };
            again(ListingNotice::ReportLocked { locked, reason: reason.to_owned(), details: details.to_owned() }, status).await
        }
        marketplace_attempt::Reported::Refused(error) => match (error.status(), error.code()) {
            (_, Some("report_already_submitted")) => again(ListingNotice::Repeat, StatusCode::CONFLICT).await,
            (Some(StatusCode::TOO_MANY_REQUESTS), _) => again(ListingNotice::Limited, StatusCode::TOO_MANY_REQUESTS).await,
            (Some(StatusCode::UNAUTHORIZED), _) => sign_in(&req, &slug),
            (Some(status), _) if status.is_client_error() => {
                let message = error.refusal().map_or_else(|| p.listing_report_refused().to_owned(), str::to_owned);
                again(refused(&message), StatusCode::UNPROCESSABLE_ENTITY).await
            }
            _ => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
        },
    }
}
