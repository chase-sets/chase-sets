//! Where a webhook may go: to public HTTPS hosts, by the rule of outbound-destination.ts.
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use url::{Host, Url};

/// Networks without a public host, each with the length of its prefix.
pub(crate) const SPECIAL_V4: [(Ipv4Addr, u32); 18] = [
    (Ipv4Addr::new(0, 0, 0, 0), 8),
    (Ipv4Addr::new(10, 0, 0, 0), 8),
    (Ipv4Addr::new(100, 64, 0, 0), 10),
    (Ipv4Addr::new(127, 0, 0, 0), 8),
    (Ipv4Addr::new(169, 254, 0, 0), 16),
    (Ipv4Addr::new(172, 16, 0, 0), 12),
    (Ipv4Addr::new(192, 0, 0, 0), 24),
    (Ipv4Addr::new(192, 0, 2, 0), 24),
    (Ipv4Addr::new(192, 31, 196, 0), 24),
    (Ipv4Addr::new(192, 52, 193, 0), 24),
    (Ipv4Addr::new(192, 88, 99, 0), 24),
    (Ipv4Addr::new(192, 168, 0, 0), 16),
    (Ipv4Addr::new(192, 175, 48, 0), 24),
    (Ipv4Addr::new(198, 18, 0, 0), 15),
    (Ipv4Addr::new(198, 51, 100, 0), 24),
    (Ipv4Addr::new(203, 0, 113, 0), 24),
    (Ipv4Addr::new(224, 0, 0, 0), 4),
    (Ipv4Addr::new(240, 0, 0, 0), 4),
];
/// The one IPv6 network with public hosts, and those in it without.
pub(crate) const GLOBAL_V6: (Ipv6Addr, u32) = (Ipv6Addr::new(0x2000, 0, 0, 0, 0, 0, 0, 0), 3);
pub(crate) const SPECIAL_V6: [(Ipv6Addr, u32); 5] = [
    (Ipv6Addr::new(0x2001, 0, 0, 0, 0, 0, 0, 0), 23),
    (Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 0), 32),
    (Ipv6Addr::new(0x2002, 0, 0, 0, 0, 0, 0, 0), 16),
    (Ipv6Addr::new(0x2620, 0x4f, 0x8000, 0, 0, 0, 0, 0), 48),
    (Ipv6Addr::new(0x3fff, 0, 0, 0, 0, 0, 0, 0), 20),
];

/// Whether an address can be a public host's. An IPv4 address written as IPv6 never is.
pub fn public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => !SPECIAL_V4.iter().any(|(network, length)| {
            let host = 32 - length;
            address.to_bits() >> host == network.to_bits() >> host
        }),
        IpAddr::V6(address) => {
            let within = |(network, length): &(Ipv6Addr, u32)| {
                let host = 128 - length;
                address.to_bits() >> host == network.to_bits() >> host
            };
            within(&GLOBAL_V6) && !SPECIAL_V6.iter().any(within)
        }
    }
}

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
