//! How Scrydex is asked: with the key and the team of the Catalog's account, and nowhere but at its
//! own address. Each record asked for costs a credit. What fails is told without the key, the team
//! or Scrydex's own words. `providers/scrydex/adapter.ts`.
use reqwest::{
    Client, Response, Url,
    header::{ACCEPT, HeaderMap, HeaderValue, RETRY_AFTER},
    redirect::Policy,
};
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::time::{Instant, timeout_at};

pub mod account;
#[cfg(test)]
mod tests;

/// All that is asked of Scrydex is below it.
const HOST: &str = "api.scrydex.com/";
/// Far above the words of any refusal, of which only the kind is told.
const WORDS: usize = 1 << 20;

/// The Catalog's one account, by its key and its team.
#[derive(Clone)]
pub struct Scrydex {
    client: Client,
    /// How each address starts that is asked, with its last slash.
    within: String,
}

/// Why there is no whole answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unread {
    /// The address is not one of Scrydex's own. Nothing was sent.
    Unasked,
    /// It was not reached, or its answer stopped before the end.
    Cut,
    /// It was not whole in time.
    Late,
    /// It is longer than is read of it.
    Endless,
    /// It is not JSON.
    Garbled,
    Refused(Refusal),
}

/// An answer that is not a success, as it may be told.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub status: u16,
    pub code: &'static str,
    pub says: String,
    /// After how many seconds Scrydex wants to be asked again, if it said so.
    pub retry_after: Option<u64>,
}

/// The code of a refusal that says nothing of its reason. What was asked for may be unknown.
pub const FAILED: &str = "provider-request-failed";
/// The code of an account that has no credits left.
pub const EXHAUSTED: &str = "scrydex-credit-exhausted";

impl Scrydex {
    /// None for a key or a team that cannot be sent. `stand_in`, a plain HTTP address on this machine,
    /// answers for `https://host/path` at `<stand_in>/host/path`, and no other address is taken.
    pub fn new(key: &str, team: &str, stand_in: Option<&str>) -> Option<Self> {
        let secret = |value: &str| {
            let value = chase_sets_projection_runner::js::trim(value);
            let mut told = HeaderValue::from_str(value).ok()?;
            told.set_sensitive(true);
            (!value.is_empty()).then_some(told)
        };
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        headers.insert("x-api-key", secret(key)?);
        headers.insert("x-team-id", secret(team)?);
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .default_headers(headers)
            .pool_max_idle_per_host(0)
            .build();
        let base = match stand_in {
            None => "https:/".to_owned(),
            Some(address) => here(address)?,
        };
        Some(Self {
            client: client.ok()?,
            within: format!("{base}/{HOST}"),
        })
    }

    /// The JSON at `url`, of at most `longest` bytes, and how many it has. An answer that sends the
    /// client elsewhere is a refusal: the key goes nowhere else.
    pub async fn read(
        &self,
        url: &str,
        longest: usize,
        until: Instant,
    ) -> Result<(Value, usize), Unread> {
        let address = self.address(url).ok_or(Unread::Unasked)?;
        let read = async {
            let answer = self.client.get(address).send().await;
            let answer = answer.map_err(|_| Unread::Cut)?;
            let status = answer.status();
            let retry_after = retry_after(answer.headers(), now());
            if !status.is_success() {
                // A refusal whose words cannot be read is told by its status.
                let body = body(answer, WORDS).await.unwrap_or_default();
                let refusal = Refusal::of(status.as_u16(), &body, retry_after);
                return Err(Unread::Refused(refusal));
            }
            let body = body(answer, longest).await?;
            let text = body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&body);
            let value = serde_json::from_slice(text).map_err(|_| Unread::Garbled)?;
            Ok((value, body.len()))
        };
        timeout_at(until, read).await.unwrap_or(Err(Unread::Late))
    }

    fn address(&self, url: &str) -> Option<Url> {
        let url = Url::parse(url).ok().filter(is_plain)?;
        let page = url.as_str().strip_prefix("https://")?.strip_prefix(HOST)?;
        Url::parse(&format!("{}{page}", self.within)).ok()
    }
}

impl Refusal {
    /// `scrydexTransportError`
    fn of(status: u16, body: &[u8], retry_after: Option<u64>) -> Self {
        let speaks_of_credits = || {
            let sent = serde_json::from_slice::<Value>(body);
            sent.is_ok_and(|sent| sent.to_string().to_lowercase().contains("credit"))
        };
        let (code, says) = match status {
            401 => (
                "credential-invalid",
                "Scrydex rejected the redacted API credentials with HTTP 401.".to_owned(),
            ),
            403 => (
                "adapter-authentication-failed",
                "Scrydex denied access with HTTP 403; verify redacted team, key, and plan readiness."
                    .to_owned(),
            ),
            429 => (
                "provider-rate-limited",
                "Scrydex rate-limited the request with HTTP 429.".to_owned(),
            ),
            _ if status == 402 || speaks_of_credits() => (
                EXHAUSTED,
                "Scrydex reported credit exhaustion or payment-required state; provider details are redacted."
                    .to_owned(),
            ),
            500.. => (
                "provider-degraded",
                format!("Scrydex provider appears degraded with HTTP {status}."),
            ),
            _ => (
                FAILED,
                format!(
                    "Scrydex request failed with HTTP {status}; provider response body is redacted."
                ),
            ),
        };
        Self {
            status,
            code,
            says,
            retry_after,
        }
    }

    /// Whether it may be that Scrydex does not know what it was asked for. An answer that sends the client
    /// elsewhere says nothing of that. `isScrydexMissingExpansionDetailError`
    pub fn may_be_unknown(&self) -> bool {
        self.code == FAILED && self.status >= 400
    }
}

/// `Date.now()`
fn now() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| since.as_millis() as i64)
}

/// Whether an address carries no name or password.
fn is_plain(url: &Url) -> bool {
    url.username().is_empty() && url.password().is_none()
}

/// The address of a stand-in without its last slash.
fn here(address: &str) -> Option<String> {
    let url = Url::parse(address).ok().filter(is_plain)?;
    let is_here = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    (is_here && url.scheme() == "http" && url.query().is_none() && url.fragment().is_none())
        .then(|| url.as_str().trim_end_matches('/').to_owned())
}

async fn body(mut answer: Response, longest: usize) -> Result<Vec<u8>, Unread> {
    let mut body = Vec::new();
    while let Some(part) = answer.chunk().await.map_err(|_| Unread::Cut)? {
        if part.len() > longest - body.len() {
            return Err(Unread::Endless);
        }
        body.extend_from_slice(&part);
    }
    Ok(body)
}

/// `retryAfterSecondsFromHeader`, of a number or of a date as HTTP writes one.
fn retry_after(headers: &HeaderMap, now: i64) -> Option<u64> {
    let text = headers.get(RETRY_AFTER)?.to_str().ok()?.trim();
    let seconds = text.parse::<f64>().ok().filter(|of| of.is_finite());
    if let Some(seconds) = seconds.filter(|seconds| *seconds >= 0.0) {
        return Some(seconds as u64);
    }
    let at = chrono::DateTime::parse_from_rfc2822(text).ok()?;
    let left = u64::try_from(at.timestamp_millis() - now).unwrap_or_default();
    Some(left.div_ceil(1000))
}
