//! How a provider's pages are read. A list that cannot be read gives the text its run
//! then records, which never quotes the answer.
use crate::sources::Source;
use chase_sets_projection_runner::time::{Parsed, parse};
use reqwest::{
    Client, Response, Url,
    header::{ACCEPT, HeaderMap, HeaderValue, RETRY_AFTER},
    redirect::Policy,
};
use std::{
    error::Error,
    io,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    task::JoinSet,
    time::{Instant, timeout, timeout_at},
};

#[cfg(test)]
mod tests;

/// Who asks, as Scryfall's and YGOPRODeck's adapters say it.
const AGENT: &str = "ChaseSetsCatalogValidation/1.0 (engineering-validation; https://github.com/chase-sets/chase-sets)";
const ACCEPTED: &str = "application/json;q=0.9,*/*;q=0.8";

/// As long as `fetch` takes to connect. Nothing else has a limit of the client's own,
/// so a request that times out inside it did not connect.
const CONNECTING: Duration = Duration::from_secs(10);
/// As many as `fetch` follows.
const REDIRECTS: usize = 20;
/// `retryDelayMs` of Scryfall's adapter.
const AGAIN_AFTER: Duration = Duration::from_millis(100);

/// The most bytes a worker reads of a list. GitHub, which keeps the longest, takes no file of
/// 100 MB.
const LONGEST_LIST: usize = 128 << 20;
/// Hundreds of pages are held at once.
const LONGEST_PAGE: usize = 1 << 20;

/// How many English pages are asked for at once, and how long each may take.
const PAGES: usize = 8;
const PAGE: Duration = Duration::from_secs(5);

/// The providers, or a stand-in on this machine for all of them.
#[derive(Clone)]
pub struct Providers {
    client: Client,
    stand_in: Option<String>,
    /// The most bytes read of a list.
    longest_list: usize,
    /// How each address starts that is asked, whoever named it.
    within: String,
}

