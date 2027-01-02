//! Which version of the protocol a request speaks, as `mcp-protocol.ts` reads it, for the methods that
//! are answered here.

use chase_sets_api_mounts::coerce;
use corten::http::HeaderMap;
use serde_json::{Value, json};

pub const FIRST: &str = "2025-06-18";
/// Without a session: every request says who asks and what they can do.
pub const STATELESS: &str = "2026-07-28";
const SUPPORTED: [&str; 3] = [FIRST, "2025-11-25", STATELESS];

pub const VERSION: &str = "MCP-Protocol-Version";
pub const METHOD: &str = "Mcp-Method";
pub const NAME: &str = "Mcp-Name";
const CLIENT_NAME: &str = "Mcp-Client-Name";
const CLIENT_VERSION: &str = "Mcp-Client-Version";
const CLIENT_CAN: &str = "Mcp-Client-Capabilities";

pub const META_VERSION: &str = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT: &str = "io.modelcontextprotocol/clientInfo";
pub const META_CAN: &str = "io.modelcontextprotocol/clientCapabilities";

pub const UNSUPPORTED: i32 = -32004;
pub const INVALID_PARAMS: i32 = -32602;
const INVALID_HEADER: i32 = -32001;

#[derive(Debug, Eq, PartialEq)]
pub enum Refused {
    /// The code, the message, and what is said beside them.
    Told(i32, String, Option<Value>),
    /// Only JavaScript can say what a header holds.
    Unclear,
}

fn told<T>(code: i32, message: String) -> Result<T, Refused> {
    Err(Refused::Told(code, message, None))
}

fn unsupported<T>(version: &str) -> Result<T, Refused> {
    Err(Refused::Told(
        UNSUPPORTED,
        format!("Unsupported MCP protocol version '{version}'."),
        Some(json!({ "requestedVersion": version, "supportedVersions": SUPPORTED })),
    ))
}

/// `String.prototype.trim`, and None for what it leaves nothing of.
pub fn some(text: &str) -> Option<&str> {
    let is_space = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    Some(text.trim_matches(is_space)).filter(|text| !text.is_empty())
}

/// `expectedMcpNameHeaderValue`: the tool or the resource a request names. None for an empty name too.
pub fn target<'a>(method: Option<&str>, params: &'a Value) -> Option<&'a str> {
    let named = match method? {
        "tools/call" | "prompts/get" => &params["name"],
        "resources/read" => &params["uri"],
        _ => return None,
    };
    named.as_str().filter(|named| !named.is_empty())
}

#[derive(Debug, Eq, PartialEq)]
pub struct Protocol {
    version: String,
    is_from_header: bool,
}

impl Protocol {
    /// `resolveMcpRequestProtocol` and then `validateMcpRoutingHeaders`, by the native policy. `method` is None
    /// for one that is no text, and `target` what the request names.
    pub fn of(
        headers: &HeaderMap,
        method: Option<&str>,
        target: Option<&str>,
        params: &Value,
    ) -> Result<Self, Refused> {
        let header = |name: &str| {
            let text = chase_sets_api_mounts::text_of(headers, name)?;
            some(&text).map(str::to_owned)
        };
        let meta = &params["_meta"];
        let meant = meta[META_VERSION].as_str().and_then(some);
        let given = header(VERSION);
        let version = match (given.as_deref(), meant) {
            (Some(given), _) if !SUPPORTED.contains(&given) => return unsupported(given),
            (Some(given), Some(meant)) if given != meant => {
                return told(
                    INVALID_HEADER,
                    format!("{VERSION} must match params._meta.{META_VERSION}."),
                );
            }
            (Some(given), _) => given,
            (None, Some(meant)) if !SUPPORTED.contains(&meant) => return unsupported(meant),
            (None, Some(STATELESS)) => {
                return told(
                    INVALID_HEADER,
                    format!("{VERSION} is required for MCP protocol version {STATELESS}."),
                );
            }
            (None, meant) => meant.unwrap_or(FIRST),
        };
        let is_stateless = version == STATELESS;
        if is_stateless {
            let needs = |what: String| {
                told(
                    INVALID_PARAMS,
                    format!("MCP protocol version {STATELESS} requires {what}."),
                )
            };
            if meant != Some(STATELESS) {
                return needs(format!("params._meta.{META_VERSION}"));
            }
            let client = &meta[META_CLIENT];
            let says = |name: &str| client[name].as_str().and_then(some).is_some();
            let is_known = says("name") && says("version")
                || header(CLIENT_NAME).is_some() && header(CLIENT_VERSION).is_some();
            if !is_known {
                return needs(format!(
                    "client info in params._meta.{META_CLIENT} or {CLIENT_NAME}/{CLIENT_VERSION}"
                ));
            }
            if !meta[META_CAN].is_object() {
                let can = header(CLIENT_CAN).map(|can| {
                    let read = coerce::parse(can.as_bytes());
                    read.ok_or_else(|| coerce::is_no_json(can.as_bytes()))
                });
                match can {
                    Some(Ok(can)) if can.is_object() => {}
                    Some(Err(false)) => return Err(Refused::Unclear),
                    Some(Ok(_) | Err(true)) | None => {
                        return needs(format!(
                            "client capabilities in params._meta.{META_CAN} or {CLIENT_CAN}"
                        ));
                    }
                }
            }
        }
        let (routed, named) = (header(METHOD), header(NAME));
        if is_stateless || routed.is_some() || named.is_some() {
            match routed {
                None => {
                    return told(
                        INVALID_HEADER,
                        format!("{METHOD} is required for this MCP request."),
                    );
                }
                Some(routed) if method != Some(routed.as_str()) => {
                    return told(
                        INVALID_HEADER,
                        format!("{METHOD} must match the JSON-RPC method."),
                    );
                }
                Some(_) => {}
            }
            match named.as_deref() {
                None if target.is_some() => {
                    let method = method.unwrap_or_default();
                    return told(INVALID_HEADER, format!("{NAME} is required for {method}."));
                }
                Some(named) if target.is_some_and(|target| target != named) => {
                    let message = format!("{NAME} must match the MCP request target.");
                    return told(INVALID_HEADER, message);
                }
                _ => {}
            }
        }
        Ok(Self {
            version: version.to_owned(),
            is_from_header: given.is_some(),
        })
    }

