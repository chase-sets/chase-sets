//! What native jobs ask Stripe, as `createStripeConnectMoneyMovementGateway` and, for
//! `payments`, `createStripePaymentProcessorGateway` ask it. An error never carries the
//! key, the address or anything Stripe wrote.
use reqwest::{Client, RequestBuilder, Response, Url, redirect::Policy};
use serde_json::Value;
use std::{fmt, sync::OnceLock, time::Duration};

pub mod accounts;
pub mod creation;
pub mod disputes;
pub mod events;
pub mod methods;
pub mod onboarding;
pub mod payments;
pub mod payouts;
pub mod refunds;
pub mod setups;
#[cfg(test)]
mod tests;
pub mod webhooks;

/// `STRIPE_API_VERSION` of infrastructure/stripe-config.
pub const VERSION: &str = "2026-10-28.endive";
const LIVE: &str = "https://api.stripe.com";

/// The longest a call may take, connecting and reading its reply included. A
/// caller that holds a transaction open meanwhile must be allowed to idle longer.
pub const LIMIT: Duration = Duration::from_secs(10);

/// Far above any reply the calls below read.
const LARGEST_REPLY: usize = 1 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    /// No whole reply came within `LIMIT`.
    Unreachable,
    /// Stripe answered with this status.
    Refused(u16),
    /// The reply does not say what was asked.
    Unreadable,
}

/// What a secret key is for, by the beginning Stripe gives it: `classifyStripeKeys`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyKind {
    pub is_live: bool,
    pub is_restricted: bool,
}

/// None for a text that is no secret key of Stripe's.
pub fn key_kind(key: &str) -> Option<KeyKind> {
    let kind = |is_live, is_restricted| KeyKind {
        is_live,
        is_restricted,
    };
    [
        ("sk_test_", kind(false, false)),
        ("sk_live_", kind(true, false)),
        ("rk_test_", kind(false, true)),
        ("rk_live_", kind(true, true)),
    ]
    .into_iter()
    .find_map(|(start, kind)| key.starts_with(start).then_some(kind))
}

/// Why Stripe did not do or say something, and the incumbent's fixed name for that kind of
/// failure (`payoutReconciliationErrorCode`), which is read from Stripe's words and never
/// has them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fault {
    pub error: Error,
    pub class: String,
}

impl Fault {
    /// No whole reply came in time (`ProviderTimeoutError`).
    fn late() -> Self {
        Self {
            error: Error::Unreachable,
            class: LATE.to_owned(),
        }
    }

    /// Stripe answered with this status and error
    /// (`providerFailureCategoryFromStripeError`).
    fn refused(status: u16, error: &Value) -> Self {
        let said = ["code", "message"].map(|field| error[field].as_str().unwrap_or_default());
        let said = said.join(" ").to_lowercase();
        let named = [
            ("provider_declined", ["rejected", "rejected"]),
            ("balance_insufficient", ["balance", "insufficient"]),
            ("capability_missing", ["capability", "requirement"]),
            ("authentication", ["api key", "auth"]),
            ("configuration", ["config", "url"]),
        ];
        let named = named
            .into_iter()
            .find(|(_, words)| words.iter().any(|word| said.contains(word)));
        let category = named.map_or_else(|| category(status), |(category, _)| category);
        Self {
            error: Error::Refused(status),
            class: format!("provider:{category}:{status}"),
        }
    }
}

/// In words for the record, and none of them Stripe's own.
impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.error {
            Error::Refused(status) => write!(f, "Stripe request failed with status {status}."),
            Error::Unreachable => f.write_str("Stripe could not be reached."),
            Error::Unreadable => f.write_str("Stripe's answer could not be read."),
        }
    }
}

impl From<reqwest::Error> for Fault {
    fn from(error: reqwest::Error) -> Self {
        if error.is_timeout() {
            return Self::late();
        }
        Error::Unreachable.into()
    }
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        match error {
            Error::Refused(status) => Self::refused(status, &Value::Null),
            Error::Unreachable | Error::Unreadable => Self {
                error,
                class: "internal".to_owned(),
            },
        }
    }
}

impl From<Fault> for Error {
    fn from(fault: Fault) -> Self {
        fault.error
    }
}

const LATE: &str = "provider:timeout";

/// `providerFailureCategoryFromHttpStatus`.
fn category(status: u16) -> &'static str {
    match status {
        401 | 403 => "authentication",
        400 | 404 => "configuration",
        402 => "provider_declined",
        409 => "capability_missing",
        429 | 500.. => "provider_unavailable",
        _ => "unknown",
    }
}

/// One Stripe account, by its secret key.
pub struct Stripe {
    client: Client,
    base: Url,
    key: String,
    accounts: accounts::AccountsApi,
    connect: Option<webhooks::Secrets>,
    payments: Option<webhooks::Secrets>,
}

impl fmt::Debug for Stripe {
    /// Without the key.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Stripe").finish_non_exhaustive()
    }
}

