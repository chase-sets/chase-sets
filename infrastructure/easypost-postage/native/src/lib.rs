//! What native jobs ask EasyPost, as `createEasyPostPostageLabelProvider` asks
//! it. An error never carries the key, the address or anything EasyPost wrote. Only a
//! `Refusal` has words of EasyPost's, for the seller whose label it is.
use reqwest::{Client, Method, Url, redirect::Policy};
use serde_json::{Value, json};
use std::{sync::OnceLock, time::Duration};

pub use address::{Address, Checked, Standing};
pub use order::Order;
pub use reviewed::{Declined, Missed, Reviewed};

mod address;
pub mod choice;
pub mod document;
mod order;
mod reviewed;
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

/// The longest a `buy_reviewed` may take: its shipment, the label, and its shipment again.
pub const REVIEWED_LIMIT: Duration = PURCHASE_LIMIT.saturating_add(LIMIT);

/// The most requests one `refund` makes: how it stands, the refund, how it stands.
pub const REFUND_REQUESTS: u32 = 3;

/// The most requests one `purchased` makes: the key, then the latest shipments.
pub const PURCHASED_REQUESTS: u32 = 2;

/// Far above any shipment EasyPost describes.
const LARGEST_REPLY: usize = 1 << 20;

/// The account's latest shipments, as many as one page holds.
const LATEST: &str = "/shipments?page_size=100";

/// Why a key of the other mode buys nothing, in the incumbent's words.
pub const OTHER_MODE: &str = "The shipment is not in this postage account's mode.";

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
    /// The key is one of the other mode than the account was named with. Nothing was bought.
    OtherMode,
}

impl Error {
    /// The error as a job logs it.
    pub fn code(self) -> String {
        match self {
            Self::Unreachable => "carrier-unreachable".into(),
            Self::Refused(status) => format!("carrier-refused-{status}"),
            Self::Unreadable => "carrier-unreadable".into(),
            Self::NoRate => "carrier-no-rate".into(),
            Self::OtherMode => "carrier-other-mode".into(),
        }
    }
}

/// Why a purchase gave no label to use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unsold {
    /// It ended before the label was asked for, so nothing was bought.
    Nothing(Refusal),
    /// A label was bought, but without the insurance asked for.
    Uninsured(Bought),
    /// A label may have been bought all the same.
    Unknown(Error),
}

impl Unsold {
    /// What went wrong, whichever request it met.
    pub fn error(&self) -> Error {
        match self {
            Self::Nothing(refusal) => refusal.error,
            Self::Uninsured(_) => Error::Unreadable,
            Self::Unknown(error) => *error,
        }
    }
}

/// Once the label itself was asked for.
impl From<Error> for Unsold {
    fn from(error: Error) -> Self {
        Self::Unknown(error)
    }
}

/// What an earlier purchase came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Found {
    /// It bought no label.
    Nothing,
    Label(Label),
    /// It bought a label without the insurance asked for.
    Uninsured(Bought),
}

/// What EasyPost calls a label that was bought without the insurance asked for
/// (`boughtLabel`), so that it can be given back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bought {
    pub shipment_id: String,
    pub label_id: String,
    pub tracking: Option<String>,
}

impl Bought {
    /// A label that is not for use needs no document, and it may have no number yet.
    fn read(shipment: &Value) -> Result<Self, Error> {
        let id = shipment_id(shipment)?;
        let label = shipment.get("postage_label").unwrap_or(&Value::Null);
        let tracking = text(shipment, "tracking_code")?.filter(|code| !code.is_empty());
        Ok(Self {
            shipment_id: id.to_owned(),
            label_id: text(label, "id")?.unwrap_or(id).to_owned(),
            tracking: tracking.map(str::to_owned),
        })
    }
}

/// Why nothing was bought, as the incumbent leaves it on the shipment.
#[derive(Clone, PartialEq, Eq)]
pub struct Refusal {
    pub error: Error,
    /// The incumbent's name for the error.
    pub name: &'static str,
    /// For the seller. It can be EasyPost's own words and quote an address, so it is
    /// never logged.
    pub message: String,
}