    /// `initialize`, or why there is none.
    pub fn begin(&self, params: &Value) -> Result<Value, String> {
        let wanted = params["protocolVersion"].as_str().unwrap_or_default();
        if self.version == STATELESS || wanted == STATELESS {
            return Err(format!(
                "initialize is not supported for MCP protocol version {STATELESS}. Use server/discover and per-request metadata."
            ));
        }
        let version = if self.is_from_header {
            &self.version
        } else if SUPPORTED.contains(&wanted) {
            wanted
        } else {
            FIRST
        };
        Ok(json!({
            "protocolVersion": version,
            "serverInfo": server(),
            "capabilities": capabilities(),
        }))
    }
}

/// `mcpServerDiscovery`
pub fn discovery() -> Value {
    json!({
        "protocolVersions": SUPPORTED,
        "serverInfo": server(),
        "capabilities": capabilities(),
    })
}

fn server() -> Value {
    json!({ "name": "chase-sets-platform", "version": "0.1.0" })
}

/// The host has no extensions, as the TypeScript API is given none.
fn capabilities() -> Value {
    json!({ "tools": {}, "resources": {}, "extensions": {} })
}

#[cfg(test)]
mod tests {
    use super::*;
    use corten::http::{HeaderName, HeaderValue};

    fn of(headers: &[(&str, &str)], params: &Value) -> Result<Protocol, Refused> {
        let headers = headers.iter().map(|(name, value)| {
            let name: HeaderName = name.parse().unwrap();
            (name, HeaderValue::from_str(value).unwrap())
        });
        Protocol::of(&headers.collect(), Some("tools/list"), None, params)
    }

    fn code(told: Result<Protocol, Refused>) -> Option<i32> {
        match told {
            Ok(_) => None,
            Err(Refused::Told(code, ..)) => Some(code),
            Err(Refused::Unclear) => Some(0),
        }
    }

    #[test]
    fn a_version_comes_from_the_header_or_the_request() {
        let meta = |version: &str| json!({ "_meta": { META_VERSION: version } });
        let speaks =
            |headers: &[(&str, &str)], params: Value| of(headers, &params).unwrap().version;
        assert_eq!(speaks(&[], Value::Null), FIRST);
        assert_eq!(speaks(&[(VERSION, " ")], json!([])), FIRST);
        assert_eq!(speaks(&[], meta(" 2025-11-25 ")), "2025-11-25");
        assert_eq!(
            speaks(&[(VERSION, "2025-11-25")], Value::Null),
            "2025-11-25"
        );
        for (header, params, expected) in [
            (Some("2024-01-01"), Value::Null, UNSUPPORTED),
            (None, meta("2024-01-01"), UNSUPPORTED),
            (Some(FIRST), meta("2025-11-25"), INVALID_HEADER),
            (None, meta(STATELESS), INVALID_HEADER),
            (Some(STATELESS), Value::Null, INVALID_PARAMS),
        ] {
            let headers: Vec<_> = header
                .map(|version| (VERSION, version))
                .into_iter()
                .collect();
            assert_eq!(code(of(&headers, &params)), Some(expected), "{header:?}");
        }
    }

