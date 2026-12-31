//! The TypeScript of evidence without files. When one of the pinned parts changes, carry the change over, or see
//! that nothing here depends on it, and then take the hash the failure names.

use super::{
    ATTEMPT_SERVICES, ATTEMPTS, CASE_RULES, CASE_SERVICES, CASE_WORDS, CASES, FUNCTION, ROUTE,
    hash, part, quoted,
};
use crate::evidence;

const RETURNS: &str =
    include_str!("../../../../../features/support-requests/domain/return-flow-policy.ts");

#[test]
fn the_typescript_of_evidence_is_the_one_this_follows() {
    let pins = [
        (
            CASES,
            "app.post(\"/ops/:id/evidence\", async (c) => {",
            ROUTE,
            0x410e_d4c2_851b_59eb,
        ),
        (
            CASES,
            "  app.post(\"/:id/evidence\"",
            "\n",
            0x5d70_7eb5_cdbe_352c,
        ),
        (
            CASES,
            "  async function executeParticipantCommand(",
            "\n  }\n",
            0xfb68_d1fe_03b6_3d59,
        ),
        (
            CASES,
            "function evidenceValidationError(",
            FUNCTION,
            0x454b_74f5_3cb6_35c1,
        ),
        (
            CASE_SERVICES,
            "  const prepareEvidence: PrepareSupportEvidence =",
            "\n  };\n",
            0x2e01_789d_980b_e98c,
        ),
        (
            CASE_SERVICES,
            "    submitEvidence: async (",
            "\n    },\n",
            0x92e1_b150_d2b5_3791,
        ),
        (
            CASE_RULES,
            "function addHours(",
            FUNCTION,
            0x9a65_9dbd_c380_8928,
        ),
        (
            CASE_RULES,
            "function inferStatusAfterEvidence(",
            FUNCTION,
            0xdeb4_f76a_95cc_7164,
        ),
        (
            CASE_RULES,
            "function satisfyChecklist(",
            FUNCTION,
            0x38e2_4a2f_7b97_66b7,
        ),
        (
            CASE_RULES,
            "function addSellerConditionAttestationChecklist(",
            FUNCTION,
            0x3aec_fc3c_dac5_f61b,
        ),
        (
            CASE_RULES,
            "function normalizeEvidence(",
            FUNCTION,
            0xe9a4_ac20_8c3a_15ed,
        ),
        (
            CASE_RULES,
            "    case \"SubmitSupportEvidence\": {",
            "\n    }\n",
            0x05e9_ca2b_f870_9b2e,
        ),
        (
            CASE_RULES,
            "    case \"support.support-request.evidence-submitted\":",
            "\n      };\n",
            0xad4e_64e0_a2b8_f94c,
        ),
        (
            CASE_WORDS,
            "export function normalizeEvidenceType(",
            FUNCTION,
            0x1fd1_5b0a_7e7b_a0ef,
        ),
        (
            CASE_WORDS,
            "export function normalizeIsoTimestamp(",
            FUNCTION,
            0x9fd1_29a6_0a27_14dc,
        ),
        (
            CASE_WORDS,
            "export function assertSupportEvidenceReferences(",
            FUNCTION,
            0x2b65_84a3_9e26_bc86,
        ),
        (
            ATTEMPTS,
            "    case \"submit-evidence\": {",
            "\n    }\n",
            0x4fd3_a5e0_e541_8228,
        ),
        (
            ATTEMPT_SERVICES,
            "        case \"submit-evidence\":\n          command =",
            "\n          break;\n",
            0x6fa1_968a_212d_5338,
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
fn evidence_is_of_the_same_kinds_and_refused_with_the_same_words() {
    let known = part(
        CASE_WORDS,
        "function normalizeEvidenceType(",
        "return value",
    );
    assert_eq!(quoted(&known).collect::<Vec<_>>(), evidence::KINDS);
    for (source, words) in [
        (CASES, evidence::USUAL),
        (CASE_WORDS, evidence::NO_KIND),
        (CASE_RULES, evidence::NO_SUMMARY),
        (CASE_RULES, evidence::NO_TIME),
        (CASE_RULES, evidence::OVER),
        (CASE_RULES, evidence::NO_FLOW),
        (CASE_RULES, evidence::NOT_TAKEN),
        (CASE_RULES, evidence::NO_PHOTO),
        (CASE_RULES, evidence::NO_DISCREPANCY),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
    let hours = evidence::ATTESTATION / (60 * 60 * 1000);
    assert!(RETURNS.contains(&format!("sellerConditionAttestationHours: {hours},")));
}
