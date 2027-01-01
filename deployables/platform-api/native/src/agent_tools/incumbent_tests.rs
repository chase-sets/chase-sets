//! The TypeScript the lists follow. When one of the pinned parts changes, carry the change over, or see
//! that nothing here depends on it, and then take the hash the failure names. What the tools and resources
//! say is not here: `services.json` is written from the TypeScript catalog.

const MCP: &str = include_str!("../../../../../infrastructure/platform-runtime/mcp.ts");
const GUARDRAILS: &str =
    include_str!("../../../../../infrastructure/platform-runtime/agent-guardrails.ts");
const CONTRACTS: &str =
    include_str!("../../../../../infrastructure/platform-runtime/mcp-contracts.ts");
const PROTOCOL: &str =
    include_str!("../../../../../infrastructure/platform-runtime/mcp-protocol.ts");
const UCP: &str = include_str!("../../../../../infrastructure/platform-runtime/ucp-contracts.ts");
const AUTHORITY: &str = include_str!(
    "../../../../../bounded-contexts/identity/features/memberships/api/operator-authority.ts"
);
const LIMITER: &str =
    include_str!("../../../../../infrastructure/platform-runtime/mcp-tool-call-limiter.ts");
const LOG: &str = include_str!("../../../../../infrastructure/platform-runtime/mcp-audit-log.ts");
const WIDGETS: &str =
    include_str!("../../../../../infrastructure/platform-runtime/mcp-widget-resources.ts");
const TELEMETRY: &str = include_str!("../../../../../infrastructure/observability/index.ts");
const MAIN: &str = include_str!("../../../src/main.ts");
const CONFIG: &str = include_str!("../../../src/config.ts");
const APP: &str = include_str!("../../../src/app.ts");
const ACTORS: &str = include_str!("../../../../../contracts/auth-context/index.ts");
const KEYS: &str = include_str!("../../../../../infrastructure/platform-runtime/idempotency.ts");
const KEYS_KEPT: &str = include_str!("../../../../../infrastructure/platform-runtime/ucp.ts");
const COMMAND_KEY: &str = include_str!("../../../../../contracts/primitives/command-key.ts");

