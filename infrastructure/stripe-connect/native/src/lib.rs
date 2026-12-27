//! What native jobs ask Stripe, as `createStripeConnectMoneyMovementGateway` and, for
//! `payments`, `createStripePaymentProcessorGateway` ask it. An error never carries the
//! key, the address or anything Stripe wrote.
use reqwest::{Client, RequestBuilder, Response, Url, redirect::Policy};
use serde_json::Value;
use std::{sync::OnceLock, time::Duration};

pub mod creation;
pub mod payments;
pub mod refunds;
#[cfg(test)]
mod tests;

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

/// One Stripe account, by its secret key.
pub struct Stripe {
    client: Client,
    base: Url,
    key: String,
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
        })
    }

    /// What the platform's own balance has available in `currency`, in its minor
    /// units. A balance that names no such currency has none of it.
    pub async fn available_balance(&self, currency: &str) -> Result<i64, Error> {
        available(&self.get("/v1/balance").await?, currency).ok_or(Error::Unreadable)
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
        request
            .basic_auth(&self.key, Some(""))
            .header("Stripe-Version", VERSION)
            .send()
            .await
            .map_err(|_| Error::Unreachable)
    }
}

/// Reads a reply to its end.
async fn whole(mut reply: Response) -> Result<Value, Error> {
    let mut body = Vec::new();
    while let Some(part) = reply.chunk().await.map_err(|_| Error::Unreachable)? {
        if body.len() + part.len() > LARGEST_REPLY {
            return Err(Error::Unreadable);
        }
        body.extend_from_slice(&part);
    }
    serde_json::from_slice(&body).map_err(|_| Error::Unreadable)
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
