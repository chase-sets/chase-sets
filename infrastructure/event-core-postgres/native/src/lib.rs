//! Verified managed connections only. There is no plaintext or ambient-CA mode.
//! A local development stack may name its own CA explicitly; that trust reaches
//! `localhost` targets only. A preview release's containers (its pods, or the
//! Compose boot smoke's stand-in for them) trust the CA issued for that
//! release's own Postgres, and only for its Service host.
use percent_encoding::percent_decode_str;
use rustls::pki_types::{CertificateDer, DnsName, pem::PemObject};
use rustls::{ClientConfig, RootCertStore};
use std::env;
use std::ffi::OsStr;
use std::future::{Future, poll_fn};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio_postgres::tls::MakeTlsConnect;
use tokio_postgres::{AsyncMessage, Client, Config, Connection, Socket, config::SslMode};
use tokio_postgres_rustls::MakeRustlsConnect;
use url::{Host, Url};

const POD_CA: &str = "/var/run/secrets/chase-sets/managed-postgres/ca.crt";
const RUNNER_CA: &str = "digitalocean-managed-postgres-ca.pem";
/// The local development stack's own CA, honoured only outside pods and previews
/// and only for a development, local or test deployment environment.
const DEV_CA: &str = "CHASE_SETS_DEV_POSTGRES_CA";
const DEV_ENVIRONMENTS: &[&str] = &["dev", "local", "test"];
/// The preview release's Postgres CA, mounted only into a preview release's containers.
const PREVIEW_CA: &str = "/var/run/secrets/chase-sets/preview-postgres/ca.crt";
/// The Service host the chart names for this release's preview Postgres.
const PREVIEW_HOST: &str = "CHASE_SETS_PREVIEW_POSTGRES_HOST";

/// The CA to trust, and the one host it may reach, if it is bound to one.
#[derive(Debug, PartialEq, Eq)]
struct Trust {
    ca: PathBuf,
    host: Option<String>,
}

/// One lowercase DNS label, as the chart derives the preview Service name.
fn dns_label(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        && bytes.first() != Some(&b'-')
        && bytes.last() != Some(&b'-')
}

#[derive(Debug, PartialEq, Eq)]
pub enum ConnectionError {
    InvalidTarget,
    UnverifiedTransport,
    UnknownTrustLocation,
    WrongCaLocation,
    UnavailableCa,
    InvalidCa,
    /// The server answered that it has no such login or database, which no wait mends.
    LoginRefused,
    ConnectionFailed,
}

/// `state`: the server's own answer, or None when there was none.
fn failed(state: Option<&str>) -> ConnectionError {
    match state {
        Some(state) if state.starts_with("28") || state == "3D000" => ConnectionError::LoginRefused,
        _ => ConnectionError::ConnectionFailed,
    }
}

/// `preview` is the release's preview Postgres host under a preview deployment
/// (empty when the release names none), `None` outside previews.
fn ca_location(
    preview: Option<&str>,
    runner: bool,
    pod: bool,
    runner_temp: Option<&Path>,
    dev: Option<&Path>,
) -> Result<Trust, ConnectionError> {
    let managed = |ca: PathBuf| Trust { ca, host: None };
    match (preview, runner, pod, dev) {
        // A development stack's CA wins over a CI runner's, but never inside a pod.
        (None, _, false, Some(ca)) if ca.is_absolute() => Ok(Trust {
            ca: ca.to_path_buf(),
            host: Some("localhost".to_owned()),
        }),
        (None, false, true, None) => Ok(managed(PathBuf::from(POD_CA))),
        (None, true, false, None) => runner_temp
            .filter(|p| p.is_absolute())
            .map(|p| managed(p.join(RUNNER_CA)))
            .ok_or(ConnectionError::UnknownTrustLocation),
        // A preview container trusts its release's own CA, for that release's host only:
        // a pod, or a Compose container (no pod, no runner environment) standing in for one.
        (Some(host), false, _, None) if dns_label(host) => Ok(Trust {
            ca: PathBuf::from(PREVIEW_CA),
            host: Some(host.to_owned()),
        }),
        _ => Err(ConnectionError::UnknownTrustLocation),
    }
}

fn field(value: &str) -> Result<String, ConnectionError> {
    let decoded = percent_decode_str(value)
        .decode_utf8()
        .map_err(|_| ConnectionError::InvalidTarget)?;
    if decoded.is_empty() || decoded.contains('\0') {
        return Err(ConnectionError::InvalidTarget);
    }
    Ok(decoded.into_owned())
}

