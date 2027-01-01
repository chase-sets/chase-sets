//! What Scrydex says of the account's credits: `getScrydexUsageReadiness` and `scrydexTransportError`
//! of `providers/scrydex/adapter.ts`. An outcome never carries the key, the team or what Scrydex wrote. And
//! how many cards a set has: `acquireScrydexPageOneCount` there.

use catalog_control_plane_readiness::scrydex_usage_cache::{CheckedUsage, CompletedUsage};
use catalog_scope_sync_count_quote::{CountAttemptFailure, CountPageResponse, ScrydexCountRequest};
use chase_sets_catalog_api::dates;
use chase_sets_projection_runner::{js, time};
use reqwest::{
    Client, Response, Url,
    header::{ACCEPT, HeaderMap, HeaderValue, RETRY_AFTER},
    redirect::Policy,
};
use serde_json::{Value, value::RawValue};
use std::time::Duration;

const LIVE: &str = "https://api.scrydex.com/account/v1";
/// What an account's address ends with, and a game's in its place.
const ACCOUNT: &str = "/account/v1";
const ONE_PIECE: &str = "/onepiece/v1/";
const LORCANA: &str = "/lorcana/v1/";

/// The longest one request may take, connecting and reading its reply included. The host ends a read
/// after 30 seconds.
const LONGEST: Duration = Duration::from_secs(20);

/// The longest that a set is waited for.
const LONGEST_COUNT: Duration = Duration::from_secs(30);

/// Far above what is told of an account.
const LARGEST: usize = 1 << 20;
/// Far above 250 cards with what is asked of them.
const LARGEST_PAGE: usize = 1 << 24;

const EXHAUSTED: &str = "scrydex-credit-exhausted";
/// What is told of an account without credits beside why the request was refused.
pub const NO_CREDITS: &str = "Scrydex account credits appear exhausted; imports should remain stopped until operators review plan and overage posture.";
const FAILED: &str =
    "Scrydex account usage check failed before returning redacted credit evidence.";

/// One account, by its key and its team.
pub struct Scrydex {
    client: Client,
    usage: Url,
    /// Where each game is asked.
    games: String,
}

/// How a check ended, and after how many seconds Scrydex wants to be asked again if it said so.
pub struct Outcome {
    pub usage: CompletedUsage,
    pub retry_after: Option<u64>,
}

impl Scrydex {
    /// None for a key or team that cannot be sent. `stand_in` is a plain HTTP address on this machine to
    /// ask instead, and no other address is taken.
    pub fn new(key: &str, team: &str, stand_in: Option<&str>) -> Option<Self> {
        let secret = |value: &str| {
            let value = js::trim(value);
            let mut told = HeaderValue::from_str(value).ok()?;
            told.set_sensitive(true);
            (!value.is_empty()).then_some(told)
        };
        let base = match stand_in {
            None => LIVE.to_owned(),
            Some(address) => here(address)?,
        };
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        headers.insert("x-api-key", secret(key)?);
        headers.insert("x-team-id", secret(team)?);
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .default_headers(headers)
            .timeout(LONGEST)
            .pool_max_idle_per_host(0)
            .build();
        Some(Self {
            client: client.ok()?,
            usage: Url::parse(&format!("{base}/usage")).ok()?,
            games: base.strip_suffix(ACCOUNT).unwrap_or(&base).to_owned(),
        })
    }

    pub async fn check(&self) -> Outcome {
        let Ok(reply) = self.client.get(self.usage.clone()).send().await else {
            return failed();
        };
        let status = reply.status();
        let retry_after = retry_after(reply.headers(), dates::now());
        let body = body(reply, LARGEST).await.ok().flatten();
        if !status.is_success() {
            // A refusal whose words cannot be read is told by its status.
            let body = body.and_then(|body| serde_json::from_slice(&body).ok());
            return refused(status.as_u16(), body.as_ref(), retry_after);
        }
        let Some(body) = body.and_then(|body| serde_json::from_slice::<Value>(&body).ok()) else {
            return failed();
        };
        let Some(observed_at) = time::iso(dates::now()) else {
            return failed();
        };
        let checked = CheckedUsage::from_scrydex_response(&body, dates::now(), observed_at);
        Outcome {
            usage: CompletedUsage::Checked(checked),
            retry_after: None,
        }
    }
}

