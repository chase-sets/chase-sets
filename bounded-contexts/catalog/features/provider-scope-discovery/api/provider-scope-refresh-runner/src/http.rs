//! How a provider's pages are read. A list that cannot be read gives the text its run
//! then records, which never quotes the answer.
use crate::sources::Source;
use reqwest::{
    Client, Response, Url,
    header::{ACCEPT, HeaderMap, HeaderValue},
    redirect::Policy,
};
use std::{error::Error, io, time::Duration};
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

/// The most bytes read of a list. GitHub, which keeps the longest, takes no file of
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
}

/// Why there is no whole answer.
enum Unread {
    Unreached(Option<&'static str>),
    Refused(u16),
    Cut(Option<&'static str>),
    Endless,
}

impl Providers {
    /// `stand_in` answers for `https://host/path` at `<stand_in>/host/path`. None where
    /// it is not a plain HTTP address of this machine.
    pub fn new(stand_in: Option<&str>) -> Option<Self> {
        let stand_in = match stand_in {
            None => None,
            Some(base) => Some(here(base)?),
        };
        // An answer may send the client on only to where it would have asked.
        let within = stand_in.clone().unwrap_or_else(|| "https:/".into()) + "/";
        let redirects = Policy::custom(move |attempt| {
            let known = attempt.url().as_str().starts_with(&within);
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
        Some(Self { client, stand_in })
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
        let address = self.address(url).ok_or_else(|| source.unasked())?;
        let read = async {
            let answer = match self.answer(&address).await {
                Err(Unread::Unreached(code)) if source.again(code) => {
                    tokio::time::sleep(AGAIN_AFTER).await;
                    self.answer(&address).await?
                }
                answer => answer?,
            };
            body(answer, LONGEST_LIST).await
        };
        match timeout_at(until, read).await {
            Err(_) => Err(source.late(limit)),
            Ok(read) => read.map_err(|unread| match unread {
                Unread::Unreached(code) => source.unreached(code),
                Unread::Refused(status) => source.refused(status, url),
                Unread::Cut(code) => source.cut(code),
                Unread::Endless => source.endless(),
            }),
        }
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

    /// Where a page is asked for. None for anything but a plain HTTPS address.
    fn address(&self, url: &str) -> Option<Url> {
        let url = Url::parse(url).ok().filter(plain)?;
        let page = url.as_str().strip_prefix("https://")?;
        match &self.stand_in {
            Some(base) => Url::parse(&format!("{base}/{page}")).ok(),
            None => Some(url),
        }
    }

    async fn answer(&self, address: &Url) -> Result<Response, Unread> {
        let answer = self.client.get(address.clone()).send().await;
        let answer = answer.map_err(|error| Unread::Unreached(code(&error)))?;
        if answer.status().is_success() {
            Ok(answer)
        } else {
            Err(Unread::Refused(answer.status().as_u16()))
        }
    }
}

async fn body(mut answer: Response, longest: usize) -> Result<Vec<u8>, Unread> {
    let mut body = Vec::new();
    loop {
        match answer.chunk().await {
            Ok(Some(part)) if part.len() > longest - body.len() => return Err(Unread::Endless),
            Ok(Some(part)) => body.extend_from_slice(&part),
            Ok(None) => return Ok(body),
            Err(error) => return Err(Unread::Cut(code(&error))),
        }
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
