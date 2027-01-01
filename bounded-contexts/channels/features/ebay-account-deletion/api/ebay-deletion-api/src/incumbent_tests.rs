//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names.

use crate::{names, receipts, staff};

const ROUTE: &str = include_str!("../../route.ts");
const SIGNATURE: &str = include_str!("../../signature.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const KEY_NAMES: &str = include_str!("../../../read-model/key-names.ts");
const STAFF: &str = include_str!("../../staff-route.ts");
const SETTINGS: &str = include_str!("../../../domain/configuration.ts");
const NOTICE: &str = include_str!("../../../domain/notice.ts");
const POLICY: &str = include_str!("../../../domain/policy.ts");
const RESPONSES: &str = include_str!("../../../domain/responses.ts");
const CODECS: &str = include_str!("../../../../credentials/domain/codecs.ts");
const SUBJECT: &str = include_str!("../../../domain/subject.ts");
const FETCH: &str = include_str!("../../../../ebay-connection/api/ebay-fetch.ts");
const INDEX: &str = include_str!("../../../../../index.ts");
const CONFIG: &str = include_str!("../../../../../../../deployables/platform-api/src/config.ts");
const ACTORS: &str =
    include_str!("../../../../../../../deployables/platform-api/src/middleware/auth-context.ts");

/// From `from` to before the first `to` after it, or to the end without one.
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
        (
            ROUTE,
            "export function createEbayAccountDeletionRoutes({",
            "",
            0x86c7_a4e2_3baf_fcd4,
        ),
        (
            SIGNATURE,
            "export class EbayDeletionBoundaryError",
            "",
            0x5088_9228_eec5_e14d,
        ),
        (
            RUNTIME,
            "export function createEbayAccountDeletionRuntime(",
            "    async assertKeyringContinuity(",
            0x8049_f2a9_7353_073a,
        ),
        (
            STAFF,
            "export function createEbayReceiptStaffRoutes(",
            "",
            0x8835_f2ff_6859_60b1,
        ),
        (
            SETTINGS,
            "export type EbayAccountDeletionConfiguration = ",
            "",
            0xc799_b9a8_1fb4_c68e,
        ),
        (
            NOTICE,
            "export type EbayAccountDeletionNotice = ",
            "",
            0x48da_df72_de31_6b2f,
        ),
        (
            POLICY,
            "export const ebayReceiptRetention = ",
            "\n",
            0x1e6a_44bb_121f_a2d7,
        ),
        (
            RESPONSES,
            "export type EbayReceiptMatch = ",
            "",
            0xbee4_ab2f_3869_5992,
        ),
        (
            SUBJECT,
            "export const ebaySubjectRootKeyId = ",
            "",
            0xf60b_35d2_298f_9d3a,
        ),
        (FETCH, "export const ebayFetch", "", 0xcc69_b225_eba2_2ef7),
        (
            CODECS,
            "export function assertCredentialInstant(",
            "\n}\n",
            0xe669_a7b7_cf2e_1a37,
        ),
        (
            INDEX,
            "      ebayAccountDeletion: {\n",
            "\n      },\n",
            0x6eb8_23b3_1cd3_88c4,
        ),
        (KEY_NAMES, "const namesKept = 8;", "", 0x9bf5_8672_0652_cb4f),
        (
            INDEX,
            "      router: createEbayReceiptStaffRoutes(",
            "\n",
            0xde29_2dd2_b9ab_f0e1,
        ),
        (
            INDEX,
            "      router: createEbayAccountDeletionRoutes(",
            "\n",
            0xb1b1_bc4f_74a0_5747,
        ),
        (
            CONFIG,
            "    ebayAccountDeletionConfiguration: parseEbayAccountDeletionConfiguration(",
            "\n    ),\n",
            0xc114_2cb5_9dcf_2bd7,
        ),
        (
            ACTORS,
            "export function createReceiptLookupActorMiddleware(",
            "\n}\n",
            0x25bb_063b_a741_ad98,
        ),
    ];
    for (source, from, to, expected) in pins {
        let found = hash(&part(source, from, to));
        assert_eq!(found, expected, "{from} is now {found:#018x}");
    }
}

#[test]
fn the_statements_are_the_typescripts() {
    let runtime = RUNTIME.replace('\r', "");
    for sql in [
        receipts::READ,
        receipts::KEEP,
        staff::MATCHES,
        staff::COUNTS,
    ] {
        assert!(runtime.contains(&format!("`{sql}`")), "{sql}");
    }
    let names = KEY_NAMES.replace('\r', "");
    for sql in [names::READ, names::KEEP] {
        assert!(names.contains(&format!("`{sql}`")), "{sql}");
    }
    assert!(names.contains(&format!("const namesKept = {};", names::KEPT)));
}
