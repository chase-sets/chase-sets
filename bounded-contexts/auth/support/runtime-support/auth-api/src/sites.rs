//! Which site a request is for: `resolvePublicRequestOrigin` of `infrastructure/platform-runtime/http.ts` and
//! `resolveWebAuthnRelyingParty` of `support/auth-support/webauthn.ts`.

use chase_sets_api_mounts::{Call, Hosted};
use chase_sets_projection_runner::js;
use url::Url;

/// Whether the proxy in front says what the browser asked for.
pub const TRUSTS_PROXY: &str = "CHASE_SETS_TRUST_FORWARDED_HEADERS";

/// Where the marketplace's pages are.
pub const MARKETPLACE: &str = "CHASE_SETS_MARKETPLACE_ORIGIN";

#[derive(Clone, Debug)]
pub struct Sites {
    trusts_proxy: bool,
    marketplace: Option<String>,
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
            marketplace: hosted.setting(MARKETPLACE).and_then(marketplace),
        }
    }

    /// `marketplacePageOrigin`: for a link in an email. Without a marketplace that can be named it leads to the site
    /// that was asked.
    pub fn pages(&self, call: &Call) -> Option<String> {
        self.pages_of(&self.public(call))
    }

    /// The same for a request whose public origin is known.
    pub fn pages_of(&self, public: &str) -> Option<String> {
        if let Some(marketplace) = &self.marketplace {
            return Some(marketplace.clone());
        }
        let public = Url::parse(public).ok()?;
        Some(public.origin().ascii_serialization())
    }

    /// `isFromOwnOrigin`: whether a page of ours says that it sent this. One that says nothing does not.
    pub fn is_ours(&self, call: &Call) -> bool {
        let sent = call.header("origin");
        let is_ours = sent.is_some_and(|sent| *sent == *self.public(call));
        is_ours && call.header("sec-fetch-site").as_deref() != Some("cross-site")
    }

    /// Whether another site says that it sent this. One that says nothing is taken for ours.
    pub fn is_elsewhere(&self, call: &Call) -> bool {
        let sent = call.header("origin");
        let is_elsewhere = sent.is_some_and(|sent| *sent != *self.public(call));
        is_elsewhere || call.header("sec-fetch-site").as_deref() == Some("cross-site")
    }

    /// `resolvePublicRequestOrigin`: as text, and not yet looked at.
    pub fn public(&self, call: &Call) -> String {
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
    pub fn asked(&self, call: &Call) -> Option<Site> {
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

fn marketplace(set: &str) -> Option<String> {
    let url = Url::parse(js::trim(set)).ok()?;
    let is_usable = match url.scheme() {
        "https" => true,
        "http" => ["localhost", "127.0.0.1"].contains(&url.host_str()?),
        _ => false,
    };
    is_usable.then(|| url.origin().ascii_serialization())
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
        sites(trusts_proxy, None).asked(&call(headers))
    }

    fn sites(trusts_proxy: bool, set: Option<&str>) -> Sites {
        Sites {
            trusts_proxy,
            marketplace: set.and_then(marketplace),
        }
    }

    fn call(headers: &[(&'static str, &'static str)]) -> Call {
        let headers = headers.iter().map(|(name, value)| {
            (
                HeaderName::from_static(name),
                HeaderValue::from_static(value),
            )
        });
        Call {
            caller: None,
            params: Params::default(),
            query: Query::parse(None),
            headers: HeaderMap::from_iter(headers),
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        }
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

    #[test]
    fn a_link_leads_to_the_marketplace() {
        let call = call(&[("host", "admin.example")]);
        let admin = "https://admin.example";
        for (set, leads) in [
            (" https://shop.example/sell?x=1 ", "https://shop.example"),
            ("http://localhost:3000", "http://localhost:3000"),
            ("http://127.0.0.1", "http://127.0.0.1"),
            ("http://shop.example", admin),
            ("ftp://shop.example", admin),
            ("shop.example", admin),
            ("", admin),
        ] {
            let pages = sites(false, Some(set)).pages(&call);
            assert_eq!(pages.as_deref(), Some(leads), "{set:?}");
        }
        assert_eq!(sites(false, None).pages(&call).as_deref(), Some(admin));
    }

    #[test]
    fn a_page_has_to_say_that_it_is_ours() {
        let is_ours = |headers: &[(&'static str, &'static str)]| {
            let host = [("host", "shop.example")];
            sites(false, None).is_ours(&call(&[&host[..], headers].concat()))
        };
        let own = ("origin", "https://shop.example");
        assert!(is_ours(&[own]));
        assert!(is_ours(&[own, ("sec-fetch-site", "same-origin")]));
        assert!(!is_ours(&[own, ("sec-fetch-site", "cross-site")]));
        assert!(!is_ours(&[]));
        for other in [
            "null",
            "https://shop.example/",
            "https://SHOP.example",
            "http://shop.example",
        ] {
            assert!(!is_ours(&[("origin", other)]), "{other}");
        }
    }

    #[test]
    fn a_page_that_says_nothing_is_not_elsewhere() {
        let is_elsewhere = |headers: &[(&'static str, &'static str)]| {
            let host = [("host", "shop.example")];
            sites(false, None).is_elsewhere(&call(&[&host[..], headers].concat()))
        };
        let own = ("origin", "https://shop.example");
        for headers in [&[][..], &[own], &[own, ("sec-fetch-site", "same-origin")]] {
            assert!(!is_elsewhere(headers));
        }
        for headers in [
            &[own, ("sec-fetch-site", "cross-site")][..],
            &[("sec-fetch-site", "cross-site")],
            &[("origin", "null")],
            &[("origin", "http://shop.example")],
        ] {
            assert!(is_elsewhere(headers));
        }
    }
}
