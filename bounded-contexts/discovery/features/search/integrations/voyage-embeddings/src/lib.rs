//! What native processes ask Voyage, as `createVoyageEmbeddingProvider` asks it. An error
//! never carries the key, a text or anything Voyage wrote.
use reqwest::{
    Client, Url,
    header::{CONTENT_TYPE, HeaderMap, RETRY_AFTER},
    redirect::Policy,
};
use serde::Serialize;
use serde_json::Value;
use std::{
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[cfg(test)]
mod tests;

const LIVE: &str = "https://api.voyageai.com/v1/embeddings";

/// How many numbers an embedding has.
pub const DIMENSIONS: usize = 1024;

/// The most `Settings::timeout` may be: one such request, and what comes before and
/// after it, still fits the minute a native pass has.
pub const LONGEST_REQUEST: Duration = Duration::from_secs(45);

/// Voyage takes no more texts than this in one request.
const LARGEST_BATCH: usize = 1000;
/// Far above what Voyage writes for one number, and for everything that is not one.
const NUMBER: usize = 64;
const REST: usize = 1 << 16;

/// For what is searched for: how many connections are kept for the next question, and for how long.
const KEPT_CONNECTIONS: usize = 4;
const KEPT_FOR: Duration = Duration::from_secs(30);

/// The incumbent's `VOYAGE_EMBEDDING_*` settings, with its defaults.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settings {
    pub model: String,
    /// The most texts one request carries.
    pub batch: usize,
    /// The longest one request may take, connecting and reading its reply included.
    pub timeout: Duration,
    /// The most requests made for one batch.
    pub attempts: u32,
    pub backoff: Duration,
    pub longest_backoff: Duration,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            model: "voyage-4-lite".to_owned(),
            batch: 128,
            timeout: Duration::from_secs(15),
            attempts: 4,
            backoff: Duration::from_millis(500),
            longest_backoff: Duration::from_secs(10),
        }
    }
}

impl Settings {
    /// The model's name goes into logs, so it is a plain one.
    fn valid(&self) -> bool {
        (1..=96).contains(&self.model.len())
            && self
                .model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && (1..=LARGEST_BATCH).contains(&self.batch)
            && self.timeout > Duration::ZERO
            && self.timeout <= LONGEST_REQUEST
            && self.attempts > 0
            && self.backoff > Duration::ZERO
            && self.longest_backoff > Duration::ZERO
    }

    /// How long to wait after request number `attempt`, from 1, failed: twice as long
    /// each time, and no less than Voyage asked for.
    pub fn wait(&self, attempt: u32, error: Error) -> Duration {
        let doubled = 2_u32.saturating_pow(attempt.saturating_sub(1));
        let backoff = self.backoff.saturating_mul(doubled);
        let asked = match error {
            Error::Refused { after, .. } => after.unwrap_or_default(),
            _ => Duration::ZERO,
        };
        backoff.min(self.longest_backoff).max(asked)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    /// No whole reply came in time.
    Unreachable,
    /// Voyage answered with this status, and perhaps how long to leave it alone.
    Refused {
        status: u16,
        after: Option<Duration>,
    },
    /// The reply is not JSON.
    Garbled,
    /// The reply is not one usable vector for each text.
    Unreadable,
}

impl Error {
    /// Whether the same request may be answered when it is sent again.
    pub fn passing(self) -> bool {
        match self {
            Self::Unreachable | Self::Garbled => true,
            Self::Refused { status, .. } => matches!(status, 408 | 429 | 500..),
            Self::Unreadable => false,
        }
    }
}

/// What came back for one batch.
#[derive(Debug, Clone, PartialEq)]
pub struct Embeddings {
    /// One vector for each text, in the texts' order, of `DIMENSIONS` numbers and
    /// length 1.
    pub vectors: Vec<Vec<f64>>,
    /// The tokens Voyage charges for, or 0 when it does not say.
    pub tokens: u64,
}

/// The request's body, with its keys in the incumbent's order.
#[derive(Serialize)]
struct Ask<'a> {
    input: &'a [&'a str],
    model: &'a str,
    input_type: &'static str,
    output_dimension: usize,
    output_dtype: &'static str,
}

/// One Voyage account, by its API key.
pub struct Voyage {
    client: Client,
    endpoint: Url,
    key: String,
    settings: Settings,
}

impl Voyage {
    /// None for a key that cannot be sent, settings that are not usable, or an
    /// endpoint that is not a plain HTTPS address. Plain HTTP is taken from this
    /// machine only, for a stand-in.
    pub fn new(key: &str, endpoint: Option<&str>, settings: Settings) -> Option<Self> {
        Self::keeping(0, key, endpoint, settings)
    }

    /// For [`Voyage::query`]. Somebody waits for the answer, so connections are kept: it does not
    /// pay for a new one each time. How long to wait is the caller's to say. `stand_in` is an
    /// address on this machine to ask instead of Voyage, and no other address is taken.
    pub fn for_queries(key: &str, stand_in: Option<&str>, model: &str) -> Option<Self> {
        if stand_in.is_some_and(|address| !address.starts_with("http://")) {
            return None;
        }
        let settings = Settings {
            model: model.to_owned(),
            timeout: LONGEST_REQUEST,
            attempts: 1,
            ..Settings::default()
        };
        Self::keeping(KEPT_CONNECTIONS, key, stand_in, settings)
    }

