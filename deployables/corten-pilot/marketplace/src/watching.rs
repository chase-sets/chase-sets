//! The item page's Watch forms (the item action's `create-product-alert` intent): a Watch alert for the
//! product chosen, on its listings (at or below a price) or its offers (at or above one).
//!
//! | Form | `side` | Threshold |
//! |---|---|---|
//! | Watch listings | `listing` | the maximum listing price |
//! | Watch offers | `offer` | the minimum offer price |
//!
//! Each form posts the page's address, the product it showed, the side, and an optional price
//! and currency. The pilot reads the item again and takes the product's options from the page the
//! form was drawn as, not the form; the API checks the item and product against the catalog and
//! takes the alert's summary from it. An account's alert is created and the page comes back on its
//! Watch tab, saying so, as marketplace's does. A guest's alert is saved as an intent, its owner in
//! a cookie, and the guest goes to registration. They come back to the product's Watch tab with the
//! intent in its address (`CLAIM`), where the page creates the alert (`claim`).
//!
//! An account's create is one attempt (the form's `SubmitKey`, sent as `attemptId`): the API
//! answers the same attempt with the same request as the alert the first send created, so a form
//! sent twice (a double click, a resend after a lost answer) is one alert. A guest's intent
//! already dedupes by product and threshold.
use corten::{
    ClientIp,
    extract::State,
    http::{HeaderMap, StatusCode, Uri, header},
    prelude::*,
    security::cookie,
};
use serde::Serialize;

use crate::{
    api::{ApiError, Caller, Discovery as _, Item, ProductAlerts as _, Selected, segment},
    app::{Shared, sign_in_at, url},
    auth::Session,
    buying::BuyNotice,
    cart_attempt,
    items::{self, Address, ItemScreen, Market, Raw},
    text::ItemMsg,
    views,
};

/// Marketplace's anonymous alert cookie (`DISCOVERY_ANONYMOUS_PRODUCT_ALERT_COOKIE_NAME`).
pub const ANONYMOUS_PRODUCT_ALERT_COOKIE: &str = "chase_sets_anonymous_product_alerts";
/// How long it lasts (`THIRTY_DAYS_SECONDS`).
const GUEST_ALERT_SECONDS: i64 = 30 * 24 * 60 * 60;
/// The item page's parameter after Set alert: the write's receipt.
pub const WATCHED: &str = "watched";
/// The item page's parameter when a guest who set an alert comes back with an account: their intent.
pub const CLAIM: &str = "claimProductAlertIntent";
/// The permission an account's alert needs (`requireActorFromAuthApi`, `accounts.view`).
const ACCOUNTS_VIEW: &str = "accounts.view";

/// A Watch form's own fields, for their names (the form is read as `Raw`, since it also posts
/// the page's address).
#[derive(Fields)]
#[allow(dead_code)]
pub struct WatchFields {
    attempt: Option<SubmitKey>,
    side: String,
    product: String,
    threshold: String,
    currency: String,
}

/// The names as text.
pub mod field {
    use super::WatchFields;
    pub const ATTEMPT: &str = WatchFields::FIELDS.attempt.as_str();
    pub const SIDE: &str = WatchFields::FIELDS.side.as_str();
    pub const PRODUCT: &str = WatchFields::FIELDS.product.as_str();
    pub const THRESHOLD: &str = WatchFields::FIELDS.threshold.as_str();
    pub const CURRENCY: &str = WatchFields::FIELDS.currency.as_str();
}

/// Which side of the market an alert watches.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    /// Listings at or below the price.
    Listing,
    /// Offers at or above it.
    Offer,
}

impl Side {
    pub fn as_str(self) -> &'static str {
        match self {
            Side::Listing => "listing",
            Side::Offer => "offer",
        }
    }

    /// As marketplace reads it: `offer`, else listings.
    fn read(value: &str) -> Self {
        if value == "offer" { Side::Offer } else { Side::Listing }
    }
}

/// What a refused Watch form had typed, so it is drawn again with it.
#[derive(Clone, Debug)]
pub struct WatchInput {
    pub side: Side,
    pub threshold: String,
    pub currency: String,
}

/// An alert as the item page creates one (`CreateProductAlertRequest`), with the account
/// create's `attemptId` or `sourcePath` for a guest's intent.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertRequest {
    pub market_side: &'static str,
    pub catalog_item_id: String,
    pub product_id: String,
    pub selected_options: Vec<Selected>,
    pub product_summary: Option<String>,
    pub threshold_amount: Option<String>,
    pub threshold_currency_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
}