/// From the one place where a source says `from` to where it next says `to`, or to its end.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let end = if to.is_empty() {
        Some(rest.len())
    } else {
        rest.find(to)
    };
    let length = end.unwrap_or_else(|| panic!("no end of {from}"));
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
        (function(MCP, "createMcpRoutes("), 0xa060_e75c_5759_eec0),
        (
            function(MCP, "readMcpStringArgument("),
            0xf03a_4213_6a33_cf4b,
        ),
        (
            function(MCP, "mcpToolSuccessResult("),
            0xd0c6_a5d8_bb1d_5254,
        ),
        (function(MCP, "mcpToolErrorResult("), 0x4324_bd05_85ae_3196),
        (function(MCP, "normalizeArguments("), 0xabc0_0b57_0541_0867),
        (function(MCP, "typeName("), 0x6e3e_5e23_51cd_b0c5),
        (
            function(MCP, "validatePrimitiveType("),
            0x22bd_7e4d_d12d_910e,
        ),
        (
            function(MCP, "validateSchemaProperty("),
            0xde62_d1b8_61a1_e827,
        ),
        (
            function(MCP, "validateObjectProperties("),
            0x6a20_809d_1671_3add,
        ),
        (
            function(MCP, "validateToolArguments("),
            0x1630_6960_e540_3fb7,
        ),
        (
            function(MCP, "formatToolArgumentValidationDiagnostic("),
            0xb87c_6d07_48b2_ef1a,
        ),
        (
            function(MCP, "validateToolAccountOwnership("),
            0x157d_43b4_edec_2ea8,
        ),
        (
            function(MCP, "validateResourceAccountOwnership("),
            0x3dd2_b70b_7504_1759,
        ),
        (
            function(MCP, "protectedToolRequiresAuthentication("),
            0xa4a8_f4fb_3bf3_08b6,
        ),
        (
            function(MCP, "protectedResourceRequiresAuthentication("),
            0x0fa2_f572_1011_e6e6,
        ),
        (
            function(MCP, "mcpProtectedResourceChallenge("),
            0x5502_91ea_6e87_86ac,
        ),
        (
            function(MCP, "mcpProtectedResourceMetadataUrl("),
            0xe59f_1875_0c5d_c8ed,
        ),
        (
            function(MCP, "mcpProtectedInvocationAuthenticationRequiredResponse("),
            0x90a4_8d3c_9c3d_6e7a,
        ),
        (
            part(MCP, "const MCP_OPERATOR_CAPABILITY_UNAVAILABLE", ";\n"),
            0xbae9_7b6e_bcde_6d58,
        ),
        (
            function(CONTRACTS, "missingOAuthScopesForAuthorization("),
            0x0987_68b9_101d_ca52,
        ),
        (
            function(ACTORS, "agentOAuthScopesForPermission("),
            0xc261_3f02_b529_c6b0,
        ),
        (
            function(ACTORS, "agentOAuthScopesForPermissions("),
            0x054f_a79c_e40c_95bd,
        ),
        (
            function(ACTORS, "missingAgentOAuthScopesForPermissions("),
            0xcfc9_c072_e4f6_aef5,
        ),
        (function(MCP, "decodeUriSegment("), 0x1c20_ac6d_db3e_669e),
        (function(MCP, "matchResourceUri("), 0x4afc_edee_51d6_1da5),
        (function(MCP, "mcpAuditActor("), 0xca69_4eb9_b3f5_f070),
        (function(MCP, "mcpToolLimitKind("), 0xec3f_3962_ace3_4190),
        (
            function(MCP, "acquireMcpToolCallLease("),
            0x6d84_d09b_8000_8b7e,
        ),
        (function(MCP, "callTool("), 0x267d_8eec_cfee_a4e4),
        (
            part(MCP, "const ANSWER_NOT_KEPT", ";\n"),
            0x8d80_9cf8_c19f_fe35,
        ),
        (function(MCP, "saysItSucceeded("), 0xd601_7577_c211_cc6e),
        (
            function(MCP, "idempotencyKeyRefusal("),
            0x94f8_6974_ef17_aab5,
        ),
        (function(MCP, "stableJson("), 0x9bcf_5dc6_8f94_6c8c),
        (function(MCP, "mcpIdempotencyKey("), 0x1c11_2c63_194d_f0c5),
        (function(MCP, "mcpToolRequestHash("), 0x282e_0598_ffe4_0625),
        (
            part(KEYS, "export const IDEMPOTENCY_IN_PROGRESS_MS", "\n\n"),
            0x50e2_8ac1_2427_d33d,
        ),
        (
            part(
                KEYS,
                "export const IDEMPOTENCY_OUTCOME_UNKNOWN",
                "\nexport function createMemoryPlatformIdempotencyStore<",
            ),
            0x3066_f2ad_719c_d339,
        ),
        (
            part(
                KEYS_KEPT,
                "export function createPostgresUcpIdempotencyStore<",
                "\n  return {\n    get: async",
            ),
            0xfa56_b547_d527_4ea8,
        ),
        (
            part(
                KEYS_KEPT,
                "      // No expiry: an API that still takes over",
                "\n    put: async (record)",
            ),
            0x1049_dac3_1cf8_c93c,
        ),
        (
            part(COMMAND_KEY, "export const COMMAND_KEY_MAX_LENGTH", ""),
            0x5f95_0a37_38a3_e36e,
        ),
        (
            part(
                MAIN,
                "      idempotencyStore: createPostgresUcpIdempotencyStore<unknown>(",
                "\n      }),",
            ),
            0x87f0_4bac_b7ab_f1dd,
        ),
        (
            function(MCP, "readMcpTypedIdArgument<"),
            0x81b4_3243_48fc_d1f6,
        ),
        (
            function(MCP, "readOptionalMcpTypedIdArgument<"),
            0xbcd9_81c6_21b0_631d,
        ),
        (
            function(MCP, "ensureMcpActorAccount("),
            0xe753_d0ce_a434_7c2a,
        ),
        (
            part(MCP, "const CANONICAL_OWNER_UUID_V4", ";\n"),
            0xad90_b4c0_dbc9_e275,
        ),
        (
            function(MCP, "normalizeConfirmation("),
            0xb90a_f84d_fac4_f5c8,
        ),
        (
            function(MCP, "idempotencyKeyRefusal("),
            0x94f8_6974_ef17_aab5,
        ),
        (
            function(MCP, "enforceMcpAgentGrantRateLimit("),
            0x447a_384b_e959_6e60,
        ),
        (
            part(
                GUARDRAILS,
                "export const DEFAULT_AGENT_GRANT_RATE_LIMIT_RULE",
                ";\n",
            ),
            0x1969_6422_e1d7_4895,
        ),
        (
            function(GUARDRAILS, "agentGrantIdFromActor("),
            0xbf71_2c3f_ccc0_41bb,
        ),
        (
            function(GUARDRAILS, "createAgentGrantRateLimiter("),
            0xec22_509e_d735_b96a,
        ),
        (
            function(GUARDRAILS, "agentGrantRateLimitKey("),
            0x10f3_4fd9_e072_b8d6,
        ),
        (
            part(CONFIG, "    agentGrantRateLimit: {", "\n    },\n"),
            0x51e6_f9ec_994c_4e72,
        ),
        (function(MCP, "describeMcpFailure("), 0x6282_abb7_444a_a5bc),
        (function(MCP, "providerFailureOf("), 0x4d66_f83c_e82f_5c4b),
        (function(MCP, "readResource("), 0xdc7d_872a_50ba_f69c),
        (
            function(CONTRACTS, "authorizeMcpToolInvocation("),
            0x48d3_30b6_957d_514f,
        ),
        (
            part(LIMITER, "export const MCP_PRINCIPAL_BUSY_REASON", ""),
            0xf709_76de_5b7d_b867,
        ),
        (
            part(LOG, "    record: async (", "\n    listForGrant:"),
            0xab77_331e_082e_2c45,
        ),
        (
            part(WIDGETS, "const originMarker", ""),
            0xf87f_1473_6bc2_e529,
        ),
        (
            function(TELEMETRY, "recordMcpAuditRecord("),
            0x9347_53b1_7537_378e,
        ),
        (
            function(TELEMETRY, "normalizeReason("),
            0xa908_6796_9e2e_b9f4,
        ),
        (
            function(TELEMETRY, "boundedMetricLabel("),
            0x52df_9c09_27c4_b53c,
        ),
        (
            part(
                MAIN,
                "  const mcpAudit = (",
                "\n  const realtimeStreamLimiter",
            ),
            0x8810_7201_3acc_2752,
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
            0xa967_b2da_2f85_6875,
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
