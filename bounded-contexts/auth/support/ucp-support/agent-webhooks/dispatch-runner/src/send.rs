//! Posts a webhook as `createPinnedAgentWebhookSender` does, and reads what a platform tells of itself
//! as `fetchPinnedClientIdMetadata` does. What goes wrong never carries an address, a body or the
//! secret.
use crate::{EVENT_TYPE, Fault, ID, SIGNATURE, destination::Reach, signature};
use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper::{
    Request,
    body::Bytes,
    client::conn::http1,
    header::{ACCEPT, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, HOST},
    http::request::Builder,
};
use hyper_util::rt::TokioIo;
use std::{
    io,
    net::{IpAddr, SocketAddr},
    pin::Pin,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::{TcpStream, lookup_host},
    task::JoinSet,
    time::{Instant, timeout, timeout_at},
};
use tokio_rustls::{
    TlsConnector,
    rustls::{ClientConfig, RootCertStore, crypto::ring, pki_types::ServerName},
};
use url::{Host, Position, Url};

/// The longest a send may take, from looking up the name to the head of the answer.
pub(crate) const LIMIT: Duration = Duration::from_secs(10);

/// A webhook as it waits to be sent.
#[derive(Clone, Copy)]
pub struct Webhook<'a> {
    pub url: &'a str,
    pub id: &'a str,
    pub event_type: &'a str,
    pub body: &'a str,
}

/// Why there is nothing from an address.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unread {
    /// It is not one to ask, or its host has no address that is.
    Refused,
    /// There was no answer in time, or it was no success. A redirect is none.
    Unreachable,
    /// There is more than was asked for.
    TooLong,
}

/// A host that may be asked, found once.
pub struct Reached {
    sender: Sender,
    url: Url,
    addresses: Vec<SocketAddr>,
    until: Instant,
}

impl Reached {
    /// What is there, asked for once at the most and in what is left of the time.
    pub async fn read(self, most: usize) -> Result<Bytes, Unread> {
        let (sender, url, until) = (&self.sender, &self.url, self.until);
        let request = asking(Request::get(target(url)), url)
            .header(ACCEPT, "application/json")
            .body(Full::default());
        let request = request.map_err(|_| Unread::Refused)?;
        let connection = sender.open(url, &self.addresses, until).await;
        let connection = connection.ok_or(Unread::Unreachable)?;
        let answer = exchange(connection, request, Some(most), until).await;
        let (status, body) = answer.ok_or(Unread::Unreachable)?;
        match body {
            Some(body) if (200..300).contains(&status) => body,
            _ => Err(Unread::Unreachable),
        }
    }
}

/// Sends webhooks as far as it reaches.
#[derive(Clone)]
pub struct Sender {
    reach: Reach,
    limit: Duration,
    look_up: LookUp,
    tls: TlsConnector,
}

impl Sender {
    /// To public hosts alone.
    pub fn new() -> Option<Self> {
        Self::of(Reach::Public, LIMIT, system(), authorities())
    }

    /// To this machine alone, for a stand-in whose certificate, if it has one, is from the
    /// authority in `root`.
    #[cfg(feature = "loopback-receiver")]
    pub fn to_loopback(root: Option<&str>) -> Option<Self> {
        use tokio_rustls::rustls::pki_types::{CertificateDer, pem::PemObject};
        let mut authorities = authorities();
        if let Some(root) = root {
            let root = CertificateDer::from_pem_slice(root.as_bytes());
            authorities.add(root.ok()?).ok()?;
        }
        Self::of(Reach::Loopback, LIMIT, system(), authorities)
    }

