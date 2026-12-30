//! The TypeScript the lists follow. When one of the pinned parts changes, carry the change over, or see
//! that nothing here depends on it, and then take the hash the failure names. What the tools and resources
//! say is not here: `services.json` is written from the TypeScript catalog.

const MCP: &str = include_str!("../../../../../infrastructure/platform-runtime/mcp.ts");
const CONTRACTS: &str =
    include_str!("../../../../../infrastructure/platform-runtime/mcp-contracts.ts");
const PROTOCOL: &str =
    include_str!("../../../../../infrastructure/platform-runtime/mcp-protocol.ts");
const UCP: &str = include_str!("../../../../../infrastructure/platform-runtime/ucp-contracts.ts");
const AUTHORITY: &str = include_str!(
    "../../../../../bounded-contexts/identity/features/memberships/api/operator-authority.ts"
);
const MAIN: &str = include_str!("../../../src/main.ts");
const APP: &str = include_str!("../../../src/app.ts");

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
    let function = |source: &str, name: &str| part(source, &format!("function {name}"), "\n}\n");
    let pins = [
        (
            function(MCP, "publicAvailableMcpServices("),
            0xbc2b_f0eb_8cad_00bf,
        ),
        (
            function(MCP, "evaluateOperatorAuthority("),
            0xe0cc_39da_5ec5_8928,
        ),
        (
            function(MCP, "createRequestOperatorAuthority("),
            0x7ef4_efb2_0ad9_5f6c,
        ),
        (function(MCP, "admitMcpCapability("), 0x8de2_0d8f_e742_bd24),
        (function(MCP, "resourceCapability("), 0x7943_dd0c_e93e_9920),
        (
            function(MCP, "mcpServicesVisibleToActor("),
            0xe48c_2fff_3a7f_b5b3,
        ),
        (
            function(MCP, "nativeMcpProtocolError("),
            0x6857_950d_6750_6c8d,
        ),
        (function(MCP, "jsonRpcResult("), 0x81df_5a6c_5ef7_964b),
        (function(MCP, "jsonRpcError("), 0x8a94_1385_008b_197c),
        (function(MCP, "toToolListItem("), 0x19fb_bc1c_c418_27bf),
        (function(MCP, "toResourceListItem("), 0x8e8c_1dcb_b6cf_7883),
        (
            part(MCP, "const widgetResourceUris", ";\n"),
            0xb741_0a4a_00e5_a268,
        ),
        (function(MCP, "mcpServerInfo("), 0xdfa3_c43d_4ca0_63f3),
        (
            function(MCP, "mcpServerCapabilities("),
            0xf634_1da5_81f2_a0da,
        ),
        (function(MCP, "mcpServerDiscovery("), 0xccf8_c951_ac8c_fda0),
        (
            part(
                MCP,
                "export function createMcpRoutes(",
                "      case \"tools/call\": {",
            ),
            0x7ffc_9573_ba99_6f30,
        ),
        (
            function(CONTRACTS, "getMcpCapabilityAvailability("),
            0xd60a_5691_d9cc_cb10,
        ),
        (
            function(CONTRACTS, "toConfirmationExpectedValue("),
            0xe613_5bc3_343a_16df,
        ),
        (
            function(CONTRACTS, "getMcpToolConfirmationExpectedValue("),
            0x4ae6_3b34_03bd_64bd,
        ),
        (
            function(CONTRACTS, "flattenAvailableMcpTools("),
            0x4fe8_2d6d_f947_d9f6,
        ),
        (
            function(CONTRACTS, "flattenAvailableMcpResources("),
            0x9650_f3db_1bab_bd4c,
        ),
        (
            function(CONTRACTS, "isOperatorToolAllowed("),
            0xe8a4_a054_f524_672d,
        ),
        (
            part(UCP, "export const UCP_MCP_APP_RESOURCE_MIME_TYPE", ";"),
            0x3b0a_b4bc_bee2_b3a8,
        ),
        // All of it: the versions, the names of the headers and members, and every refusal.
        (PROTOCOL.replace('\r', ""), 0x9dcb_262b_6bbb_c4b0),
        (
            function(AUTHORITY, "createIdentityOperatorAuthority("),
            0xcde6_1bc2_8eda_af99,
        ),
        (
            part(MAIN, "const readWidgetHtml = ", "\n  );\n"),
            0xd78f_35cf_533b_85c0,
        ),
        // Neither gives the routes services, extensions or an origin policy of its own.
        (
            part(MAIN, "    mcp: {\n", "\n    },\n"),
            0xaffa_250f_90d2_65f3,
        ),
        (
            part(APP, "  const mcpOptions = {\n", "\n  };\n"),
            0xec13_3c99_0879_d26c,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter(|(text, expected)| hash(text) != *expected)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap_or("")))
        .collect();
    assert_eq!(changed, Vec::<String>::new());
}