fn config(input: &str, ca: &Path, only: Option<&str>) -> Result<Config, ConnectionError> {
    let url = Url::parse(input).map_err(|_| ConnectionError::InvalidTarget)?;
    if !matches!(url.scheme(), "postgres" | "postgresql") || url.fragment().is_some() {
        return Err(ConnectionError::InvalidTarget);
    }
    let host = url.host_str().ok_or(ConnectionError::InvalidTarget)?;
    if !matches!(Host::parse(host), Ok(Host::Domain(_))) || DnsName::try_from(host).is_err() {
        return Err(ConnectionError::InvalidTarget);
    }
    if only.is_some_and(|only| host != only) {
        return Err(ConnectionError::InvalidTarget);
    }
    let mut verify = false;
    let mut compat = false;
    let mut root = false;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "sslmode" if !verify && value == "verify-full" => verify = true,
            "uselibpqcompat" if !compat && value == "true" => compat = true,
            "sslrootcert" if !root => {
                if OsStr::new(value.as_ref()) != ca.as_os_str() {
                    return Err(ConnectionError::WrongCaLocation);
                }
                root = true;
            }
            _ => return Err(ConnectionError::InvalidTarget),
        }
    }
    if !(verify && root && compat) {
        return Err(ConnectionError::UnverifiedTransport);
    }
    let database = field(
        url.path()
            .strip_prefix('/')
            .ok_or(ConnectionError::InvalidTarget)?,
    )?;
    if database.contains('/') || url.port() == Some(0) {
        return Err(ConnectionError::InvalidTarget);
    }
    let mut cfg = Config::new();
    cfg.host(host)
        .port(url.port().unwrap_or(5432))
        .dbname(database)
        .user(field(url.username())?)
        .password(field(
            url.password().ok_or(ConnectionError::InvalidTarget)?,
        )?)
        .ssl_mode(SslMode::Require);
    Ok(cfg)
}

fn transport(ca: &Path) -> Result<MakeRustlsConnect, ConnectionError> {
    let certs = CertificateDer::pem_file_iter(ca).map_err(|_| ConnectionError::UnavailableCa)?;
    let mut roots = RootCertStore::empty();
    for cert in certs {
        roots
            .add(cert.map_err(|_| ConnectionError::InvalidCa)?)
            .map_err(|_| ConnectionError::InvalidCa)?;
    }
    if roots.is_empty() {
        return Err(ConnectionError::InvalidCa);
    }
    let tls = ClientConfig::builder_with_provider(rustls::crypto::ring::default_provider().into())
        .with_safe_default_protocol_versions()
        .map_err(|_| ConnectionError::UnverifiedTransport)?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(MakeRustlsConnect::new(tls))
}

/// Constructed only after the verified handshake and database login succeed.
pub struct ManagedClient(Client);

impl ManagedClient {
    pub fn client(&self) -> &Client {
        &self.0
    }
}

/// When a connection whose other end is gone without a word is given up. Only the network decides:
/// a server that is alive answers a probe for itself, however long a statement takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PeerLoss {
    /// Silence before the first probe.
    pub quiet: Duration,
    pub probe_every: Duration,
    pub probes: u32,
}

impl PeerLoss {
    /// Linux also gives up what was sent and not acknowledged for as long.
    fn notice(self, cfg: &mut Config) {
        cfg.keepalives_idle(self.quiet)
            .keepalives_interval(self.probe_every)
            .keepalives_retries(self.probes)
            .tcp_user_timeout(self.quiet + self.probe_every * self.probes);
    }
}

/// The caller owns the connection driver's lifetime and must poll it.
/// Errors never carry the connection string, provider text, or certificate material.
pub async fn connect(
    input: &str,
) -> Result<
    (
        ManagedClient,
        impl Future<Output = Result<(), ConnectionError>> + Send + 'static + use<>,
    ),
    ConnectionError,
> {
    open(input, None).await
}

/// [`connect`], with a time of the caller's own for a peer that is gone. Without one it is the
/// driver's, which is two hours and the system's probes.
pub async fn connect_noticing(
    input: &str,
    loss: PeerLoss,
) -> Result<
    (
        ManagedClient,
        impl Future<Output = Result<(), ConnectionError>> + Send + 'static + use<>,
    ),
    ConnectionError,
> {
    open(input, Some(loss)).await
}

