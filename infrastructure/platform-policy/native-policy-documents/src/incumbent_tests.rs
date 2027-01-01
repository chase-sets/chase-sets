//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names.

use crate::{
    CHANGED,
    agreements::{self, TEXTS},
    consent,
};

const COMMANDS: &str = include_str!("../../commands.ts");
const CONSENT: &str = include_str!("../../consent-activation-authority.ts");
const DEFINITION: &str = include_str!("../../define-policy.ts");
const DOCUMENTS: &str = include_str!("../../domain.ts");
const POLICIES: &str = include_str!("../../queries.ts");
const REPLACEMENT: &str = include_str!("../../replacement.ts");
const RESOLVER: &str = include_str!("../../resolver.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const STREAMS: &str = include_str!("../../policy-document-stream.ts");
const BUNDLES: &str = include_str!(
    "../../../../bounded-contexts/identity/features/consents/domain/consent-bundle.ts"
);
const ACTIVE: &str = include_str!(
    "../../../../bounded-contexts/identity/features/consents/domain/terms-of-service-policy.ts"
);
const ACCEPTANCE: &str = include_str!(
    "../../../../bounded-contexts/identity/features/consents/read-model/consent-bundle-acceptance.ts"
);
const CONSENTS: &str =
    include_str!("../../../../bounded-contexts/identity/features/consents/read-model/queries.ts");
const TERMS: &str =
    include_str!("../../../../contracts/public-docs/generated/terms-of-service-publication.ts");
const PRIVACY: &str =
    include_str!("../../../../contracts/public-docs/generated/privacy-policy-publication.ts");
const SELLING: &str =
    include_str!("../../../../contracts/public-docs/generated/seller-agreement-publication.ts");
const PAYMENTS: &str =
    include_str!("../../../../contracts/public-docs/generated/payments-terms-publication.ts");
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
            "    async createPolicyDocument(",
            "\n    },\n",
            0xf876_bf99_b8c7_8155,
        ),
        (
            RUNTIME,
            "    async revisePolicyDocument(",
            "\n    },\n",
            0x59c0_fcf4_4707_7651,
        ),
        (
            RUNTIME,
            "    async readPolicyDocumentState(",
            "\n    },\n",
            0x00d2_8a3c_5a49_dc43,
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
            "  async function readConsentActivation(",
            "\n    activate: (definition",
            0x4e23_f694_fefa_cbcf,
        ),
        (
            RUNTIME,
            "    async activateConsentPolicyVersion(",
            "\n    },\n",
            0x8466_2f11_61c2_3cf5,
        ),
        (
            REPLACEMENT,
            "export async function replacePolicyDocument<Value>(",
            FUNCTION,
            0x501b_ede4_8abc_f448,
        ),
        (
            REPLACEMENT,
            "export async function revisePolicyDocumentInForce<Value>(",
            FUNCTION,
            0xb32a_a1e5_89ed_fcd7,
        ),
        (
            REPLACEMENT,
            "export async function createFirstPolicyDocument<Value>(",
            FUNCTION,
            0x8116_bba5_fd37_22a3,
        ),
        (
            REPLACEMENT,
            "async function hasStoredPolicyDocument(",
            FUNCTION,
            0xbdb2_ac48_cf72_f117,
        ),
        (
            REPLACEMENT,
            "export async function createPolicyDocumentOutOfForce<Value>(",
            FUNCTION,
            0xa705_bbba_0c3a_89c7,
        ),
        (
            REPLACEMENT,
            "function unseenDocumentIds(",
            FUNCTION,
            0x24b0_498e_794c_8dfc,
        ),
        (
            REPLACEMENT,
            "function assertNoOverlap(",
            FUNCTION,
            0x5a7e_a808_096e_8388,
        ),
        (
            REPLACEMENT,
            "async function appendTogether(",
            FUNCTION,
            0x3bb2_228b_296d_207c,
        ),
        (
            REPLACEMENT,
            "async function readPolicyDocuments(",
            FUNCTION,
            0x49cf_53f9_fad7_629a,
        ),
        (
            REPLACEMENT,
            "function overlaps(",
            FUNCTION,
            0xd812_a37e_cec2_a7f5,
        ),
        (
            REPLACEMENT,
            "function deriveDocumentId(",
            FUNCTION,
            0x8f3f_bb6b_8ad5_114c,
        ),
        (STREAMS, "export const", "", 0x8223_a18e_543b_f669),
        (
            BUNDLES,
            "export const consentBundleDeclarations = Object.freeze({",
            "\n} as const",
            0x6fa1_c5c9_a473_b7ce,
        ),
        (
            BUNDLES,
            "export function deriveActivatedConsentMemberOutcome(",
            FUNCTION,
            0x09e1_1c36_09eb_040b,
        ),
        (
            BUNDLES,
            "async function resolveMember(",
            FUNCTION,
            0x5eac_80c4_9636_7ecc,
        ),
        (
            BUNDLES,
            "export async function resolveConsentBundleAgainstCorpus(",
            FUNCTION,
            0xae67_bd38_9bb2_a795,
        ),
        (
            ACCEPTANCE,
            "export function evaluateConsentPolicyAcceptance(",
            FUNCTION,
            0xe0c9_0b36_94e4_b126,
        ),
        (
            ACCEPTANCE,
            "export async function resolveConsentPolicyAcceptanceStatusAgainstPublication(",
            FUNCTION,
            0x76e5_e116_f794_a9f1,
        ),
        (
            CONSENTS,
            "export async function findCurrentConsent(",
            FUNCTION,
            0xee47_0b61_b3eb_1102,
        ),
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