    pub(crate) fn of(
        reach: Reach,
        limit: Duration,
        look_up: LookUp,
        authorities: RootCertStore,
    ) -> Option<Self> {
        #[allow(
            deprecated,
            reason = "the same provider as the platform's Postgres client"
        )]
        let provider = ring::default_provider();
        let mut tls = ClientConfig::builder_with_provider(provider.into())
            .with_safe_default_protocol_versions()
            .ok()?
            .with_root_certificates(authorities)
            .with_no_client_auth();
        tls.alpn_protocols = vec![b"http/1.1".to_vec()];
        Some(Self {
            reach,
            limit,
            look_up,
            tls: Arc::new(tls).into(),
        })
    }

    /// Posts a webhook that is signed as of now, once at the most. Gives the status of the
    /// answer, of which nothing else is read.
    pub fn post(
        &self,
        webhook: Webhook<'_>,
        secret: &str,
    ) -> impl Future<Output = Result<u16, Fault>> + Send + use<> {
        let url = Url::parse(webhook.url).ok();
        let url = url.filter(|url| self.reach.allows(url));
        let request = url.as_ref().and_then(|url| signed(url, webhook, secret));
        let sender = self.clone();
        async move {
            let until = Instant::now() + sender.limit;
            let url = url.ok_or(Fault::Refused)?;
            let found = timeout_at(until, sender.addresses(&url)).await;
            let addresses = found.ok().flatten().ok_or(Fault::NoAddress)?;
            let request = request.ok_or(Fault::Unsendable)?;
            let connection = sender.open(&url, &addresses, until).await;
            let connection = connection.ok_or(Fault::Unreachable)?;
            let answer = exchange(connection, request, None, until).await;
            answer.map(|(status, _)| status).ok_or(Fault::NoReply)
        }
    }

    /// Whether an address is of a form that `find` takes. What its host stands for is not looked up.
    pub fn allows(&self, url: &Url) -> bool {
        self.reach.allows(url)
    }

    /// Reads what is at an address, once at the most and in no more than `limit`. None where it does
    /// not reach, for an answer that is no success, a redirect among them, and for one of more than
    /// `most` bytes.
    pub fn read(
        &self,
        url: &str,
        limit: Duration,
        most: usize,
    ) -> impl Future<Output = Option<Bytes>> + Send + use<> {
        let found = self.find(url, limit);
        async move { found.await.ok()?.read(most).await.ok() }
    }

    /// The host of an address that `read` may ask, for whoever has to know why not or decides in between.
    /// What it takes is part of `limit`.
    pub fn find(
        &self,
        url: &str,
        limit: Duration,
    ) -> impl Future<Output = Result<Reached, Unread>> + Send + use<> {
        let url = Url::parse(url).ok();
        let url = url.filter(|url| self.reach.allows(url));
        let sender = self.clone();
        async move {
            let until = Instant::now() + limit;
            let url = url.ok_or(Unread::Refused)?;
            let found = timeout_at(until, sender.addresses(&url)).await;
            let found = found.map_err(|_| Unread::Unreachable)?;
            let addresses = found.ok_or(Unread::Refused)?;
            Ok(Reached {
                sender,
                url,
                addresses,
                until,
            })
        }
    }

    /// A connection to the host itself, secured but for a stand-in's that does without.
    async fn open(
        &self,
        url: &Url,
        addresses: &[SocketAddr],
        until: Instant,
    ) -> Option<Connection> {
        let connection = connect(addresses, until).await?;
        #[cfg(any(test, feature = "loopback-receiver"))]
        if url.scheme() == "http" {
            return Some(Box::new(connection));
        }
        let secured = async { self.tls.connect(named(url)?, connection).await.ok() };
        let secured = timeout_at(until, secured).await.ok()??;
        Some(Box::new(secured))
    }

    /// The addresses of a host in the order they were given, if a webhook may go to every one
    /// of them. The name is looked up this once and the connection goes to one of these, so a
    /// name that stands for another host a moment later gains nothing.
    pub(crate) async fn addresses(&self, url: &Url) -> Option<Vec<SocketAddr>> {
        let found = match url.host()? {
            Host::Domain(name) => (self.look_up)(name.to_owned()).await.ok()?,
            Host::Ipv4(address) => vec![address.into()],
            Host::Ipv6(address) => vec![address.into()],
        };
        let port = url.port_or_known_default()?;
        let admitted = !found.is_empty() && found.iter().all(|one| self.reach.admits(*one));
        admitted.then(|| found.iter().map(|one| (*one, port).into()).collect())
    }
}

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}
type Connection = Box<dyn Stream>;

