//! The incumbent handlers' decisions for one stored fact (notification-projector.ts)
//! and the message text its notification intent renders (notification-intents.ts).
use crate::*;
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Map, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Listing,
    Offer,
}

impl Side {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Listing => "listing",
            Self::Offer => "offer",
        }
    }
    pub fn parse(side: &str) -> Option<Self> {
        match side {
            "listing" => Some(Self::Listing),
            "offer" => Some(Self::Offer),
            _ => None,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// A field the incumbent converts with `String()` or `Number()` from a
    /// type this port does not render: the runner stalls rather than guess.
    Field(&'static str),
    /// Text the incumbent renders that this port does not (a currency outside
    /// its symbol table): the runner stalls.
    Unrendered,
    /// The incumbent's link builder throws for this catalog item id, which
    /// quarantines the stream on both sides.
    Link,
}

/// The created or submitted activity row's binds.
#[derive(Debug, PartialEq, Eq)]
pub struct Insert<'a> {
    pub owner: String,
    pub catalog: String,
    pub product: String,
    /// `JSON.stringify` of the options when they are an array, else `[]`.
    pub options: String,
    pub title: Option<&'a str>,
    pub subtitle: Option<&'a str>,
    pub summary: Option<&'a str>,
    pub price: String,
    pub currency: Option<&'a str>,
    pub quantity: i32,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Change<'a> {
    ListingCreated(Insert<'a>),
    OfferSubmitted(Insert<'a>),
    /// None keeps the previous amount (`data.priceAmount ?? previous.price_amount`).
    ListingPrice {
        price: Option<&'a str>,
        currency: Option<&'a str>,
    },
    /// None keeps the previous quantity.
    ListingQuantity(Option<i32>),
    /// One of the fixed-status listing statements.
    ListingStatus(&'static str),
    OfferPrice {
        price: String,
        currency: String,
    },
    OfferAccepted,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Plan<'a> {
    /// The Away suppression upsert, binding `accountId` as stored.
    Suppress {
        account: Option<&'a str>,
        away: bool,
    },
    /// An Offer status update that never enters the notification path.
    Lifecycle { offer: String, status: &'static str },
    /// An activity change, then the notification path. The change is decoded
    /// only after the incumbent's previous-row check: an update to a missing
    /// row returns before the incumbent reads its fields.
    Market {
        activity: String,
        creates: bool,
        change: Result<Change<'a>, Refusal>,
    },
}

pub const PUBLISH: &str = "UPDATE discovery_product_alert_market_activity SET status = 'active', updated_at = $2 WHERE activity_id = $1";
pub const PAUSE: &str = "UPDATE discovery_product_alert_market_activity SET status = 'paused', updated_at = $2 WHERE activity_id = $1";
pub const WITHDRAW: &str = "UPDATE discovery_product_alert_market_activity SET status = 'withdrawn', updated_at = $2 WHERE activity_id = $1";

pub fn plan(fact: &Fact) -> Result<Option<Plan<'_>>, Refusal> {
    // The shared source read refuses a payload that is not an object.
    let data = fact.payload.as_object().ok_or(Refusal::Field("payload"))?;
    let kind = fact.kind.as_str();
    Ok(Some(match kind {
        OFFERS_DISABLED | OFFERS_ENABLED => Plan::Suppress {
            account: nullable(data, "accountId")?,
            away: kind == OFFERS_DISABLED,
        },
        OFFER_PAUSED | OFFER_RESUMED | OFFER_WITHDRAWN => Plan::Lifecycle {
            offer: string(data, "offerId", "")?,
            status: match kind {
                OFFER_PAUSED => "paused",
                OFFER_RESUMED => "submitted",
                _ => "withdrawn",
            },
        },
        OFFER_SUBMITTED | OFFER_PRICE_UPDATED | OFFER_ACCEPTED => Plan::Market {
            activity: string(data, "offerId", "")?,
            creates: kind == OFFER_SUBMITTED,
            change: match kind {
                OFFER_SUBMITTED => {
                    insert(data, "buyerAccountId", "quantityRequested").map(Change::OfferSubmitted)
                }
                OFFER_PRICE_UPDATED => (|| {
                    Ok(Change::OfferPrice {
                        price: string(data, "priceAmount", "")?,
                        currency: string(data, "priceCurrencyCode", "")?,
                    })
                })(),
                _ => Ok(Change::OfferAccepted),
            },
        },
        LISTING_CREATED
        | LISTING_PRICE_UPDATED
        | LISTING_QUANTITY_CAP_UPDATED
        | LISTING_PUBLISHED
        | LISTING_PAUSED
        | LISTING_AUTO_UNLISTED
        | LISTING_OPERATOR_UNLISTED
        | LISTING_WITHDRAWN => {
            // `String(data.listingId ?? event.streamId.replace("marketplace.listing-", ""))`
            let activity = match data.get("listingId") {
                None | Some(Value::Null) => fact.stream.replacen("marketplace.listing-", "", 1),
                Some(Value::String(s)) => s.clone(),
                Some(_) => return Err(Refusal::Field("listingId")),
            };
            let change = match kind {
                LISTING_CREATED => {
                    insert(data, "accountId", "quantityCap").map(Change::ListingCreated)
                }
                LISTING_PRICE_UPDATED => (|| {
                    Ok(Change::ListingPrice {
                        price: nullable(data, "priceAmount")?,
                        currency: data.get("priceCurrencyCode").and_then(Value::as_str),
                    })
                })(),
                LISTING_QUANTITY_CAP_UPDATED => {
                    number(data, "quantityCap").map(Change::ListingQuantity)
                }
                LISTING_PUBLISHED => Ok(Change::ListingStatus(PUBLISH)),
                LISTING_WITHDRAWN => Ok(Change::ListingStatus(WITHDRAW)),
                _ => Ok(Change::ListingStatus(PAUSE)),
            };
            Plan::Market {
                activity,
                creates: kind == LISTING_CREATED,
                change,
            }
        }
        _ => return Ok(None),
    }))
}

fn insert<'a>(
    data: &'a Map<String, Value>,
    owner: &'static str,
    quantity: &'static str,
) -> Result<Insert<'a>, Refusal> {
    Ok(Insert {
        owner: string(data, owner, "")?,
        catalog: string(data, "catalogItemId", "")?,
        product: string(data, "productId", "")?,
        options: match data.get("selectedOptions") {
            Some(items @ Value::Array(_)) => js::stringify(items),
            _ => "[]".to_owned(),
        },
        title: nullable(data, "itemTitle")?,
        subtitle: nullable(data, "itemSubtitle")?,
        summary: nullable(data, "productSummary")?,
        price: string(data, "priceAmount", "0")?,
        // `typeof data.priceCurrencyCode === "string" ? data.priceCurrencyCode : null`
        currency: data.get("priceCurrencyCode").and_then(Value::as_str),
        quantity: number(data, quantity)?.unwrap_or(0),
    })
}

/// `String(data[key] ?? fallback)` for the values this port renders.
fn string(data: &Map<String, Value>, key: &'static str, fallback: &str) -> Result<String, Refusal> {
    match data.get(key) {
        None | Some(Value::Null) => Ok(fallback.to_owned()),
        Some(Value::String(s)) => Ok(s.clone()),
        Some(_) => Err(Refusal::Field(key)),
    }
}

/// `data[key] == null ? null : String(data[key])`, and a raw bind of the same.
fn nullable<'a>(
    data: &'a Map<String, Value>,
    key: &'static str,
) -> Result<Option<&'a str>, Refusal> {
    match data.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(_) => Err(Refusal::Field(key)),
    }
}

