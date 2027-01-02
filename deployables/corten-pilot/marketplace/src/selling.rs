//! The item page's sell writes: save the offer the rail shows to the sell list (Accept offer, Add
//! offer to Sell List), or the product chosen (Add product to Sell List), then marketplace's sell
//! list, which reads the write.
//!
//! | Button | `intent` | Sends |
//! |---|---|---|
//! | Accept offer | `sell-now` (an account with seller features) or `add-to-sell-list` | a `selected-offer` line for the offer |
//! | Add offer to Sell List | `add-to-sell-list` | the same line |
//! | Add product to Sell List | `add-product-to-sell-list` | a `product` line for the quantity |
//!
//! Each form posts the page's address, the offer or product the rail showed, the quantity and an
//! attempt (`SubmitKey`).
//! The pilot reads the item again and builds the line from it: the offer from the item's own
//! offers (it must still be `submitted`), the product from the address's choices, the words from
//! the catalog's read, not the form (chase-sets/chase-sets#10592). A guest's product goes to a guest
//! sell list whose id the browser keeps in marketplace's cookie.
//!
//! The Sell List API takes an offer only against the seller's own active listing
//! (chase-sets/chase-sets#8830), so the line is Checkout's own match for the offer, as an offer
//! match's page adds it, and only on the terms the item page shows. A seller with no such listing is
//! told to list the item first (422), and a visitor, who can have none, signs in. The seller's own
//! offer, and one their stock cannot fill, are refused here: Checkout would add either, and the
//! acceptance would then fail.
//!
//! An add is one Checkout command attempt (`submitCheckoutSellListAdd`,
//! chase-sets/chase-sets#9995): the form's `SubmitKey` is its id, so a form sent twice adds its
//! line once. An answer that may have been lost is looked up once; an add not known to have
//! applied holds the rail's sell forms and offers the same add again, with the same attempt
//! (409), as the cart does.
use corten::{
    ClientIp,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    prelude::*,
    security::cookie,
};
use serde::Serialize;

use crate::{
    api::{Caller, CartWrite, Discovery as _, Item, Offer, OfferMatch, OfferMatchCalls as _, Selected},
    app::{GUEST_CHECKOUT, Shared, sign_in_back_to, url},
    auth::Session,
    buying::{BuyNotice, quantity},
    cart_attempt::{self, State as Attempted},
    items::{self, Address, ItemScreen, Raw},
    listing,
    text::{ItemMsg, Pilot},
};

/// Marketplace's guest sell list cookie (`CHECKOUT_ANONYMOUS_SELL_LIST_COOKIE_NAME`).
pub const ANONYMOUS_SELL_LIST_COOKIE: &str = "chase_sets_anonymous_sell_list";
/// How long it lasts (`THIRTY_DAYS_SECONDS`).
const GUEST_SELL_LIST_SECONDS: i64 = 30 * 24 * 60 * 60;
/// The permission an account's offer line needs (`requireActorFromAuthApi`).
const OFFERS_MANAGE: &str = "offers.manage";

/// A sell form's own fields, for their names: the form is read as `Raw`, since it also posts the
/// page's address (`dimension.<id>` keys are data, todd-skelton/corten#71).
#[derive(Fields)]
#[allow(dead_code)]
pub struct SellFields {
    intent: String,
    attempt: Option<SubmitKey>,
    offer: String,
    product: String,
    quantity: String,
}

/// The names as text.
pub mod field {
    use super::SellFields;
    pub const INTENT: &str = SellFields::FIELDS.intent.as_str();
    pub const ATTEMPT: &str = SellFields::FIELDS.attempt.as_str();
    pub const OFFER: &str = SellFields::FIELDS.offer.as_str();
    pub const PRODUCT: &str = SellFields::FIELDS.product.as_str();
    pub const QUANTITY: &str = SellFields::FIELDS.quantity.as_str();
}

/// The rail's sell forms, each of which shows its own refusal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SellForm {
    /// The offer shown: Accept offer, Add offer to Sell List.
    Offer,
    /// The product chosen: Add product to Sell List.
    Product,
}

/// Which button sent a sell form.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SellIntent {
    SellNow,
    AddOffer,
    AddProduct,
}

impl SellIntent {
    pub fn as_str(self) -> &'static str {
        match self {
            SellIntent::SellNow => "sell-now",
            SellIntent::AddOffer => "add-to-sell-list",
            SellIntent::AddProduct => "add-product-to-sell-list",
        }
    }

    fn read(value: &str) -> Option<Self> {
        match value {
            "sell-now" => Some(SellIntent::SellNow),
            "add-to-sell-list" => Some(SellIntent::AddOffer),
            "add-product-to-sell-list" => Some(SellIntent::AddProduct),
            _ => None,
        }
    }

    pub fn form(self) -> SellForm {
        if self == SellIntent::AddProduct { SellForm::Product } else { SellForm::Offer }
    }
}

