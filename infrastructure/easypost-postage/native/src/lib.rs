//! What native jobs ask EasyPost, as `createEasyPostPostageLabelProvider` asks
//! it. An error never carries the key, the address or anything EasyPost wrote.
use reqwest::{Client, Method, Url, redirect::Policy};
use serde_json::Value;
use std::{sync::OnceLock, time::Duration};

#[cfg(test)]
mod tests;

const LIVE: &str = "https://api.easypost.com/v2";

/// The longest one request may take, connecting and reading its reply included,
/// as the incumbent allows a refund.
pub const LIMIT: Duration = Duration::from_secs(15);

/// The most requests one `refund` makes: how it stands, the refund, how it stands.
pub const REFUND_REQUESTS: u32 = 3;

/// The most requests one `purchased` makes: the key, then the latest shipments.
pub const PURCHASED_REQUESTS: u32 = 2;

/// Far above any shipment EasyPost describes.
const LARGEST_REPLY: usize = 1 << 20;

/// The account's latest shipments, as many as one page holds.
const LATEST: &str = "?page_size=100";

/// Far above a page of them.
const LARGEST_PAGE: usize = 16 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    /// No whole reply came within `LIMIT`.
    Unreachable,
    /// EasyPost answered with this status.
    Refused(u16),
    /// The reply does not say what was asked.
    Unreadable,
}

impl Error {
    /// The error as a job logs it.
    pub fn code(self) -> String {
        match self {
            Self::Unreachable => "carrier-unreachable".into(),
            Self::Refused(status) => format!("carrier-refused-{status}"),
            Self::Unreadable => "carrier-unreadable".into(),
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
    pub carrier: String,
    pub document_url: String,
    pub tracking: String,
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
                label(&shipment, self.mode)
            }
            refused => Err(Error::Refused(refused)),
        }
    }

    /// The label among the account's latest shipments. A wrong address answers 404
    /// as well, so "not bought" needs a page that can be read and does not hold it.
    async fn latest(&self, key: &str) -> Result<Option<Label>, Error> {
        let (status, body) = self.send(Method::GET, LATEST, LARGEST_PAGE).await?;
        if !(200..=299).contains(&status) {
            return Err(Error::Refused(status));
        }
        let body = body.ok_or(Error::Unreadable)?;
        let page = body.get("shipments").and_then(Value::as_array);
        for shipment in page.ok_or(Error::Unreadable)? {
            let shipment = shipment.is_object().then_some(shipment);
            let shipment = shipment.ok_or(Error::Unreadable)?;
            if shipment.get("reference").and_then(Value::as_str) == Some(key) {
                return label(shipment, self.mode);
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
        self.send(method, &format!("/{id}{action}"), LARGEST_REPLY)
            .await
    }

    /// The status of the reply, and its body when that is JSON.
    async fn send(
        &self,
        method: Method,
        path: &str,
        largest: usize,
    ) -> Result<(u16, Option<Value>), Error> {
        let mut reply = self
            .client
            .request(method, format!("{}/shipments{path}", self.base))
            .basic_auth(&self.key, Some(""))
            .header("Content-Type", "application/json")
            .send()
            .await
            .map_err(|_| Error::Unreachable)?;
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

fn label(shipment: &Value, asked: Mode) -> Result<Option<Label>, Error> {
    let none = Value::Null;
    let field = |name| shipment.get(name).unwrap_or(&none);
    let (label, rate) = (field("postage_label"), field("selected_rate"));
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
    let mode = match text(shipment, "mode")? {
        Some(mode) => Mode::named(mode).ok_or(Error::Unreadable)?,
        None => asked,
    };
    Ok(Some(Label {
        mode,
        shipment_id: id.to_owned(),
        label_id: text(label, "id")?.unwrap_or(id).to_owned(),
        carrier: text(rate, "carrier")?.unwrap_or("USPS").to_owned(),
        document_url: document_url
            .filter(|url| !url.is_empty())
            .ok_or(Error::Unreadable)?
            .to_owned(),
        tracking: tracking.to_owned(),
        amount_cents: cents(rate.get("rate").unwrap_or(&none)),
        currency: text(rate, "currency")?.unwrap_or("USD").to_owned(),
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