impl Stripe {
    /// None for a key that cannot be sent, or a base other than an HTTPS origin.
    /// Plain HTTP is taken from this machine only, for a stand-in.
    pub fn new(key: &str, base: Option<&str>) -> Option<Self> {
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
            base: origin(base.unwrap_or(LIVE))?,
            key: key.to_owned(),
            accounts: accounts::AccountsApi::default(),
            connect: None,
            payments: None,
        })
    }

    /// The same account, with what its deliveries about payouts and payout accounts are signed with.
    pub fn hearing(self, connect: webhooks::Secrets) -> Self {
        Self {
            connect: Some(connect),
            ..self
        }
    }

    /// What checks a delivery about payouts and payout accounts, if that is known here.
    pub fn connect(&self) -> Option<&webhooks::Secrets> {
        self.connect.as_ref()
    }

    /// The same account, with what its deliveries about payments are signed with.
    pub fn hearing_payments(self, payments: webhooks::Secrets) -> Self {
        Self {
            payments: Some(payments),
            ..self
        }
    }

    /// What checks a delivery about payments, if that is known here.
    pub fn payments(&self) -> Option<&webhooks::Secrets> {
        self.payments.as_ref()
    }

    /// What the platform's own balance has available in `currency`, in its minor
    /// units. A balance that names no such currency has none of it.
    pub async fn available_balance(&self, currency: &str) -> Result<i64, Error> {
        available(&self.get("/v1/balance").await?, currency).ok_or(Error::Unreadable)
    }

    /// The same for a request that shows the balance, as `retrievePlatformBalance` reads it: a balance
    /// without the list, or an entry without an amount, has nothing.
    pub async fn balance_shown(&self, currency: &str) -> Result<i64, Error> {
        shown(&self.get("/v1/balance").await?, currency).ok_or(Error::Unreadable)
    }

    async fn get(&self, path: &str) -> Result<Value, Error> {
        let url = self.base.join(path).map_err(|_| Error::Unreachable)?;
        self.send(self.client.get(url)).await
    }

    /// Sends a request with the account's key and reads the whole reply.
    async fn send(&self, request: RequestBuilder) -> Result<Value, Error> {
        let reply = self.ask(request).await?;
        if !reply.status().is_success() {
            return Err(Error::Refused(reply.status().as_u16()));
        }
        whole(reply).await
    }

    /// Sends a request with the account's key. The reply, not yet read.
    async fn ask(&self, request: RequestBuilder) -> Result<Response, Error> {
        Ok(self.sent(request).await?)
    }

    /// `ask`, which also tells a reply that came too late from a lost connection.
    async fn sent(&self, request: RequestBuilder) -> Result<Response, Fault> {
        let request = request.basic_auth(&self.key, Some(""));
        Ok(request.header("Stripe-Version", VERSION).send().await?)
    }
}

/// `String.prototype.trim`: Unicode White_Space without U+0085, plus U+FEFF.
fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// Reads a reply to its end.
async fn whole(reply: Response) -> Result<Value, Error> {
    Ok(read(reply).await?)
}

/// `whole`, which also tells a reply that came too late from a lost connection.
async fn read(reply: Response) -> Result<Value, Fault> {
    read_up_to(LARGEST_REPLY, reply).await
}

/// `read` of a reply that has at most so many bytes.
async fn read_up_to(most: usize, mut reply: Response) -> Result<Value, Fault> {
    let mut body = Vec::new();
    while let Some(part) = reply.chunk().await? {
        if body.len() + part.len() > most {
            return Err(Error::Unreadable.into());
        }
        body.extend_from_slice(&part);
    }
    Ok(serde_json::from_slice(&body).map_err(|_| Error::Unreadable)?)
}

fn origin(text: &str) -> Option<Url> {
    let url = Url::parse(text).ok()?;
    let here = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    let bare = url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none();
    (bare && (url.scheme() == "https" || (url.scheme() == "http" && here))).then_some(url)
}

/// The sum of a balance's available entries in one currency. None for a balance
/// without the list, a null entry, or one in that currency without a whole amount.
fn available(balance: &Value, currency: &str) -> Option<i64> {
    let entries = balance.get("available")?.as_array()?;
    if entries.iter().any(Value::is_null) {
        return None;
    }
    entries
        .iter()
        .filter(|entry| entry.get("currency").and_then(Value::as_str) == Some(currency))
        .try_fold(0, |sum: i64, entry| {
            sum.checked_add(entry.get("amount")?.as_i64()?)
        })
}

/// The same sum for a balance as it is shown. None for no balance at all, for a list that is none, and
/// for a null entry or one in that currency whose amount is not whole.
fn shown(balance: &Value, currency: &str) -> Option<i64> {
    if balance.is_null() {
        return None;
    }
    let entries = match &balance["available"] {
        Value::Null => return Some(0),
        entries => entries.as_array()?,
    };
    entries.iter().try_fold(0, |sum: i64, entry| {
        if entry.is_null() {
            return None;
        }
        match &entry["amount"] {
            amount if entry["currency"] == currency && !amount.is_null() => {
                sum.checked_add(amount.as_i64()?)
            }
            _ => Some(sum),
        }
    })
}

static KEPT: OnceLock<Stripe> = OnceLock::new();

/// Set once by the host, before the first pass that needs it. False if it was
/// already set.
pub fn keep(stripe: Stripe) -> bool {
    KEPT.set(stripe).is_ok()
}

/// The account the host named, if any.
pub fn kept() -> Option<&'static Stripe> {
    KEPT.get()
}