/// A sell-list line as an item page adds it (`AddCheckoutSellListLineRequest`): an offer's, or a
/// product's with its quantity, the catalog's words and the product's options.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SellListLine {
    /// `selected-offer` or `product`.
    pub line_type: &'static str,
    pub offer_id: Option<String>,
    pub buyer_account_id: Option<String>,
    pub buyer_display_name: Option<String>,
    pub offer_price_amount: Option<String>,
    /// An offer match's listing, prices and versions (`selectedOfferLineFromOffer`); a product's
    /// line has none of them, so they are left out rather than sent as null.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listing_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offer_price_currency_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offer_stream_version: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listing_price_amount: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listing_price_currency_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listing_stream_version: Option<u64>,
    pub catalog_item_id: String,
    pub product_id: String,
    pub item_title: String,
    pub item_subtitle: Option<String>,
    pub selected_options: Vec<Selected>,
    pub product_summary: Option<String>,
    pub quantity: u64,
    /// Always `none` from the item page.
    pub fallback_mode: &'static str,
    pub minimum_listing_price_amount: Option<String>,
}

/// The offer a sell form names, when the item still has it for sellers
/// (`getPublicSelectedOfferForSellList`).
fn takeable<'a>(item: &'a Item, id: &str) -> Option<&'a Offer> {
    item.offer_demand_matches.iter().find(|o| {
        !id.is_empty()
            && o.offer_id == id
            && o.catalog_catalog_item_id == item.catalog_item_id
            && o.status.as_deref() == Some("submitted")
    })
}

/// Whether Checkout's read of the offer has the terms the item page shows: the two are read models
/// of their own, and one may have an offer's change before the other.
fn as_shown(matched: &OfferMatch, offer: &Offer) -> bool {
    let cents = platform::money::cents;
    matched.product_id == offer.product_id
        && matched.quantity_requested == offer.quantity_requested
        && cents(&matched.price_amount).is_some_and(|price| Some(price) == cents(&offer.price_amount))
        && matched.price_currency_code == offer.price_currency_code
}

/// Why the seller `account` cannot take the offer shown, given Checkout's match for it, or the
/// line that takes it.
pub(crate) fn offer_line(
    p: Pilot,
    item: &Item,
    offer: &Offer,
    account: &str,
    matched: Option<&OfferMatch>,
) -> Result<SellListLine, String> {
    if offer.buyer_account_id == account {
        return Err(p.item_offer_own().to_owned());
    }
    match matched {
        Some(matched) if matched.status == "submitted" && !matched.is_from_inventory() => {
            if !as_shown(matched, offer) {
                Err(p.item_offer_changed().to_owned())
            } else if !matched.can_fulfill {
                Err(p.item_offer_short().to_owned())
            } else {
                Ok(SellListLine::offer_match(matched))
            }
        }
        // Checkout has no match for an offer that ended, or whose buyer is away, as well as for a
        // seller with no active listing.
        _ => {
            let selling = item
                .market_listings
                .iter()
                .any(|l| l.account_id == account && l.product_id == offer.product_id && l.status == "active");
            Err(if selling { p.item_offer_not_now() } else { p.item_offer_needs_listing() }.to_owned())
        }
    }
}

impl SellListLine {
    /// An offer match's line, from Checkout's read of it (`selectedOfferLineFromOffer`).
    pub fn offer_match(offer: &crate::api::OfferMatch) -> Self {
        SellListLine {
            line_type: "selected-offer",
            offer_id: Some(offer.offer_id.clone()),
            listing_id: Some(offer.listing_id.clone()),
            buyer_account_id: Some(offer.buyer_account_id.clone()),
            buyer_display_name: offer.buyer_display_name.clone(),
            offer_price_amount: Some(offer.price_amount.clone()),
            offer_price_currency_code: offer.price_currency_code.clone(),
            offer_stream_version: Some(offer.offer_stream_version.unwrap_or(offer.last_stream_version)),
            listing_price_amount: Some(offer.listing_price_amount.clone()),
            listing_price_currency_code: Some(offer.listing_price_currency_code.clone()),
            listing_stream_version: Some(offer.listing_stream_version),
            catalog_item_id: offer.catalog_catalog_item_id.clone(),
            product_id: offer.product_id.clone(),
            item_title: offer.item_title.clone(),
            item_subtitle: offer.item_subtitle.clone(),
            selected_options: offer.selected_options.clone(),
            product_summary: offer.product_summary.clone(),
            quantity: offer.quantity_requested,
            fallback_mode: "none",
            minimum_listing_price_amount: None,
        }
    }
}