/// `Number(data[key])` when it is an integer node-postgres sends as integer
/// text; None when absent or null (the caller's `??` fallback).
fn number(data: &Map<String, Value>, key: &'static str) -> Result<Option<i32>, Refusal> {
    match data.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| {
                n.as_f64()
                    .filter(|f| f.fract() == 0.0 && f.abs() < 1e10)
                    .map(|f| f as i64)
            })
            .and_then(|v| i32::try_from(v).ok())
            .map(Some)
            .ok_or(Refusal::Field(key)),
        Some(_) => Err(Refusal::Field(key)),
    }
}

/// A `discovery_product_alert_market_activity` row as the incumbent's
/// `loadMarketActivity` reads it, with the account and suppression joins.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Activity {
    pub activity_id: String,
    pub side: Side,
    pub owner: Option<String>,
    pub catalog: String,
    pub product: String,
    pub title: Option<String>,
    pub summary: Option<String>,
    /// The numeric(12, 2) amount as PostgreSQL renders it.
    pub price: String,
    pub currency: Option<String>,
    pub quantity: i32,
    pub status: String,
    pub owner_status: String,
    pub offers_away: bool,
    pub availability: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub alert_id: String,
    pub account_id: String,
    pub side: Side,
    pub threshold: Option<String>,
    pub threshold_currency: Option<String>,
}

