//! Which site a request is for, as its browser sees it: `resolvePublicRequestOrigin` of
//! `infrastructure/platform-runtime/http.ts`.

use crate::{Call, Hosted, Setting};
use chase_sets_projection_runner::js;

/// Whether the proxy in front says what the browser asked for. A context whose handlers use [`Sites`] lists it.
pub const TRUSTS_PROXY: Setting = Setting {
    name: "CHASE_SETS_TRUST_FORWARDED_HEADERS",
    is_needed: false,
};

/// Where the marketplace's pages are. A context that links to them lists it.
pub const MARKETPLACE: Setting = Setting {
    name: "CHASE_SETS_MARKETPLACE_ORIGIN",
    is_needed: false,
};

#[derive(Clone, Copy, Debug)]
pub struct Sites {
    trusts_proxy: bool,
}

impl Sites {
    pub fn of(hosted: &Hosted) -> Self {
        let set = hosted.setting(TRUSTS_PROXY.name);
        Self {
            trusts_proxy: set.is_some_and(|set| js::trim(set).to_lowercase() == "true"),
        }
    }

    /// Whether the request says which address its caller has: `resolveClientAddress` of the same file.
    pub fn tells_address(self, call: &Call) -> bool {
        let is_there = |text: &str| !js::trim(text).is_empty();
        let forwarded = call.header("x-forwarded-for").unwrap_or_default();
        let real = call.header("x-real-ip").unwrap_or_default();
        self.trusts_proxy && (forwarded.split(',').any(is_there) || is_there(&real))
    }

    /// The site's origin as text, and not yet looked at.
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
        let is_https = protocol.as_deref() == Some("https") || !is_local(&host);
        format!("{}://{host}", if is_https { "https" } else { "http" })
    }
}

/// `isLocalHost`
pub fn is_local(host: &str) -> bool {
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
    use crate::{Body, Commits, Params, Query};
    use http::{HeaderMap, HeaderName, HeaderValue};

    fn public(trusts_proxy: bool, headers: &[(&'static str, &'static str)]) -> String {
        let headers = headers.iter().map(|(name, value)| {
            let name = HeaderName::from_static(name);
            (name, HeaderValue::from_static(value))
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
        Sites { trusts_proxy }.public(&call)
    }

    #[test]
    fn a_request_is_for_the_site_its_host_names() {
        for (host, origin) in [
            ("shop.example", "https://shop.example"),
            ("Shop.example:443", "https://Shop.example:443"),
            ("localhost:5173", "http://localhost:5173"),
            ("shop.test", "http://shop.test"),
            ("[::1]:80", "http://[::1]:80"),
        ] {
            assert_eq!(public(false, &[("host", host)]), origin);
        }
        assert_eq!(public(false, &[]), "https://");
    }

    #[test]
    fn only_a_proxy_that_is_trusted_says_otherwise() {
        let headers = [
            ("host", "api.internal"),
            ("x-forwarded-host", "Shop.Example, other.example"),
            ("x-forwarded-proto", "https"),
        ];
        assert_eq!(public(true, &headers), "https://shop.example");
        assert_eq!(public(false, &headers), "https://api.internal");
        // Only a site of a test is ever asked for without TLS.
        for (proto, origin) in [
            ("http", "http://shop.test"),
            ("https", "https://shop.test"),
            ("ftp", "http://shop.test"),
        ] {
            let headers = [("host", "shop.test"), ("x-forwarded-proto", proto)];
            assert_eq!(public(true, &headers), origin);
        }
    }
}