/// A threshold as marketplace takes one (`normalizeMoneyAmount` with `allowZero` and
/// `optional`): none when empty, else digits with at most two after the point, written with two.
pub fn threshold(text: &str) -> Option<Option<String>> {
    let text = text.trim();
    if text.is_empty() {
        return Some(None);
    }
    let (whole, cents) = text.split_once('.').unwrap_or((text, ""));
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if whole.is_empty() || !digits(whole) || !digits(cents) || cents.len() > 2 || (text.contains('.') && cents.is_empty()) {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    Some(Some(format!("{}.{cents:0<2}", if whole.is_empty() { "0" } else { whole })))
}

/// A currency code: three letters, upper case (the API's check, made here so the form says so).
fn currency(text: &str) -> Option<String> {
    let code = text.trim().to_ascii_uppercase();
    (code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase())).then_some(code)
}

/// The alerts' settings (the pilot's notification center, section `product-alerts`), read after
/// the write whose receipt is `receipt` (empty for none), at the alerts.
pub fn alerts_href(receipt: &str) -> String {
    let place = crate::notifications::Place {
        view: Some("settings".into()),
        section: Some(crate::notifications::ALERTS.into()),
        after_write: (!receipt.is_empty()).then(|| receipt.to_owned()),
    };
    url::Notifications { place }.at(views::ProductAlertsId).href()
}

/// Registration, back to `watch`, the product's Watch tab, with the intent the page there claims.
fn register_href(watch: &str, intent: &str) -> String {
    crate::register::href(&format!("{watch}&{CLAIM}={}", segment(intent)))
}

/// The guest alert owner the browser keeps.
fn kept_owner(headers: &HeaderMap) -> Option<&str> {
    cookie::get(headers, ANONYMOUS_PRODUCT_ALERT_COOKIE).filter(|id| crate::cart::is_guest(id))
}

/// The guest alert owner a request writes as, by the id the browser keeps or a new one
/// (`ensureAnonymousProductAlertOwnerId`).
fn guest_owner(headers: &HeaderMap) -> String {
    kept_owner(headers).map(str::to_owned).unwrap_or_else(|| format!("anon_cmd_{}", uuid::Uuid::new_v4().simple()))
}

/// Creates the alert a guest set before they had an account, for the account now signed in: the
/// write's receipt, or why there is no alert (`unclaimed`).
pub(crate) async fn claim(
    t: ItemMsg,
    session: Option<&Session>,
    caller: &Caller<'_>,
    headers: &HeaderMap,
    intent: &str,
) -> Result<String, String> {
    match session {
        None => return Err(t.route_sign_in_to_finish_product_alert().to_owned()),
        Some(Session::Account(viewer)) if !viewer.actor.can(ACCOUNTS_VIEW) => {
            return Err(t.route_account_cannot_create_product_alerts().to_owned());
        }
        Some(Session::Unavailable) => return Err(t.route_product_alert_claim_failed().to_owned()),
        Some(Session::Account(_)) => {}
    }
    let Some(owner) = kept_owner(headers) else { return Err(t.route_product_alert_claim_failed().to_owned()) };
    match caller.claim_product_alert(owner, intent).await {
        Ok(receipt) => Ok(receipt.map(|r| r.param()).unwrap_or_default()),
        Err(error) => {
            tracing::warn!("a guest's Watch alert was not claimed: {error}");
            Err(t.route_product_alert_claim_failed().to_owned())
        }
    }
}

/// What the Watch tab says of an alert that was not claimed, its form empty.
pub(crate) fn unclaimed(message: String) -> BuyNotice {
    let input = WatchInput { side: Side::Listing, threshold: String::new(), currency: String::new() };
    BuyNotice::WatchRefused { message, input }
}

/// The page again on its Watch tab, saying in the form that sent it why nothing was saved.
#[allow(clippy::too_many_arguments)]
fn refused(
    req: &Req,
    session: Option<&Session>,
    item: Item,
    address: &Address,
    input: WatchInput,
    message: String,
    status: StatusCode,
) -> HtmlResult {
    let notice = BuyNotice::WatchRefused { message, input };
    let address = address.with_market(Market::Watch);
    items::render(req, session, item, &address, Some(&notice), status, Default::default())
}

