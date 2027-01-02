//! The TypeScript this mount follows. When one of the pinned parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names. Which addresses may be asked is pinned
//! where they are asked, and what is told of the catalog, of a checkout and of an order in their own crates.

const PROFILES: &str =
    include_str!("../../../../../infrastructure/platform-runtime/ucp-profile-resolver.ts");
const UCP: &str = include_str!("../../../../../infrastructure/platform-runtime/ucp.ts");
const CONTRACTS: &str =
    include_str!("../../../../../infrastructure/platform-runtime/ucp-contracts.ts");
const TELEMETRY: &str = include_str!("../../../../../infrastructure/observability/index.ts");
const MAIN: &str = include_str!("../../../src/main.ts");
const APP: &str = include_str!("../../../src/app.ts");

/// From the one place where a source says `from` to where it next says `to`, or to its end.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = match to {
        "" => rest.len(),
        to => rest.find(to).unwrap_or_else(|| panic!("no end of {from}")),
    };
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
    let pins = [
        (PROFILES, "const TIMEOUT_MS", "", 0xe0e6_656d_7136_9985),
        (
            UCP,
            "function validProfileUrl(",
            "\nfunction requestProfileUrl(",
            0x3eef_e7bd_ec26_28a3,
        ),
        (
            UCP,
            "async function negotiateUcpRequest(",
            "\nfunction emitObserver",
            0xed29_1ac4_5560_d6a8,
        ),
        (
            UCP,
            "export function createUcpRestRoutes(",
            "  app.post(\"/checkout-sessions\", ",
            0x3f13_6732_557b_316c,
        ),
        (
            UCP,
            "async function invokeRestHandler(",
            "\n}\n",
            0x2e96_ecd2_9e31_fadd,
        ),
        (
            UCP,
            "function handlerInput(",
            "\n}\n",
            0x8378_169a_03d4_cfb4,
        ),
        (
            CONTRACTS,
            "    name: \"search_catalog\",",
            "    name: \"create_checkout\",",
            0xf5f7_5f67_3913_a896,
        ),
        (
            CONTRACTS,
            "    name: \"get_checkout\",",
            "\n  },\n",
            0xad34_3cff_4d8f_d0f5,
        ),
        (
            UCP,
            "  app.get(\"/checkout-sessions/:id\", ",
            "\n",
            0x459f_0a5a_5253_4eb4,
        ),
        (
            CONTRACTS,
            "    name: \"get_order\",",
            "\n  },\n",
            0xca40_27f6_e1e6_20de,
        ),
        (
            TELEMETRY,
            "const ucpOperationCounter =",
            ";",
            0x027b_616b_8475_3f74,
        ),
        (
            TELEMETRY,
            "export function recordUcpOperationCompleted(",
            "\n}\n",
            0x3ffa_91c2_a848_c8af,
        ),
        (
            UCP,
            "const SIGNED_WRITE_HEADERS =",
            ";",
            0xe9ea_5ac0_864f_50c8,
        ),
        (
            UCP,
            "export const DEFAULT_UCP_SIGNATURE_CREATED_FRESHNESS_WINDOW_MS =",
            ";",
            0xe048_94db_41d6_5895,
        ),
        (
            UCP,
            "function missingSignedWriteHeaders(",
            "\nfunction stableJson(",
            0x792d_17f6_bda7_28a1,
        ),
        (
            UCP,
            "async function verifyContentDigest(",
            "\nexport type UcpRequestMeta =",
            0x7f80_d41b_81ee_4bbe,
        ),
        (
            UCP,
            "function parseSignatureInput(",
            "\nfunction publicJwkForPrivateKey(",
            0x52fb_bbaa_78f8_f77f,
        ),
        (
            UCP,
            "async function verifyHttpMessageSignature(",
            "\nfunction unsupported(",
            0x00f5_ceab_f8c3_dbdd,
        ),
        (
            UCP,
            "async function signedWriteOrJsonError(",
            "\nfunction createMemoryUcpIdempotencyStore(",
            0x3cc1_7b3c_b470_f0ff,
        ),
        (
            UCP,
            "export function createUcpProfileKeyResolver(",
            "\nasync function invokeMcpTool(",
            0xe0e4_4af7_650c_3c7b,
        ),
        (
            UCP,
            "function enforceAgentGrantRateLimit(",
            "\nfunction ucpMcpToolLimitEnvelope(",
            0xffb1_ce73_8350_1c35,
        ),
        (
            UCP,
            "  app.post(\"/checkout-sessions\", ",
            "\n  app.get(\"/orders/:id\"",
            0x97d8_895e_4940_86e3,
        ),
        (
            UCP,
            "function hasSignedWriteHeaders(",
            "",
            0xe3f0_66fc_ad65_8084,
        ),
        (
            CONTRACTS,
            "    name: \"create_checkout\",",
            "\n  {\n    name: \"get_order\",",
            0x7e8c_ea9c_5875_fc8d,
        ),
        (
            TELEMETRY,
            "const ucpSignedWriteRejectedCounter =",
            "\nconst mcpAuditCounter =",
            0x07e8_2f59_4866_d91e,
        ),
        (
            TELEMETRY,
            "export function recordUcpSignedWriteRejected(",
            "\nexport function publicPresenceWaitlistAnalyticsAttributes(",
            0x0d88_f314_3723_5ed9,
        ),
        (
            TELEMETRY,
            "function normalizeReason(",
            "\n}\n",
            0xa908_6796_9e2e_b9f4,
        ),
        (
            MAIN,
            "    signedWriteRejected: (event) => {",
            "\n    toolCallLimited:",
            0x0435_4bc2_f154_af01,
        ),
        (
            MAIN,
            "    agentGuardrailTriggered: (event) => {",
            "\n    },",
            0x30f2_8773_65cc_193e,
        ),
        (
            MAIN,
            "    negotiationRejected: (event) => {",
            "\n    },",
            0xf078_499a_9619_cfa3,
        ),
        (
            MAIN,
            "    onFailure: ({ kind, host }) =>",
            ",\n  });",
            0x1893_b1aa_69db_7d7a,
        ),
        (
            UCP,
            "function jsonRpcResult(",
            "\nfunction missingSignedWriteHeaders(",
            0x7dd1_eb9b_1fa9_c27e,
        ),
        (
            UCP,
            "function stableJson(",
            "\nasync function verifyContentDigest(",
            0x4c2e_4b95_ad70_0d5d,
        ),
        (
            UCP,
            "async function invokeMcpTool(",
            "\nfunction enforceAgentGrantRateLimit(",
            0xce46_7dea_641d_23c7,
        ),
        (
            UCP,
            "function ucpMcpToolLimitEnvelope(",
            "\nexport function createUcpProfileRoutes(",
            0x76c1_6ccf_edc8_d34a,
        ),
        (
            UCP,
            "export function createUcpMcpRoutes(",
            "\nfunction resolveUcpContext(",
            0x4f5f_a4ac_90eb_739b,
        ),
        (
            MAIN,
            "    toolCallLimited: (event) => {",
            "\n    },",
            0x9c7e_6e29_f96a_0601,
        ),
        (
            APP,
            "    app.use(\"/ucp/v1/*\", ",
            "\n    app.route(\n",
            0x41a3_2f5f_12d5_eb7d,
        ),
    ];
    for (source, from, to, pinned) in pins {
        let found = hash(&part(source, from, to));
        assert_eq!(found, pinned, "{from} is now {found:#018x}");
    }
}
