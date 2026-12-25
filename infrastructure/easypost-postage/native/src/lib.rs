//! What native jobs ask EasyPost, as `createEasyPostPostageLabelProvider` asks
//! it. An error never carries the key, the address or anything EasyPost wrote.
use reqwest::{Client, Method, Url, redirect::Policy};
use serde_json::{Value, json};
use std::{sync::OnceLock, time::Duration};

pub use order::Order;

mod order;
#[cfg(test)]
mod tests;

const LIVE: &str = "https://api.easypost.com/v2";

/// The longest one request may take, connecting and reading its reply included,
/// as the incumbent allows a refund.
pub const LIMIT: Duration = Duration::from_secs(15);

/// The longest buying a rated label may take. The carrier is asked for it, so it is
/// slower than any other request, and one cut off leaves it unknown whether it bought.
pub const BUY_LIMIT: Duration = Duration::from_secs(30);

/// The longest a `purchase` may take: the shipment and its rates, then the label.
pub const PURCHASE_LIMIT: Duration = LIMIT.saturating_add(BUY_LIMIT);

/// The most requests one `refund` makes: how it stands, the refund, how it stands.
pub const REFUND_REQUESTS: u32 = 3;

/// The most requests one `purchased` makes: the key, then the latest shipments.
pub const PURCHASED_REQUESTS: u32 = 2;

/// Far above any shipment EasyPost describes.
const LARGEST_REPLY: usize = 1 << 20;

/// The account's latest shipments, as many as one page holds.
const LATEST: &str = "/shipments?page_size=100";

/// Far above a page of them.
const LARGEST_PAGE: usize = 16 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    /// No whole reply came in time.
    Unreachable,
    /// EasyPost answered with this status.
    Refused(u16),
    /// The reply does not say what was asked.
    Unreadable,
    /// USPS does not offer the service for this package. Nothing was bought.
    NoRate,
}

impl Error {
    /// The error as a job logs it.
    pub fn code(self) -> String {
        match self {
            Self::Unreachable => "carrier-unreachable".into(),
            Self::Refused(status) => format!("carrier-refused-{status}"),
            Self::Unreadable => "carrier-unreadable".into(),
            Self::NoRate => "carrier-no-rate".into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Test,
    Production,
}

impl Mode {
    pub fn named(text: &str) -> Option<Self> {
        match text {
            "test" => Some(Self::Test),
            "production" => Some(Self::Production),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Test => "test",
            Self::Production => "production",
        }
    }
}

/// A label that was bought (`mapPurchasedShipment`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Label {
    pub mode: Mode,
    pub shipment_id: String,
    pub label_id: String,
    pub rate_id: Option<String>,
    pub carrier: String,
    pub service: String,
    pub document_url: String,
    pub tracking: String,
    /// EasyPost's public tracking page.
    pub tracking_url: Option<String>,
    pub amount_cents: Option<i64>,
    pub currency: String,
}

/// How a label's refund stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refund {
    pub status: RefundStatus,
    /// None when EasyPost refused outright, with no refund on the shipment.
    pub reference: Option<String>,
}

/// What EasyPost said when it was asked to void a label (`voidLabel`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Voided {
    pub mode: Mode,
    pub reference: Option<String>,
    /// EasyPost's own word for how the refund stands.
    pub status: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefundStatus {
    Submitted,
    Refunded,
    Rejected,
}

impl RefundStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Submitted => "submitted",
            Self::Refunded => "refunded",
            Self::Rejected => "rejected",
        }
    }
}

/// One EasyPost account, by its API key.
pub struct EasyPost {
    client: Client,
    base: String,
    key: String,
    mode: Mode,
}

impl EasyPost {
    /// None for a key that cannot be sent, or a base that is not a plain HTTPS
    /// address. Plain HTTP is taken from this machine only, for a stand-in.
    pub fn new(key: &str, base: Option<&str>, mode: Mode) -> Option<Self> {
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic() && b != b':') {
            return None;
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(LIMIT)
            .pool_max_idle_per_host(0)
            .build()
            .ok()?;
        Some(Self {
            client,
            base: address(base.unwrap_or(LIVE))?,
            key: key.to_owned(),
            mode,
        })
    }