/// A product's line, from the page the form was drawn as: its options and words, as the address
/// chose them.
pub fn product_line(item: &Item, screen: &ItemScreen, product: &str, quantity: u32) -> SellListLine {
    SellListLine {
        line_type: "product",
        offer_id: None,
        buyer_account_id: None,
        buyer_display_name: None,
        offer_price_amount: None,
        listing_id: None,
        offer_price_currency_code: None,
        offer_stream_version: None,
        listing_price_amount: None,
        listing_price_currency_code: None,
        listing_stream_version: None,
        catalog_item_id: item.catalog_item_id.clone(),
        product_id: product.to_owned(),
        item_title: item.title.clone(),
        item_subtitle: item.subtitle.clone(),
        selected_options: screen.product_options.clone(),
        product_summary: screen.product_summary.clone(),
        quantity: u64::from(quantity),
        fallback_mode: "none",
        minimum_listing_price_amount: None,
    }
}

/// Does the viewer use an account sell list (`canUseAccountSellList`): signed in, and not a
/// guest checkout's session?
pub fn account_sell_list(session: Option<&Session>) -> bool {
    matches!(session, Some(Session::Account(viewer)) if !viewer.actor.can(GUEST_CHECKOUT))
}

/// Does the viewer see the item as a seller (`canUseSellerFeatures`): offers and listings to
/// review, or listings to manage? Their Accept offer is `sell-now`.
pub fn seller_features(session: Option<&Session>) -> bool {
    match session {
        Some(Session::Account(viewer)) => {
            let can = |p: &str| viewer.actor.can(p);
            (can("offers.view") && can("listings.view")) || (can("listings.view") && can("listings.manage"))
        }
        _ => false,
    }
}

/// The guest sell list a request writes, by the id the browser keeps or a new one
/// (`ensureAnonymousSellListId`).
fn guest_sell_list(headers: &HeaderMap) -> String {
    cookie::get(headers, ANONYMOUS_SELL_LIST_COOKIE)
        .filter(|id| crate::cart::is_guest(id))
        .map(str::to_owned)
        .unwrap_or_else(|| format!("anon_cmd_{}", uuid::Uuid::new_v4().simple()))
}

/// The pilot's sell list after an add whose receipt is `receipt` (empty for none), with the
/// handoff it waits on (a line in the list).
pub fn sell_list_href(receipt: &str) -> String {
    let after_write = Some(receipt.to_owned()).filter(|r| !r.is_empty());
    let post_write_handoff = after_write.as_ref().map(|_| crate::sell_list::ADD_LINE_HANDOFF.to_owned());
    let place = crate::sell_list::Place { after_write, post_write_handoff, ..Default::default() };
    url::SellList { place }.href()
}

/// The page again, saying in `form` why nothing changed.
#[expect(
    clippy::too_many_arguments,
    reason = "a page's inputs and who is asking (the handler's `Caller`), which its layout shows"
)]
async fn refused(
    req: &Req,
    session: Option<&Session>,
    caller: &Caller<'_>,
    item: Item,
    address: &Address,
    form: SellForm,
    typed: String,
    message: String,
) -> HtmlResult {
    let notice = BuyNotice::SellRefused { message, form, quantity: typed };
    let reads = items::sell_reads(req, session, caller, &item, address, false).await;
    items::render(req, session, item, address, Some(&notice), StatusCode::UNPROCESSABLE_ENTITY, reads)
}

/// Sign-in, coming back to the item page as the form was drawn: the Sell tab with its offer.
fn sign_in(req: &Req, slug: &str, address: Address) -> HtmlResult {
    match sign_in_back_to(&url::Item { slug, state: address, after: Default::default() }.href()) {
        Some(to) => req.redirect(&to),
        None => Err(corten::Error::status(StatusCode::INTERNAL_SERVER_ERROR)),
    }
}