fn active(a: &Activity) -> bool {
    a.owner_status == "active"
        && match a.side {
            Side::Listing => {
                a.status == "active" && a.quantity > 0 && a.availability == "available"
            }
            Side::Offer => a.status == "submitted" && a.quantity > 0 && !a.offers_away,
        }
}

fn threshold_matches(alert: &Candidate, a: &Activity) -> bool {
    let Some(threshold) = alert.threshold.as_deref() else {
        return true;
    };
    match alert.threshold_currency.as_deref() {
        Some(code) if !code.is_empty() && a.currency.as_deref() == Some(code) => {}
        _ => return false,
    }
    let (Some(threshold), Some(price)) =
        (money_cents(threshold, false), money_cents(&a.price, false))
    else {
        return false;
    };
    match alert.side {
        Side::Listing => price <= threshold,
        Side::Offer => price >= threshold,
    }
}

/// The incumbent's `shouldNotify`, with its caller's currency guard.
pub fn should_notify(alert: &Candidate, previous: Option<&Activity>, next: &Activity) -> bool {
    if next.owner.as_deref() == Some(alert.account_id.as_str()) {
        return false;
    }
    let Some(code) = next.currency.as_deref().filter(|c| !c.is_empty()) else {
        return false;
    };
    if !(code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase()))
        || !active(next)
        || !threshold_matches(alert, next)
    {
        return false;
    }
    match previous {
        Some(previous) if active(previous) => {
            alert.threshold.is_some() && !threshold_matches(alert, previous)
        }
        _ => true,
    }
}

const MAX_CENTS: u128 = 999_999_999_999;

/// `parseMoneyCents` (primitives/money.ts): trimmed, ASCII digits, at most two
/// fraction digits, at most `MONEY_AMOUNT_MAX_CENTS`.
fn money_cents(value: &str, signed: bool) -> Option<i128> {
    let text = js::trim(value);
    let (negative, unsigned) = match text.strip_prefix('-') {
        Some(rest) if signed => (true, rest),
        _ => (false, text),
    };
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    if whole.is_empty()
        || !whole.bytes().all(|b| b.is_ascii_digit())
        || (unsigned.contains('.') && !(1..=2).contains(&fraction.len()))
        || !fraction.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    if whole.len() > 13 {
        return None;
    }
    let cents = whole.parse::<u128>().unwrap_or(0) * 100
        + format!("{fraction:0<2}").parse::<u128>().ok()?;
    if cents > MAX_CENTS {
        return None;
    }
    let cents = cents as i128;
    Some(if negative && cents > 0 { -cents } else { cents })
}

/// The en-US `Intl.NumberFormat` currency prefix the worker's default locale
/// renders. Other currencies stall the group for the incumbent.
fn currency_prefix(code: &str) -> Option<&'static str> {
    match code {
        "USD" => Some("$"),
        _ => None,
    }
}

/// `formatMoney(amount, code)` (localization/money.ts) in the default locale.
pub fn format_money(amount: &str, code: &str) -> Result<String, Refusal> {
    let code = js::trim(code);
    if !code.bytes().all(|b| b.is_ascii_uppercase()) {
        return Err(Refusal::Unrendered);
    }
    let Some(cents) = money_cents(amount, true) else {
        return Ok(js::trim(&format!("{amount} {code}")).to_owned());
    };
    let prefix = currency_prefix(code).ok_or(Refusal::Unrendered)?;
    let absolute = cents.unsigned_abs();
    let whole = (absolute / 100).to_string();
    let mut grouped = String::new();
    for (i, digit) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(digit);
    }
    let sign = if cents < 0 { "-" } else { "" };
    Ok(format!("{sign}{prefix}{grouped}.{:02}", absolute % 100))
}

