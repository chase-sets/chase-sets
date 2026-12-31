//! The TypeScript of opening a support request. When one of the pinned parts changes, carry the change over, or see
//! that nothing here depends on it, and then take the hash the failure names.

use super::{
    CASE_ROWS, CASE_RULES, CASE_SERVICES, CASE_WORDS, CASES, FUNCTION, hash, part, quoted,
};
use crate::participants::opening;

const CLAIM: &str = include_str!("../../../../../features/support-requests/api/open-case-claim.ts");
const DELIVERY: &str =
    include_str!("../../../../../features/support-requests/read-model/order-delivery.ts");
const GROUPS: &str = include_str!(
    "../../../../../../../infrastructure/bounded-context-runtime/projection-groups.ts"
);
const CHECKPOINTS: &str = include_str!(
    "../../../../../../../infrastructure/bounded-context-runtime/subscription-store.ts"
);
const HOURS: &str =
    include_str!("../../../../../features/support-requests/domain/return-flow-policy.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/support.ts");

#[test]
fn the_typescript_of_opening_is_the_one_this_follows() {
    let pins = [
        (
            CASES,
            "  app.post(\"/\", (c) =>",
            "\n",
            0xa15d_2f0c_20f4_d925,
        ),
        (
            CASE_SERVICES,
            "function selectAffectedLineItems(",
            FUNCTION,
            0x3057_fe71_b48c_a8a2,
        ),
        (
            CASE_SERVICES,
            "  async function deliveredAtForOpen(",
            "\n  }\n",
            0xa1ae_eea5_45ba_6dc1,
        ),
        (
            CASE_SERVICES,
            "    prepareOpen: async (",
            "\n    },\n",
            0x9626_6e42_7965_8ff0,
        ),
        (
            CASE_ROWS,
            "export async function listOpenSupportRequestIdsForOrder(",
            FUNCTION,
            0xd1a8_6b4e_a6a1_43b8,
        ),
        (
            CASE_RULES,
            "    case \"OpenSupportRequest\": {",
            "\n    }\n",
            0xeab9_a1ea_0cf6_dbea,
        ),
        (
            CASE_RULES,
            "function addHours(",
            FUNCTION,
            0x9a65_9dbd_c380_8928,
        ),
        (
            CASE_RULES,
            "function statusForOpenedRequest(",
            FUNCTION,
            0x60fe_124a_8757_67c6,
        ),
        (
            CASE_RULES,
            "function normalizeOrderReturnContext(",
            FUNCTION,
            0x73d2_8724_05e7_8db7,
        ),
        (
            CASE_RULES,
            "function normalizeAffectedLineItems(",
            FUNCTION,
            0x9e80_b192_5c48_a042,
        ),
        (
            CLAIM,
            "export const ORDER_CASE_CLAIMED_EVENT =",
            "",
            0xf78d_241a_74db_a86b,
        ),
        (
            DELIVERY,
            "const shipmentSourceProjection =",
            "",
            0x425a_2501_1aac_b6a1,
        ),
        (
            GROUPS,
            "export function projectionGroupRowsIncompleteSql(",
            FUNCTION,
            0x6935_7d30_3057_bdb2,
        ),
        (
            CHECKPOINTS,
            "export function subscriptionCheckpointsRequireRecoverySql(",
            FUNCTION,
            0xb54f_01fe_3510_31b5,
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
fn a_case_is_opened_with_the_same_statements() {
    // The indentation of a statement says nothing.
    let plain = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(plain(CASE_ROWS).contains(&format!("`{}`", plain(opening::OPEN_ONES))));
    let own = plain(opening::DELIVERY);
    let theirs = plain(&part(DELIVERY, "`SELECT", "`,"));
    let theirs = theirs.trim_start_matches('`');
    let (before, after) = theirs
        .split_once("${projectionGroupRowsIncompleteSql(")
        .unwrap();
    let (_, after) = after.split_once(")}").unwrap();
    assert!(own.starts_with(before), "{before}");
    assert!(own.ends_with(after), "{after}");

    assert!(DELIVERY.contains(&format!("\"{}\"", opening::SHIPMENT_SOURCE)));
    let key = part(DELIVERY, "createCheckpointKey({", "})");
    let source = quoted(&key).next().unwrap();
    let (_, version) = key.split_once("subscriptionVersion: ").unwrap();
    let version = version.split(',').next().unwrap();
    let theirs = format!("{}:{source}:v{version}", opening::SHIPMENT_SOURCE);
    assert_eq!(opening::SHIPMENT_CHECKPOINT, theirs);
}

#[test]
fn a_case_is_refused_and_claimed_with_the_same_words() {
    for (source, words) in [
        (CLAIM, opening::CLAIMED),
        (CLAIM, opening::ALREADY),
        (CASE_RULES, opening::OTHER_CASE),
        (CASE_RULES, opening::NOT_BY_YOU),
        (CASE_RULES, opening::NO_SELLER_PHASE),
        (CASE_WORDS, opening::NO_FLOW),
        (CASE_SERVICES, opening::WHICH_LINES),
        (CASE_SERVICES, opening::NOT_ITS_LINE),
        (WORDS, opening::NO_PHOTOS),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
    let (status, code) = opening::DELIVERY_UNKNOWN.told();
    let thrown = format!("ParticipantAttemptError({}, \"{code}\")", status.as_u16());
    assert!(CASE_SERVICES.contains(&thrown));
    let grave = part(HOURS, "highValueReviewThresholdAmount: ", ",");
    let grave = quoted(&grave).next().unwrap().replace('.', "");
    assert_eq!(grave.parse(), Ok(opening::HIGH_VALUE));
}
