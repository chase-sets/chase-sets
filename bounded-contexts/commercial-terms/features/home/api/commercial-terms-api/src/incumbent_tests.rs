//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{CONTEXT, agreements, fees, home, schedules};
use chase_sets_api_mounts::{Access, Waits};
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../../../../api.ts");
const HOME_ROUTES: &str = include_str!("../../route.ts");
const HOME: &str = include_str!("../../home-read.ts");
const SCHEDULE_ROUTES: &str = include_str!("../../../../schedules/api/route.ts");
const SCHEDULES: &str = include_str!("../../../../schedules/read-model/queries.ts");
const AGREEMENT_ROUTES: &str = include_str!("../../../../agreements/api/route.ts");
const AGREEMENTS: &str = include_str!("../../../../agreements/read-model/queries.ts");
const RESOLUTION_ROUTES: &str = include_str!("../../../../resolutions/api/route.ts");
const CHECKOUT_ROUTES: &str = include_str!("../../../../checkout-processing-fee/api/route.ts");
const CHECKOUT: &str = include_str!("../../../../checkout-processing-fee/domain/policy.ts");
const AUTHENTICITY_ROUTES: &str = include_str!("../../../../authenticity-fee/api/route.ts");
const AUTHENTICITY: &str = include_str!("../../../../authenticity-fee/domain/policy.ts");
const PUBLISHED_ROUTES: &str = include_str!("../../../../marketplace-sales-fee/api/route.ts");
const PUBLISHED: &str = include_str!("../../../../marketplace-sales-fee/domain/policy.ts");
const SCHEDULE_CHANGES: &str = include_str!("../../../../schedules/api/runtime.ts");
const AGREEMENT_CHANGES: &str = include_str!("../../../../agreements/api/runtime.ts");
const AGREEMENT_ACCOUNT: &str = include_str!("../../../../agreements/api/account-id.ts");
const RESOLUTIONS: &str = include_str!("../../../../resolutions/api/runtime.ts");
const RESOLVED: &str = include_str!("../../../../resolutions/read-model/resolve.ts");
const RUNTIME: &str = include_str!("../../../../../support/runtime-support/policy-runtime.ts");
const WINDOWS: &str = include_str!("../../../../../support/runtime-support/policy-window.ts");
const EARLIER: &str =
    include_str!("../../../../../support/runtime-support/legacy-policy-events.ts");
const DEFINITION: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/define-policy.ts");
const DOCUMENTS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/domain.ts");
const COMMANDS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/commands.ts");
const INSTANTS: &str =
    include_str!("../../../../../../../contracts/primitives/iso-utc-timestamp.ts");
const COMMON: &str = include_str!("../../../../../support/runtime-support/common.ts");
const TERMS: &str = include_str!("../../../../../support/runtime-support/terms-policy.ts");
const RESOLVER: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/resolver.ts");
const POLICIES: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/commercial-terms.ts");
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