/// Accept offer, Add offer to Sell List and Add product to Sell List (the action's `sell-now`,
/// `add-to-sell-list` and `add-product-to-sell-list`).
pub(crate) async fn add(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<crate::app::url::items::ItemSellList<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let slug = route.slug;
    let session = session.as_deref();
    let t: ItemMsg = req.t();
    let first = |key: &str| raw.get(key).and_then(|v| v.all().first()).map(|v| v.trim().to_owned()).unwrap_or_default();
    let Some(intent) = SellIntent::read(&first(field::INTENT)) else {
        return Err(corten::Error::status(StatusCode::BAD_REQUEST));
    };
    let address = Address::read(&raw);
    let typed = first(field::QUANTITY);
    let caller = config.platform.caller(&headers, config.proto, None);
    let item = match caller.item(&slug).await {
        Ok(Some(item)) => item,
        Ok(None) => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
        Err(error) => return Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    };
    let item = crate::printing::contents_named(&config, item).await;
    if matches!(session, Some(Session::Unavailable)) {
        return Err(corten::Error::status(StatusCode::BAD_GATEWAY));
    }
    let account = account_sell_list(session);
    let line = match intent {
        SellIntent::SellNow | SellIntent::AddOffer => {
            let Some(offer) = takeable(&item, &first(field::OFFER)) else {
                let message = t.route_validation_selected_offer_unavailable().to_owned();
                return refused(&req, session, &caller, item, &address, SellForm::Offer, typed, message).await;
            };
            if !account {
                return sign_in(&req, &slug, address);
            }
            let seller = match session {
                Some(Session::Account(viewer)) if viewer.actor.can(OFFERS_MANAGE) => viewer.actor.account_id.as_str(),
                _ => return listing::unable(&req, session, &slug, OFFERS_MANAGE),
            };
            let matched = match caller.sell_list_offer(&offer.offer_id).await {
                Ok(matched) => matched,
                Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(&req, &slug, address),
                Err(error) => return Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
            };
            match offer_line(req.t(), &item, offer, seller, matched.as_ref()) {
                Ok(line) => line,
                Err(message) => return refused(&req, session, &caller, item, &address, SellForm::Offer, typed, message).await,
            }
        }
        SellIntent::AddProduct => {
            let Some(quantity) = quantity(&typed) else {
                let message = t.route_validation_quantity_required().to_owned();
                return refused(&req, session, &caller, item, &address, SellForm::Product, typed, message).await;
            };
            let viewer = match session {
                Some(Session::Account(viewer)) => Some(viewer.actor.account_id.clone()),
                _ => None,
            };
            let product = first(field::PRODUCT);
            let screen = items::sell_screen(session, &caller, &item, &address, viewer, &product).await;
            if product.is_empty() || screen.product_id.as_deref() != Some(product.as_str()) {
                let message = t.route_choose_options_to_sell_this_item().to_owned();
                return refused(&req, session, &caller, item, &address, SellForm::Product, typed, message).await;
            }
            product_line(&item, &screen, &product, quantity)
        }
    };
    let attempt = cart_attempt::attempt_id(&first(field::ATTEMPT));
    let guest = (!account).then(|| guest_sell_list(&headers));
    let write = CartWrite::sell_list_add(&line, guest.clone());
    let outcome = match cart_attempt::submit(&caller, &attempt, &write, client).await {
        Ok(outcome) => outcome,
        Err(StatusCode::UNAUTHORIZED) => return sign_in(&req, &slug, address),
        Err(status) => return Err(corten::Error::status(status)),
    };
    let mut res = match outcome.state {
        Attempted::Succeeded => {
            let receipt = outcome.receipt.as_ref().map(|r| r.param()).unwrap_or_default();
            req.redirect(&sell_list_href(&receipt).parse::<corten::http::Uri>().map_err(corten::Error::new)?)?
        }
        Attempted::Ambiguous => {
            let resend = cart_attempt::resend(&raw, field::ATTEMPT, &attempt);
            let notice = BuyNotice::SellAmbiguous { resend };
            let reads = items::sell_reads(&req, session, &caller, &item, &address, false).await;
            items::render(&req, session, item, &address, Some(&notice), StatusCode::CONFLICT, reads)?
        }
        Attempted::Partial | Attempted::FailedSafe => {
            let message = outcome
                .message
                .or_else(|| outcome.not_applied.into_iter().flatten().next())
                .unwrap_or_else(|| t.sell_attempt_failed_safe().to_owned());
            refused(&req, session, &caller, item, &address, intent.form(), typed, message).await?
        }
    };
    // A guest's list is kept whatever the add came to: an add not known to have applied is on it.
    if let Some(id) = guest {
        let keep = cookie::SetCookie::new(ANONYMOUS_SELL_LIST_COOKIE, &id).max_age(GUEST_SELL_LIST_SECONDS);
        let keep = if config.proto == "https" { keep } else { keep.insecure() };
        res.headers_mut().append(header::SET_COOKIE, keep.header());
    }
    Ok(res)
}
