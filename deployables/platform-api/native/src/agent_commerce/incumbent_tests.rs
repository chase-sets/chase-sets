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
            0x2e90_e9e1_d7ed_9639,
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
            APP,
            "    app.use(\"/ucp/v1/*\", ",
            "\n    app.route(\"/ucp/mcp\"",
            0x9e78_9f6c_522e_3e10,
        ),
    ];
    for (source, from, to, pinned) in pins {
        let found = hash(&part(source, from, to));
        assert_eq!(found, pinned, "{from} is now {found:#018x}");
    }
}