    fn keeping(
        connections: usize,
        key: &str,
        endpoint: Option<&str>,
        settings: Settings,
    ) -> Option<Self> {
        let key = key.trim();
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic()) || !settings.valid() {
            return None;
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .pool_max_idle_per_host(connections)
            .pool_idle_timeout(KEPT_FOR)
            .build()
            .ok()?;
        Some(Self {
            client,
            endpoint: address(endpoint.unwrap_or(LIVE))?,
            key: key.to_owned(),
            settings,
        })
    }

    pub fn settings(&self) -> &Settings {
        &self.settings
    }

    /// The embeddings of `texts` as documents, by one request (`requestBatch`).
    pub async fn documents(&self, texts: &[&str]) -> Result<Embeddings, Error> {
        self.embed(texts, "document").await
    }

    /// The embedding of what somebody searches for, by one request.
    pub async fn query(&self, text: &str) -> Result<Vec<f64>, Error> {
        let mut told = self.embed(&[text], "query").await?;
        told.vectors.pop().ok_or(Error::Unreadable)
    }

    async fn embed(&self, texts: &[&str], input_type: &'static str) -> Result<Embeddings, Error> {
        let ask = Ask {
            input: texts,
            model: &self.settings.model,
            input_type,
            output_dimension: DIMENSIONS,
            output_dtype: "float",
        };
        let mut reply = self
            .client
            .post(self.endpoint.clone())
            .bearer_auth(&self.key)
            .header(CONTENT_TYPE, "application/json")
            .timeout(self.settings.timeout)
            .body(serde_json::to_vec(&ask).map_err(|_| Error::Unreadable)?)
            .send()
            .await
            .map_err(|_| Error::Unreachable)?;
        if !reply.status().is_success() {
            // Nothing in a refusal's body is used, and it may quote a text.
            return Err(Error::Refused {
                status: reply.status().as_u16(),
                after: retry_after(reply.headers()),
            });
        }
        let most = texts.len() * DIMENSIONS * NUMBER + REST;
        let mut body = Vec::new();
        while let Some(part) = reply.chunk().await.map_err(|_| Error::Unreachable)? {
            if body.len() + part.len() > most {
                return Err(Error::Unreadable);
            }
            body.extend_from_slice(&part);
        }
        let body = serde_json::from_slice(&body).map_err(|_| Error::Garbled)?;
        read(&body, texts.len()).ok_or(Error::Unreadable)
    }
}

fn address(text: &str) -> Option<Url> {
    let url = Url::parse(text).ok()?;
    let here = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    let plain = url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    (plain && (url.scheme() == "https" || (url.scheme() == "http" && here))).then_some(url)
}

/// `Retry-After` in either of its forms (`parseRetryAfter`).
fn retry_after(headers: &HeaderMap) -> Option<Duration> {
    let text = headers.get(RETRY_AFTER)?.to_str().ok()?.trim();
    let seconds = text.parse().ok().filter(|s: &f64| s.is_finite());
    if let Some(seconds) = seconds.filter(|s| *s >= 0.0) {
        return Some(Duration::from_millis((seconds * 1000.0).ceil() as u64));
    }
    let at = chrono::DateTime::parse_from_rfc2822(text).ok()?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    let at = Duration::from_millis(u64::try_from(at.timestamp_millis()).unwrap_or_default());
    Some(at.saturating_sub(now))
}

/// `parseVoyageResponse` and `normalizeVector`: the vectors in the order of their
/// `index`, or as they came when that is not a whole number.
fn read(reply: &Value, asked: usize) -> Option<Embeddings> {
    let data = reply.get("data")?.as_array().filter(|d| d.len() == asked)?;
    let mut entries = data
        .iter()
        .enumerate()
        .map(|(at, entry)| {
            let vector = entry.get("embedding")?.as_array()?;
            let numbers: Option<Vec<_>> = vector.iter().map(Value::as_f64).collect();
            let index = entry.get("index").and_then(Value::as_f64);
            let index = index.filter(|index| index.fract() == 0.0);
            Some((index.unwrap_or(at as f64), unit(numbers?)?))
        })
        .collect::<Option<Vec<_>>>()?;
    entries.sort_by(|(a, _), (b, _)| a.partial_cmp(b).expect("a JSON number is not NaN"));
    let tokens = reply
        .get("usage")
        .and_then(|usage| usage.get("total_tokens"));
    Some(Embeddings {
        vectors: entries.into_iter().map(|(_, vector)| vector).collect(),
        tokens: tokens.and_then(Value::as_f64).unwrap_or_default() as u64,
    })
}

/// The vector scaled to length 1. None when it is not one of `DIMENSIONS` finite
/// numbers or has no direction.
fn unit(vector: Vec<f64>) -> Option<Vec<f64>> {
    let length = vector.iter().fold(0.0, |sum, n| sum + n * n).sqrt();
    let usable = vector.len() == DIMENSIONS && length.is_finite() && length != 0.0;
    usable.then(|| vector.iter().map(|n| n / length).collect())
}

static KEPT: OnceLock<Voyage> = OnceLock::new();

/// Set once by the host, before the first pass that needs it. False if it was
/// already set.
pub fn keep(voyage: Voyage) -> bool {
    KEPT.set(voyage).is_ok()
}

/// The account the host named, if any.
pub fn kept() -> Option<&'static Voyage> {
    KEPT.get()
}
