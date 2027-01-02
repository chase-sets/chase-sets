//! Which version of the protocol a request to `/ucp/mcp` speaks: `mcp-protocol.ts` by the policy it has for
//! shops. A request that names its version itself speaks as one without a session.

use crate::agent_tools::protocol::{
    FIRST, INVALID_PARAMS, META_CAN, META_VERSION, METHOD, NAME, STATELESS, UNSUPPORTED, VERSION,
    some,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chase_sets_api_mounts::text_of;
use corten::http::HeaderMap;
use serde_json::{Value, json};

/// The versions of a client that has begun with `initialize`.
const WITH_A_SESSION: [&str; 2] = [FIRST, "2025-11-25"];
pub const SUPPORTED: [&str; 3] = [STATELESS, "2025-11-25", FIRST];

/// The codes for a request that names its own version.
const OTHER_VERSION: i32 = -32022;
const INVALID_HEADER: i32 = -32020;

const NAMED: [&str; 3] = ["tools/call", "resources/read", "prompts/get"];
const ENCODED: &str = "=?base64?";

/// Why a request is not answered: the code, the message, and what is said beside them.
#[derive(Debug, Eq, PartialEq)]
pub struct Refused(pub i32, pub String, pub Option<Value>);

fn refused(code: i32, message: String) -> Result<(), Refused> {
    Err(Refused(code, message, None))
}

/// `isModernUcpMcpRequest`. A method that is no text is None.
pub fn is_modern(method: Option<&str>, params: &Value) -> bool {
    let meta = params["_meta"].as_object();
    method != Some("initialize") && meta.is_some_and(|meta| meta.contains_key(META_VERSION))
}

/// The version a client begins with: `negotiateMcpProtocolVersion`.
pub fn begun(params: &Value) -> &'static str {
    let wanted = &params["protocolVersion"];
    let mut known = WITH_A_SESSION.into_iter();
    known.find(|known| wanted == known).unwrap_or(FIRST)
}

/// `resolveMcpRequestProtocol` and then `validateMcpRoutingHeaders`
pub fn check(headers: &HeaderMap, method: Option<&str>, params: &Value) -> Result<(), Refused> {
    let header = |name: &str| some(&text_of(headers, name)?).map(str::to_owned);
    let given = header(VERSION);
    let unsupported = |version: &str| format!("Unsupported MCP protocol version '{version}'.");
    if !is_modern(method, params) {
        let Some(given) = given.filter(|given| !WITH_A_SESSION.contains(&given.as_str())) else {
            return Ok(());
        };
        let told = json!({ "requestedVersion": given, "supportedVersions": WITH_A_SESSION });
        return Err(Refused(UNSUPPORTED, unsupported(&given), Some(told)));
    }
    let meta = &params["_meta"];
    let Some(meant) = meta[META_VERSION].as_str().and_then(some) else {
        let message = format!("params._meta.{META_VERSION} must be a nonempty string.");
        return refused(INVALID_PARAMS, message);
    };
    if !SUPPORTED.contains(&meant) {
        let told = json!({ "supported": SUPPORTED, "requested": meant });
        return Err(Refused(OTHER_VERSION, unsupported(meant), Some(told)));
    }
    let needs = |name: &str| format!("{name} is required for this MCP request.");
    match given {
        None => return refused(INVALID_HEADER, needs(VERSION)),
        Some(given) if given != meant => {
            let message = format!("{VERSION} must match params._meta.{META_VERSION}.");
            return refused(INVALID_HEADER, message);
        }
        Some(_) => {}
    }
    if !meta[META_CAN].is_object() {
        let message = format!(
            "MCP protocol version {STATELESS} requires client capabilities in params._meta.{META_CAN}."
        );
        return refused(INVALID_PARAMS, message);
    }
    match header(METHOD) {
        None => return refused(INVALID_HEADER, needs(METHOD)),
        Some(routed) if method != Some(routed.as_str()) => {
            let message = format!("{METHOD} must match the JSON-RPC method.");
            return refused(INVALID_HEADER, message);
        }
        Some(_) => {}
    }
    let Some(method) = method.filter(|method| NAMED.contains(method)) else {
        return Ok(());
    };
    let Some(named) = header(NAME) else {
        return refused(INVALID_HEADER, format!("{NAME} is required for {method}."));
    };
    let target = if method == "resources/read" {
        "uri"
    } else {
        "name"
    };
    if decoded(named).as_deref() == params[target].as_str() {
        Ok(())
    } else {
        let message = format!("{NAME} must match the MCP request target.");
        refused(INVALID_HEADER, message)
    }
}

