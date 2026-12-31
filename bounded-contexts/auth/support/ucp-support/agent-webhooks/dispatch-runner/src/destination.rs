//! Where a webhook may go: to public HTTPS hosts, by the rule of outbound-destination.ts.
use chase_sets_platform_runtime::outbound::public;
use std::net::IpAddr;
use url::{Host, Url};

/// Whether a name stands for the machine that looks it up, whatever it is told.
fn local(name: &str) -> bool {
    let name = name.strip_suffix('.').unwrap_or(name);
    name == "localhost" || name.ends_with(".localhost")
}

/// How far a sender reaches.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reach {
    /// Public hosts, over TLS.
    Public,
    /// This machine alone, for a stand-in.
    #[cfg(any(test, feature = "loopback-receiver"))]
    Loopback,
}

impl Reach {
    /// `acceptsOutboundUrl`: whether a webhook may go to an address of this form. What any
    /// other name than this machine's stands for is looked up first, and asked of `admits`.
    pub fn allows(self, url: &Url) -> bool {
        let (admitted, here) = match url.host() {
            Some(Host::Domain(name)) => (true, local(name)),
            Some(Host::Ipv4(address)) => (self.admits(address.into()), address.is_loopback()),
            Some(Host::Ipv6(address)) => (self.admits(address.into()), address.is_loopback()),
            None => (false, false),
        };
        // Only a stand-in is on this machine, and only one there may do without TLS.
        let stand_in = self != Self::Public;
        let scheme = match url.scheme() {
            "https" => stand_in || !here,
            "http" => stand_in && here,
            _ => false,
        };
        scheme
            && admitted
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none_or(str::is_empty)
    }

    /// Whether it may connect to this host.
    pub fn admits(self, address: IpAddr) -> bool {
        match self {
            Self::Public => public(address),
            #[cfg(any(test, feature = "loopback-receiver"))]
            Self::Loopback => address.is_loopback(),
        }
    }
}