/// Why there is no whole answer. A code is the one Node gives such a failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unread {
    /// It is not asked for at a plain HTTPS address, or not where these may be asked.
    Unasked,
    Unreached(Option<&'static str>),
    /// The status, and how long the provider asks to be left alone.
    Refused(u16, Duration),
    /// It stopped before its end. The status is the one it began with.
    Cut(u16, Option<&'static str>),
    /// It is longer than is read of it.
    Endless,
    /// It was not whole in time.
    Late,
}

impl Providers {
    /// `stand_in` answers for `https://host/path` at `<stand_in>/host/path`. None where
    /// it is not a plain HTTP address of this machine.
    pub fn new(stand_in: Option<&str>) -> Option<Self> {
        Self::below("https://", stand_in)
    }

    /// `new` for what is found below `place`, an `https://host/` with its last slash, and
    /// nothing else.
    pub fn below(place: &str, stand_in: Option<&str>) -> Option<Self> {
        let place = place.strip_prefix("https://")?;
        let stand_in = match stand_in {
            None => None,
            Some(base) => Some(here(base)?),
        };
        let base = stand_in.as_deref().unwrap_or("https:/");
        let within = format!("{base}/{place}");
        // An answer may send the client on only to where it would have asked.
        let own = within.clone();
        let redirects = Policy::custom(move |attempt| {
            let known = attempt.url().as_str().starts_with(&own);
            if known && plain(attempt.url()) && attempt.previous().len() <= REDIRECTS {
                attempt.follow()
            } else {
                // Its status is then the answer.
                attempt.stop()
            }
        });
        let client = Client::builder()
            .no_proxy()
            .user_agent(AGENT)
            .default_headers(HeaderMap::from_iter([(
                ACCEPT,
                HeaderValue::from_static(ACCEPTED),
            )]))
            .connect_timeout(CONNECTING)
            .pool_idle_timeout(Duration::from_secs(5))
            .redirect(redirects)
            .build()
            .ok()?;
        Some(Self {
            client,
            stand_in,
            longest_list: LONGEST_LIST,
            within,
        })
    }

    /// Reads at most `bytes` of a list, for a process with less room than a worker.
    pub fn with_lists_of(mut self, bytes: usize) -> Self {
        self.longest_list = bytes;
        self
    }

    /// The list at `url`, read by `until`, which is `limit` after its provider was first
    /// asked.
    pub async fn list(
        &self,
        source: Source,
        url: &str,
        until: Instant,
        limit: Duration,
    ) -> Result<Vec<u8>, String> {
        let again = |code| source.again(code);
        let read = self.read(url, self.longest_list, until, again).await;
        read.map(|(_, body)| body).map_err(|unread| match unread {
            Unread::Unasked => source.unasked(),
            Unread::Unreached(code) => source.unreached(code),
            Unread::Refused(status, _) => source.refused(status, url),
            Unread::Cut(_, code) => source.cut(code),
            Unread::Endless => source.endless(),
            Unread::Late => source.late(limit),
        })
    }

    /// The status and the whole body at `url`, of at most `longest` bytes, read by `until`.
    /// Where it was not reached and `again` takes the code of that, it is asked once more.
    pub async fn read(
        &self,
        url: &str,
        longest: usize,
        until: Instant,
        again: impl Fn(Option<&'static str>) -> bool,
    ) -> Result<(u16, Vec<u8>), Unread> {
        let address = self.address(url).ok_or(Unread::Unasked)?;
        let read = async {
            let answer = match self.answer(&address).await {
                Err(Unread::Unreached(code)) if again(code) => {
                    tokio::time::sleep(AGAIN_AFTER).await;
                    self.answer(&address).await?
                }
                answer => answer?,
            };
            let status = answer.status().as_u16();
            Ok((status, body(answer, longest).await?))
        };
        let read = timeout_at(until, read).await;
        read.unwrap_or(Err(Unread::Late))
    }

    /// The pages at `urls`, in their order. None for one that could not be read by
    /// `until`: its list goes without it.
    pub async fn pages(&self, urls: Vec<String>, until: Instant) -> Vec<Option<Vec<u8>>> {
        let mut pages = vec![None; urls.len()];
        let mut waiting = urls.into_iter().enumerate();
        let mut asked = JoinSet::new();
        loop {
            while asked.len() < PAGES {
                let Some((at, url)) = waiting.next() else {
                    break;
                };
                let providers = self.clone();
                asked.spawn(async move { (at, providers.page(&url).await) });
            }
            match timeout_at(until, asked.join_next()).await {
                Ok(Some(Ok((at, page)))) => pages[at] = page,
                Ok(Some(Err(_))) => {}
                // Those still being asked for end with the set.
                Ok(None) | Err(_) => return pages,
            }
        }
    }

    async fn page(&self, url: &str) -> Option<Vec<u8>> {
        let address = self.address(url)?;
        let read = async { body(self.answer(&address).await?, LONGEST_PAGE).await };
        timeout(PAGE, read).await.ok()?.ok()
    }

    /// Where a page is asked for. None for anything but a plain HTTPS address of theirs.
    fn address(&self, url: &str) -> Option<Url> {
        let url = Url::parse(url).ok().filter(plain)?;
        let page = url.as_str().strip_prefix("https://")?;
        let address = match &self.stand_in {
            Some(base) => Url::parse(&format!("{base}/{page}")).ok()?,
            None => url,
        };
        address
            .as_str()
            .starts_with(&self.within)
            .then_some(address)
    }

    async fn answer(&self, address: &Url) -> Result<Response, Unread> {
        let answer = self.client.get(address.clone()).send().await;
        let answer = answer.map_err(|error| Unread::Unreached(code(&error)))?;
        if answer.status().is_success() {
            Ok(answer)
        } else {
            let pause = asked_pause(answer.headers());
            Err(Unread::Refused(answer.status().as_u16(), pause))
        }
    }
}

async fn body(mut answer: Response, longest: usize) -> Result<Vec<u8>, Unread> {
    let status = answer.status().as_u16();
    let mut body = Vec::new();
    loop {
        match answer.chunk().await {
            Ok(Some(part)) if part.len() > longest - body.len() => return Err(Unread::Endless),
            Ok(Some(part)) => body.extend_from_slice(&part),
            Ok(None) => return Ok(body),
            Err(error) => return Err(Unread::Cut(status, code(&error))),
        }
    }
}

/// `Retry-After`, a number of seconds or a date. No time for what says neither.
fn asked_pause(headers: &HeaderMap) -> Duration {
    let said = headers.get(RETRY_AFTER).and_then(|said| said.to_str().ok());
    let said = said.unwrap_or_default().trim();
    if !said.is_empty() && said.bytes().all(|sign| sign.is_ascii_digit()) {
        return Duration::from_secs(said.parse().unwrap_or(u64::MAX));
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    date(said)
        .unwrap_or_default()
        .saturating_sub(now.unwrap_or_default())
}

/// The time since 1970 of a date as HTTP writes it, `Sun, 06 Nov 1994 08:49:37 GMT`.
fn date(said: &str) -> Option<Duration> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let parts: Vec<&str> = said.split(' ').collect();
    let [_, day, month, year, time, "GMT"] = parts[..] else {
        return None;
    };
    let month = 1 + MONTHS.iter().position(|name| *name == month)?;
    match parse(&format!("{year}-{month:02}-{day}T{time}Z")) {
        Parsed::Ms(ms) => u64::try_from(ms).ok().map(Duration::from_millis),
        Parsed::NaN | Parsed::Unknown => None,
    }
}

/// Whether an address carries no name or password.
fn plain(url: &Url) -> bool {
    url.username().is_empty() && url.password().is_none()
}

/// The address of a stand-in without its last slash.
fn here(base: &str) -> Option<String> {
    let url = Url::parse(base).ok().filter(plain)?;
    let here = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    (here && url.scheme() == "http" && url.query().is_none() && url.fragment().is_none())
        .then(|| url.as_str().trim_end_matches('/').to_owned())
}

/// The code Node gives such a failure. None for one it gives none, and for a refused
/// certificate, which it names more closely.
fn code(error: &reqwest::Error) -> Option<&'static str> {
    if error.is_timeout() {
        return Some("UND_ERR_CONNECT_TIMEOUT");
    }
    let mut cause: Option<&(dyn Error + 'static)> = error.source();
    while let Some(error) = cause {
        let code = match error.downcast_ref::<io::Error>() {
            Some(error) => system(error),
            // Hyper's words for a connection that ends before its answer begins.
            None => (error.to_string() == "connection closed before message completed")
                .then_some("UND_ERR_SOCKET"),
        };
        if code.is_some() {
            return code;
        }
        cause = error.source();
    }
    None
}

fn system(error: &io::Error) -> Option<&'static str> {
    Some(match error.kind() {
        io::ErrorKind::ConnectionRefused => "ECONNREFUSED",
        io::ErrorKind::ConnectionReset => "ECONNRESET",
        io::ErrorKind::BrokenPipe => "EPIPE",
        io::ErrorKind::TimedOut => "ETIMEDOUT",
        // An answer shorter than it said.
        io::ErrorKind::UnexpectedEof => "UND_ERR_SOCKET",
        _ => {
            let says = error.to_string();
            let why = says.strip_prefix("failed to lookup address information: ")?;
            // In glibc's words and in musl's.
            match why {
                "Temporary failure in name resolution" | "Try again" => "EAI_AGAIN",
                _ => "ENOTFOUND",
            }
        }
    })
}
