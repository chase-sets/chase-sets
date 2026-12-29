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

/// The paths a function registers a `GET` for, with its parameters as a rule writes them.
fn reads(under: &str, code: &str) -> Vec<String> {
    let registered = code.split("app.get(").skip(1);
    registered
        .map(|rest| {
            let path = rest.split('"').nth(1).unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            format!("{under}{}", path.trim_end_matches('/'))
        })
        .collect()
}

/// A read the TypeScript gains must be moved here, or be left to it on purpose. None is left.
#[test]
fn every_read_is_here() {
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
            offered.extend(reads(&under, &code));
            mounted.push(function.to_owned());
        }
    }
    assert_eq!(mounted, PARTS.map(|(name, _)| name));
    offered.sort_unstable();
    let rules = CONTEXT.mount.rules.iter();
    let mut here: Vec<&str> = rules
        .map(|rule| {
            assert_eq!(rule.method, Method::GET);
            rule.path
        })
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
