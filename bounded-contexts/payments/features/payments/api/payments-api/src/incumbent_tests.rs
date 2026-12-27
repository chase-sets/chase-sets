//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{CONTEXT, fees, fold, orders, payments, routes};
use chase_sets_api_mounts::Waits;
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const ROUTES: &str = include_str!("../../route.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const TRANSACTION: &str = include_str!("../../webhook-transaction.ts");
const FEES: &str = include_str!("../../marketplace-checkout-fee-policy.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const DOMAIN: &str = include_str!("../../../domain/domain.ts");
const ORDER_QUERIES: &str =
    include_str!("../../../integrations/order-input/order-input-queries.ts");
const FUNDING_ROUTES: &str = include_str!("../../../../wallet-funding/api/route.ts");
const FUNDING_VIEW: &str = include_str!("../../../../wallet-funding/api/account-view.ts");
const FUNDING_RUNTIME: &str = include_str!("../../../../wallet-funding/api/runtime.ts");
const FUNDING_REFUNDS: &str = include_str!("../../../../wallet-funding/domain/refund-operation.ts");
const FUNDING_QUERIES: &str = include_str!("../../../../wallet-funding/read-model/queries.ts");
const COMMON: &str = include_str!("../../../../../support/runtime-support/common.ts");
const TERMS: &str = include_str!("../../../../../../commercial-terms/server.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/payments.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const WORKERS: &str = include_str!("../../../../../tests/worker-graph.contract.json");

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
            ROUTES,
            "function paymentAccessDecision(",
            "\n}\n",
            0x81b5_5331_0b38_1c5b,
        ),
        (
            ROUTES,
            "function statedRefusal(",
            "\n}\n",
            0x97c3_5da6_aff3_f57f,
        ),
        (
            ROUTES,
            "function accountOrderInputSnapshot(",
            "\n}\n",
            0x5e38_e0fd_d48d_eacb,
        ),
        (
            ROUTES,
            "function savedCheckoutInstrumentSnapshot(",
            "\n}\n",
            0x30b4_507a_5980_0a68,
        ),
        (
            ROUTES,
            ".get(\"/order-inputs\"",
            "\n    .get(",
            0x44b1_00a1_ebea_62a7,
        ),
        (
            ROUTES,
            ".get(\"/checkout/saved-instruments\"",
            "\n    .post(",
            0x7bd8_b41b_65c5_f9ea,
        ),
        (
            ROUTES,
            ".get(\"/marketplace-checkout-fee-policy\"",
            "\n    .post(",
            0x9bda_8e25_84e1_68bc,
        ),
        (
            ROUTES,
            ".get(\"/checkout/payment-start/:sessionId\"",
            "\n}\n",
            0xde0f_019f_6815_816b,
        ),
        (
            RUNTIME,
            "async function resolveMarketplaceCheckoutFeePolicy(",
            "\n}\n",
            0x7e56_da28_b190_0fd0,
        ),
        (
            RUNTIME,
            "const sellerPaymentFields",
            "\n/** A payment as its start",
            0x71a0_a2b7_ecc3_031d,
        ),
        (
            RUNTIME,
            "function exposePayment(",
            "\n  /**\n",
            0x1443_4bf5_599a_19f5,
        ),
        (
            RUNTIME,
            "async listAccountOrderInputs(params) {",
            "\n    async ",
            0x5f1e_f7fd_5642_0427,
        ),
        (
            RUNTIME,
            "async getMarketplaceCheckoutFeePolicy() {",
            "\n    ensure",
            0x4aab_5f20_6240_2d88,
        ),
        (
            RUNTIME,
            "async getCheckoutPaymentStart(sessionId, accountId) {",
            "\n    },\n    async getAccountPayment",
            0xcab5_4f26_c926_e85a,
        ),
        (
            RUNTIME,
            "async getAccountPayment(paymentId, accountId, readProcessorStatus) {",
            "\n    },\n",
            0xa9ee_5d82_d4d0_1e95,
        ),
        (
            RUNTIME,
            "async getPaymentMoneyTimeline(params) {",
            "\n    },\n",
            0xef69_b482_f743_b444,
        ),
        (
            TRANSACTION,
            "export const paymentLockKey",
            "\n/**",
            0xea64_fb52_9e33_68e8,
        ),
        (
            TRANSACTION,
            "export function withPaymentLock<T>(",
            "\n}\n",
            0x1f03_1e5b_d358_8e53,
        ),
        (
            FEES,
            "export const marketplaceCheckoutFeePaymentMethodCategories",
            ";",
            0x238b_3475_2683_135f,
        ),
        (
            FEES,
            "function resolveMarketplaceCheckoutFeeMethodTerms(",
            "\n}\n",
            0x2b7c_39e7_9e22_8638,
        ),
        (
            FEES,
            "export function marketplaceCheckoutFeePolicy(",
            "\n}\n",
            0x1463_9690_66ea_70c7,
        ),
        (
            TERMS,
            "export function createCheckoutProcessingFeePolicyResolver(",
            "\n}\n",
            0x8ab8_cf15_0906_a86b,
        ),
        (
            QUERIES,
            "function mapOrderMoneyAmounts(",
            "\n}\n",
            0x2e79_9e31_faf6_1d54,
        ),
        (
            QUERIES,
            "function mapPaymentRow(",
            "\n}\n",
            0x5d2e_59f5_66e4_86c1,
        ),
        (
            QUERIES,
            "const paymentSelect",
            "\nexport async function getPaymentAccountRiskSource(",
            0x25cf_c07e_92aa_acd2,
        ),
        (
            QUERIES,
            "export async function getAccountPayment(",
            "\n}\n",
            0xbf42_c586_3c79_6d93,
        ),
        (
            QUERIES,
            "export async function getPaymentBySource(",
            "\n}\n",
            0xbecb_4a8c_3b5c_488a,
        ),
        (
            QUERIES,
            "export async function getActivePaymentCreationReservationBySource(",
            "\n}\n",
            0x13f3_39e2_4300_7bc5,
        ),
        (
            QUERIES,
            "export async function listSavedCheckoutInstruments(",
            "\n}\n",
            0xf30d_a4d1_8559_d7a5,
        ),
        (
            QUERIES,
            "export async function listPaymentProviderEvents(",
            "\n}\n",
            0x5d6c_db7b_2554_a9a4,
        ),
        (
            QUERIES,
            "export async function listPaymentProviderIdempotencyKeys(",
            "\n}\n",
            0xada1_8b06_190e_ea61,
        ),
        (
            DOMAIN,
            "function normalizeOrderMoneyAmounts(",
            "\n}\n",
            0x7eef_0487_7ed2_ee8c,
        ),
        (
            DOMAIN,
            "function mergeRefundedOrderAmounts(",
            "\n}\n",
            0xe67c_560a_5670_08fb,
        ),
        (
            DOMAIN,
            "export const evolvePayment",
            "\n};\n",
            0x14a2_80b1_552b_125d,
        ),
        (
            ORDER_QUERIES,
            "export async function listPaymentOrderInputs(",
            "\n}\n",
            0x21a4_9d25_ef15_f7ea,
        ),
        (
            COMMON,
            "export function normalizeRequiredText(",
            "\n}\n",
            0xc8e1_5324_fcd5_003d,
        ),
        (
            COMMON,
            "export function normalizeOrderIds(",
            "\n}\n",
            0x3cd6_488c_6b02_0fb6,
        ),
        (
            FUNDING_ROUTES,
            "const requireAccess",
            "\n  app.post(\"/wallet-fundings\"",
            0x2b11_5b1e_0cca_c716,
        ),
        (
            FUNDING_VIEW,
            "export function accountRefundView(",
            "/** The funding as returned",
            0x141b_9e12_b90d_a7ae,
        ),
        (
            FUNDING_RUNTIME,
            "export function walletFundingPaymentStarted(",
            "\n}\n",
            0x33c7_0542_98b5_09bb,
        ),
        (
            FUNDING_REFUNDS,
            "export function refundAttentionRefundId(",
            "\n}\n",
            0x92b6_bd37_9294_2e99,
        ),
        (
            FUNDING_QUERIES,
            "export async function listWalletFundings(",
            "\n}\n",
            0xa2b8_9dd0_276c_a7ea,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter_map(|(source, from, to, pin)| {
            let hash = hash(&part(source, from, to));
            (hash != *pin).then(|| format!("{hash:#018x} {from}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

/// Every event a payment can have is folded or known to change nothing a buyer reads.
#[test]
fn every_event_of_a_payment_is_known() {
    let evolver = part(DOMAIN, "export const evolvePayment", "\n};\n");
    let cases = evolver.split("case \"").skip(1);
    let mut told: Vec<&str> = cases.map(|rest| rest.split_once('"').unwrap().0).collect();
    assert!(evolver.contains("case paymentsCsatOutcomeFactEventType:"));
    let fact = part(
        DOMAIN,
        "const paymentsCsatOutcomeFactEventType = ",
        " as const",
    );
    told.push(fact.split('"').nth(1).unwrap());
    let own = include_str!("fold.rs");
    let own = own.split("#[cfg(test)]").next().unwrap();
    for kind in &told {
        assert_eq!(own.matches(&format!("\"{kind}\"")).count(), 1, "{kind}");
    }
    assert!(fold::UNSEEN.iter().all(|kind| told.contains(kind)));
}

#[test]
fn a_buyer_does_not_read_the_seller_s_money_or_our_checks() {
    let kept = part(
        RUNTIME,
        "const sellerPaymentFields",
        "\ntype PaymentAnswerFields",
    );
    let kept: Vec<&str> = kept.split('"').skip(1).step_by(2).collect();
    assert_eq!(kept.len(), 10);
    let select = part(QUERIES, "const paymentSelect = `\n  SELECT\n", "\n  FROM ");
    let offered = select
        .lines()
        .skip(2)
        .map(|line| line.trim().trim_end_matches(','));
    let offered = offered.filter(|line| {
        let name = line.rsplit(' ').next().unwrap();
        !kept.contains(&name)
    });
    let page = part(
        include_str!("payments.rs"),
        "const PAGE: &str = \"\\\nSELECT\n",
        "\nFROM ",
    );
    let page = page
        .lines()
        .skip(2)
        .map(|line| line.trim().trim_end_matches(','));
    assert_eq!(page.collect::<Vec<_>>(), offered.collect::<Vec<_>>());
}

#[test]
fn a_fee_is_what_the_typescript_publishes_without_a_policy() {
    for (name, value) in [
        (
            "MARKETPLACE_CHECKOUT_FEE_QUOTE_FORMAT_VERSION",
            fees::VERSION,
        ),
        (
            "DEFAULT_MARKETPLACE_CHECKOUT_FEE_EFFECTIVE_AT",
            fees::LAUNCHED_AT,
        ),
    ] {
        let line = format!("export const {name} = \"{value}\";");
        assert_eq!(FEES.matches(&line).count(), 1, "{name}");
    }
    let methods = part(
        FEES,
        "export const marketplaceCheckoutFeePaymentMethodCategories",
        ";",
    );
    let methods: Vec<&str> = methods.split('"').skip(1).step_by(2).collect();
    assert_eq!(methods, fees::METHODS);
}

const BASE: &str = "/api/marketplace";

/// These still answer from the TypeScript: they need the account's balance and what it agreed to, or
/// read one funding from its own events.
const NOT_HERE: [&str; 5] = [
    "/api/marketplace/account/checkout/preview-status",
    "/api/marketplace/account/checkout/recovery",
    "/api/marketplace/account/checkout/status",
    "/api/marketplace/account/wallet-fundings/availability",
    "/api/marketplace/account/wallet-fundings/{fundingId}",
];

/// The paths a function registers a `GET` for under an account, with its parameters as a rule
/// writes them.
fn reads(code: &str) -> Vec<String> {
    let registered = code.split(".get(\"/").skip(1);
    registered
        .map(|rest| {
            let (path, _) = rest.split_once('"').unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            format!("{BASE}/account/{path}")
        })
        .collect()
}

/// A read the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_read_of_an_account_is_here_or_left_on_purpose() {
    let mounts = part(API, "export function buildPaymentsApi(", "\n}\n");
    let mounts: String = mounts.split_whitespace().collect();
    let accounts = mounts.split("route(\"/account\",").skip(1);
    let accounts: Vec<&str> = accounts
        .map(|rest| rest.split_once('(').unwrap().0)
        .collect();
    assert_eq!(
        accounts,
        ["createWalletFundingRoutes", "createAccountPaymentRoutes"]
    );
    let mut offered = reads(&part(
        ROUTES,
        "export function createAccountPaymentRoutes(",
        "\n}\n",
    ));
    offered.extend(reads(&part(
        FUNDING_ROUTES,
        "export function createWalletFundingRoutes(",
        "\n}\n",
    )));
    offered.sort_unstable();
    let here = CONTEXT.mount.rules.iter().map(|rule| {
        assert_eq!(rule.method, Method::GET);
        rule.path
    });
    let mut here: Vec<&str> = here.chain(NOT_HERE).collect();
    here.sort_unstable();
    assert_eq!(here, offered);
}

/// The host asks no provider, so a read that does is left to the TypeScript.
#[test]
fn a_read_that_asks_the_provider_is_relayed() {
    let (name, value) = routes::ASKS_PROVIDER;
    let asks = format!("c.req.query(\"{name}\") === \"{value}\"");
    assert_eq!(ROUTES.matches(&asks).count(), 1);
    let [relayed] = CONTEXT.mount.relayed else {
        panic!("one is relayed");
    };
    assert_eq!(relayed.asked, Some(routes::ASKS_PROVIDER));
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, its reactions included. None of
/// it is applied inside a request, which this host could not do.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let run: BTreeSet<[&str; 4]> = list(&graph["runners"])
        .iter()
        .map(|runner| {
            assert_eq!(runner["inlineApply"], false);
            let names = [
                "targetContextName",
                "projectionName",
                "sourceContextName",
                "checkpointKey",
            ];
            names.map(|name| runner[name].as_str().unwrap())
        })
        .collect();
    let followed: BTreeSet<[&str; 4]> = CONTEXT
        .mount
        .projections
        .iter()
        .flat_map(|it| {
            it.subscriptions
                .iter()
                .map(|of| [it.context, it.name, of.source, of.checkpoint])
        })
        .collect();
    assert_eq!(followed, run);
}

/// Whether a path is one a route stands for, whose parameters begin with a colon.
fn takes(route: &str, path: &str) -> bool {
    let (wanted, given) = (route.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(':') || wanted == given)
}

/// A read waits for the projection `context.json` names for its path by a table, and for all of them
/// where it names none.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let mut mounts = list(&context["apiMounts"]).iter();
    let mount = mounts.find(|mount| mount["mountPath"] == BASE).unwrap();
    let routes = list(&mount["readFreshnessRoutes"]);
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    let mut named = 0;
    for rule in CONTEXT.mount.rules {
        let path = rule.path.strip_prefix(BASE).unwrap();
        let mut routes = routes.iter();
        let route = routes.find(|route| takes(route["routePath"].as_str().unwrap(), path));
        let Some(route) = route else {
            assert_eq!(rule.waits, Waits::All, "{path}");
            continue;
        };
        named += 1;
        let Waits::On(on) = rule.waits else {
            panic!("{path}");
        };
        let expected = list(&route["dependencies"]).iter();
        let expected: Vec<&str> = expected.map(|one| owner(&one["readModelTable"])).collect();
        assert_eq!(on, expected, "{path}");
    }
    assert_eq!(named, 1);
}

#[test]
fn a_caller_reads_the_same_words() {
    let said = |key: &str, told: &str| {
        let line = format!("  \"payments.features.payments.api.route.{key}\": \"{told}\",\n");
        assert_eq!(WORDS.replace('\r', "").matches(&line).count(), 1, "{key}");
    };
    for rule in CONTEXT.mount.rules {
        let refusals = &rule.refusals;
        if let (Some(signed_out), Some(forbidden)) = (refusals.signed_out, refusals.forbidden) {
            said("authentication.required", signed_out);
            said("forbidden", forbidden);
        }
    }
    said("payment.not.found", payments::NOT_FOUND);
    said("payment.not.found.2", payments::NOT_FOUND);
    for told in [orders::NONE_ASKED, orders::NOT_AN_ORDER] {
        assert!(COMMON.contains(&format!("\"{told}\"")), "{told}");
    }
    assert!(RUNTIME.contains("`Order ${orderId} was not found.`, \"order_input_not_ready\""));
}