const LIST: &str = "app.get(\"/\", async (c) => {";
const ONE: &str = "app.get(\"/:id\", async (c) => {";
const ACCESS: &str = "function requireAccess(";
const MAKE: &str = "app.post(\"/\", async (c) => {";
const CHANGE: &str = "app.put(\"/:id\", async (c) => {";
const VALUE: &str = "function policyValueFromBody(";
const COMMAND: &str = "function documentCommandBody(";
const ROUTE: &str = "\n  });\n";
const FUNCTION: &str = "\n}\n";

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            HOME_ROUTES,
            "function viewAccessRefusal(",
            FUNCTION,
            0x58f6_3fdb_ebfb_7525,
        ),
        (HOME_ROUTES, LIST, ROUTE, 0xa2e6_599d_c9c2_fbab),
        (
            HOME,
            "const SOURCE_PAGE_SIZE",
            "\nexport type ",
            0x75a7_4e99_f0da_e62a,
        ),
        (
            HOME,
            "function isoTimestamp(",
            "\nexport type HomeServices",
            0x802c_422e_2e6d_c0d4,
        ),
        (HOME, "    async readHome(", "", 0xbe03_9cc4_dc3a_0d1d),
        (SCHEDULE_ROUTES, ACCESS, FUNCTION, 0xb5b1_e795_c90b_723c),
        (SCHEDULE_ROUTES, LIST, ROUTE, 0xa61d_7979_000a_a7ba),
        (SCHEDULE_ROUTES, ONE, ROUTE, 0x2615_8a8c_7f8e_19bd),
        (
            SCHEDULES,
            "const scheduleSelect =",
            "\nexport async function findOverlappingActiveSchedule(",
            0xcb5b_07fd_45f6_18a7,
        ),
        (AGREEMENT_ROUTES, ACCESS, FUNCTION, 0xf039_247b_b70c_a341),
        (AGREEMENT_ROUTES, LIST, ROUTE, 0x3e09_aa5e_274d_eadb),
        (
            AGREEMENT_ROUTES,
            "app.get(\"/account-options\"",
            ROUTE,
            0x5094_5d39_6deb_8a20,
        ),
        (AGREEMENT_ROUTES, ONE, ROUTE, 0x2cf8_6e57_3bc1_c591),
        (
            AGREEMENTS,
            "const agreementSelect =",
            "\nexport async function findOverlappingActiveAgreement(",
            0xd545_f39a_96a1_eace,
        ),
        (
            AGREEMENTS,
            "export async function listCommercialTermsAccountOptions(",
            FUNCTION,
            0x3153_794a_b293_b84f,
        ),
        (CHECKOUT_ROUTES, ACCESS, FUNCTION, 0x5123_837f_7aeb_c416),
        (CHECKOUT_ROUTES, LIST, ROUTE, 0x91c8_d905_be23_34d9),
        (CHECKOUT_ROUTES, ONE, ROUTE, 0x6705_a636_2492_99ce),
        (AUTHENTICITY_ROUTES, ACCESS, FUNCTION, 0x15c6_02a3_c74e_d48a),
        (AUTHENTICITY_ROUTES, LIST, ROUTE, 0xe2bb_b526_59c1_9021),
        (AUTHENTICITY_ROUTES, ONE, ROUTE, 0x16bf_8d02_4eec_9dd2),
        (
            PUBLISHED_ROUTES,
            "app.get(\"/marketplace-sales-fee-schedule\"",
            ROUTE,
            0xc3a9_d8eb_0b14_7b8f,
        ),
        // What a policy is at launch, and how a stored one is read, are in the crate of the fee
        // policies.
        (
            PUBLISHED,
            "export const MARKETPLACE_SALES_FEE_SCHEDULE_POLICY_KEY",
            "\nexport const marketplaceSalesFeeSchedulePolicy:",
            0x14bf_ec26_9d36_9cdc,
        ),
        (
            CHECKOUT,
            "export const CHECKOUT_PROCESSING_FEE_PAYMENT_METHOD_CATEGORIES",
            "",
            0x0ad6_33f1_9b35_2bad,
        ),
        (
            AUTHENTICITY,
            "export const AUTHENTICITY_FEE_LAUNCH_POLICY_VALUE",
            "",
            0xb7df_bee0_0304_ede3,
        ),
        (
            COMMON,
            "export const DEFAULT_SHIPPING_ALLOWANCE",
            "\n",
            0x278d_8026_797f_c58b,
        ),
        (
            COMMON,
            "export function normalizeLabel(",
            "\nexport function normalizeCommercialAccountType(",
            0x4bc3_5cb4_26bf_13c8,
        ),
        (TERMS, "  business: {", "\n  },\n", 0x637f_f025_52d3_067a),
        (
            RESOLVER,
            "  async function resolvePolicy<Value>(",
            "\n  }\n",
            0xecf8_65a7_db55_cf30,
        ),
        (
            RESOLVER,
            "export function pickEffectiveCandidate<",
            FUNCTION,
            0xd1a5_7d83_b724_5c94,
        ),
        (
            POLICIES,
            "const policyDocumentColumns =",
            "\nexport async function findOverlappingActivePolicyDocument(",
            0xcd8d_81ca_2b76_bb78,
        ),
        (
            SCHEDULE_ROUTES,
            "function scheduleCommandBody(",
            FUNCTION,
            0x5b94_3743_ac12_6cdc,
        ),
        (SCHEDULE_ROUTES, MAKE, ROUTE, 0x57e7_ed53_6c58_7fca),
        (SCHEDULE_ROUTES, CHANGE, ROUTE, 0xbd99_70f4_8f53_b055),
        (
            SCHEDULE_CHANGES,
            "    async createSchedule(",
            "    listSchedules: (params)",
            0x134e_f8f7_2fca_7347,
        ),
        (
            AGREEMENT_ROUTES,
            "function statedShippingAllowance(",
            FUNCTION,
            0x4bef_5685_113e_6d9b,
        ),
        (
            AGREEMENT_ROUTES,
            "function agreementCommandBody(",
            FUNCTION,
            0x0b48_62e3_cd7a_754d,
        ),
        (AGREEMENT_ROUTES, MAKE, ROUTE, 0xe6ae_96bf_6f9c_8e15),
        (AGREEMENT_ROUTES, CHANGE, ROUTE, 0xc5c9_69d6_75cc_7cf6),
        (
            AGREEMENT_CHANGES,
            "function statedShippingAllowance(",
            FUNCTION,
            0x9f84_9724_d991_9eb3,
        ),
        (
            AGREEMENT_CHANGES,
            "  async function assertAccountExists(",
            "    listAccountAgreements: (params)",
            0x8d5d_ef7d_713d_0243,
        ),
        (
            AGREEMENT_ACCOUNT,
            "export function normalizeAgreementAccountIdText(",
            FUNCTION,
            0x1306_b0b7_6dca_6ba8,
        ),
        (
            AGREEMENTS,
            "export async function getCommercialTermsAccountReference(",
            FUNCTION,
            0x2afb_a0af_d80c_a543,
        ),
        (CHECKOUT_ROUTES, VALUE, FUNCTION, 0xf2b1_1cd7_fcd4_c2c5),
        (CHECKOUT_ROUTES, COMMAND, FUNCTION, 0xe607_4390_3598_2e71),
        (CHECKOUT_ROUTES, MAKE, ROUTE, 0xc363_5e24_2b6c_77c0),
        (CHECKOUT_ROUTES, CHANGE, ROUTE, 0x5ec6_9686_3a30_31eb),
        (AUTHENTICITY_ROUTES, VALUE, FUNCTION, 0x313a_3a10_0128_54a1),
        (
            AUTHENTICITY_ROUTES,
            COMMAND,
            FUNCTION,
            0xe607_4390_3598_2e71,
        ),
        (AUTHENTICITY_ROUTES, MAKE, ROUTE, 0x5242_df93_cb76_29dc),
        (AUTHENTICITY_ROUTES, CHANGE, ROUTE, 0x893f_9c54_1a3b_7a6b),
        (RESOLUTION_ROUTES, ACCESS, FUNCTION, 0xcc00_9b4d_4a47_5862),
        (
            RESOLUTION_ROUTES,
            "app.post(\"/preview\"",
            ROUTE,
            0x7c8d_f499_b52e_f31d,
        ),
        (
            RESOLUTIONS,
            "export function createResolutionRuntime(",
            "",
            0x2fe4_c151_46ca_16c2,
        ),
        (
            RESOLVED,
            "async function getProjectedAccount(",
            FUNCTION,
            0xcb01_1383_124a_c235,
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
            PUBLISHED,
            "export function quoteMarketplaceSalesFee(",
            FUNCTION,
            0x0491_cd51_8487_33fa,
        ),
        (
            COMMON,
            "export function ensureIsoTimestamp(",
            "\nexport function normalizeLabel(",
            0x8080_f115_4c9c_8ad8,
        ),
        (
            COMMON,
            "export function normalizeCommercialAccountType(",
            "\nexport function numberToMoneyAmount(",
            0x30bd_f5b0_7ac1_2c1b,
        ),
        (
            COMMON,
            "export function applyFeeFormula(",
            "\nfunction numberToCents(",
            0x7114_df2a_8123_3033,
        ),
        (
            TERMS,
            "const SCHEDULE_SCHEMA_SUMMARY =",
            "\n/** Schema-declared",
            0x0143_a3f9_9c5a_73d9,
        ),
        (
            TERMS,
            "export function commercialTermsSchedulePolicy(",
            "",
            0x8814_7ce3_1232_21a6,
        ),
        (
            RUNTIME,
            "const POLICY_DOCUMENT_STREAM_PREFIX =",
            "\nexport type ",
            0x7776_f0e4_3cf9_3559,
        ),
        (
            RUNTIME,
            "export const evolveCommercialTermsPolicyDocument:",
            "\n};\n",
            0xe3fb_06c0_32dd_3e7c,
        ),
        (
            RUNTIME,
            "async function assertNoActiveOverlap(",
            FUNCTION,
            0xf909_a85f_e158_f1e1,
        ),
        (
            RUNTIME,
            "  function isConcurrencyConflict(",
            "    resolvePolicy: resolver",
            0x0b9f_4ab9_ba8c_7602,
        ),
        (
            WINDOWS,
            "function parseEffectiveBound(",
            "",
            0x1568_dc1d_6a6a_e8fe,
        ),
        (
            EARLIER,
            "export function upcastLegacyScheduleCreated(",
            "",
            0xf012_94be_b390_cc75,
        ),
        (
            DEFINITION,
            "export function definePolicy",
            FUNCTION,
            0x0940_d21d_519f_c856,
        ),
        (
            DOCUMENTS,
            "export function normalizePolicyEffectiveWindow(",
            "",
            0x15ed_e592_6a56_0e7f,
        ),
        (
            COMMANDS,
            "export function buildCreatePolicyDocumentCommand",
            "",
            0x7b14_f6e2_588c_5a1f,
        ),
        (
            POLICIES,
            "export async function findOverlappingActivePolicyDocument(",
            FUNCTION,
            0xa215_4187_277c_37c8,
        ),
        (
            INSTANTS,
            "const ISO_INSTANT_RE =",
            FUNCTION,
            0xaa84_3158_dd6d_2ab0,
        ),
        (
            INSTANTS,
            "export function isIsoInstant(",
            FUNCTION,
            0x1936_ec3c_c8f7_8f1d,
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

const BASE: &str = "/api/commercial-terms";
const OPEN_BASE: &str = "/api/public/commercial-terms";

/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 7] = [
    ("createHomeRoutes", HOME_ROUTES),
    ("createScheduleRoutes", SCHEDULE_ROUTES),
    ("createAgreementRoutes", AGREEMENT_ROUTES),
    ("createResolutionRoutes", RESOLUTION_ROUTES),
    ("createCheckoutProcessingFeeRoutes", CHECKOUT_ROUTES),
    ("createAuthenticityFeeRoutes", AUTHENTICITY_ROUTES),
    (
        "createPublicMarketplaceSalesFeeScheduleRoutes",
        PUBLISHED_ROUTES,
    ),
];