impl Scrydex {
    /// The first page of a set, which says how many cards it has. It is paid for whatever comes of it, so it is
    /// asked for once.
    pub async fn page(
        &self,
        domain: &str,
        request: &ScrydexCountRequest,
    ) -> Result<CountPageResponse, CountAttemptFailure> {
        use CountAttemptFailure::{Definitive, Uncertain};
        let game = match domain {
            "one-piece" => ONE_PIECE,
            "lorcana" => LORCANA,
            _ => return Err(Definitive),
        };
        let address = format!("{}{game}{}", self.games, request.path());
        let mut address = Url::parse(&address).map_err(|_| Definitive)?;
        address.query_pairs_mut().extend_pairs(request.query());
        // Without a reply nobody knows whether the request arrived.
        let asked = self.client.get(address).timeout(LONGEST_COUNT).send();
        let reply = asked.await.map_err(|_| Uncertain)?;
        if !reply.status().is_success() {
            return Err(Definitive);
        }
        let body = body(reply, LARGEST_PAGE).await.map_err(|_| Uncertain)?;
        let body = body.ok_or(Definitive)?;
        let body = String::from_utf8_lossy(&body);
        let body = body.strip_prefix('\u{feff}').unwrap_or(&body).to_owned();
        Ok(CountPageResponse {
            body: RawValue::from_string(body).map_err(|_| Definitive)?,
            observed_unix_ms: dates::now(),
        })
    }
}

/// The address of a stand-in without its last slash.
fn here(address: &str) -> Option<String> {
    let url = Url::parse(address).ok()?;
    let is_here = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    let is_plain = url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    (is_here && is_plain && url.scheme() == "http")
        .then(|| url.as_str().trim_end_matches('/').to_owned())
}

/// None for a reply of more than `most` bytes.
async fn body(mut reply: Response, most: usize) -> Result<Option<Vec<u8>>, reqwest::Error> {
    let mut body = Vec::new();
    while let Some(part) = reply.chunk().await? {
        if part.len() > most - body.len() {
            return Ok(None);
        }
        body.extend_from_slice(&part);
    }
    Ok(Some(body))
}

fn failed() -> Outcome {
    unavailable("provider-degraded", FAILED.to_owned(), None)
}

fn unavailable(code: &str, says: String, retry_after: Option<u64>) -> Outcome {
    Outcome {
        usage: CompletedUsage::Unavailable {
            code: Some(code.to_owned()),
            degraded_diagnostic: Some(says),
            credit_diagnostic: (code == EXHAUSTED).then(|| NO_CREDITS.to_owned()),
        },
        retry_after,
    }
}

fn refused(status: u16, body: Option<&Value>, retry_after: Option<u64>) -> Outcome {
    let speaks_of_credits =
        || body.is_some_and(|body| body.to_string().to_lowercase().contains("credit"));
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
        402 => (EXHAUSTED, exhausted()),
        _ if speaks_of_credits() => (EXHAUSTED, exhausted()),
        500.. => (
            "provider-degraded",
            format!("Scrydex provider appears degraded with HTTP {status}."),
        ),
        _ => (
            "provider-request-failed",
            format!(
                "Scrydex request failed with HTTP {status}; provider response body is redacted."
            ),
        ),
    };
    unavailable(code, says, retry_after)
}

fn exhausted() -> String {
    "Scrydex reported credit exhaustion or payment-required state; provider details are redacted."
        .to_owned()
}

/// `retryAfterSecondsFromHeader`, of a number or of a date as HTTP writes one.
fn retry_after(headers: &HeaderMap, now: i64) -> Option<u64> {
    let text = js::trim(headers.get(RETRY_AFTER)?.to_str().ok()?);
    let seconds = text
        .parse()
        .ok()
        .filter(|seconds: &f64| seconds.is_finite());
    if let Some(seconds) = seconds.filter(|seconds| *seconds >= 0.0) {
        return Some(seconds as u64);
    }
    let at = chrono::DateTime::parse_from_rfc2822(text).ok()?;
    let left = u64::try_from(at.timestamp_millis() - now).unwrap_or_default();
    Some(left.div_ceil(1000))
}

#[cfg(test)]
mod tests;