/// `encodeURIComponent`.
fn encode_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The link builder's `safeValue` for a path parameter.
fn safe_value(value: &str) -> bool {
    !value.is_empty()
        && js::length(value) <= 256
        && !value
            .chars()
            .any(|c| c <= '\u{20}' || c == '\u{7f}' || "\\/%?#".contains(c))
        && value != "."
        && value != ".."
}

fn text(s: &str) -> String {
    js::stringify(&Value::String(s.to_owned()))
}

/// `JSON.stringify` of an object literal, in its key order.
fn object(fields: &[(&str, String)]) -> String {
    let body: Vec<String> = fields
        .iter()
        .map(|(k, v)| format!("{}:{v}", text(k)))
        .collect();
    format!("{{{}}}", body.join(","))
}

/// The notification the incumbent enqueues for one match.
#[derive(Debug, PartialEq, Eq)]
pub struct Message {
    pub delivery_id: String,
    pub idempotency_key: String,
    pub message_type: String,
    pub correlation_id: String,
    pub message_json: String,
    pub channel_json: String,
}

/// `mapProductAlertMatchToNotification` and the outbox's single web delivery.
pub fn message(
    alert: &Candidate,
    next: &Activity,
    correlation_id: &str,
) -> Result<Message, Refusal> {
    let side = next.side.as_str();
    let currency = next.currency.as_deref().ok_or(Refusal::Unrendered)?;
    let title_text = next
        .title
        .as_deref()
        .map(js::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or("A watched product");
    if !safe_value(&next.catalog) {
        return Err(Refusal::Link);
    }
    let href = format!(
        "/items/{}{}",
        encode_component(&next.catalog),
        if next.side == Side::Offer {
            "?market=sell"
        } else {
            ""
        }
    );
    let title = match next.side {
        Side::Offer => format!("Product Alert: demand for {title_text}"),
        Side::Listing => format!("Product Alert: {title_text}"),
    };
    let price = format_money(&next.price, currency)?;
    let summary = next.summary.as_deref().unwrap_or("The selected product");
    let body = match next.side {
        Side::Offer => format!("{summary} has matching demand at {price}."),
        Side::Listing => format!("{summary} is available at {price}."),
    };
    let account = &alert.account_id;
    let idempotency_key = format!(
        "discovery:product-alert:{}:{}",
        alert.alert_id, next.activity_id
    );
    let message_type = format!("discovery.product-alert.{side}");
    let channel_json = object(&[
        ("channel", text("web")),
        ("recipient", object(&[("accountId", text(account))])),
        ("title", text(&title)),
        ("body", text(&body)),
        ("actionHref", text(&href)),
    ]);
    let message_json = object(&[
        ("messageType", text(&message_type)),
        ("criticality", text("commerce")),
        ("category", text("product-alerts")),
        ("recipientAccountId", text(account)),
        ("title", text(&title)),
        ("body", text(&body)),
        ("actionHref", text(&href)),
        ("templateId", text(&format!("product_alert_{side}"))),
        ("templateVersion", "1".into()),
        ("locale", text("en")),
        (
            "templateData",
            object(&[
                ("alertId", text(&alert.alert_id)),
                ("activityId", text(&next.activity_id)),
                ("itemTitle", text(title_text)),
                (
                    "productSummary",
                    next.summary.as_deref().map_or("null".into(), text),
                ),
                ("priceAmount", text(&next.price)),
                ("priceCurrencyCode", text(currency)),
            ]),
        ),
        ("channels", format!("[{channel_json}]")),
        ("idempotencyKey", text(&idempotency_key)),
        ("correlationId", text(correlation_id)),
        (
            "actor",
            object(&[("userId", "null".into()), ("accountId", text(account))]),
        ),
    ]);
    Ok(Message {
        delivery_id: format!(
            "notification-delivery:v1:{}:web:1",
            encode_component(&idempotency_key)
        ),
        idempotency_key,
        message_type,
        correlation_id: correlation_id.to_owned(),
        message_json,
        channel_json,
    })
}
