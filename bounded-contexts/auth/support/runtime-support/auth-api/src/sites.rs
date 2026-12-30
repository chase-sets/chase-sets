//! Which site a request is for: `resolvePublicRequestOrigin` of `infrastructure/platform-runtime/http.ts` and
//! `resolveWebAuthnRelyingParty` of `support/auth-support/webauthn.ts`.

use chase_sets_api_mounts::{Call, Hosted};
use chase_sets_projection_runner::js;
use url::Url;

/// Whether the proxy in front says what the browser asked for.
pub const TRUSTS_PROXY: &str = "CHASE_SETS_TRUST_FORWARDED_HEADERS";

#[derive(Clone, Copy, Debug)]
pub struct Sites {
    trusts_proxy: bool,
}

/// The site a passkey was used on.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Site {
    pub origin: String,
    pub host: String,
}

impl Sites {
    pub fn of(hosted: &Hosted) -> Self {
        let set = hosted.setting(TRUSTS_PROXY);
        Self {
            trusts_proxy: set.is_some_and(|set| js::trim(set).to_lowercase() == "true"),
        }
    }

    /// `resolvePublicRequestOrigin`: as text, and not yet looked at.
    pub fn public(self, call: &Call) -> String {
        let forwarded = |name| {
            let sent = call.header(name).filter(|_| self.trusts_proxy)?;
            let first = sent.split(',').next().unwrap_or_default();
            Some(js::trim(first).to_lowercase())
        };
        let host = forwarded("x-forwarded-host").filter(|host| !host.is_empty());
        let host = host.or_else(|| call.header("host")).unwrap_or_default();
        let protocol = forwarded("x-forwarded-proto");
        // The proxy speaks HTTP to this host, whatever the browser speaks to the proxy.
        let is_https = match protocol.as_deref() {
            Some("https") => true,
            _ => !is_local(&host),
        };
        format!("{}://{host}", if is_https { "https" } else { "http" })
    }

    /// None where the page that sent the request is of another site.
    pub fn asked(self, call: &Call) -> Option<Site> {
        let public = Url::parse(&self.public(call)).ok()?;
        let sent = call.header("origin");
        let sent = sent
            .as_deref()
            .map(js::trim)
            .filter(|sent| !sent.is_empty());
        let origin = match sent {
            None => public,
            Some(sent) => {
                let origin = Url::parse(sent).ok()?;
                let place = |url: &Url| {
                    (
                        url.scheme().to_owned(),
                        url.host_str().map(str::to_owned),
                        url.port(),
                    )
                };
                (place(&origin) == place(&public)).then_some(origin)?
            }
        };
        Some(Site {
            origin: origin.origin().ascii_serialization(),
            host: origin.host_str()?.to_owned(),
        })
    }
}

/// `isLocalHost`
fn is_local(host: &str) -> bool {
    let name = match host.strip_prefix('[') {
        Some(rest) => rest.split(']').next(),
        None => host.split(':').next(),
    };
    let name = name.unwrap_or_default().to_lowercase();
    ["localhost", "127.0.0.1", "0.0.0.0", "::1"].contains(&name.as_str())
        || name.ends_with(".localhost")
        || name.ends_with(".test")
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Commits, Params, Query};
    use http::{HeaderMap, HeaderName, HeaderValue};

    fn asked(trusts_proxy: bool, headers: &[(&'static str, &'static str)]) -> Option<Site> {
        let headers = headers.iter().map(|(name, value)| {
            (
                HeaderName::from_static(name),
                HeaderValue::from_static(value),
            )
        });
        let call = Call {
            caller: None,
            params: Params::default(),
            query: Query::parse(None),
            headers: HeaderMap::from_iter(headers),
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        };
        Sites { trusts_proxy }.asked(&call)
    }

    fn site(origin: &str, host: &str) -> Option<Site> {
        let [origin, host] = [origin, host].map(str::to_owned);
        Some(Site { origin, host })
    }

    #[test]
    fn a_request_is_for_the_site_its_host_names() {
        let shop = site("https://shop.example", "shop.example");
        assert_eq!(asked(false, &[("host", "shop.example")]), shop);
        assert_eq!(asked(false, &[("host", "Shop.example:443")]), shop);
        for (host, origin, name) in [
            ("localhost:5173", "http://localhost:5173", "localhost"),
            ("shop.test", "http://shop.test", "shop.test"),
            ("[::1]:80", "http://[::1]", "[::1]"),
        ] {
            assert_eq!(asked(false, &[("host", host)]), site(origin, name));
        }
        assert_eq!(asked(false, &[]), None);
    }

    #[test]
    fn only_a_proxy_that_is_trusted_says_otherwise() {
        let headers = [
            ("host", "api.internal"),
            ("x-forwarded-host", "Shop.Example, other.example"),
            ("x-forwarded-proto", "https"),
        ];
        let shop = site("https://shop.example", "shop.example");
        assert_eq!(asked(true, &headers), shop);
        assert_eq!(
            asked(false, &headers),
            site("https://api.internal", "api.internal")
        );
        // Only a site of a test is ever asked for without TLS.
        for (proto, origin) in [
            ("http", "http://shop.test"),
            ("https", "https://shop.test"),
            ("ftp", "http://shop.test"),
        ] {
            let headers = [("host", "shop.test"), ("x-forwarded-proto", proto)];
            assert_eq!(asked(true, &headers), site(origin, "shop.test"));
        }
    }

    #[test]
    fn a_page_of_another_site_asks_for_nothing() {
        let from = |origin| asked(false, &[("host", "shop.example"), ("origin", origin)]);
        let shop = site("https://shop.example", "shop.example");
        for origin in [
            "https://shop.example",
            " https://SHOP.example:443/path ",
            "",
        ] {
            assert_eq!(from(origin), shop, "{origin}");
        }
        for origin in [
            "http://shop.example",
            "https://shop.example:444",
            "https://shop.example.test",
            "https://example",
            "null",
            "shop.example",
        ] {
            assert_eq!(from(origin), None, "{origin}");
        }
    }
}
