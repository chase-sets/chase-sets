//! Where the link in each waitlist email leads (`/unsubscribe`): one button that stops these emails,
//! and then one that asks for them again.
//!
//! Opening the link changes nothing, because mail scanners open links. A POST to the same address
//! stops the emails, from the button here or from a mail program's own (one-click, RFC 8058), so
//! nothing of its body is read and it is answered with the page. The link names a key. Opening it does
//! not tell whether an address has it, and pressing the button with one that nobody has, or with a
//! text that is no key, is answered by one page that says so (404). It is private and kept out of search.
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};

use crate::{
    app::{Shared, url::files},
    presence::Presence,
    text::{HomeMsg, Pilot},
    views::{self, HomeLayout},
};

/// The address's query.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Link {
    pub key: Option<String>,
    /// Only on the button that asks for the emails again.
    pub again: Option<String>,
}

impl Link {
    fn of(key: &str, again: bool) -> Link {
        Link { key: Some(key.to_owned()), again: again.then(|| "1".to_owned()) }
    }

    /// The key as it came. Only Public Presence can tell whether an address has it.
    fn key(&self) -> Option<&str> {
        self.key.as_deref().map(str::trim).filter(|key| !key.is_empty())
    }
}

/// What the page says and which button it has.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Said {
    Asks,
    Stopped,
    Resumed,
    /// No address has the link's key, or it has none.
    Unknown,
    /// Nothing was changed as far as is known: stopping or asking again can be tried once more.
    Failed {
        wanted: bool,
        limited: bool,
    },
}

pub(crate) async fn page(req: Req, State(config): State<Shared>, Params(route): Params<files::Unsubscribe>) -> HtmlResult {
    let Some(key) = route.link.key() else {
        return unknown(&req, &config).await;
    };
    render(&req, &config, key, Said::Asks, StatusCode::OK).await
}

/// Stops the emails, or asks for them again.
pub(crate) async fn set(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<corten::ClientIp>,
    Params(route): Params<files::Unsubscribe>,
) -> HtmlResult {
    let Some(key) = route.link.key() else {
        return unknown(&req, &config).await;
    };
    let wanted = route.link.again.is_some();
    let client = client.map(|corten::ClientIp(ip)| ip.to_string());
    let caller = config.platform.caller(&headers, config.proto(), None);
    let (said, status) = match caller.set_waitlist_emails(key, wanted, client.as_deref()).await {
        Ok(()) => (if wanted { Said::Resumed } else { Said::Stopped }, StatusCode::OK),
        Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => return unknown(&req, &config).await,
        Err(error) => {
            let limited = error.status() == Some(StatusCode::TOO_MANY_REQUESTS);
            if !limited {
                tracing::warn!("a choice of waitlist emails failed: {error}");
            }
            let status = if limited { StatusCode::TOO_MANY_REQUESTS } else { StatusCode::BAD_GATEWAY };
            (Said::Failed { wanted, limited }, status)
        }
    };
    render(&req, &config, key, said, status).await
}

async fn unknown(req: &Req, config: &Shared) -> HtmlResult {
    render(req, config, "", Said::Unknown, StatusCode::NOT_FOUND).await
}

async fn render(req: &Req, config: &Shared, key: &str, said: Said, status: StatusCode) -> HtmlResult {
    let t: HomeMsg = req.t();
    let p: Pilot = req.t();
    let promos = crate::home::promos(config).await.unwrap_or_default();
    let title = format!("{} | {}", p.unsubscribe_title(), p.shell_site());
    // The key is the reader's own, so no other page is told this address.
    let head = html! {
        <meta name="robots" content="noindex, nofollow">
        <meta name="referrer" content="strict-origin">
    };
    let stop = files::Unsubscribe { link: Link::of(key, false) };
    let resume = files::Unsubscribe { link: Link::of(key, true) };
    let web = crate::app::public_web();
    req.page_with_status(
        status,
        html! {
            <HomeLayout req={req} t={t} p={p} promos={&promos} web={web} title={title} head={head}>
                <views::UnsubscribePage p={p} said={said} stop={stop} resume={resume} />
            </HomeLayout>
        },
    )
}