/// [`connect_noticing`], whose driver also calls `heard` for each notification on a channel that the
/// caller listens on. What a notification says is not handed on: it is not verified.
pub async fn connect_hearing(
    input: &str,
    loss: PeerLoss,
    heard: impl Fn() + Send + 'static,
) -> Result<
    (
        ManagedClient,
        impl Future<Output = Result<(), ConnectionError>> + Send + 'static,
    ),
    ConnectionError,
> {
    let (client, mut driver) = start(input, Some(loss)).await?;
    Ok((ManagedClient(client), async move {
        loop {
            match poll_fn(|cx| driver.poll_message(cx)).await {
                Some(Ok(AsyncMessage::Notification(_))) => heard(),
                Some(Ok(_)) => {}
                Some(Err(_)) => return Err(ConnectionError::ConnectionFailed),
                None => return Ok(()),
            }
        }
    }))
}

async fn open(
    input: &str,
    loss: Option<PeerLoss>,
) -> Result<
    (
        ManagedClient,
        impl Future<Output = Result<(), ConnectionError>> + Send + 'static + use<>,
    ),
    ConnectionError,
> {
    let (client, driver) = start(input, loss).await?;
    Ok((ManagedClient(client), async move {
        driver.await.map_err(|_| ConnectionError::ConnectionFailed)
    }))
}

type Driver = Connection<Socket, <MakeRustlsConnect as MakeTlsConnect<Socket>>::Stream>;