    #[test]
    fn a_request_without_a_session_says_who_asks_and_names_its_method() {
        let all = json!({
            "_meta": {
                META_VERSION: STATELESS,
                META_CLIENT: { "name": "a", "version": "1" },
                META_CAN: {},
            }
        });
        let version = (VERSION, STATELESS);
        let method = (METHOD, "tools/list");
        assert_eq!(code(of(&[version, method], &all)), None);
        assert_eq!(code(of(&[version], &all)), Some(INVALID_HEADER));
        assert_eq!(
            code(of(&[version, (METHOD, "initialize")], &all)),
            Some(INVALID_HEADER)
        );
        let bare = json!({ "_meta": { META_VERSION: STATELESS } });
        let client = [(CLIENT_NAME, "a"), (CLIENT_VERSION, "1")];
        let with = |can: &'static str| {
            of(
                &[version, method, client[0], client[1], (CLIENT_CAN, can)],
                &bare,
            )
        };
        assert_eq!(code(of(&[version, method], &bare)), Some(INVALID_PARAMS));
        for (can, expected) in [
            ("{}", None),
            ("[]", Some(INVALID_PARAMS)),
            ("{", Some(INVALID_PARAMS)),
            ("1e999", Some(0)),
        ] {
            assert_eq!(code(with(can)), expected, "{can}");
        }
    }

    #[test]
    fn a_header_that_names_the_target_names_the_same() {
        let of = |headers: &[(&str, &str)], target: Option<&str>| {
            let headers = headers.iter().map(|(name, value)| {
                let name: HeaderName = name.parse().unwrap();
                (name, HeaderValue::from_str(value).unwrap())
            });
            code(Protocol::of(
                &headers.collect(),
                Some("tools/call"),
                target,
                &Value::Null,
            ))
        };
        let method = (METHOD, "tools/call");
        let refused = Some(INVALID_HEADER);
        for (headers, target, expected) in [
            (&[][..], Some("a"), None),
            (&[method], Some("a"), refused),
            (&[method], None, None),
            (&[method, (NAME, " a ")], Some("a"), None),
            (&[method, (NAME, "b")], Some("a"), refused),
            (&[method, (NAME, "b")], None, None),
            (&[(NAME, "a")], Some("a"), refused),
        ] {
            assert_eq!(of(headers, target), expected, "{headers:?} {target:?}");
        }
    }

    #[test]
    fn a_method_that_is_no_text_matches_no_header() {
        let of = |headers: &[(&'static str, &'static str)]| {
            let headers = headers.iter().map(|(name, value)| {
                let name: HeaderName = name.parse().unwrap();
                (name, HeaderValue::from_static(value))
            });
            code(Protocol::of(&headers.collect(), None, None, &Value::Null))
        };
        assert_eq!(of(&[]), None);
        assert_eq!(of(&[(METHOD, "5")]), Some(INVALID_HEADER));
    }

    #[test]
    fn a_request_names_a_tool_a_prompt_or_a_resource() {
        let params = json!({ "name": "a", "uri": "b" });
        for (method, named) in [
            (Some("tools/call"), Some("a")),
            (Some("prompts/get"), Some("a")),
            (Some("resources/read"), Some("b")),
            (Some("tools/list"), None),
            (None, None),
        ] {
            assert_eq!(target(method, &params), named, "{method:?}");
        }
        for params in [json!({ "name": "" }), json!({ "name": 5 }), json!(["a"])] {
            assert_eq!(target(Some("tools/call"), &params), None, "{params}");
        }
    }

    #[test]
    fn a_session_begins_with_a_version_both_know() {
        let begun = |headers: &[(&str, &str)], wanted: &str| {
            let params = json!({ "protocolVersion": wanted });
            let begun = of(headers, &params).unwrap().begin(&params);
            begun.map(|told| told["protocolVersion"].as_str().unwrap().to_owned())
        };
        assert_eq!(begun(&[], "2025-11-25").as_deref(), Ok("2025-11-25"));
        assert_eq!(begun(&[], "1999-01-01").as_deref(), Ok(FIRST));
        assert_eq!(
            begun(&[(VERSION, FIRST)], "2025-11-25").as_deref(),
            Ok(FIRST)
        );
        assert!(begun(&[], STATELESS).is_err());
    }
}
