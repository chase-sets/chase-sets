//! The TypeScript of the reads of one support request, of its order and of an attempt. When one of the pinned
//! parts changes, carry the change over, or see that nothing here depends on it, and then take the hash the
//! failure names.

use super::{
    CASE_ROWS, CASE_SERVICES, CASES, FINDINGS, FUNCTION, REMEDY_OFFERS, ROUTE, hash, part, quoted,
};
use crate::{orders, returned, whole};
use chase_sets_support_request_page_runner::resolution;

const DECISION: &str =
    include_str!("../../../../../features/support-requests/domain/return-decision.ts");
const LABEL: &str =
    include_str!("../../../../../features/support-requests/read-model/return-label-cost.ts");

#[test]
fn the_typescript_of_the_reads_is_the_one_this_follows() {
    let pins = [
        (
            CASES,
            "  async function readReturnDecision(",
            "\n  }\n",
            0xdc92_45d7_9bf6_ccf2,
        ),
        (
            CASES,
            "  for (const path of [\"/participant-attempts/:attemptId\"",
            "\n  }\n",
            0x18dd_9d62_a835_f427,
        ),
        (
            CASES,
            "app.get(\"/orders/:orderId\", async (c) => {",
            ROUTE,
            0x10d5_b712_77e9_efcb,
        ),
        (
            CASES,
            "app.get(\"/ops/:id\", async (c) => {",
            ROUTE,
            0x6679_d63d_2b5a_704c,
        ),
        (
            CASES,
            "  app.get(\"/ops/:id/return-decision\"",
            "\n",
            0x236b_17f6_2c78_2989,
        ),
        (
            CASES,
            "  app.get(\"/:id/return-decision\"",
            "\n",
            0x8055_7483_3079_1817,
        ),
        (
            CASE_SERVICES,
            "function normalizeOrderId(",
            FUNCTION,
            0x7140_440b_b7cf_4a8f,
        ),
        (
            CASE_SERVICES,
            "async function getOrderSource(",
            FUNCTION,
            0x1554_93ac_f4ca_b81d,
        ),
        (
            CASE_SERVICES,
            "function participantRoleForOrder(",
            FUNCTION,
            0x919e_9050_c685_8877,
        ),
        (
            CASE_SERVICES,
            "function supportOrderLines(",
            FUNCTION,
            0x00b3_8380_361f_e4d4,
        ),
        (
            CASE_SERVICES,
            "  async function maximumReturnRefund(",
            "\n  }\n",
            0xdcc8_9bc0_c115_63b9,
        ),
        (
            CASE_SERVICES,
            "    isReflected: async (facts) => {",
            "\n    },\n",
            0x79e8_8216_5505_3a72,
        ),
        (
            CASE_SERVICES,
            "    getSupportOrderContext: async (params) => {",
            "\n    },\n",
            0x0f4f_4615_3513_ee77,
        ),
        (
            CASE_SERVICES,
            "    getSupportOperationsRequest: async (",
            "\n    },\n",
            0xdbe6_eb61_ef2f_c486,
        ),
        (
            CASE_SERVICES,
            "    getReturnDecision: async (",
            "\n    },\n",
            0x24ff_c407_c56f_b829,
        ),
        (
            CASE_SERVICES,
            "    describeSupportRemedyOffer: async (",
            "\n    },\n",
            0x9b4f_66b1_621f_8216,
        ),
        (
            CASE_ROWS,
            "function operatorRefundCap(",
            FUNCTION,
            0xb88a_54ef_46da_64ba,
        ),
        (
            CASE_ROWS,
            "function operatorRefundPrefill(",
            FUNCTION,
            0x9b3f_2feb_d6f7_3cbc,
        ),
        (
            CASE_ROWS,
            "export function projectSupportOperatorPolicy(",
            FUNCTION,
            0x0e06_63fa_0c2d_0cc3,
        ),
        (
            CASE_ROWS,
            "export async function getSupportOperationsRequest(",
            FUNCTION,
            0x4a35_5024_1f46_0d00,
        ),
        (
            CASE_ROWS,
            "export async function findOpenSupportRequestForOrder(",
            FUNCTION,
            0x69fd_73c7_0552_2cd5,
        ),
        (
            DECISION,
            "export function maximumReturnRefundAmount(",
            "",
            0x2a22_3cea_16f7_ef76,
        ),
        (
            LABEL,
            "const returnLabelSourceProjection =",
            "",
            0xc359_a792_d33e_9354,
        ),
        (
            REMEDY_OFFERS,
            "function withinLimit(",
            "",
            0xd29f_d3b8_a0e9_63c5,
        ),
        (
            FINDINGS,
            "export function getSupportResponsibilityReasonDefinitions(",
            FUNCTION,
            0x275c_d112_0f27_b313,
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

/// Support chooses from the same findings, which are called the same and find the same side responsible.
#[test]
fn support_chooses_from_the_same_findings() {
    let list = part(FINDINGS, "const operatorReasons = {", "\n} as const");
    let mut told = Vec::new();
    for flow in list.split("\n  \"").skip(1) {
        let (name, reasons) = flow.split_once('"').unwrap();
        let texts: Vec<&str> = quoted(reasons).collect();
        for reason in texts.chunks(3) {
            told.push([name, reason[0], reason[1], reason[2]]);
        }
    }
    let own = whole::REASONS.iter().flat_map(|(flow, reasons)| {
        reasons.iter().map(move |(name, label)| {
            let code = format!("{flow}.{name}");
            let side = resolution::responsible(flow, &code).unwrap();
            [*flow, *name, side, *label]
        })
    });
    assert_eq!(own.collect::<Vec<_>>(), told);
}

#[test]
fn an_order_is_read_with_the_same_statements() {
    let source = CASE_SERVICES.replace('\r', "");
    assert!(source.contains(&format!("`{}`", orders::ORDER)));
    let source = CASE_ROWS.replace('\r', "");
    assert!(source.contains(&format!("`{}`", orders::OPEN)));
    for words in [
        orders::NO_ORDER,
        orders::NOT_AN_ORDER,
        orders::NOT_FOUND,
        orders::NOT_THEIRS,
    ] {
        assert!(CASE_SERVICES.contains(&format!("\"{words}\"")), "{words}");
    }
}

/// The projection whose rows tell what a label cost, and how far it is.
#[test]
fn a_label_is_read_of_the_same_projection() {
    assert!(LABEL.contains(&format!("\"{}\"", returned::LABEL_SOURCE)));
    let key = part(LABEL, "createCheckpointKey({", "})");
    let source = quoted(&key).next().unwrap();
    let (_, version) = key.split_once("subscriptionVersion: ").unwrap();
    let version = version.split(',').next().unwrap();
    let own = format!("{}:{source}:v{version}", returned::LABEL_SOURCE);
    assert_eq!(returned::LABEL_CHECKPOINT, own);
}