    pub fn mode(&self) -> Mode {
        self.mode
    }

    /// The label an earlier purchase under this key bought, if it bought one
    /// (`recoverPurchasedUspsLabel`, for a label without insurance).
    pub async fn purchased(&self, key: &str) -> Result<Option<Label>, Error> {
        let (status, body) = self.ask(Method::GET, key, "").await?;
        match status {
            404 => self.latest(key).await,
            200..=299 => {
                let shipment = body.ok_or(Error::Unreadable)?;
                // An answer that is no shipment does not say that nothing was bought.
                shipment_id(&shipment)?;
                label(&shipment, &Value::Null, self.mode)
            }
            refused => Err(Error::Refused(refused)),
        }
    }

    /// Buys a label (`purchaseUspsLabel`). It asks once and never again: after any
    /// error but `NoRate` a label may have been bought.
    pub async fn purchase(&self, order: &Order) -> Result<Label, Error> {
        let body = json!({ "shipment": order.shipment });
        let rated = self.post("/shipments", Some(&body), LIMIT).await?;
        let rate = order.rate(&rated).ok_or(Error::NoRate)?;
        let id = segment(shipment_id(&rated)?).ok_or(Error::Unreadable)?;
        let rate_id = text(rate, "id")?.ok_or(Error::Unreadable)?;
        let mut body = json!({ "rate": { "id": rate_id } });
        if let Some(insurance) = &order.insurance {
            body["insurance"] = insurance.as_str().into();
        }
        let path = format!("/shipments/{id}/buy");
        let bought = self.post(&path, Some(&body), BUY_LIMIT).await?;
        if !order.insured(&bought) {
            return Err(Error::Unreadable);
        }
        label(&bought, rate, self.mode)?.ok_or(Error::Unreadable)
    }

    /// Asks for a label's money back without reading how it stands first (`voidLabel`).
    pub async fn void(&self, shipment: &str) -> Result<Voided, Error> {
        let id = segment(shipment).ok_or(Error::Unreadable)?;
        let path = format!("/shipments/{id}/refund");
        let asked = self.post(&path, None, LIMIT).await?;
        Ok(Voided {
            mode: mode(&asked, self.mode)?,
            reference: text(&asked, "id")?.map(str::to_owned),
            status: text(&asked, "refund_status")?
                .unwrap_or("submitted")
                .to_owned(),
        })
    }

    /// The JSON an accepted request is answered with.
    async fn post(
        &self,
        path: &str,
        body: Option<&Value>,
        limit: Duration,
    ) -> Result<Value, Error> {
        let (status, reply) = self
            .send(Method::POST, path, body, limit, LARGEST_REPLY)
            .await?;
        if !(200..=299).contains(&status) {
            return Err(Error::Refused(status));
        }
        reply.filter(Value::is_object).ok_or(Error::Unreadable)
    }

    /// The label among the account's latest shipments. A wrong address answers 404
    /// as well, so "not bought" needs a page that can be read and does not hold it.
    async fn latest(&self, key: &str) -> Result<Option<Label>, Error> {
        let (status, body) = self
            .send(Method::GET, LATEST, None, LIMIT, LARGEST_PAGE)
            .await?;
        if !(200..=299).contains(&status) {
            return Err(Error::Refused(status));
        }
        let body = body.ok_or(Error::Unreadable)?;
        let page = body.get("shipments").and_then(Value::as_array);
        for shipment in page.ok_or(Error::Unreadable)? {
            let shipment = shipment.is_object().then_some(shipment);
            let shipment = shipment.ok_or(Error::Unreadable)?;
            if shipment.get("reference").and_then(Value::as_str) == Some(key) {
                return label(shipment, &Value::Null, self.mode);
            }
        }
        Ok(None)
    }

