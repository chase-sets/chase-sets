//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names.

use crate::consent;

const COMMANDS: &str = include_str!("../../commands.ts");
const CONSENT: &str = include_str!("../../consent-activation-authority.ts");
const DEFINITION: &str = include_str!("../../define-policy.ts");
const DOCUMENTS: &str = include_str!("../../domain.ts");
const POLICIES: &str = include_str!("../../queries.ts");
const RESOLVER: &str = include_str!("../../resolver.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const STREAMS: &str = include_str!("../../policy-document-stream.ts");
const INSTANTS: &str = include_str!("../../../../contracts/primitives/iso-utc-timestamp.ts");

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

const FUNCTION: &str = "\n}\n";

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            DOCUMENTS,
            "export function normalizePolicyEffectiveWindow(",
            "",
            0x15ed_e592_6a56_0e7f,
        ),
        (
            COMMANDS,
            "export function buildCreatePolicyDocumentCommand",
            "",
            0x7b14_f6e2_588c_5a1f,
        ),
        (
            POLICIES,
            "export async function findOverlappingActivePolicyDocument(",
            FUNCTION,
            0xa215_4187_277c_37c8,
        ),
        (
            INSTANTS,
            "const ISO_INSTANT_RE =",
            FUNCTION,
            0xaa84_3158_dd6d_2ab0,
        ),
        (
            INSTANTS,
            "export function isIsoInstant(",
            FUNCTION,
            0x1936_ec3c_c8f7_8f1d,
        ),
        (
            RUNTIME,
            "  async function assertNoActiveOverlap(",
            "\n  }\n",
            0xe334_79d3_a6c6_ff7e,
        ),
        (
            RUNTIME,
            "    async createPolicyDocument(",
            "\n    },\n",
            0xf4f5_93c2_b51b_557b,
        ),
        (
            RUNTIME,
            "    async revisePolicyDocument(",
            "\n    },\n",
            0x81be_2674_52e5_4393,
        ),
        (
            DEFINITION,
            "export function encodePolicyValue(",
            FUNCTION,
            0x9b7b_618b_8f0b_9208,
        ),
        (
            DEFINITION,
            "function refuseNoNumber(",
            FUNCTION,
            0x7ef7_22d9_1cf2_3caa,
        ),
        (
            DOCUMENTS,
            "export const initialPolicyDocumentState",
            "\nexport type CreatePolicyDocumentCommand",
            0xb06d_2347_baac_24ea,
        ),
        (
            RESOLVER,
            "  async function resolvePolicy<Value>(",
            "\n  }\n",
            0xecf8_65a7_db55_cf30,
        ),
        (
            RESOLVER,
            "export function pickEffectiveCandidate<",
            FUNCTION,
            0xd1a5_7d83_b724_5c94,
        ),
        (
            POLICIES,
            "const policyDocumentColumns =",
            ";\n",
            0xfbf9_2a5c_b53d_ed71,
        ),
        (
            POLICIES,
            "export async function listActivePolicyDocuments(",
            FUNCTION,
            0xb3fb_1f97_1f82_6e34,
        ),
        (
            POLICIES,
            "export async function getPolicyDocument(",
            FUNCTION,
            0xc6f6_a3b6_71d9_be27,
        ),
        (
            POLICIES,
            "export async function listPolicyDocumentHistory(",
            FUNCTION,
            0xb06d_ce62_42da_c76c,
        ),
        (
            CONSENT,
            "const MAX_AUTHORITY_HISTORY_EVENTS",
            "\nexport type ConsentActivationAuthorityErrorCode",
            0xc744_eeea_a17b_20bc,
        ),
        (
            CONSENT,
            "function closedObject(",
            "\nfunction activationVersionNumber(",
            0x22f4_5a84_1efb_29af,
        ),
        (
            CONSENT,
            "function assertSnapshotLifecycle(",
            "\n}\n",
            0x5478_0320_7b11_618c,
        ),
        (
            CONSENT,
            "async function readAuthorityEvents(",
            "",
            0x5e3d_0489_0665_cc8a,
        ),
        (
            CONSENT,
            "    case \"DeactivateConsentPolicy\"",
            "\n    }\n",
            0xb62f_b3e4_d379_e261,
        ),
        (
            CONSENT,
            "export async function readConsentActivationAuthority(",
            "\n}\n",
            0x77c5_f468_2d2d_6e9d,
        ),
        (
            CONSENT,
            "function activationVersionNumber(",
            "\n    case \"DeactivateConsentPolicy\"",
            0x865c_9899_0eeb_3b0a,
        ),
        (
            DOCUMENTS,
            "export const evolvePolicyDocument:",
            "\n};\n",
            0x34fb_91b2_4ff4_0ab7,
        ),
        (
            RUNTIME,
            "  async function runConsentActivationCommand(",
            "\n    activate: (definition",
            0xfcc3_9794_27a8_f2d6,
        ),
        (
            RUNTIME,
            "    async activateConsentPolicyVersion(",
            "\n    },\n",
            0x8466_2f11_61c2_3cf5,
        ),
        (STREAMS, "export const", "", 0x8223_a18e_543b_f669),
    ];
    let moved: Vec<String> = pins
        .iter()
        .filter_map(|&(source, from, to, pin)| {
            let now = hash(&part(source, from, to));
            (now != pin).then(|| format!("{from} {now:#018x}"))
        })
        .collect();
    assert_eq!(moved, [""; 0]);
}

#[test]
fn a_consent_is_kept_in_the_same_stream() {
    let line = format!(
        "export const CONSENT_ACTIVATION_AUTHORITY_STREAM_PREFIX = \"{}\";",
        consent::STREAMS
    );
    assert_eq!(CONSENT.matches(&line).count(), 1);
}
