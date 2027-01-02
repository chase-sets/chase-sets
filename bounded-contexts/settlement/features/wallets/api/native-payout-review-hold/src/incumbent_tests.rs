//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names.

use crate::{LONGEST_REASON, memberships};

const OPERATOR_ACCOUNTS: &str = include_str!("../../operator-accounts.ts");
const HOLD_RUNTIME: &str = include_str!("../../payout-review-hold-runtime.ts");
const HOLD_PORT: &str = include_str!("../../payout-review-hold-port.ts");
const HOLD: &str = include_str!("../../../domain/payout-review-hold.ts");
const HOLD_FACTS: &str =
    include_str!("../../../../../../../contracts/event-core/payout-review-hold-facts.ts");
const MEMBERSHIPS: &str =
    include_str!("../../../../../../identity/features/memberships/read-model/user-accounts.ts");
const PROJECTION_GROUPS: &str = include_str!(
    "../../../../../../../infrastructure/bounded-context-runtime/projection-groups.ts"
);
const SUBSCRIPTIONS: &str = include_str!(
    "../../../../../../../infrastructure/bounded-context-runtime/subscription-store.ts"
);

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
        (
            OPERATOR_ACCOUNTS,
            "export async function readOperatorAccounts(",
            "",
            0xd470_8bf0_80a8_9b36,
        ),
        (
            MEMBERSHIPS,
            "export function createIdentityUserAccountsReader(",
            "",
            0x61f8_b0b3_6c89_fef8,
        ),
        (
            HOLD_RUNTIME,
            "  async function requireOtherAccount(",
            "\n  }\n",
            0x7a0e_e519_c6fb_68dc,
        ),
        (
            HOLD_RUNTIME,
            "  async function run(",
            "\n  }\n",
            0x2189_6d45_6c12_2762,
        ),
        (
            HOLD_RUNTIME,
            "    place: async (input, context) => {",
            "\n  };\n",
            0x4180_abff_ac67_e383,
        ),
        (
            HOLD,
            "function payload(command: {",
            "\nexport const evolvePayoutReviewHold",
            0x0cd8_973c_1cb3_8fca,
        ),
        (
            HOLD_FACTS,
            "export const payoutReviewHoldFactTypes",
            "",
            0xd2ef_19a1_fc34_4ac8,
        ),
        (
            HOLD,
            "export const evolvePayoutReviewHold",
            "",
            0xdf34_0615_4bb0_93e3,
        ),
        (
            HOLD_PORT,
            "export function createSettlementPayoutReviewHoldPort(",
            "",
            0x84b9_72e1_d190_8133,
        ),
    ];
    let hashed = |(source, from, to, wanted): &(&str, &str, &str, u64)| {
        let is = hash(&part(source, from, to));
        (is != *wanted).then(|| format!("{from} {is:#018x}"))
    };
    let changed: Vec<String> = pins.iter().filter_map(hashed).collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn a_reason_is_as_long_as_the_incumbent_s() {
    assert!(HOLD_FACTS.contains(&format!("reason.length > {LONGEST_REASON}")));
}

#[test]
fn an_operator_s_accounts_are_read_by_the_incumbent_statement() {
    let between = |text: &str, from: &str, to: &str| {
        let text = text.replace('\r', "");
        let (_, rest) = text.split_once(from).unwrap();
        rest.split_once(to).unwrap().0.to_owned()
    };
    let applied = between(
        SUBSCRIPTIONS,
        "const subscriptionAppliedSql = (projectionKeySql: string) => `",
        "`;",
    )
    .replace("${projectionKeySql}", "requested.checkpoint_key");
    let recovery = between(
        SUBSCRIPTIONS,
        "export function subscriptionCheckpointsRequireRecoverySql(parameterIndex: number): string {\n  return `",
        "`;\n}",
    )
    .replace("${subscriptionAppliedSql(\"requested.checkpoint_key\")}", &applied)
    .replace("${SUBSCRIPTION_CHECKPOINTS_TABLE}", "event_subscription_checkpoints")
    .replace("${PROJECTION_RECOVERY_MARKERS_TABLE}", "event_projection_recovery_markers")
    .replace("${parameterIndex}", "4");
    let groups = PROJECTION_GROUPS.replace('\r', "");
    let (_, groups) = groups
        .split_once("export function projectionGroupRowsIncompleteSql(")
        .unwrap();
    let incomplete = between(groups, "  return `", "`;\n}")
        .replace(
            "${PROJECTION_GROUP_GENERATIONS_TABLE}",
            "event_projection_group_generations",
        )
        .replace("${parameters.targetContextName}", "2")
        .replace("${parameters.projectionName}", "3")
        .replace(
            "${subscriptionCheckpointsRequireRecoverySql(parameters.checkpointKeys)}",
            &recovery,
        );
    let incumbent = between(MEMBERSHIPS, "`SELECT\n", "`,\n").replace(
        "${projectionGroupRowsIncompleteSql({ targetContextName: 2, projectionName: 3, checkpointKeys: 4 })}",
        &incomplete,
    );
    // The two columns come as one object here.
    let own = memberships::ACCOUNTS
        .replace("SELECT json_build_object('account_ids',\n", "")
        .replace("), 'accounts_unknown',\n", ") AS account_ids,\n");
    let own = own.strip_suffix(')').unwrap();
    assert_eq!(format!("{own} AS accounts_unknown"), incumbent);
    let projection = format!(
        "const membershipProjection = \"{}\";",
        memberships::PROJECTION
    );
    assert!(MEMBERSHIPS.contains(&projection));
    assert_eq!(
        memberships::CHECKPOINT,
        format!("{}:identity:v1", memberships::PROJECTION)
    );
}
