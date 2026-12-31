use chase_sets_projection_runner::js;
use serde::Deserialize;
use serde_json::{Value, json};

use super::*;

const CONTRACTS: &str = include_str!("../../../domain/contracts.ts");
const OVERRIDES: &str = include_str!("../../../domain/overrides.ts");
const COMMON: &str = include_str!(
    "../../../../../../../bounded-contexts/commercial-terms/support/runtime-support/common.ts"
);
const RESOLVER: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/resolver.ts");
const DOCUMENTS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");
const MONEY: &str = include_str!("../../../../../../../contracts/primitives/money.ts");
const RECORDED: &str = include_str!("../../../tests/recorded-economics.ndjson");

#[derive(Deserialize)]
struct Page {
    at: String,
    requests: Vec<Request>,
    evidence: Evidence,
}

/// The recorded pages, each with the answers the TypeScript gave it.
fn recorded() -> impl Iterator<Item = (Value, Value)> {
    RECORDED.lines().map(|line| {
        let mut own: Value = serde_json::from_str(line).unwrap();
        (own["page"].take(), own["answers"].take())
    })
}

fn answers(page: Value) -> Value {
    let page: Page = serde_json::from_value(page).unwrap();
    page.evidence
        .resolve(&page.at, &page.requests)
        .into_iter()
        .map(|answer| match answer {
            Ok(own) => json!({ "resolution": own.json(), "forGoal": own.for_goal() }),
            Err(Refused(code)) => json!({ "refused": code }),
        })
        .collect()
}

/// The parity spec answers the same pages with the TypeScript, and checks that
/// together they reach every outcome it names.
#[test]
fn recorded_pages_are_answered_as_the_typescript_answers_them() {
    for (index, (page, answer)) in recorded().enumerate() {
        assert_eq!(
            js::identity(&answers(page)),
            js::identity(&answer),
            "line {}",
            index + 1
        );
    }
}

/// `28` as `28.0`, which PostgreSQL keeps in a `jsonb` as it was written.
fn with_fractions(value: &mut Value) {
    match value {
        Value::Number(number) => *value = number.as_f64().into(),
        Value::Object(members) => members.values_mut().for_each(with_fractions),
        _ => {}
    }
}

#[test]
fn a_whole_number_is_whole_however_json_writes_it() {
    for (index, (mut page, answer)) in recorded().enumerate() {
        let evidence = &mut page["evidence"];
        for document in evidence["documents"].as_array_mut().unwrap() {
            with_fractions(&mut document["value"]);
        }
        for history in evidence["overrides"].as_object_mut().unwrap().values_mut() {
            for event in history.as_array_mut().unwrap() {
                with_fractions(&mut event[1]["value"]);
            }
        }
        assert_eq!(
            js::identity(&answers(page)),
            js::identity(&answer),
            "line {}",
            index + 1
        );
    }
}

/// What a channel charges is not known, so there is no answer but what is known of the item itself.
#[test]
fn a_sale_on_a_channel_has_no_economics() {
    let (page, answer) = recorded()
        .find(|(_, answer)| answer[0]["resolution"]["kind"] == "resolved")
        .unwrap();
    let page: Page = serde_json::from_value(page).unwrap();
    let place = Place::channel("chn_1", "ebay", "production");
    let told = page.evidence.resolve_in(&place, &page.at, &page.requests);
    let told = told[0].as_ref().unwrap().json();
    assert_eq!(told["kind"], "unavailable");
    assert_eq!(told["reason"], "provider-unavailable");
    let channel = json!({ "kind": "channel-connection", "connectionId": "chn_1" });
    assert_eq!(told["channel"], channel);
    assert_eq!(told["diagnostics"]["hurdleReason"], "provider-unavailable");
    let known = &answer[0]["resolution"]["economics"]["facts"];
    let share = "costBasisShareOfMarketBps";
    assert_eq!(
        told["facts"][share]["sourceValue"],
        known[share]["sourceValue"]
    );
    assert!(told["facts"]["platformFeeRelativeBps"].is_null());
}