impl std::fmt::Debug for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Refusal({:?})", self.error)
    }
}

impl Refusal {
    /// `postage_provider_error`, the name of any error that is not of a service or rate.
    pub const PROVIDER: &'static str = "postage_provider_error";
    pub const CAPABILITY: &'static str = "postage_provider_capability_failure";
    const VALIDATION: &'static str = "postage_provider_validation_failed";

    /// For a stored request that `Order::read` does not take. The incumbent names the
    /// first thing it lacks.
    pub fn unread() -> Self {
        Self::unfit("This label request is incomplete. Nothing was bought.".into())
    }

    /// For a request that is refused before EasyPost is asked.
    fn unfit(message: String) -> Self {
        Self {
            error: Error::Unreadable,
            name: Self::PROVIDER,
            message,
        }
    }

    /// No answer, or one that cannot be read.
    fn unanswered(error: Error) -> Self {
        Self {
            error,
            name: Self::PROVIDER,
            message: "EasyPost did not answer. Nothing was bought.".into(),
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

/// The label on a shipment that a purchase named before it bought (`mapBoughtShipment`).
/// It is bought whether or not EasyPost has its document or its number yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sold {
    pub mode: Mode,
    pub shipment_id: String,
    pub label_id: String,
    pub carrier: String,
    pub service: String,
    pub document_url: Option<String>,
    pub tracking: Option<String>,
    pub tracking_url: Option<String>,
    /// Its postage and its insurance. None when the postage is no exact amount.
    pub amount_cents: Option<i64>,
    pub currency: Option<String>,
    /// How a refund stands that was asked for since.
    pub refund: Option<RefundStatus>,
    /// Whether it has the insurance that was asked for.
    pub insured: bool,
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
    pub refund: Refund,
}

/// Why it is not known what became of a request for a label's money. It can be stored and logged:
/// of what EasyPost wrote it has only the code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unclear {
    pub error: Error,
    /// The status EasyPost answered with. None when no whole reply came.
    pub status: Option<u16>,
    /// EasyPost's code for a refusal, when it is one word.
    pub code: Option<String>,
}

impl Unclear {
    fn refused(status: u16, reply: Option<&Value>) -> Self {
        let error = reply.and_then(|reply| reply.get("error"));
        Self {
            error: Error::Refused(status),
            status: Some(status),
            code: error
                .and_then(|error| error.as_object()?.get("code"))
                .map(string)
                .filter(|code| is_word(code)),
        }
    }
}

impl From<Error> for Unclear {
    fn from(error: Error) -> Self {
        Self {
            error,
            status: None,
            code: None,
        }
    }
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
            base: base_address(base.unwrap_or(LIVE))?,
            key: key.to_owned(),
            mode,
        })
    }

    pub fn mode(&self) -> Mode {
        self.mode
    }

    /// The label an earlier purchase under this key bought, if it bought one
    /// (`recoverPurchasedUspsLabel`, for a label that was to have no insurance).
    pub async fn purchased(&self, key: &str) -> Result<Option<Label>, Error> {
        match self.look_up(key).await? {
            Some(shipment) => label(&shipment, &Value::Null, self.mode),
            None => Ok(None),
        }
    }

    /// What an earlier purchase under this key came to (`recoverPurchasedUspsLabel`).
    pub async fn recovered(&self, key: &str, insurance: Option<&str>) -> Result<Found, Error> {
        let Some(shipment) = self.look_up(key).await? else {
            return Ok(Found::Nothing);
        };
        if insurance.is_some_and(|asked| !order::insured(asked, &shipment)) {
            return Ok(Found::Uninsured(Bought::read(&shipment)?));
        }
        let label = label(&shipment, &Value::Null, self.mode)?;
        Ok(label.map_or(Found::Nothing, Found::Label))
    }

    /// The label on one shipment, if it was bought (`retrieveUspsShipment`). Asking buys
    /// nothing.
    pub async fn sold(&self, id: &str, insurance: Option<&str>) -> Result<Option<Sold>, Error> {
        let (status, body) = self.ask(Method::GET, id, "").await?;
        if !(200..=299).contains(&status) {
            return Err(Error::Refused(status));
        }
        sold(&body.ok_or(Error::Unreadable)?, insurance, self.mode)
    }

    /// The shipment an earlier purchase under this key bought a label for, if there is one.
    async fn look_up(&self, key: &str) -> Result<Option<Value>, Error> {
        let (status, body) = self.ask(Method::GET, key, "").await?;
        let shipment = match status {
            404 => match self.latest(key).await? {
                Some(shipment) => shipment,
                None => return Ok(None),
            },
            200..=299 => body.ok_or(Error::Unreadable)?,
            refused => return Err(Error::Refused(refused)),
        };
        // An answer that is no shipment does not say that nothing was bought.
        shipment_id(&shipment)?;
        let label = shipment.get("postage_label");
        let bought = label.is_some_and(|label| !label.is_null());
        Ok(bought.then_some(shipment))
    }

    /// Buys a label (`purchaseUspsLabel`). It asks once and never again.
    pub async fn purchase(&self, order: &Order) -> Result<Label, Unsold> {
        let (id, rate) = self.rated(order).await.map_err(Unsold::Nothing)?;
        self.buy(order, &id, &rate).await
    }

    /// A shipment for the label, by its path, and the rate it can be bought at. This
    /// buys nothing.
    async fn rated(&self, order: &Order) -> Result<(String, Value), Refusal> {
        let (shipment, rate) = self.rates(order).await?;
        // A key of the other mode than the one it was named with would buy with real money, or a label
        // nobody can use. Where EasyPost names neither mode there is nothing to compare.
        let says = shipment["mode"].as_str().and_then(Mode::named);
        if says.is_some_and(|mode| mode != self.mode) {
            return Err(Refusal {
                error: Error::OtherMode,
                name: Refusal::VALIDATION,
                message: OTHER_MODE.into(),
            });
        }
        let named = matches!(text(&rate, "id"), Ok(Some(_)));
        let id = shipment_id(&shipment).ok().and_then(segment);
        let id = id.filter(|_| named);
        let id = id.ok_or_else(|| Refusal::unanswered(Error::Unreadable))?;
        Ok((id, rate))
    }

    /// A new shipment, and its rate for the service asked for.
    async fn rates(&self, order: &Order) -> Result<(Value, Value), Refusal> {
        let body = json!({ "shipment": order.shipment });
        let sent = self.send(
            Method::POST,
            "/shipments",
            Some(&body),
            LIMIT,
            LARGEST_REPLY,
        );
        let (status, reply) = sent.await.map_err(Refusal::unanswered)?;
        if !(200..=299).contains(&status) {
            return Err(Refusal {
                error: Error::Refused(status),
                name: Refusal::PROVIDER,
                message: words(reply.as_ref()),
            });
        }
        let unreadable = || Refusal::unanswered(Error::Unreadable);
        let rated = reply.filter(Value::is_object).ok_or_else(unreadable)?;
        let rate = order.rate(&rated).map_err(|message| Refusal {
            error: Error::NoRate,
            name: Refusal::CAPABILITY,
            message,
        })?;
        let rate = rate.clone();
        Ok((rated, rate))
    }

    /// After any error a label may have been bought, and after `Uninsured` one was.
    async fn buy(&self, order: &Order, id: &str, rate: &Value) -> Result<Label, Unsold> {
        let mut body = json!({ "rate": { "id": rate["id"] } });
        if let Some(insurance) = &order.insurance {
            body["insurance"] = insurance.as_str().into();
        }
        let path = format!("/shipments/{id}/buy");
        let bought = self.post(&path, Some(&body), BUY_LIMIT).await?;
        if !order.insured(&bought) {
            return Err(Unsold::Uninsured(Bought::read(&bought)?));
        }
        let label = label(&bought, rate, self.mode)?;
        Ok(label.ok_or(Error::Unreadable)?)
    }

    /// Asks for a label's money back without reading how it stands first (`voidLabel`).
    pub async fn void(&self, shipment: &str) -> Result<Voided, Unclear> {
        let (refund, reply) = self.request_refund(shipment).await?;
        Ok(Voided {
            mode: match &reply {
                Some(reply) => mode(reply, self.mode)?,
                None => self.mode,
            },
            // An accepted request that names no status has been submitted.
            refund: refund.unwrap_or_else(|| Refund {
                status: RefundStatus::Submitted,
                reference: Some(shipment.to_owned()),
            }),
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

    /// The key's shipment among the account's latest. A wrong address answers 404
    /// as well, so "not bought" needs a page that can be read and does not hold it.
    async fn latest(&self, key: &str) -> Result<Option<Value>, Error> {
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
                return Ok(Some(shipment.clone()));
            }
        }
        Ok(None)
    }

    /// Ask for a label's money back, or say how an earlier request for it stands
    /// (`refundUspsShipment`).
    pub async fn refund(&self, shipment_id: &str) -> Result<Refund, Error> {
        let standing = self.standing(shipment_id).await;
        if let Some(standing) = standing.map_err(|unclear| unclear.error)? {
            return Ok(standing);
        }
        let asked = self.request_refund(shipment_id).await;
        let (refund, _) = asked.map_err(|unclear| unclear.error)?;
        refund.ok_or(Error::Unreadable)
    }

    /// Asks for the money back (`requestRefund`). An error unless EasyPost accepted that or
    /// clearly refused it. What it accepted comes with its reply, which need not say how the
    /// refund stands.
    async fn request_refund(
        &self,
        shipment_id: &str,
    ) -> Result<(Option<Refund>, Option<Value>), Unclear> {
        let (status, reply) = self.ask(Method::POST, shipment_id, "/refund").await?;
        if (200..=299).contains(&status) {
            return Ok((refund(status, reply.as_ref(), shipment_id)?, reply));
        }
        // A request that arrived twice may be refused although the first one stands.
        let standing = self.standing(shipment_id).await?;
        let rejected = || Refund {
            status: RefundStatus::Rejected,
            reference: None,
        };
        match standing.or_else(|| (status == 422).then(rejected)) {
            Some(refund) => Ok((Some(refund), None)),
            None => Err(Unclear::refused(status, reply.as_ref())),
        }
    }

    /// How a label's refund stands, without asking for one (`readUspsShipmentRefund`). None when EasyPost has no
    /// refund for it.
    pub async fn standing(&self, shipment_id: &str) -> Result<Option<Refund>, Unclear> {
        let (status, reply) = self.ask(Method::GET, shipment_id, "").await?;
        if !(200..=299).contains(&status) {
            return Err(Unclear::refused(status, reply.as_ref()));
        }
        refund(status, reply.as_ref(), shipment_id)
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

    /// The status of the reply, and its body when that is JSON. A refusal's body is not
    /// needed to know it is one, and may quote an address.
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
        let refused = !reply.status().is_success();
        let mut body = Vec::new();
        loop {
            match reply.chunk().await {
                Ok(None) => break,
                Ok(Some(part)) if body.len() + part.len() <= largest => {
                    body.extend_from_slice(&part);
                }
                _ if refused => return Ok((status, None)),
                Ok(Some(_)) => return Err(Error::Unreadable),
                Err(_) => return Err(Error::Unreachable),
            }
        }
        Ok((status, serde_json::from_slice(&body).ok()))
    }
}