/// What a request asks its host for.
fn target(url: &Url) -> String {
    let query = url.query().filter(|query| !query.is_empty());
    query.map_or_else(
        || url.path().to_owned(),
        |query| format!("{}?{query}", url.path()),
    )
}

/// One that is alone on its connection.
fn asking(request: Builder, url: &Url) -> Builder {
    request
        .header(HOST, &url[Position::BeforeHost..Position::AfterPort])
        .header(CONNECTION, "close")
}

/// None for a webhook that no header can carry.
fn signed(url: &Url, webhook: Webhook<'_>, secret: &str) -> Option<Request<Full<Bytes>>> {
    let seconds = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
    asking(Request::post(target(url)), url)
        .header(CONTENT_TYPE, "application/json")
        // Also of an empty body, which would otherwise go without.
        .header(CONTENT_LENGTH, webhook.body.len())
        .header(SIGNATURE, signature(secret, webhook.body, seconds))
        .header(ID, webhook.id)
        .header(EVENT_TYPE, webhook.event_type)
        .body(Full::from(webhook.body.to_owned()))
        .ok()
}

/// Whose certificate a host has to have.
fn named(url: &Url) -> Option<ServerName<'static>> {
    match url.host()? {
        Host::Domain(name) => ServerName::try_from(name.to_owned()).ok(),
        Host::Ipv4(address) => Some(address.into()),
        Host::Ipv6(address) => Some(address.into()),
    }
}

/// A connection to the first address that takes one, each asked once and after the other.
async fn connect(addresses: &[SocketAddr], until: Instant) -> Option<TcpStream> {
    let (last, others) = addresses.split_last()?;
    for address in others {
        // One that never answers leaves half of the time to those after it.
        let half = until.saturating_duration_since(Instant::now()) / 2;
        if let Ok(Ok(connection)) = timeout(half, TcpStream::connect(address)).await {
            return Some(connection);
        }
    }
    timeout_at(until, TcpStream::connect(last)).await.ok()?.ok()
}

/// One request over a connection of its own, which ends with it: the status of its answer, and the body
/// where `most` says how long it may be.
async fn exchange(
    connection: Connection,
    request: Request<Full<Bytes>>,
    most: Option<usize>,
    until: Instant,
) -> Option<(u16, Option<Result<Bytes, Unread>>)> {
    let answered = async {
        let (mut sender, connection) = http1::handshake(TokioIo::new(connection)).await?;
        let mut driven = JoinSet::new();
        driven.spawn(connection);
        let answer = sender.send_request(request).await?;
        let status = answer.status().as_u16();
        let body = match most {
            Some(most) => Some(Limited::new(answer.into_body(), most).collect().await),
            None => None,
        };
        let body = body.map(|body| match body {
            Ok(body) => Ok(body.to_bytes()),
            Err(error) if error.is::<LengthLimitError>() => Err(Unread::TooLong),
            Err(_) => Err(Unread::Unreachable),
        });
        Ok::<_, hyper::Error>((status, body))
    };
    let answer = timeout_at(until, answered).await.ok()?.ok()?;
    (answer.0 >= 200).then_some(answer)
}

pub(crate) type Found = Pin<Box<dyn Future<Output = io::Result<Vec<IpAddr>>> + Send>>;
pub(crate) type LookUp = Arc<dyn Fn(String) -> Found + Send + Sync>;

/// The machine's own resolver.
fn system() -> LookUp {
    Arc::new(|name| {
        Box::pin(async move {
            let found = lookup_host((name, 0)).await?;
            Ok(found.map(|address| address.ip()).collect())
        })
    })
}

/// The authorities that come with the program.
pub(crate) fn authorities() -> RootCertStore {
    RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned())
}
