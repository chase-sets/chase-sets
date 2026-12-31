//! Reads a photo from eBay's picture servers, without a token (`fetchPicture`). It connects only
//! to a public address that was looked at first, follows no redirect and stops at the size limit.
use crate::listed::sizes;
use chase_sets_marketplace_listing_photos::CONTENT_TYPES;
use chase_sets_platform_runtime::outbound::public;
use reqwest::{
    Client, Response,
    header::{ACCEPT, CONTENT_TYPE},
    redirect::Policy,
};
use std::{net::SocketAddr, time::Duration};
use tokio::{net::lookup_host, time::timeout};
use url::Url;

/// `pictureMs`: how long one size may take. A photo has two at the most.
pub(crate) const LIMIT: Duration = Duration::from_secs(15);

/// A photo as eBay keeps it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Picture {
    pub body: Vec<u8>,
    pub kind: String,
}

/// Why there is none. Only `Busy` can work later.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Miss {
    Gone,
    TooLarge,
    Unreadable,
    Busy,
}

impl Miss {
    /// What the seller is told.
    pub fn reason(self) -> &'static str {
        match self {
            Self::Gone => "gone",
            Self::TooLarge => "too-large",
            Self::Unreadable => "unreadable",
            Self::Busy => "unavailable",
        }
    }
}

/// Where eBay's pictures are asked for.
#[derive(Debug, Clone, Default)]
pub(crate) struct Servers {
    /// Answers for `https://host/path` at `<stand_in>/host/path`: a plain HTTP address of this
    /// machine, for a fixture.
    stand_in: Option<String>,
}

impl Servers {
    /// None for a stand-in on another machine.
    pub fn new(stand_in: Option<&str>) -> Option<Self> {
        let Some(base) = stand_in else {
            return Some(Self::default());
        };
        let url = Url::parse(base).ok()?;
        let is_here = url.scheme() == "http"
            && matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]")
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none();
        is_here.then(|| Self {
            stand_in: Some(url.as_str().trim_end_matches('/').to_owned()),
        })
    }

    /// The largest size that there is and that is not too large.
    pub async fn picture(&self, address: &Url, most: usize) -> Result<Picture, Miss> {
        let mut answer = Err(Miss::Gone);
        for size in sizes(address) {
            let read = timeout(LIMIT, self.read(&size, most)).await;
            // Whatever else went wrong on the way can work later.
            answer = read.ok().flatten().unwrap_or(Err(Miss::Busy));
            if matches!(answer, Ok(_) | Err(Miss::Busy)) {
                break;
            }
        }
        answer
    }

    async fn read(&self, url: &Url, most: usize) -> Option<Result<Picture, Miss>> {
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .pool_max_idle_per_host(0);
        let (client, url) = match &self.stand_in {
            Some(base) => {
                let path = url.as_str().strip_prefix("https://")?;
                (client, Url::parse(&format!("{base}/{path}")).ok()?)
            }
            None => {
                let host = url.host_str()?;
                let Some(address) = checked(host).await? else {
                    return Some(Err(Miss::Unreadable));
                };
                (client.https_only(true).resolve(host, address), url.clone())
            }
        };
        let request = client.build().ok()?.get(url);
        let request = request.header(ACCEPT, "image/jpeg, image/png");
        let reply = request.send().await.ok()?;
        match reply.status().as_u16() {
            200 => body(reply, most).await,
            408 | 425 | 429 | 500.. => Some(Err(Miss::Busy)),
            _ => Some(Err(Miss::Gone)),
        }
    }
}

/// The address to connect to, if every one the name stands for is a public host's. Not every
/// network the worker runs in can reach an IPv6 address. The outer None is for a name that could
/// not be looked up.
async fn checked(host: &str) -> Option<Option<SocketAddr>> {
    let found: Vec<_> = lookup_host((host, 443)).await.ok()?.collect();
    Some(pick(&found))
}

pub(crate) fn pick(found: &[SocketAddr]) -> Option<SocketAddr> {
    let all = found.iter().all(|address| public(address.ip()));
    let fourth = found.iter().find(|address| address.is_ipv4());
    fourth.or(found.first()).filter(|_| all).copied()
}

async fn body(mut reply: Response, most: usize) -> Option<Result<Picture, Miss>> {
    let kind = reply.headers().get(CONTENT_TYPE);
    let kind = kind.and_then(|kind| kind.to_str().ok()).unwrap_or_default();
    let kind = kind.split(';').next().unwrap_or_default().trim();
    let kind = kind.to_ascii_lowercase();
    if !CONTENT_TYPES.contains(&kind.as_str()) {
        return Some(Err(Miss::Unreadable));
    }
    let mut body = Vec::new();
    while let Some(part) = reply.chunk().await.ok()? {
        if part.len() > most - body.len() {
            return Some(Err(Miss::TooLarge));
        }
        body.extend_from_slice(&part);
    }
    Some(if body.is_empty() {
        Err(Miss::Unreadable)
    } else {
        Ok(Picture { body, kind })
    })
}