#[test]
fn a_request_is_looked_at_before_any_row_is_read() {
    let sound = Request {
        account_id: "acc_1".into(),
        catalog_item_id: "cat_1".into(),
        inventory_item_id: "inv_1".into(),
        unit_price: "12.50".into(),
        currency: "usd".into(),
        quantity: 1,
    };
    assert!(sound.is_sound());
    for unsound in [
        Request {
            catalog_item_id: " cat_1".into(),
            ..sound.clone()
        },
        Request {
            inventory_item_id: String::new(),
            ..sound.clone()
        },
        Request {
            unit_price: "12.5".into(),
            ..sound.clone()
        },
        Request {
            unit_price: "-1.00".into(),
            ..sound.clone()
        },
        Request {
            currency: "USD".into(),
            ..sound.clone()
        },
        Request {
            quantity: 0,
            ..sound.clone()
        },
        Request {
            quantity: 9_007_199_254_740_992,
            ..sound.clone()
        },
    ] {
        assert!(!unsound.is_sound(), "{unsound:?}");
    }
}

/// FNV-1a, enough to notice a changed source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn between<'a>(source: &'a str, from: &str, to: &str) -> &'a str {
    let start = source.find(from).unwrap_or_else(|| panic!("no {from}"));
    let end = source[start..]
        .find(to)
        .unwrap_or_else(|| panic!("no {to}"));
    &source[start..start + end]
}

fn from<'a>(source: &'a str, start: &str) -> &'a str {
    &source[source.find(start).unwrap_or_else(|| panic!("no {start}"))..]
}

