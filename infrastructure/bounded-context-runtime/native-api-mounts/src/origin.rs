//! `resolvePublicRequestOrigin`: the address a caller used, as far as the request tells.

use chase_sets_projection_runner::js;

/// Whether a proxy in front says which host and protocol a caller used.
pub const TRUST_FORWARDED: &str = "CHASE_SETS_TRUST_FORWARDED_HEADERS";

/// What the host was told of its proxy, by the name of the setting.
pub fn trusts_forwarded<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> bool {
    setting(TRUST_FORWARDED).is_some_and(|told| js::trim(told).eq_ignore_ascii_case("true"))
}

/// `header` gives a header's text, repeats joined by commas. None where the host holds what no name or
/// address of a host does.
pub fn of(header: impl Fn(&str) -> Option<String>, trusts_forwarded: bool) -> Option<String> {
    let first = |name: &str| {
        let value = header(name).filter(|_| trusts_forwarded)?;
        let first = value.split(',').next()?;
        Some(first.trim().to_ascii_lowercase())
    };
    let host = first("x-forwarded-host")
        .filter(|host| !host.is_empty())
        .or_else(|| header("host"))?;
    let is_plain = |byte: u8| byte.is_ascii_alphanumeric() || b".-_:[]".contains(&byte);
    if host.is_empty() || !host.bytes().all(is_plain) {
        return None;
    }
    let proto = first("x-forwarded-proto");
    let is_secure = proto.as_deref() == Some("https") || !is_local(&host)?;
    let scheme = if is_secure { "https" } else { "http" };
    Some(format!("{scheme}://{host}"))
}

/// `isLocalHost`. None for a bracket that nothing closes.
fn is_local(host: &str) -> Option<bool> {
    let name = match host.strip_prefix('[') {
        Some(address) => address.split_once(']')?.0,
        None => host.split(':').next()?,
    };
    let name = name.to_ascii_lowercase();
    Some(
        matches!(name.as_str(), "localhost" | "127.0.0.1" | "0.0.0.0" | "::1")
            || name.ends_with(".localhost")
            || name.ends_with(".test"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(headers: &[(&str, &str)], trusts_forwarded: bool) -> Option<String> {
        let header = |name: &str| {
            let found = headers.iter().find(|(given, _)| *given == name);
            found.map(|(_, value)| (*value).to_owned())
        };
        of(header, trusts_forwarded)
    }

    #[test]
    fn only_a_local_host_is_reached_in_plaintext() {
        for (host, expected) in [
            ("shop.example", "https://shop.example"),
            ("Shop.Example:8080", "https://Shop.Example:8080"),
            ("localhost:6182", "http://localhost:6182"),
            ("API.Test", "http://API.Test"),
            ("a.localhost", "http://a.localhost"),
            ("127.0.0.1:1", "http://127.0.0.1:1"),
            ("0.0.0.0", "http://0.0.0.0"),
            ("[::1]:80", "http://[::1]:80"),
            ("[::2]", "https://[::2]"),
            ("test", "https://test"),
            ("127.0.0.2", "https://127.0.0.2"),
        ] {
            assert_eq!(told(&[("host", host)], false).as_deref(), Some(expected));
        }
    }

    #[test]
    fn a_proxy_is_believed_only_where_it_is_trusted() {
        let sent = [
            ("host", "api.test"),
            ("x-forwarded-host", " Shop.Example , other.example"),
            ("x-forwarded-proto", "HTTPS, http"),
        ];
        assert_eq!(told(&sent, true).as_deref(), Some("https://shop.example"));
        assert_eq!(told(&sent, false).as_deref(), Some("http://api.test"));
        for (host, proto, expected) in [
            ("api.test", "https", "https://api.test"),
            ("api.test", "ftp", "http://api.test"),
            ("shop.example", "http", "https://shop.example"),
            ("", "https", "https://api.test"),
            (" ,shop.example", "", "http://api.test"),
        ] {
            let sent = [
                ("host", "api.test"),
                ("x-forwarded-host", host),
                ("x-forwarded-proto", proto),
            ];
            assert_eq!(told(&sent, true).as_deref(), Some(expected));
        }
    }

    #[test]
    fn what_no_host_is_called_is_not_repeated() {
        for host in [
            "",
            "a b",
            "a/b",
            "a\"b",
            "a@b",
            "b\u{fc}cher.example",
            "[::1",
        ] {
            assert_eq!(told(&[("host", host)], false), None);
        }
        assert_eq!(told(&[], true), None);
        let sent = [("host", "api.test"), ("x-forwarded-host", "a<b")];
        assert_eq!(told(&sent, true), None);
    }

    #[test]
    fn a_proxy_is_trusted_only_where_the_setting_says_true() {
        let trusts = |told: Option<&'static str>| {
            trusts_forwarded(|name| told.filter(|_| name == TRUST_FORWARDED))
        };
        assert!(trusts(Some(" TRUE ")));
        for told in [None, Some(""), Some("1"), Some("yes")] {
            assert!(!trusts(told));
        }
    }
}