    /// Ask for a label's money back, or say how an earlier request for it stands
    /// (`refundUspsShipment`).
    pub async fn refund(&self, shipment_id: &str) -> Result<Refund, Error> {
        if let Some(standing) = self.standing(shipment_id).await? {
            return Ok(standing);
        }
        let (status, body) = self.ask(Method::POST, shipment_id, "/refund").await?;
        if (200..=299).contains(&status) {
            let body = body.ok_or(Error::Unreadable)?;
            return refund(&body)?.ok_or(Error::Unreadable);
        }
        // A request that arrived twice may be refused although the first one stands.
        if let Some(standing) = self.standing(shipment_id).await? {
            return Ok(standing);
        }
        if status == 422 {
            return Ok(Refund {
                status: RefundStatus::Rejected,
                reference: None,
            });
        }
        Err(Error::Refused(status))
    }

    async fn standing(&self, shipment_id: &str) -> Result<Option<Refund>, Error> {
        let (status, body) = self.ask(Method::GET, shipment_id, "").await?;
        if !(200..=299).contains(&status) {
            return Err(Error::Refused(status));
        }
        refund(&body.ok_or(Error::Unreadable)?)
    }

    async fn ask(
        &self,
        method: Method,
        id: &str,
        action: &str,
    ) -> Result<(u16, Option<Value>), Error> {
        let id = segment(id).ok_or(Error::Unreadable)?;
        let path = format!("/shipments/{id}{action}");
        self.send(method, &path, None, LIMIT, LARGEST_REPLY).await
    }

    /// The status of the reply, and its body when that is JSON.
    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        limit: Duration,
        largest: usize,
    ) -> Result<(u16, Option<Value>), Error> {
        let mut request = self
            .client
            .request(method, format!("{}{path}", self.base))
            .basic_auth(&self.key, Some(""))
            .header("Content-Type", "application/json")
            .timeout(limit);
        if let Some(body) = body {
            request = request.body(body.to_string());
        }
        let mut reply = request.send().await.map_err(|_| Error::Unreachable)?;
        let status = reply.status().as_u16();
        if !reply.status().is_success() {
            // Nothing in a refusal is used, and it may quote an address.
            return Ok((status, None));
        }
        let mut body = Vec::new();
        while let Some(part) = reply.chunk().await.map_err(|_| Error::Unreachable)? {
            if body.len() + part.len() > largest {
                return Err(Error::Unreadable);
            }
            body.extend_from_slice(&part);
        }
        Ok((status, serde_json::from_slice(&body).ok()))
    }
}

/// A base address without its last slash.
fn address(text: &str) -> Option<String> {
    let url = Url::parse(text).ok()?;
    let here = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    let plain = url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    (plain && (url.scheme() == "https" || (url.scheme() == "http" && here)))
        .then(|| url.as_str().trim_end_matches('/').to_owned())
}

/// `encodeURIComponent`. None for an id that would name another path.
fn segment(id: &str) -> Option<String> {
    if matches!(id, "" | "." | "..") {
        return None;
    }
    let mut text = String::with_capacity(id.len());
    for byte in id.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            text.push(char::from(byte));
        } else {
            text.push_str(&format!("%{byte:02X}"));
        }
    }
    Some(text)
}

/// A field's text. None when it is absent or null, an error when it is anything else.
fn text<'a>(of: &'a Value, field: &str) -> Result<Option<&'a str>, Error> {
    match of.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        Some(_) => Err(Error::Unreadable),
    }
}

fn shipment_id(shipment: &Value) -> Result<&str, Error> {
    text(shipment, "id")?
        .filter(|id| !id.is_empty())
        .ok_or(Error::Unreadable)
}

fn mode(shipment: &Value, asked: Mode) -> Result<Mode, Error> {
    match text(shipment, "mode")? {
        Some(mode) => Mode::named(mode).ok_or(Error::Unreadable),
        None => Ok(asked),
    }
}