/// What a function registers, each with its method, and with its parameters as a rule writes them.
fn routes(under: &str, code: &str) -> Vec<String> {
    let registered = code.split("\n  app.").skip(1);
    registered
        .map(|rest| {
            let (method, rest) = rest.split_once('(').unwrap();
            let method = method.to_uppercase();
            let path = rest.split('"').nth(1).unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            format!("{method} {under}{}", path.trim_end_matches('/'))
        })
        .collect()
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose. None is left.
#[test]
fn every_route_is_here() {
    let mut offered = Vec::new();
    let mut mounted = Vec::new();
    for (builder, base) in [
        ("export function buildCommercialTermsApi(", BASE),
        ("export function buildCommercialTermsPublicApi(", OPEN_BASE),
    ] {
        let mounts = part(API, builder, FUNCTION);
        let mounts: String = mounts.split_whitespace().collect();
        for route in mounts.split("app.route(\"").skip(1) {
            let (under, rest) = route.split_once("\",").unwrap();
            let (function, _) = rest.split_once('(').unwrap();
            let mut parts = PARTS.iter();
            let (_, source) = parts
                .find(|(name, _)| *name == function)
                .unwrap_or_else(|| panic!("{function} is not known here"));
            let code = part(source, &format!("export function {function}("), FUNCTION);
            let under = format!("{base}{}", under.trim_end_matches('/'));
            offered.extend(routes(&under, &code));
            mounted.push(function.to_owned());
        }
    }
    assert_eq!(mounted, PARTS.map(|(name, _)| name));
    offered.sort_unstable();
    let rules = CONTEXT.mount.rules.iter();
    let mut here: Vec<String> = rules
        .map(|rule| format!("{} {}", rule.method, rule.path))
        .collect();
    here.sort_unstable();
    assert_eq!(here, offered);
}

/// Whether a path is one a pattern stands for, whose parameters begin with a brace or a colon.
fn takes(pattern: &str, path: &str) -> bool {
    let (wanted, given) = (pattern.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(['{', ':']) || wanted == given)
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, its reaction included. None of
/// it is applied inside a request, which this host could not do. Their order is the one
/// `sortSubscriptionRunners` gives them, in which an answer names those that are behind.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let mut runners: Vec<&Value> = list(&graph["runners"]).iter().collect();
    runners.sort_by_key(|runner| {
        let name = |key: &str| runner[key].as_str().unwrap();
        let order = runner["order"].as_i64().unwrap();
        (order, name("sourceContextName"), name("projectionName"))
    });
    let run: Vec<[&str; 4]> = runners
        .into_iter()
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
    let followed: Vec<[&str; 4]> = CONTEXT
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

/// A read waits for the projections that `context.json` names by a table, in every route that takes its
/// path, and for all of them where none does. One mount asks who calls and the other does not.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let mounts = list(&context["apiMounts"]);
    let bases = mounts.iter().map(|mount| {
        let base = mount["mountPath"].as_str().unwrap();
        (base, mount["requiresAuth"].as_bool().unwrap())
    });
    let bases: Vec<_> = bases.collect();
    assert_eq!(bases, [(BASE, true), (OPEN_BASE, false)]);
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    let mut named = Vec::new();
    for rule in CONTEXT.mount.rules {
        if rule.method != Method::GET {
            assert_eq!(rule.waits, Waits::None, "{}", rule.path);
            continue;
        }
        let is_open = rule.access == Access::Open;
        let mount = &mounts[usize::from(is_open)];
        let base = mount["mountPath"].as_str().unwrap();
        let path = rule.path.strip_prefix(base).unwrap();
        let routes = mount["readFreshnessRoutes"].as_array();
        let routes = routes.into_iter().flatten();
        let routes: Vec<_> = routes
            .filter(|route| takes(route["routePath"].as_str().unwrap(), path))
            .collect();
        if routes.is_empty() {
            assert_eq!(rule.waits, Waits::All, "{path}");
            continue;
        }
        let Waits::On(on) = rule.waits else {
            panic!("{path}");
        };
        let mut owners = Vec::new();
        for route in routes {
            named.push(route["routePath"].as_str().unwrap());
            for one in list(&route["dependencies"]) {
                assert!(one["targetContextName"].is_null(), "{path}");
                let owner = owner(&one["readModelTable"]);
                if !owners.contains(&owner) {
                    owners.push(owner);
                }
            }
        }
        assert_eq!(on, owners, "{path}");
    }
    named.dedup();
    assert_eq!(
        named,
        [
            "/home",
            "/schedules/:id",
            "/agreements/account-options",
            "/agreements/:id"
        ]
    );
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut said = vec![
        ("home.unavailable".to_owned(), home::INCOMPLETE),
        (
            "schedules.api.route.schedule.not.found".to_owned(),
            schedules::NOT_FOUND,
        ),
        (
            "agreements.api.route.agreement.not.found".to_owned(),
            agreements::NOT_FOUND,
        ),
        (
            "checkoutProcessingFee.api.route.document.not.found".to_owned(),
            fees::CHECKOUT_NOT_FOUND,
        ),
        (
            "authenticityFee.api.route.document.not.found".to_owned(),
            fees::AUTHENTICITY_NOT_FOUND,
        ),
    ];
    for rule in CONTEXT.mount.rules {
        let refusals = [
            ("authentication.required", rule.refusals.signed_out),
            ("forbidden", rule.refusals.forbidden),
        ];
        for (key, told) in refusals {
            // The home takes the words of the schedules.
            for part in [
                "schedules",
                "agreements",
                "checkoutProcessingFee",
                "authenticityFee",
                "resolutions",
            ] {
                said.extend(told.map(|told| (format!("{part}.api.route.{key}"), told)));
            }
        }
    }
    for (key, told) in said {
        let line = format!("\"commercialTerms.features.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    assert!(AGREEMENTS.contains(&format!("\"{}\"", agreements::ACCOUNT_REFUSED)));
}