/// What EasyPost says of a refusal (`getEasyPostErrorMessage`).
fn words(reply: Option<&Value>) -> String {
    let Some(error) = reply.and_then(|reply| reply.get("error")) else {
        return "EasyPost request failed.".into();
    };
    string(error.get("message").unwrap_or(error))
}

/// JavaScript's `String`.
fn string(of: &Value) -> String {
    match of {
        Value::String(text) => text.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(items) => {
            let items = items.iter().map(|item| match item {
                Value::Null => String::new(),
                item => string(item),
            });
            items.collect::<Vec<_>>().join(",")
        }
        plain => plain.to_string(),
    }
}

/// A base address without its last slash.
fn base_address(text: &str) -> Option<String> {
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

fn sold(shipment: &Value, insurance: Option<&str>, asked: Mode) -> Result<Option<Sold>, Error> {
    let id = shipment_id(shipment)?;
    let none = Value::Null;
    let field = |name| shipment.get(name).unwrap_or(&none);
    let (label, rate) = (field("postage_label"), field("selected_rate"));
    if label.is_null() {
        return Ok(None);
    }
    let own = |text: Option<&str>| text.map(str::to_owned);
    let document_url = match text(label, "label_pdf_url")? {
        Some(url) => Some(url),
        None => text(label, "label_url")?,
    };
    Ok(Some(Sold {
        mode: mode(shipment, asked)?,
        shipment_id: id.to_owned(),
        label_id: text(label, "id")?.unwrap_or(id).to_owned(),
        carrier: text(rate, "carrier")?.unwrap_or("USPS").to_owned(),
        service: text(rate, "service")?.unwrap_or("USPS").to_owned(),
        document_url: own(document_url),
        tracking: own(text(shipment, "tracking_code")?.filter(|code| !code.is_empty())),
        tracking_url: tracking_url(shipment),
        amount_cents: whole_price(rate.get("rate"), text(shipment, "insurance")?),
        currency: own(text(rate, "currency")?),
        refund: refund_status(shipment),
        insured: insurance.is_none_or(|asked| order::insured(asked, shipment)),
    }))
}

/// `labelCents`: a label's postage, which has to be an exact amount, and the price of
/// what it is insured for.
fn whole_price(rate: Option<&Value>, insured: Option<&str>) -> Option<i64> {
    let rate = match rate? {
        Value::String(text) => text.trim().to_owned(),
        Value::Number(number) => number.to_string(),
        _ => return None,
    };
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    let (dollars, part) = rate.split_once('.').unwrap_or((&rate, "0"));
    if dollars.is_empty() || !digits(dollars) || !matches!(part.len(), 1 | 2) || !digits(part) {
        return None;
    }
    let dollars: i64 = dollars.parse().ok()?;
    let postage = dollars.checked_mul(100)? + format!("{part:0<2}").parse::<i64>().ok()?;
    let insured = insured.and_then(|text| text.trim().parse::<f64>().ok());
    let insured = insured.map_or(0.0, |amount| (amount * 100.0).round());
    let insurance = if insured == 0.0 || !insured.is_finite() {
        0
    } else {
        ((insured / 100.0).ceil() as i64).max(100)
    };
    (postage <= 9_007_199_254_740_991).then_some(postage + insurance)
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

/// What a shipment says of its refund (`shipmentRefund`). None when it says none or a word nobody knows.
fn refund_status(shipment: &Value) -> Option<RefundStatus> {
    match shipment.get("refund_status")?.as_str()? {
        "submitted" => Some(RefundStatus::Submitted),
        "refunded" => Some(RefundStatus::Refunded),
        // The carrier said no, or this label cannot be refunded at all.
        "rejected" | "not_applicable" => Some(RefundStatus::Rejected),
        _ => None,
    }
}

/// How the refund stands by a successful reply about the shipment `asked`. None when none was
/// asked for. A reply that cannot be read, is about something else or has an unknown word is an
/// error: it does not say that there is none (`answeredRefund`).
fn refund(status: u16, reply: Option<&Value>, asked: &str) -> Result<Option<Refund>, Unclear> {
    let unread = || Unclear {
        status: Some(status),
        ..Error::Unreadable.into()
    };
    let is_about = |reply: &&Value| reply.get("id").and_then(Value::as_str) == Some(asked);
    let reply = reply.filter(is_about).ok_or_else(unread)?;
    match refund_status(reply) {
        Some(status) => Ok(Some(Refund {
            status,
            reference: Some(asked.to_owned()),
        })),
        None if reply.get("refund_status").is_none_or(Value::is_null) => Ok(None),
        None => Err(unread()),
    }
}

/// Whether a code can be stored (`loggableCode`). Anything but one word could be text, which
/// must not pass for a code.
fn is_word(code: &str) -> bool {
    let is_in_it = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.');
    (1..=80).contains(&code.len()) && code.bytes().all(is_in_it)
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