/// What the TypeScript runs to resolve Economics, by length and hash. A change to any of these must be read against this port before its
/// pin moves. The override runner pins the values an override may take.
#[test]
fn the_incumbent_sources_are_the_ones_ported() {
    for (name, text, length, hash) in [
        (
            "resolver",
            include_str!("../../runtime.ts"),
            8812,
            0xf547_fa42_5cd1_725f,
        ),
        (
            "transaction",
            from(
                include_str!("../../services.ts"),
                "    resolveInTransaction: (reads, request) =>",
            ),
            384,
            0x5c51_1908_b0f5_baf9,
        ),
        (
            "override history",
            from(
                include_str!("../../override-runtime.ts"),
                "/** Folds one key's override history",
            ),
            1272,
            0xf0bc_5006_1f6a_c255,
        ),
        (
            "marketplace terms",
            include_str!("../../../integrations/native-commercial-terms/provider.ts"),
            4807,
            0x8a55_8fe6_edcd_e256,
        ),
        (
            "evidence",
            include_str!("../../../read-model/evidence-queries.ts"),
            11217,
            0xb777_dbba_7322_565b,
        ),
        (
            "place",
            include_str!("../../../domain/source-resolution.ts"),
            2297,
            0xa395_61e9_29f8_ac53,
        ),
        (
            "providers of a channel",
            include_str!("../../../domain/provider-registry.ts"),
            2454,
            0xf7c4_c04e_5356_26b1,
        ),
        (
            "request",
            between(
                CONTRACTS,
                "const REQUEST_KEYS = [",
                "export function parseEconomicsScope(",
            ),
            1388,
            0x7725_2a43_607a_13c3,
        ),
        (
            "money",
            between(
                CONTRACTS,
                "export function parseMoney(",
                "export function parseSignedMoney(",
            ),
            515,
            0x2d2a_c3a9_645b_5e40,
        ),
        (
            "cost and cycle",
            include_str!("../../../domain/derivation.ts"),
            12180,
            0xa3f3_ded3_eb31_aa3f,
        ),
        (
            "answer",
            include_str!("../../../domain/economics.ts"),
            6588,
            0x47f1_f128_0a06_5b6a,
        ),
        (
            "observations",
            include_str!("../../../domain/observations.ts"),
            11381,
            0x72e1_b62d_15ee_86d5,
        ),
        (
            "overhead",
            include_str!("../../../domain/overhead.ts"),
            3572,
            0x629f_6c26_0867_926f,
        ),
        (
            "policy",
            include_str!("../../../domain/policy.ts"),
            12782,
            0x073c_4473_30e1_5a77,
        ),
        (
            "shapes",
            include_str!("../../../domain/resolution.ts"),
            4120,
            0x46c6_5710_e8fd_d09e,
        ),
        (
            "revision",
            include_str!("../../../domain/revision.ts"),
            1079,
            0xdafd_5936_4663_9ed8,
        ),
        (
            "no overrides",
            between(
                OVERRIDES,
                "export function initialEconomicsOverridesState(",
                "export const decideEconomicsOverride",
            ),
            498,
            0x5f48_da30_650c_64a6,
        ),
        (
            "override event",
            between(
                OVERRIDES,
                "export const evolveEconomicsOverrides",
                "export function applyEconomicsOverrides(",
            ),
            1489,
            0x85fe_0fbb_ca7c_01c4,
        ),
        (
            "overridden fact",
            between(
                OVERRIDES,
                "export function applyEconomicsOverrideToFact",
                "function event(",
            ),
            1107,
            0x6f1a_1942_39ce_9310,
        ),
        (
            "override checks",
            from(OVERRIDES, "function assertClosedEvent("),
            1258,
            0x736a_4168_8030_4a5d,
        ),
        (
            "terms",
            between(
                include_str!(
                    "../../../../../../../bounded-contexts/commercial-terms/features/resolutions/read-model/resolve.ts"
                ),
                "async function getProjectedAccount(",
                "async function openListingTermsSession(",
            ),
            8977,
            0xfb91_90d8_cdf4_6787,
        ),
        (
            "fee",
            between(
                COMMON,
                "export function applyFeeFormula(",
                "function numberToCents(",
            ),
            468,
            0x096e_b611_b0bf_f2ad,
        ),
        (
            "fee amounts",
            between(
                COMMON,
                "export function normalizeMoneyAmount(",
                "export function normalizePercentageBps(",
            ),
            553,
            0x9415_9f60_589e_f737,
        ),
        (
            "account id",
            between(
                COMMON,
                "export function normalizeCommercialAccountId(",
                "export function numberToMoneyAmount(",
            ),
            237,
            0x90ba_7b68_e200_464f,
        ),
        (
            "agreement key",
            between(
                include_str!(
                    "../../../../../../../bounded-contexts/commercial-terms/support/runtime-support/terms-policy.ts"
                ),
                "export function commercialTermsAgreementPolicyKey(",
                "function decodeTermsBase(",
            ),
            230,
            0x678c_a6c8_2688_ff73,
        ),
        (
            "capped fee",
            from(
                include_str!(
                    "../../../../../../../bounded-contexts/commercial-terms/features/marketplace-sales-fee/domain/policy.ts"
                ),
                "export function quoteMarketplaceSalesFee(",
            ),
            636,
            0x00a9_1dc1_4902_cce7,
        ),
        (
            "policy resolution",
            between(
                RESOLVER,
                "  async function resolvePolicy<Value>(",
                "  return { resolvePolicy, cache };",
            ),
            895,
            0x07b7_e53b_83a9_00d9,
        ),
        (
            "policy in force",
            from(RESOLVER, "export function pickEffectiveCandidate<"),
            542,
            0x1811_7bf3_7274_a71d,
        ),
        (
            "policy times",
            between(
                DOCUMENTS,
                "function timestampToIso(",
                "/**\n * Loads every `active` document row",
            ),
            660,
            0xe4ce_83e0_71ec_25d5,
        ),
        (
            "policy documents",
            between(
                DOCUMENTS,
                "export async function listActivePolicyDocuments(",
                "export async function getPolicyDocument(",
            ),
            455,
            0xba5e_c5b5_4e91_1275,
        ),
        (
            "amounts",
            between(
                MONEY,
                "export const MONEY_AMOUNT_MAX_CENTS",
                "export function normalizeMoneyAmount(",
            ),
            2744,
            0x9551_2869_e34d_b905,
        ),
        (
            "canonical amounts",
            between(
                MONEY,
                "export function normalizeMoneyAmount(",
                "export function addMoneyAmounts(",
            ),
            463,
            0xa553_a7c8_b24b_ac8b,
        ),
        (
            "basis points",
            between(
                MONEY,
                "export function applyBasisPointsToMoneyAmount(",
                "export function grossUpMoneyAmountByBasisPoints(",
            ),
            304,
            0x1721_58ae_7e38_b1f0,
        ),
        (
            "rounding",
            from(MONEY, "export function roundRational("),
            1271,
            0xe46c_135f_6648_a5cc,
        ),
    ] {
        assert_eq!((text.len(), fnv(text)), (length, hash), "{name}");
    }
    let schedule = include_str!(
        "../../../../../../../bounded-contexts/commercial-terms/features/marketplace-sales-fee/domain/policy.ts"
    );
    assert!(schedule.contains(&format!("_POLICY_KEY = \"{}\";", terms::SCHEDULE_KEY)));
}
