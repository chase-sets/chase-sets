//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or
//! see that nothing here depends on it, and then take the hash the failure names. What the documents
//! say is not here: `documents.json` is written from the TypeScript API's own answers.

const HTTP: &str = include_str!("../../http.ts");
const UCP: &str = include_str!("../../ucp.ts");
const CONTRACTS: &str = include_str!("../../ucp-contracts.ts");
const MCP: &str = include_str!("../../mcp.ts");
const OAUTH: &str = include_str!("../../../../bounded-contexts/auth/support/ucp-support/oauth.ts");
const CONFIG: &str = include_str!("../../../../deployables/platform-api/src/config.ts");

/// From the one place where a source says `from` to where it next says `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = rest.find(to).unwrap_or_else(|| panic!("no end of {from}"));
    format!("{from}{}", &rest[..length])
}

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let function = |source: &str, name: &str| part(source, &format!("function {name}("), "\n}\n");
    let pins = [
        (function(HTTP, "resolvePublicRequestOrigin"), 0),
        (function(HTTP, "isLocalHost"), 0),
        (function(HTTP, "firstForwardedValue"), 0),
        (function(HTTP, "trustForwardedHeaders"), 0),
        (function(UCP, "createUcpProfileRoutes"), 0),
        (function(UCP, "requestOrigin"), 0),
        (function(UCP, "buildBusinessProfile"), 0),
        (function(UCP, "publicUcpBusinessSigningKeys"), 0),
        (function(UCP, "publicJwkForPrivateKey"), 0),
        (function(CONTRACTS, "buildUcpBusinessProfile"), 0),
        (function(CONTRACTS, "normalizeUcpOrigin"), 0),
        (function(MCP, "mcpProtectedResourceMetadata"), 0),
        (function(MCP, "normalizeMcpOrigin"), 0),
        (function(OAUTH, "createUcpOAuthMetadataRoutes"), 0),
        (function(OAUTH, "requestOrigin"), 0),
        (function(CONFIG, "loadUcpBusinessSigningKeys"), 0),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}
