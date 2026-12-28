//! Posts a webhook as `createPinnedAgentWebhookSender` does. What goes wrong never carries
//! an address, the body or the secret.
use crate::{EVENT_TYPE, Fault, ID, SIGNATURE, destination::Reach, signature};
use http_body_util::Full;
use hyper::{
    Request,
    body::Bytes,
    client::conn::http1,
    header::{CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, HOST},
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
            let connection = connect(&addresses, until).await;
            let connection = connection.ok_or(Fault::Unreachable)?;
            #[cfg(any(test, feature = "loopback-receiver"))]
            if url.scheme() == "http" {
                return exchange(connection, request, until).await;
            }
            let secured = async { sender.tls.connect(named(&url)?, connection).await.ok() };
            let secured = timeout_at(until, secured).await.ok().flatten();
            exchange(secured.ok_or(Fault::Unreachable)?, request, until).await
        }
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

/// None for a webhook that no header can carry.
fn signed(url: &Url, webhook: Webhook<'_>, secret: &str) -> Option<Request<Full<Bytes>>> {
    let seconds = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
    let mut target = url.path().to_owned();
    if let Some(query) = url.query().filter(|query| !query.is_empty()) {
        target.push('?');
        target.push_str(query);
    }
    Request::post(target)
        .header(HOST, &url[Position::BeforeHost..Position::AfterPort])
        .header(CONNECTION, "close")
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

/// One request over a connection of its own, which ends with it.
async fn exchange(
    connection: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    request: Request<Full<Bytes>>,
    until: Instant,
) -> Result<u16, Fault> {
    let answered = async {
        let (mut sender, connection) = http1::handshake(TokioIo::new(connection)).await?;
        let mut driven = JoinSet::new();
        driven.spawn(connection);
        let answer = sender.send_request(request).await?;
        Ok::<_, hyper::Error>(answer.status().as_u16())
    };
    match timeout_at(until, answered).await {
        Ok(Ok(status @ 200..)) => Ok(status),
        _ => Err(Fault::NoReply),
    }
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