/// A text that is published anew has another version or other words, and both are in `agreements.rs` too. Nobody is
/// asked for one that is not the one in force.
#[test]
fn the_texts_are_the_published_ones() {
    for (text, published) in TEXTS.into_iter().zip([TERMS, PRIVACY, SELLING, PAYMENTS]) {
        let record = part(published, "PublicationRecord = {\n", "} as const");
        let from = text
            .from
            .map_or("null".into(), |from| format!("\"{from}\""));
        for line in [
            format!("  policyKey: \"{}\",\n", text.key),
            format!("  version: \"{}\",\n", text.version),
            format!("  href: \"{}\",\n", text.href),
            format!("  effectiveAt: {from},\n"),
            format!("  contentFingerprint: \"{}\",\n", text.fingerprint),
            format!("  consentActivatable: {},\n", text.is_open),
        ] {
            assert_eq!(record.matches(&line).count(), 1, "{}: {line}", text.key);
        }
        let corpus = format!("\"{0}\": publicPolicyPublicationRecords[\"{0}\"]", text.key);
        assert_eq!(BUNDLES.matches(&corpus).count(), 1, "{corpus}");
        assert!(ACTIVE.contains(&format!("policyKey: \"{}\"", text.policy)));
        let definition = text.definition();
        assert_eq!(definition.context, "identity");
        let schema = format!("CONSENT_POLICY_SCHEMA_SUMMARY = \"{}\";", definition.schema);
        assert_eq!(ACTIVE.matches(&schema).count(), 1);
    }
    for bundle in [agreements::REGISTRATION, agreements::ONBOARDING] {
        let members = bundle.map(|text| format!("\"{}\"", text.key)).join(", ");
        let members = format!("members: Object.freeze([{members}] as const)");
        assert_eq!(BUNDLES.matches(&members).count(), 1);
    }
}

#[test]
fn a_policy_that_moved_is_refused_in_the_same_words() {
    let said = format!("export const POLICY_CHANGED_MESSAGE =\n  \"{CHANGED}\";\n");
    assert!(REPLACEMENT.replace('\r', "").contains(&said));
}
