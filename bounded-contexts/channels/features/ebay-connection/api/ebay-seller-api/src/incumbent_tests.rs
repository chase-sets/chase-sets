//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or see that
//! nothing here depends on it, and then take the hash the failure names.

use crate::{connection, labels, sales, signing_in};

const ROUTE: &str = include_str!("../../route.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const OAUTH: &str = include_str!("../../../domain/oauth.ts");
const SETTINGS: &str = include_str!("../../../domain/configuration.ts");
const RENEWALS: &str = include_str!("../../../read-model/refresh-schedule.ts");
const ORDERS: &str = include_str!("../../../../ebay-orders/api/runtime.ts");
const ORDER_RULES: &str = include_str!("../../../../ebay-orders/domain/orders.ts");
const REASON: &str = include_str!("../../../../ebay-orders/read-model/check-reason.ts");
const SALES: &str = include_str!("../../../../ebay-orders/read-model/store.ts");
const LABELS: &str = include_str!("../../../../ebay-listing-labels/api/runtime.ts");
const LABEL_RULES: &str = include_str!("../../../../ebay-listing-labels/domain/listing-labels.ts");
const LABEL_RUNS: &str = include_str!("../../../../ebay-listing-labels/read-model/store.ts");
const CONFIG: &str = include_str!("../../../../../../../deployables/platform-api/src/config.ts");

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
            "export function createEbayConnectionRoutes(",
            "  app.post(\"/start\"",
            0x045a_d9a1_2139_2d4b,
        ),
        (
            ROUTE,
            "  app.post(\"/declined\"",
            "  app.get(\"/connections/:id/listing-matches\"",
            0x1efb_3cb2_671c_6402,
        ),
        (
            ROUTE,
            "  app.get(\"/connections/:id/listing-labels\"",
            "  app.get(\"/connections/:id/listing-stock\"",
            0x2207_07a7_b658_7609,
        ),
        (ROUTE, "function safeError(", "", 0xcc51_1637_8476_8f37),
        (
            RUNTIME,
            "  const configured = ",
            "    return {\n      state: ",
            0x17ed_d5ec_a900_adc4,
        ),
        (
            RUNTIME,
            "  async function withSellerSetupCredential",
            "\n  return {\n",
            0xecec_eda3_16aa_9039,
        ),
        (
            RUNTIME,
            "    consent: (publication: boolean)",
            "    async start(",
            0x5d6d_f910_834f_9e64,
        ),
        (
            RUNTIME,
            "    async consume(",
            "    async callback(",
            0xf1d2_9c7a_f234_f376,
        ),
        (RUNTIME, "    async detail(", "", 0xe6ce_740d_108f_1c62),
        (
            OAUTH,
            "export function hashOAuthState(",
            "\n}\n",
            0x8397_a312_8bac_4488,
        ),
        (
            OAUTH,
            "export function scopesForCapabilities(",
            "\n];\n",
            0xe614_14dd_ff41_52c7,
        ),
        (
            SETTINGS,
            "export function parseEbayOAuthConfiguration(",
            "\n}\n",
            0xe3af_d572_98c0_baf8,
        ),
        (
            RENEWALS,
            "export async function credentialRenewalStopped(",
            "\n}\n",
            0x3ec9_78b3_618a_69cf,
        ),
        (
            ORDERS,
            "    async answerOrder(",
            "\n  };\n",
            0x9329_696e_f895_bfbb,
        ),
        (ORDERS, "function parseAnswer(", "", 0x1afe_7db5_cfb5_f201),
        (ORDER_RULES, "const day = ", "\n", 0x5ffd_eed3_467b_0f2c),
        (
            ORDER_RULES,
            "  recheckBackMs: ",
            "\n",
            0x19ea_43b4_050f_2a0e,
        ),
        (
            REASON,
            "export const ebayOrderCheckReasonSql",
            "",
            0x75da_2c5b_d184_c651,
        ),
        (SALES, "const readLinkSql = ", "\n", 0xcb94_80ce_cc99_55aa),
        (
            SALES,
            "export async function readEbaySalesStatus(",
            "",
            0x8ab4_aeba_4bc7_a2c6,
        ),
        (
            LABELS,
            "  async function listingLabels(",
            "  /** Does the one thing",
            0xb1f3_2dcc_6bf5_01e5,
        ),
        (
            LABEL_RULES,
            "export const maximumLabels = ",
            "\n",
            0x1c89_5df5_12a0_2f39,
        ),
        (
            LABEL_RULES,
            "const token = (value: unknown)",
            "/** What is known",
            0x7752_6162_c59a_9d9f,
        ),
        (
            LABEL_RUNS,
            "export async function readLabelRun(",
            "export type LabelRunClaim",
            0x2145_e901_564f_79c0,
        ),
        (
            CONFIG,
            "    ebayOAuthConfiguration: parseEbayOAuthConfiguration(",
            "    ebayListingStockEnabled: ",
            0x1479_f2a6_7231_0002,
        ),
    ];
    for (source, from, to, expected) in pins {
        let found = hash(&part(source, from, to));
        assert_eq!(found, expected, "{from} is now {found:#018x}");
    }
}

#[test]
fn the_statements_are_the_typescripts() {
    let reason = part(REASON, "`CASE", "`;").replace("${line}", "line");
    let reason = reason.trim_start_matches('`');
    let sales = SALES
        .replace('\r', "")
        .replace("${ebayOrderCheckReasonSql(\"line\")}", reason)
        .replace("${readLinkSql}", "(ended_at IS NULL OR ended_at>now()-interval '2592000 seconds')")
        .replace(
            "${line}",
            "connection_id=$1 AND account_id=$2 AND order_id=$3 AND line_item_id=$4 AND checked_at IS NULL",
        );
    for (source, statements) in [
        (
            sales.as_str(),
            &[
                sales::STATUS,
                sales::LOCK,
                sales::HANDLED,
                sales::RECORDED,
                sales::DUE,
            ][..],
        ),
        (
            LABEL_RUNS,
            &[
                labels::RUN,
                labels::ROWS,
                labels::COUNTS,
                labels::ASK,
                labels::CONFIRM,
            ],
        ),
        (RUNTIME, &[connection::ALLOWED, signing_in::CONSUME]),
        (RENEWALS, &[connection::STOPPED]),
    ] {
        let source = source.replace('\r', "");
        for sql in statements {
            let is_there = ["`", "\""]
                .iter()
                .any(|quote| source.contains(&format!("{quote}{sql}{quote}")));
            assert!(is_there, "{sql}");
        }
    }
}