/// `decodedMcpName`: a name that no header can hold is told in Base64.
fn decoded(named: String) -> Option<String> {
    let Some(told) = named.strip_prefix(ENCODED) else {
        return Some(named);
    };
    let bytes = STANDARD.decode(told.strip_suffix("?=")?).ok()?;
    String::from_utf8(bytes).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use corten::http::{HeaderName, HeaderValue};

    fn told(headers: &[(&str, &str)], method: &str, params: &Value) -> Option<i32> {
        let headers = headers.iter().map(|(name, value)| {
            let name: HeaderName = name.parse().unwrap();
            (name, HeaderValue::from_str(value).unwrap())
        });
        let told = check(&headers.collect(), Some(method), params);
        told.err().map(|Refused(code, ..)| code)
    }

    #[test]
    fn a_client_with_a_session_names_its_version_in_a_header_or_not_at_all() {
        for (version, code) in [
            (None, None),
            (Some(" "), None),
            (Some(FIRST), None),
            (Some("2025-11-25"), None),
            // Only the request itself can ask for this one.
            (Some(STATELESS), Some(UNSUPPORTED)),
            (Some("2024-01-01"), Some(UNSUPPORTED)),
        ] {
            let headers: Vec<_> = version.map(|told| (VERSION, told)).into_iter().collect();
            assert_eq!(told(&headers, "tools/list", &Value::Null), code);
            let begins = json!({ "_meta": { META_VERSION: "1" } });
            assert_eq!(told(&headers, "initialize", &begins), code, "{version:?}");
        }
    }

    #[test]
    fn a_request_without_a_session_says_all_of_itself() {
        let all = json!({ "_meta": { META_VERSION: STATELESS, META_CAN: {} } });
        let with = |name: &str, value: Value| {
            let mut all = all.clone();
            all["_meta"][name] = value;
            all
        };
        let version = (VERSION, STATELESS);
        let method = (METHOD, "tools/list");
        for (headers, params, code) in [
            (vec![version, method], all.clone(), None),
            (
                vec![version, method],
                with(META_VERSION, json!(" ")),
                Some(INVALID_PARAMS),
            ),
            (
                vec![version, method],
                with(META_VERSION, json!(1)),
                Some(INVALID_PARAMS),
            ),
            (
                vec![version, method],
                with(META_VERSION, json!("1")),
                Some(OTHER_VERSION),
            ),
            (
                vec![version, method],
                with(META_VERSION, json!(FIRST)),
                Some(INVALID_HEADER),
            ),
            (
                vec![(VERSION, FIRST), method],
                with(META_VERSION, json!(FIRST)),
                None,
            ),
            (vec![method], all.clone(), Some(INVALID_HEADER)),
            (
                vec![version, method],
                with(META_CAN, json!([])),
                Some(INVALID_PARAMS),
            ),
            (vec![version], all.clone(), Some(INVALID_HEADER)),
            (
                vec![version, (METHOD, "tools/call")],
                all.clone(),
                Some(INVALID_HEADER),
            ),
        ] {
            assert_eq!(told(&headers, "tools/list", &params), code, "{params}");
        }
    }

    #[test]
    fn what_a_request_is_for_is_named_twice() {
        let params = |name: Value| json!({ "name": name, "_meta": { META_VERSION: STATELESS, META_CAN: {} } });
        let named = |header: Option<&str>, name: Value| {
            let mut headers = vec![(VERSION, STATELESS), (METHOD, "tools/call")];
            headers.extend(header.map(|header| (NAME, header)));
            told(&headers, "tools/call", &params(name))
        };
        assert_eq!(named(Some("a"), json!("a")), None);
        assert_eq!(named(Some("=?base64?w6k=?="), json!("\u{e9}")), None);
        assert_eq!(named(Some("=?base64??="), json!("")), None);
        for (header, name) in [
            (None, json!("a")),
            (Some("b"), json!("a")),
            (Some("a"), Value::Null),
            // Neither padded as it should be, nor UTF-8, nor closed.
            (Some("=?base64?w6k?="), json!("\u{e9}")),
            (Some("=?base64?/w==?="), json!("a")),
            (Some("=?base64?w6k="), json!("\u{e9}")),
        ] {
            assert_eq!(named(header, name.clone()), Some(INVALID_HEADER), "{name}");
        }
    }

    #[test]
    fn a_client_begins_with_a_version_that_has_a_session() {
        let begun = |version: Value| begun(&json!({ "protocolVersion": version }));
        assert_eq!(begun(json!("2025-11-25")), "2025-11-25");
        for other in [json!(STATELESS), json!("1"), Value::Null] {
            assert_eq!(begun(other), FIRST);
        }
    }
}
