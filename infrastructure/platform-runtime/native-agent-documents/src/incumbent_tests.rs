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
        (
            function(HTTP, "resolvePublicRequestOrigin"),
            0xf388_ec95_2d09_370f,
        ),
        (function(HTTP, "isLocalHost"), 0x2371_a646_6c4e_8166),
        (function(HTTP, "firstForwardedValue"), 0x413f_0458_7dc3_d2a0),
        (
            function(HTTP, "trustForwardedHeaders"),
            0xfa4c_06fe_5f9c_7f28,
        ),
        (
            function(UCP, "createUcpProfileRoutes"),
            0x954d_8262_113c_d3fe,
        ),
        (function(UCP, "requestOrigin"), 0x36ce_c8e4_bffb_5655),
        (function(UCP, "buildBusinessProfile"), 0x309a_bc02_fd2d_3ff3),
        (
            function(UCP, "publicUcpBusinessSigningKeys"),
            0x8d5a_69cd_90cc_6e00,
        ),
        (
            function(UCP, "publicJwkForPrivateKey"),
            0xee41_487b_cc04_f10c,
        ),
        (
            function(CONTRACTS, "buildUcpBusinessProfile"),
            0xa1d5_04af_d9fc_24f7,
        ),
        (
            function(CONTRACTS, "normalizeUcpOrigin"),
            0x3f57_9c85_7c3b_ee53,
        ),
        (
            function(MCP, "mcpProtectedResourceMetadata"),
            0xbbcb_d52f_590a_0fdc,
        ),
        (function(MCP, "normalizeMcpOrigin"), 0x4302_848d_8eb2_6a6c),
        (
            function(OAUTH, "createUcpOAuthMetadataRoutes"),
            0x7bde_321b_87d7_0bd6,
        ),
        (function(OAUTH, "requestOrigin"), 0x36ce_c8e4_bffb_5655),
        (
            function(CONFIG, "loadUcpBusinessSigningKeys"),
            0x1bbd_4791_b6bd_ce38,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}