/// `easyPostTrackingPublicUrl`: EasyPost's own page or nothing.
fn tracking_url(shipment: &Value) -> Option<String> {
    let url = Url::parse(shipment.get("tracker")?.get("public_url")?.as_str()?).ok()?;
    let own = url.scheme() == "https"
        && url.host_str() == Some("track.easypost.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().unwrap_or_default().is_empty();
    own.then(|| url.into())
}

/// `mapPurchasedShipment`. `chosen` is the rate that was asked for, for a reply that
/// does not repeat it.
fn label(shipment: &Value, chosen: &Value, asked: Mode) -> Result<Option<Label>, Error> {
    let none = Value::Null;
    let field = |name| shipment.get(name).unwrap_or(&none);
    let (label, rate) = (field("postage_label"), field("selected_rate"));
    let of_rate = |name| text(rate, name).and_then(|own| Ok(own.or(text(chosen, name)?)));
    let amount = [rate, chosen].map(|rate| rate.get("rate").filter(|rate| !rate.is_null()));
    if label.is_null() {
        return Ok(None);
    }
    let id = shipment_id(shipment)?;
    // A label that was bought is not "none" because its tracking code is missing.
    let tracking = text(shipment, "tracking_code")?
        .filter(|code| !code.is_empty())
        .ok_or(Error::Unreadable)?;
    let document_url = match text(label, "label_pdf_url")? {
        Some(url) => Some(url),
        None => text(label, "label_url")?,
    };
    Ok(Some(Label {
        mode: mode(shipment, asked)?,
        shipment_id: id.to_owned(),
        label_id: text(label, "id")?.unwrap_or(id).to_owned(),
        rate_id: of_rate("id")?.map(str::to_owned),
        carrier: of_rate("carrier")?.unwrap_or("USPS").to_owned(),
        service: of_rate("service")?.unwrap_or("USPS").to_owned(),
        document_url: document_url
            .filter(|url| !url.is_empty())
            .ok_or(Error::Unreadable)?
            .to_owned(),
        tracking: tracking.to_owned(),
        tracking_url: tracking_url(shipment),
        amount_cents: amount[0].or(amount[1]).and_then(cents),
        currency: of_rate("currency")?.unwrap_or("USD").to_owned(),
    }))
}

/// An amount in cents, rounded as the incumbent rounds it. None for anything
/// that is not a plain decimal amount.
fn cents(amount: &Value) -> Option<i64> {
    let amount: f64 = match amount {
        Value::String(text) => {
            let text = text.trim();
            let plain = text.bytes().all(|b| b.is_ascii_digit() || b == b'.');
            plain.then(|| text.parse().ok())??
        }
        Value::Number(number) => number.as_f64()?,
        _ => return None,
    };
    let cents = (amount * 100.0).round();
    (0.0..=9_007_199_254_740_991.0)
        .contains(&cents)
        .then_some(cents as i64)
}

/// What a shipment says of its refund. None when none was asked for.
fn refund(shipment: &Value) -> Result<Option<Refund>, Error> {
    let status = match shipment.get("refund_status").and_then(Value::as_str) {
        Some("submitted") => RefundStatus::Submitted,
        Some("refunded") => RefundStatus::Refunded,
        // The carrier said no, or this label cannot be refunded at all.
        Some("rejected" | "not_applicable") => RefundStatus::Rejected,
        _ => return Ok(None),
    };
    Ok(Some(Refund {
        status,
        reference: Some(shipment_id(shipment)?.to_owned()),
    }))
}

static KEPT: OnceLock<EasyPost> = OnceLock::new();

/// Set once by the host, before the first pass that needs it. False if it was
/// already set.
pub fn keep(easypost: EasyPost) -> bool {
    KEPT.set(easypost).is_ok()
}

/// The account the host named, if any.
pub fn kept() -> Option<&'static EasyPost> {
    KEPT.get()
}
