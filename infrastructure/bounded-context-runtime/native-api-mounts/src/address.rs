//! The nearest address outside our own networks that a request came from: `resolveClientAddress` of
//! `infrastructure/platform-runtime/http.ts`. A stream without a caller is counted by it, and what one context
//! asks of another for a caller.

use crate::Call;
use chase_sets_projection_runner::js;

/// The setting that says whether the headers of the proxy in front are believed.
pub const TRUSTED: &str = "CHASE_SETS_TRUST_FORWARDED_HEADERS";

/// None where the headers of the proxy in front are not believed, or name none.
pub fn nearest_address(call: &Call, is_trusted: bool) -> Option<String> {
    if !is_trusted {
        return None;
    }
    let forwarded = call.header("x-forwarded-for").unwrap_or_default();
    let named = || {
        forwarded
            .split(',')
            .map(js::trim)
            .filter(|part| !part.is_empty())
    };
    let nearest = named().rfind(|part| !is_near(part)).or(named().next_back());
    nearest.map(str::to_lowercase).or_else(|| {
        call.header("x-real-ip")
            .map(|address| js::trim(&address).to_owned())
    })
}

/// `isLocalHost` or `isPrivateNetworkAddress`
fn is_near(address: &str) -> bool {
    let host = match address.strip_prefix('[') {
        // Without a closing bracket the TypeScript leaves the last character out.
        Some(rest) => rest.split_once(']').map_or_else(
            || {
                let mut all = rest.chars();
                all.next_back();
                all.as_str()
            },
            |(host, _)| host,
        ),
        None => address.split(':').next().unwrap_or_default(),
    };
    let host = host.to_lowercase();
    let second = |network: &str| {
        let (second, _) = host.strip_prefix(network)?.split_once('.')?;
        let is_number = !second.is_empty() && second.bytes().all(|byte| byte.is_ascii_digit());
        // `/^100\.(6[4-9]|...)/` takes no zero in front, and `/^172\.(\d+)/` does.
        let is_plain = network != "100." || !second.starts_with('0');
        second.parse::<u32>().ok().filter(|_| is_number && is_plain)
    };
    ["localhost", "127.0.0.1", "0.0.0.0", "::1"].contains(&host.as_str())
        || [".localhost", ".test"]
            .iter()
            .any(|end| host.ends_with(end))
        || ["10.", "192.168."]
            .iter()
            .any(|start| host.starts_with(start))
        || second("100.").is_some_and(|second| (64..=127).contains(&second))
        || second("172.").is_some_and(|second| (16..=31).contains(&second))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Body, Commits, Params, Query};
    use http::{HeaderMap, HeaderValue};

    fn call(headers: &[(&'static str, &str)]) -> Call {
        let mut all = HeaderMap::new();
        for (name, value) in headers {
            all.append(*name, HeaderValue::from_str(value).unwrap());
        }
        Call {
            caller: None,
            params: Params::default(),
            query: Query::parse(None),
            headers: all,
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        }
    }

    #[test]
    fn an_address_is_the_nearest_one_outside_our_own_networks() {
        for (forwarded, address) in [
            ("203.0.113.7", "203.0.113.7"),
            (
                "198.51.100.1, 203.0.113.7 , 10.0.0.1,172.16.0.9",
                "203.0.113.7",
            ),
            ("10.0.0.1, 192.168.1.1", "192.168.1.1"),
            ("203.0.113.7, 100.64.0.1, 100.127.9.9", "203.0.113.7"),
            ("203.0.113.7, 100.63.0.1", "100.63.0.1"),
            ("203.0.113.7, 172.32.0.1", "172.32.0.1"),
            ("203.0.113.7, localhost:80, a.test, [::1]:80", "203.0.113.7"),
            ("2001:DB8::7", "2001:db8::7"),
        ] {
            let call = call(&[("x-forwarded-for", forwarded), ("x-real-ip", "192.0.2.4")]);
            let nearest = nearest_address(&call, true);
            assert_eq!(nearest.as_deref(), Some(address), "{forwarded}");
            assert_eq!(nearest_address(&call, false), None);
        }
        let real = call(&[("x-forwarded-for", " , "), ("x-real-ip", " 192.0.2.4 ")]);
        assert_eq!(nearest_address(&real, true).as_deref(), Some("192.0.2.4"));
        assert_eq!(nearest_address(&call(&[]), true), None);
    }
}
