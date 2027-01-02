//! The TypeScript of the pictures of a case. When one of the pinned parts changes, carry the change over, or see
//! that nothing here depends on it, and then take the hash the failure names.

use super::{CASE_SERVICES, CASES, DEADLINE_WORDS, FUNCTION, ROUTE, hash, part, quoted};
use crate::{
    attachments::{self as pictures, Told},
    evidence_access as access,
    participants::intake,
};

macro_rules! of_cases {
    ($path:literal) => {
        include_str!(concat!("../../../../../features/support-requests/", $path))
    };
}
const POLICY: &str = of_cases!("domain/evidence-access-policy.ts");
const AUDIT: &str = of_cases!("api/evidence-access-audit.ts");
const INTAKE: &str = of_cases!("api/attachment-intake.ts");
const STORING: &str = of_cases!("api/attachments.ts");
const LIMITS: &str = of_cases!("domain/attachment-policy.ts");
const REFERENCE: &str = of_cases!("domain/attachment-reference.ts");

const SERVICE: &str = "\n    },\n";

#[test]
fn the_typescript_of_pictures_is_the_one_this_follows() {
    let pins = [
        (
            CASES,
            "function evidenceAccessResponse(",
            FUNCTION,
            0xae26_4cc5_2ae8_c25c,
        ),
        (
            CASES,
            "function attachmentRefusalMessage(",
            FUNCTION,
            0x8979_e84c_33b0_c9d9,
        ),
        (
            CASES,
            "function isUploadedFile(",
            FUNCTION,
            0x56ee_5a7b_fa31_cf25,
        ),
        (
            CASES,
            "  app.post(\"/participant-attempts/:attemptId/attachments\", async (c) => {",
            ROUTE,
            0xbcd1_f2d5_3eac_f58b,
        ),
        (
            CASES,
            "  app.post(\"/:id/attachments\", async (c) => {",
            ROUTE,
            0x16da_46b2_a03b_3d0a,
        ),
        (
            CASES,
            "  app.get(\"/:id/attachments/:attachmentId\", async (c) => {",
            ROUTE,
            0x4e1e_9d12_b183_0e3a,
        ),
        (
            CASE_SERVICES,
            "const supportRequestIdPattern = ",
            "\n",
            0x7c19_8d34_7361_b285,
        ),
        (
            CASE_SERVICES,
            "  async function authorizeEvidenceAccess(",
            "\n  }\n",
            0x5a5a_7473_91e3_7058,
        ),
        (
            CASE_SERVICES,
            "  function intakeBinding(",
            "\n  /**\n",
            0x2947_3612_a375_daae,
        ),
        (
            CASE_SERVICES,
            "    stageParticipantIntakeAttachments: async (",
            SERVICE,
            0x6916_65a2_49f4_9491,
        ),
        (
            CASE_SERVICES,
            "    uploadAttachments: async (",
            SERVICE,
            0x3015_f4d7_2e9b_92e8,
        ),
        (
            CASE_SERVICES,
            "    getAttachment: async (",
            SERVICE,
            0xd483_a30e_ed29_8fe7,
        ),
        (POLICY, "const STAFF_ACTIONS:", "", 0x40e5_b3ab_3151_eea2),
        (AUDIT, "const fields = [", FUNCTION, 0x932d_5462_5bb7_8842),
        (
            AUDIT,
            "export function parseEvidenceAccessAttempt(",
            FUNCTION,
            0xbccf_216b_69fd_9dcb,
        ),
        (AUDIT, "    record: async (", SERVICE, 0x4e08_e913_e282_ae46),
        (
            INTAKE,
            "export const SUPPORT_ATTACHMENT_INTAKE_MAX_BYTES",
            "",
            0x672e_97a8_4211_fb83,
        ),
        (
            STORING,
            "export const SUPPORT_EVIDENCE_STORAGE_DEADLINE_MS",
            "",
            0xd633_4dc5_4251_83c7,
        ),
        (
            LIMITS,
            "export const SUPPORT_EVIDENCE_ATTACHMENT_MAX_BYTES",
            "",
            0xf8fa_1701_0d05_6f00,
        ),
        (
            REFERENCE,
            "export function parseSupportEvidenceAttachmentReference(",
            FUNCTION,
            0xe0ee_87ab_0128_00ca,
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

/// Every refusal but those that say no more than that evidence is unavailable.
const SAID: [Told; 11] = [
    pictures::TOO_MUCH,
    pictures::TOO_MANY,
    pictures::TOO_SLOW,
    pictures::UNSUPPORTED,
    pictures::MISMATCH,
    pictures::LARGE,
    pictures::LARGE_ONCE_DRAWN,
    pictures::PIXELS,
    pictures::SEVERAL,
    pictures::UNREADABLE,
    intake::UNKNOWN,
];
const UNSAID: [Told; 8] = [
    pictures::NO_OPERATION,
    pictures::NO_LENGTH,
    pictures::OTHER_LENGTH,
    pictures::NO_FORM,
    pictures::NO_PICTURES,
    pictures::OTHER_UPLOAD,
    pictures::NOT_NOW,
    pictures::FAILED,
];

#[test]
fn a_refusal_has_the_same_code_and_words() {
    for Told(_, code, words) in SAID.into_iter().chain(UNSAID) {
        let mut sources = [INTAKE, STORING, CASES].into_iter();
        let is_known = sources.any(|source| source.contains(&format!("\"{code}\"")));
        assert!(is_known, "{code}");
        assert!(DEADLINE_WORDS.contains(&format!("\"{words}\"")), "{words}");
    }
    assert!(UNSAID.iter().all(|told| told.2 == access::UNAVAILABLE));
    assert!(CASE_SERVICES.contains(&format!("\"{}\"", intake::BOUND)));
    assert!(AUDIT.contains(&format!("\"{}\"", access::ATTEMPTED)));
    assert!(POLICY.contains(&format!("\"{}\"", access::ANY_CASE)));
    assert!(INTAKE.contains(&format!("\"{}\"", pictures::OPERATION)));
}

/// What is recorded is what the TypeScript lets be recorded.
#[test]
fn a_record_has_the_fields_the_typescript_reads() {
    let fields = part(AUDIT, "const fields = [", "\n];\n");
    assert_eq!(quoted(&fields).count(), 13);
    let actions = part(AUDIT, "const actions = [", "];");
    for action in ["upload", "download"] {
        assert!(quoted(&actions).any(|known| known == action));
    }
}
