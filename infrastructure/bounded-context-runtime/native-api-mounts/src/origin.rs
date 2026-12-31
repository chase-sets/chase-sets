//! Which site a request is for: `resolvePublicRequestOrigin` of `infrastructure/platform-runtime/http.ts`.

use crate::Call;
use chase_sets_projection_runner::js;

/// The setting that says whether the proxy in front tells what the browser asked for.
pub const TRUSTS_PROXY: &str = "CHASE_SETS_TRUST_FORWARDED_HEADERS";

/// `trustForwardedHeaders`
pub fn trusts_proxy(set: Option<&str>) -> bool {
    set.is_some_and(|set| js::trim(set).to_lowercase() == "true")
}

/// As text, and not yet looked at.
pub fn public_origin(call: &Call, trusts_proxy: bool) -> String {
    let forwarded = |name| {
        let sent = call.header(name).filter(|_| trusts_proxy)?;
        let first = sent.split(',').next().unwrap_or_default();
        Some(js::trim(first).to_lowercase())
    };
    let host = forwarded("x-forwarded-host").filter(|host| !host.is_empty());
    let host = host.or_else(|| call.header("host")).unwrap_or_default();
    // The proxy speaks HTTP to this host, whatever the browser speaks to the proxy.
    let is_https = match forwarded("x-forwarded-proto").as_deref() {
        Some("https") => true,
        _ => !is_local(&host),
    };
    format!("{}://{host}", if is_https { "https" } else { "http" })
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
    use crate::{Body, Commits, Params, Query};
    use http::{HeaderMap, HeaderName, HeaderValue};

    fn asked(is_trusted: bool, headers: &[(&'static str, &'static str)]) -> String {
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
        public_origin(&call, is_trusted)
    }

    #[test]
    fn a_request_is_for_the_site_its_host_names() {
        for (host, origin) in [
            ("shop.example", "https://shop.example"),
            ("localhost:5173", "http://localhost:5173"),
            ("shop.test", "http://shop.test"),
            ("a.localhost", "http://a.localhost"),
            ("[::1]:80", "http://[::1]:80"),
        ] {
            assert_eq!(asked(false, &[("host", host)]), origin);
        }
    }

    #[test]
    fn only_a_proxy_that_is_trusted_says_otherwise() {
        let headers = [
            ("host", "localhost"),
            ("x-forwarded-host", "Shop.Test, other.example"),
            ("x-forwarded-proto", "https"),
        ];
        assert_eq!(asked(true, &headers), "https://shop.test");
        assert_eq!(asked(false, &headers), "http://localhost");
        for proto in ["http", "ftp"] {
            let named = |host| [("host", host), ("x-forwarded-proto", proto)];
            assert_eq!(asked(true, &named("shop.test")), "http://shop.test");
            assert_eq!(asked(true, &named("shop.example")), "https://shop.example");
        }
        assert!(trusts_proxy(Some(" TRUE ")));
        assert!(!trusts_proxy(Some("1")) && !trusts_proxy(None));
    }
}