/// Watch listings and Watch offers (the action's `create-product-alert`).
pub(crate) async fn watch(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<crate::app::url::items::ItemWatch<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let slug = route.slug;
    let session = session.as_deref();
    let t: ItemMsg = req.t();
    let first = |key: &str| raw.get(key).and_then(|v| v.all().first()).map(|v| v.trim().to_owned()).unwrap_or_default();
    let input = WatchInput {
        side: Side::read(&first(field::SIDE)),
        threshold: first(field::THRESHOLD),
        currency: first(field::CURRENCY),
    };
    let address = Address::read(&raw).with_market(Market::Watch);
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
    let viewer = match session {
        Some(Session::Account(viewer)) => Some(viewer),
        _ => None,
    };
    let screen = ItemScreen::of(item.clone(), &address, viewer.map(|v| v.actor.account_id.clone()));
    let product = first(field::PRODUCT);
    if product.is_empty() || screen.product_id.as_deref() != Some(product.as_str()) {
        let message = t.route_product_intent_choose_options_guidance().to_owned();
        return refused(&req, session, item, &address, input, message, StatusCode::UNPROCESSABLE_ENTITY);
    }
    let Some(amount) = threshold(&input.threshold) else {
        let message = t.route_validation_threshold_invalid().to_owned();
        return refused(&req, session, item, &address, input, message, StatusCode::UNPROCESSABLE_ENTITY);
    };
    // A price needs its currency; without a price the alert has no threshold, whatever the
    // currency field says (the API refuses one without the other).
    let code = match &amount {
        None => None,
        Some(_) => match currency(&input.currency) {
            Some(code) => Some(code),
            None => {
                let message = t.route_validation_threshold_invalid().to_owned();
                return refused(&req, session, item, &address, input, message, StatusCode::UNPROCESSABLE_ENTITY);
            }
        },
    };
    // The Watch tab of the product chosen, so a guest comes back to the one their alert is for.
    let shown = item.slug.as_deref().unwrap_or(&item.catalog_item_id);
    let back = url::Item { slug: shown, state: address.clone(), after: Default::default() }.href();
    let mut alert = AlertRequest {
        market_side: input.side.as_str(),
        catalog_item_id: item.catalog_item_id.clone(),
        product_id: product.clone(),
        selected_options: screen.product_options.clone(),
        product_summary: screen.product_summary.clone(),
        threshold_amount: amount,
        threshold_currency_code: code,
        attempt_id: None,
        source_path: None,
    };
    let Some(viewer) = viewer else {
        // No one signed in: the intent, then registration, and back to the page that claims it. (A
        // guest checkout's session is an account without accounts.view, refused below as marketplace
        // refuses it.)
        alert.source_path = Some(back.clone());
        let owner = guest_owner(&headers);
        let intent = match caller.product_alert_intent(&owner, &alert, client).await {
            Ok(intent) => intent,
            Err(error) => return refusal(&req, session, item, &address, input, error),
        };
        let to: Uri = register_href(&back, &intent.intent_id).parse().map_err(corten::Error::new)?;
        let mut res = req.redirect(&to)?;
        let keep = cookie::SetCookie::new(ANONYMOUS_PRODUCT_ALERT_COOKIE, &owner).max_age(GUEST_ALERT_SECONDS);
        let keep = if config.proto == "https" { keep } else { keep.insecure() };
        res.headers_mut().append(header::SET_COOKIE, keep.header());
        return Ok(res);
    };
    if !viewer.actor.can(ACCOUNTS_VIEW) {
        let message = t.route_account_cannot_create_product_alerts().to_owned();
        return refused(&req, session, item, &address, input, message, StatusCode::FORBIDDEN);
    }
    // A post without the form's attempt (or with one the API would not take) is still one.
    alert.attempt_id = Some(cart_attempt::attempt_id(&first(field::ATTEMPT)));
    match caller.create_product_alert(&alert).await {
        Ok(receipt) => {
            let receipt = receipt.map(|r| r.param()).unwrap_or_default();
            req.redirect(&url::Item {
                slug: &slug,
                state: address,
                after: crate::items::After { watched: Some(receipt), ..Default::default() },
            })
        }
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => match sign_in_at(&back) {
            Some(to) => req.redirect(&to),
            None => Err(corten::Error::status(StatusCode::INTERNAL_SERVER_ERROR)),
        },
        Err(error) => refusal(&req, session, item, &address, input, error),
    }
}

/// A write the API refused shows its reason in the form; anything else is the API failing.
fn refusal(
    req: &Req,
    session: Option<&Session>,
    item: Item,
    address: &Address,
    input: WatchInput,
    error: ApiError,
) -> HtmlResult {
    match error.refusal() {
        Some(message) => refused(req, session, item, address, input, message.to_owned(), StatusCode::UNPROCESSABLE_ENTITY),
        None => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_threshold_is_optional_may_be_zero_and_has_two_decimals() {
        assert_eq!(threshold(""), Some(None));
        assert_eq!(threshold("0"), Some(Some("0.00".into())));
        assert_eq!(threshold("012.5"), Some(Some("12.50".into())));
        assert_eq!(threshold("300.00"), Some(Some("300.00".into())));
        assert_eq!(threshold("1.234"), None);
        assert_eq!(threshold("-1"), None);
        assert_eq!(threshold("1."), None);
        assert_eq!(currency(" usd "), Some("USD".into()));
        assert_eq!(currency("US"), None);
    }
}
