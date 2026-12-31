//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names.

const RESOLVED: &str = include_str!("../../resolve.ts");
const SOURCE: &str =
    include_str!("../../../integrations/account-source/identity-account-source.ts");
const PUBLISHED: &str = include_str!("../../../../marketplace-sales-fee/domain/policy.ts");
const COMMON: &str = include_str!("../../../../../support/runtime-support/common.ts");
const TERMS: &str = include_str!("../../../../../support/runtime-support/terms-policy.ts");

/// Which hosts look an account up in Identity.
const HOST: &str = include_str!("../../../../../support/runtime-support/host-ports.ts");
const ACCOUNTS: &str = include_str!("../../../../../../identity/features/accounts/api/runtime.ts");

const FUNCTION: &str = "\n}\n";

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
    let pins = [
        (
            RESOLVED,
            "function failOnActivePolicyOverlap(",
            FUNCTION,
            0x4f5e_77e4_0cf4_1881,
        ),
        (
            RESOLVED,
            "async function getProjectedAccount(",
            FUNCTION,
            0xcb01_1383_124a_c235,
        ),
        (
            RESOLVED,
            "async function getCommercialTermsAccount(",
            FUNCTION,
            0x8ec2_7442_8ea5_e19e,
        ),
        (
            RESOLVED,
            "async function getActiveSchedule(",
            "\n/**",
            0x5721_c709_2049_b968,
        ),
        (
            RESOLVED,
            "async function resolveListingTermsBasis(",
            "\nasync function openListingTermsSession(",
            0x1b4b_d857_f835_b4d5,
        ),
        (
            RESOLVED,
            "async function resolvePublicStandardTerms(",
            FUNCTION,
            0x7fc2_353f_9f42_cb90,
        ),
        (
            SOURCE,
            "export function createIdentityCommercialTermsAccountSource(",
            FUNCTION,
            0x1b70_5e6a_a7e4_1580,
        ),
        (
            PUBLISHED,
            "export function quoteMarketplaceSalesFee(",
            FUNCTION,
            0x0491_cd51_8487_33fa,
        ),
        (
            COMMON,
            "export function normalizeMoneyAmount(",
            FUNCTION,
            0xb03a_2931_9fba_2c7a,
        ),
        (
            COMMON,
            "export function normalizeCommercialAccountId(",
            FUNCTION,
            0x6910_b644_410c_7012,
        ),
        (
            COMMON,
            "export function applyFeeFormula(",
            "\nfunction numberToCents(",
            0x796c_5e82_19b6_4a15,
        ),
        (
            COMMON,
            "export const DEFAULT_SHIPPING_ALLOWANCE",
            "\n",
            0x278d_8026_797f_c58b,
        ),
        (
            TERMS,
            "export function commercialTermsAgreementPolicyKey(",
            FUNCTION,
            0x603f_c0fe_f214_15ce,
        ),
        (
            HOST,
            "export function createCommercialTermsHostResolver(",
            FUNCTION,
            0x165e_1e5e_caf6_ba39,
        ),
        (
            ACCOUNTS,
            "    getAccountState: async (accountId) => {",
            "\n    },\n",
            0x7f22_1cb8_aa8b_d405,
        ),
        (
            ACCOUNTS,
            "  async function loadAccountState(",
            "\n  }\n",
            0x0ea9_2e49_9cb6_d21e,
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
