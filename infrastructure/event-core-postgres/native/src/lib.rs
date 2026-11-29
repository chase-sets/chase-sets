//! Verified managed connections only. There is no plaintext or ambient-CA mode.
use percent_encoding::percent_decode_str;
use rustls::pki_types::{CertificateDer, DnsName, pem::PemObject};
use rustls::{ClientConfig, RootCertStore};
use std::env;
use std::ffi::OsStr;
use std::future::Future;
use std::path::{Path, PathBuf};
use tokio_postgres::{Client, Config, config::SslMode};
use tokio_postgres_rustls::MakeRustlsConnect;
use url::{Host, Url};

const POD_CA: &str = "/var/run/secrets/chase-sets/managed-postgres/ca.crt";
const RUNNER_CA: &str = "digitalocean-managed-postgres-ca.pem";

#[derive(Debug, PartialEq, Eq)]
pub enum ConnectionError {
    InvalidTarget,
    UnverifiedTransport,
    UnknownTrustLocation,
    WrongCaLocation,
    UnavailableCa,
    InvalidCa,
    ConnectionFailed,
}

fn ca_location(
    preview: bool,
    runner: bool,
    pod: bool,
    runner_temp: Option<&Path>,
) -> Result<PathBuf, ConnectionError> {
    match (preview, runner, pod) {
        (false, false, true) => Ok(PathBuf::from(POD_CA)),
        (false, true, false) => runner_temp
            .filter(|p| p.is_absolute())
            .map(|p| p.join(RUNNER_CA))
            .ok_or(ConnectionError::UnknownTrustLocation),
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

fn config(input: &str, ca: &Path) -> Result<Config, ConnectionError> {
    let url = Url::parse(input).map_err(|_| ConnectionError::InvalidTarget)?;
    if !matches!(url.scheme(), "postgres" | "postgresql") || url.fragment().is_some() {
        return Err(ConnectionError::InvalidTarget);
    }
    let host = url.host_str().ok_or(ConnectionError::InvalidTarget)?;
    if !matches!(Host::parse(host), Ok(Host::Domain(_))) || DnsName::try_from(host).is_err() {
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
    if env::var("NODE_TLS_REJECT_UNAUTHORIZED").as_deref() == Ok("0") {
        return Err(ConnectionError::UnverifiedTransport);
    }
    let ca = ca_location(
        env::var("DEPLOYMENT_ENVIRONMENT").as_deref() == Ok("preview"),
        env::var("GITHUB_ACTIONS").as_deref() == Ok("true"),
        env::var_os("KUBERNETES_SERVICE_HOST").is_some_and(|v| !v.is_empty()),
        env::var_os("RUNNER_TEMP").as_deref().map(Path::new),
    )?;
    let cfg = config(input, &ca)?;
    let (client, driver) = cfg
        .connect(transport(&ca)?)
        .await
        .map_err(|_| ConnectionError::ConnectionFailed)?;
    Ok((ManagedClient(client), async move {
        driver.await.map_err(|_| ConnectionError::ConnectionFailed)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(ca: &Path) -> String {
        let mut url = Url::parse("postgresql://reader:fixture@localhost:5544/discovery").unwrap();
        url.query_pairs_mut()
            .append_pair("sslmode", "verify-full")
            .append_pair("sslrootcert", ca.to_str().unwrap())
            .append_pair("uselibpqcompat", "true");
        url.into()
    }

    #[test]
    fn only_an_unambiguous_runner_or_pod_selects_the_ca() {
        let temp = env::temp_dir();
        assert_eq!(
            ca_location(false, true, false, Some(&temp)).unwrap(),
            temp.join(RUNNER_CA)
        );
        assert_eq!(
            ca_location(false, false, true, None).unwrap(),
            Path::new(POD_CA)
        );
        for (preview, runner, pod, dir) in [
            (false, false, false, None),
            (false, true, true, Some(temp.as_path())),
            (false, true, false, Some(Path::new("relative"))),
            (true, false, true, None),
        ] {
            assert_eq!(
                ca_location(preview, runner, pod, dir),
                Err(ConnectionError::UnknownTrustLocation)
            );
        }
    }

    #[test]
    fn builds_one_explicit_verified_target_without_forwarding_driver_options() {
        let ca = env::temp_dir().join(RUNNER_CA);
        let input = target(&ca);
        let cfg = config(&input, &ca).unwrap();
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
            assert!(config(&refused, &ca).is_err());
        }
        assert!(matches!(
            config(&input, Path::new("another-ca")),
            Err(ConnectionError::WrongCaLocation)
        ));
    }
}