async fn start(input: &str, loss: Option<PeerLoss>) -> Result<(Client, Driver), ConnectionError> {
    if env::var("NODE_TLS_REJECT_UNAUTHORIZED").as_deref() == Ok("0") {
        return Err(ConnectionError::UnverifiedTransport);
    }
    let deployment = env::var("DEPLOYMENT_ENVIRONMENT").ok();
    let dev = env::var_os(DEV_CA)
        .filter(|_| DEV_ENVIRONMENTS.contains(&deployment.as_deref().unwrap_or_default()))
        .map(PathBuf::from);
    let preview_host = env::var(PREVIEW_HOST).unwrap_or_default();
    let trust = ca_location(
        (deployment.as_deref() == Some("preview")).then_some(preview_host.as_str()),
        env::var("GITHUB_ACTIONS").as_deref() == Ok("true"),
        env::var_os("KUBERNETES_SERVICE_HOST").is_some_and(|v| !v.is_empty()),
        env::var_os("RUNNER_TEMP").as_deref().map(Path::new),
        dev.as_deref(),
    )?;
    let mut cfg = config(input, &trust.ca, trust.host.as_deref())?;
    if let Some(loss) = loss {
        loss.notice(&mut cfg);
    }
    cfg.connect(transport(&trust.ca)?)
        .await
        .map_err(|error| failed(error.code().map(|state| state.code())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refused_login_is_told_from_a_server_that_cannot_answer_now() {
        for state in ["28P01", "28000", "3D000"] {
            assert_eq!(failed(Some(state)), ConnectionError::LoginRefused);
        }
        // Starting up, too many connections, and no answer at all.
        for state in [Some("57P03"), Some("53300"), None] {
            assert_eq!(failed(state), ConnectionError::ConnectionFailed);
        }
    }

    fn target(ca: &Path) -> String {
        let mut url = Url::parse("postgresql://reader:fixture@localhost:5544/discovery").unwrap();
        url.query_pairs_mut()
            .append_pair("sslmode", "verify-full")
            .append_pair("sslrootcert", ca.to_str().unwrap())
            .append_pair("uselibpqcompat", "true");
        url.into()
    }

    #[test]
    fn only_an_unambiguous_runner_pod_dev_stack_or_preview_container_selects_the_ca() {
        let temp = env::temp_dir();
        let dev = temp.join("dev-ca.pem");
        assert_eq!(
            ca_location(None, true, false, Some(&temp), None).unwrap(),
            Trust {
                ca: temp.join(RUNNER_CA),
                host: None
            }
        );
        assert_eq!(
            ca_location(None, false, true, None, None).unwrap(),
            Trust {
                ca: PathBuf::from(POD_CA),
                host: None
            }
        );
        for runner in [false, true] {
            assert_eq!(
                ca_location(None, runner, false, Some(&temp), Some(&dev)).unwrap(),
                Trust {
                    ca: dev.clone(),
                    host: Some("localhost".into())
                }
            );
        }
        let release = "chase-sets-pr-7-chase-sets-platform-preview-postgres";
        // A preview pod, or a Compose container outside Kubernetes and any runner.
        for pod in [true, false] {
            assert_eq!(
                ca_location(Some(release), false, pod, None, None).unwrap(),
                Trust {
                    ca: PathBuf::from(PREVIEW_CA),
                    host: Some(release.into())
                }
            );
        }
        for (preview, runner, pod, dir, dev) in [
            (None, false, false, None, None),
            (None, true, true, Some(temp.as_path()), None),
            (None, true, false, Some(Path::new("relative")), None),
            // A preview container needs its release's host, as one DNS label, and no runner or dev CA.
            (Some(""), false, true, None, None),
            (Some(""), false, false, None, None),
            (Some("Preview-Postgres"), false, true, None, None),
            (Some("preview.postgres"), false, false, None, None),
            (Some("-preview"), false, true, None, None),
            (Some(release), true, false, Some(temp.as_path()), None),
            (Some(release), true, true, Some(temp.as_path()), None),
            (Some(release), false, true, None, Some(dev.as_path())),
            (Some(release), false, false, None, Some(dev.as_path())),
            // A dev CA never applies inside a pod or a preview, or as a relative path.
            (None, false, true, None, Some(dev.as_path())),
            (Some(""), false, false, None, Some(dev.as_path())),
            (None, false, false, None, Some(Path::new("dev-ca.pem"))),
        ] {
            assert_eq!(
                ca_location(preview, runner, pod, dir, dev),
                Err(ConnectionError::UnknownTrustLocation)
            );
        }
    }

    #[test]
    fn builds_one_explicit_verified_target_without_forwarding_driver_options() {
        let ca = env::temp_dir().join(RUNNER_CA);
        let input = target(&ca);
        let cfg = config(&input, &ca, None).unwrap();
        assert_eq!(cfg.get_hosts().len(), 1);
        assert_eq!(cfg.get_ports(), &[5544]);
        assert_eq!(cfg.get_dbname(), Some("discovery"));
        assert_eq!(cfg.get_user(), Some("reader"));
        assert_eq!(cfg.get_ssl_mode(), SslMode::Require);
        for refused in [
            input.replace("verify-full", "prefer"),
            input.replace("localhost", "127.0.0.1"),
            format!("{input}&sslmode=verify-full"),
            format!("{input}&host=other.invalid"),
            format!("{input}&options=ignored"),
        ] {
            assert!(config(&refused, &ca, None).is_err());
        }
        assert!(matches!(
            config(&input, Path::new("another-ca"), None),
            Err(ConnectionError::WrongCaLocation)
        ));
    }

    #[test]
    fn a_lost_peer_is_noticed_in_the_driver_s_time_unless_a_caller_sets_its_own() {
        let ca = env::temp_dir().join(RUNNER_CA);
        let mut cfg = config(&target(&ca), &ca, None).unwrap();
        let settings = |cfg: &Config| {
            (
                cfg.get_keepalives(),
                cfg.get_keepalives_idle(),
                cfg.get_keepalives_interval(),
                cfg.get_keepalives_retries(),
                cfg.get_tcp_user_timeout().copied(),
            )
        };
        let hours = Duration::from_secs(2 * 60 * 60);
        assert_eq!(settings(&cfg), (true, hours, None, None, None));
        let loss = PeerLoss {
            quiet: Duration::from_secs(30),
            probe_every: Duration::from_secs(10),
            probes: 3,
        };
        loss.notice(&mut cfg);
        assert_eq!(
            settings(&cfg),
            (
                true,
                loss.quiet,
                Some(loss.probe_every),
                Some(3),
                Some(Duration::from_secs(60))
            )
        );
    }

    #[test]
    fn a_bound_ca_reaches_only_its_host() {
        let ca = env::temp_dir().join("dev-ca.pem");
        let input = target(&ca);
        assert!(config(&input, &ca, Some("localhost")).is_ok());
        let remote = input.replace("localhost", "db.example.com");
        assert!(config(&remote, &ca, None).is_ok());
        assert_eq!(
            config(&remote, &ca, Some("localhost")).err(),
            Some(ConnectionError::InvalidTarget)
        );
        // A preview release's CA reaches its own Service host, not another release's.
        let preview = input.replace("localhost", "pr-7-preview-postgres");
        assert!(config(&preview, &ca, Some("pr-7-preview-postgres")).is_ok());
        assert_eq!(
            config(&preview, &ca, Some("pr-8-preview-postgres")).err(),
            Some(ConnectionError::InvalidTarget)
        );
    }
}
