//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{CONTEXT, orders, postage};
use chase_sets_api_mounts::Waits;
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const ROUTES: &str = include_str!("../../route.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const CAPACITY: &str = include_str!("../../order-capacity.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const REPUTATION: &str = include_str!("../../../integrations/reputation/reputation-queries.ts");
const POSTAGE_ROUTES: &str = include_str!("../../../../postage-policies/api/route.ts");
const POSTAGE_QUERIES: &str = include_str!("../../../../postage-policies/read-model/queries.ts");
const POSTAGE_RUNTIME: &str = include_str!("../../../../postage-policies/api/runtime.ts");
const MEASURES: &str = include_str!("../../../../../../../contracts/product-measures/index.ts");
const HOST: &str = include_str!("../../../../../../../deployables/platform-api/src/main.ts");
const HOST_CONFIG: &str =
    include_str!("../../../../../../../deployables/platform-api/src/config.ts");
const FULFILLMENT: &str = include_str!("../../../../../../fulfillment/api.ts");
const SHIPMENTS: &str =
    include_str!("../../../../../../fulfillment/features/shipments/api/route.ts");
const PACKAGES: &str =
    include_str!("../../../../../../fulfillment/features/channel-fulfillment/api/package-route.ts");
const PICKS: &str =
    include_str!("../../../../../../fulfillment/features/channel-fulfillment/api/pick-route.ts");
const CHANNEL_POSTAGE: &str =
    include_str!("../../../../../../fulfillment/features/channel-fulfillment/api/postage-route.ts");
const PREFERENCES: &str = include_str!(
    "../../../../../../fulfillment/features/channel-fulfillment/api/shipping-preferences-route.ts"
);
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/ordering.ts");
const POSTAGE_WORDS: &str =
    include_str!("../../../../postage-policies/ui/localization/locales/en.ts");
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
            "function requireOrderAccess(",
            "\n}\n",
            0x9dc8_6cff_6e52_d1e1,
        ),
        (
            ROUTES,
            "async function readOrderReviewOutcome(",
            "\n}\n",
            0x85a2_2bec_74a9_a8b4,
        ),
        (
            ROUTES,
            "function canViewReviewOpportunity(",
            "\n}\n",
            0x48e7_58cb_0ded_f85e,
        ),
        (
            ROUTES,
            "const MAX_ACCEPTED_OFFER_IDS",
            "\nexport function ",
            0xd052_ec14_402e_d609,
        ),
        (
            ROUTES,
            "app.get(\"/purchases\"",
            "\n  /**",
            0x93cd_f285_b2a9_49a6,
        ),
        (
            ROUTES,
            "app.get(\"/sales\"",
            "\n  app.post(",
            0x61cb_a894_7a26_f6e6,
        ),
        (
            QUERIES,
            "const sellerOrderFields",
            "\n]",
            0x0d81_1c77_334c_fcb1,
        ),
        (
            QUERIES,
            "const baseOrderSelect",
            "\nexport async function hasOrderForSource(",
            0xfb81_0f1a_28ac_8c9f,
        ),
        (
            CAPACITY,
            "async function countOpenClaims(",
            "\n}\n",
            0x2b7b_f41f_8ae4_8bcc,
        ),
        (
            CAPACITY,
            "export async function loadSellerOpenOrderCount(",
            "\n}\n",
            0xbc36_9c7c_f4bb_0fe9,
        ),
        (
            RUNTIME,
            "async function getPurchaseWithDeliverySummary(",
            "\n}\n",
            0x9a45_dd32_3119_3ed2,
        ),
        (
            REPUTATION,
            "export async function getOrderingOrderDeliverySummary(",
            "\n}\n",
            0x6a91_69d6_2505_9f0d,
        ),
        (
            REPUTATION,
            "export function orderReviewOutcome(",
            "",
            0xbab3_a4c2_5bf3_1210,
        ),
        (
            POSTAGE_ROUTES,
            "function requireAccess(",
            "\n}\n",
            0xdc70_550e_3bdd_59fb,
        ),
        (
            POSTAGE_ROUTES,
            "app.get(\"/\"",
            "\n  app.post(",
            0x1e01_080e_28f6_1dca,
        ),
        (
            POSTAGE_ROUTES,
            "app.get(\"/:id\"",
            "\n  app.post(",
            0x1421_2a1f_598c_74bb,
        ),
        (
            POSTAGE_QUERIES,
            "const selectPostagePolicySql",
            "",
            0xb528_72fd_abdb_e88d,
        ),
        (
            POSTAGE_RUNTIME,
            "export async function getActivePolicy(",
            "\n}\n",
            0xaa9d_6afb_7194_a4b9,
        ),
        (
            MEASURES,
            "export const defaultPackagePlanPolicy",
            "\nexport function buildPackagePlan(",
            0x268c_f7c5_a6ef_f3a6,
        ),
        (HOST, "publicDelivery: {", "\n    },", 0xebc9_36e9_3c5c_db49),
        (
            HOST_CONFIG,
            "function loadListingPhotoStorageConfig(",
            "\n}\n",
            0x6fe9_cc81_5193_1f62,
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

#[test]
fn only_what_the_typescript_keeps_from_a_buyer_is_kept() {
    let fields = part(QUERIES, "const sellerOrderFields = [", "\n]");
    let named: Vec<&str> = fields.split('"').skip(1).step_by(2).collect();
    assert_eq!(named, orders::SELLER_ONLY);
}

const BASE: &str = "/api/marketplace";

/// The function that registers the routes of each feature mounted under an account or for
/// operators, and the file that has it.
const FEATURES: [(&str, &str); 9] = [
    ("createAccountPurchaseOrderRoutes", ROUTES),
    ("createAccountSaleOrderRoutes", ROUTES),
    ("createPostagePolicyRoutes", POSTAGE_ROUTES),
    ("createAccountShipmentRoutes", SHIPMENTS),
    ("createAccountSaleShipmentRoutes", SHIPMENTS),
    ("createChannelPickRoutes", PICKS),
    ("createChannelPostageRoutes", CHANNEL_POSTAGE),
    ("createChannelPackageRoutes", PACKAGES),
    ("createChannelShippingPreferencesRoutes", PREFERENCES),
];

/// The paths a function registers a `GET` for, with its parameters as a rule writes them.
fn reads(code: &str, mount: &str) -> Vec<String> {
    let registered = code.split("app.get(\"").skip(1);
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
            format!("{BASE}{mount}{}", path.trim_end_matches('/'))
        })
        .collect()
}

/// Every read a context mounts under one of these prefixes.
fn mounted(api: &str, build: &str, prefixes: &[&str]) -> Vec<String> {
    let code = part(api, build, "\n}\n");
    let code: String = code.split_whitespace().collect();
    let mut offered = Vec::new();
    for route in code.split("app.route(\"").skip(1) {
        let (mount, rest) = route.split_once("\",").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        if !prefixes.iter().any(|prefix| mount.starts_with(prefix)) {
            continue;
        }
        let mut features = FEATURES.iter();
        let (_, source) = features
            .find(|(name, _)| *name == function)
            .unwrap_or_else(|| panic!("{function} is not known here"));
        let code = part(source, &format!("export function {function}("), "\n}\n");
        offered.extend(reads(&code, mount));
    }
    offered.sort_unstable();
    offered
}

/// Asked while a checkout is confirmed, which is a write the TypeScript still answers.
const LEFT: [&str; 1] = ["/api/marketplace/account/purchases/checkout/orders"];

/// A read the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_read_is_here() {
    let mut offered = mounted(API, "export function buildOrderingApi(", &[""]);
    for left in LEFT {
        assert!(offered.iter().any(|path| path == left));
        let mut rules = CONTEXT.mount.rules.iter();
        assert!(!rules.any(|rule| takes(rule.path, left)));
        offered.retain(|path| path != left);
    }
    let here = CONTEXT.mount.rules.iter().map(|rule| {
        assert_eq!(rule.method, Method::GET);
        rule.path.to_owned()
    });
    let mut here: Vec<String> = here.collect();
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

/// The host relays what no rule matches. A read of Fulfillment that a rule would take must be relayed
/// by name.
#[test]
fn a_shipment_is_not_answered_as_a_sale() {
    let offered = mounted(
        FULFILLMENT,
        "export function buildFulfillmentApi(",
        &["/account"],
    );
    let rules = CONTEXT.mount.rules;
    let taken: Vec<&str> = offered
        .iter()
        .filter(|path| rules.iter().any(|rule| takes(rule.path, path)))
        .map(String::as_str)
        .collect();
    let relayed = CONTEXT.mount.relayed.iter().map(|one| {
        assert_eq!(one.method, Method::GET);
        one.path
    });
    assert_eq!(relayed.collect::<Vec<_>>(), taken);
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

fn texts(value: &Value) -> Vec<&str> {
    let texts = list(value).iter().map(|text| text.as_str().unwrap());
    texts.collect()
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

/// The reactions a read waits for, with what follows each of them.
#[test]
fn a_reaction_and_its_readers_handle_what_the_workers_handle() {
    let graph = json(WORKERS);
    let runners = list(&graph["runners"]);
    let is_reaction = |name: &str| {
        let mut runners = runners.iter();
        runners.any(|one| one["projectionName"] == name && one["handlerKind"] == "reaction")
    };
    let handled = |checkpoint: &str| {
        let mut runners = runners.iter();
        let runner = runners.find(|runner| runner["checkpointKey"] == checkpoint);
        let runner = runner.unwrap();
        // Every event of the context is in a stream with its name.
        let prefixes = &runner["streamPrefixes"];
        assert!(!prefixes.is_array() || texts(prefixes) == ["ordering."]);
        let mut types = texts(&runner["eventTypes"]);
        types.sort_unstable();
        types
    };
    let mut followed = 0;
    for rule in CONTEXT.mount.rules {
        let (on, reaction) = match rule.waits {
            Waits::On(on) => (on, None),
            Waits::Through { on, reaction } => (on, Some(reaction)),
            Waits::None | Waits::All => panic!("{}", rule.path),
        };
        let reactions: Vec<&str> = on
            .iter()
            .copied()
            .filter(|name| is_reaction(name))
            .collect();
        let named: Vec<&str> = reaction.iter().map(|reaction| reaction.name).collect();
        assert_eq!(reactions, named, "{}", rule.path);
        let Some(reaction) = reaction else { continue };
        followed += 1;
        assert!(CONTEXT.reads.contains(&reaction.source));
        assert_eq!(handled(reaction.checkpoint), reaction.handles);
        // Those of the projections waited for that apply the context's own events.
        let own = runners.iter().filter(|runner| {
            runner["sourceContextName"] == "ordering"
                && runner["handlerKind"] == "projection"
                && on.contains(&runner["projectionName"].as_str().unwrap())
        });
        let own = own.map(|runner| runner["checkpointKey"].as_str().unwrap());
        let readers = reaction.readers.iter().map(|reader| {
            assert_eq!(handled(reader.checkpoint), reader.handles);
            reader.checkpoint
        });
        assert_eq!(own.collect::<Vec<_>>(), readers.collect::<Vec<_>>());
    }
    assert_eq!(followed, 2);
}

/// A read waits for the projections `context.json` names for its path, by name or by table.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let named = |dependency: &Value| {
        if let Some(name) = dependency["projectionName"].as_str() {
            return name.to_owned();
        }
        let table = &dependency["readModelTable"];
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        let name = group.unwrap()["projectionName"].as_str();
        name.unwrap().to_owned()
    };
    let [mount] = list(&context["apiMounts"]) else {
        panic!("one mount");
    };
    assert_eq!(mount["mountPath"], BASE);
    let routes = list(&mount["readFreshnessRoutes"]);
    assert_eq!(routes.len(), 6);
    for rule in CONTEXT.mount.rules {
        let path = rule.path.strip_prefix(BASE).unwrap();
        let expected: BTreeSet<String> = routes
            .iter()
            .filter(|route| takes(route["routePath"].as_str().unwrap(), path))
            .flat_map(|route| list(&route["dependencies"]))
            .map(named)
            .collect();
        let (Waits::On(on) | Waits::Through { on, .. }) = rule.waits else {
            panic!("{path}");
        };
        let waits: BTreeSet<String> = on.iter().map(|name| (*name).to_owned()).collect();
        assert_eq!(waits, expected, "{path}");
    }
}

#[test]
fn a_caller_reads_the_same_words() {
    let said = |words: &str, key: &str, told: &str| {
        // A long line has its words on the next one.
        let words = words.replace('\r', "").replace("\":\n    \"", "\": \"");
        let line = format!("  \"ordering.features.{key}\": \"{told}\",\n");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    };
    for rule in CONTEXT.mount.rules {
        let is_postage = rule.path.contains("/postage-policies");
        let (words, routes) = match is_postage {
            true => (POSTAGE_WORDS, "postagePolicies.api.route"),
            false => (WORDS, "orders.api.route"),
        };
        let refusals = &rule.refusals;
        let required = format!("{routes}.authentication.required");
        said(words, &required, refusals.signed_out.unwrap());
        said(
            words,
            &format!("{routes}.forbidden"),
            refusals.forbidden.unwrap(),
        );
    }
    for (key, told) in [
        (
            "orders.api.route.purchase.not.found",
            orders::PURCHASE_NOT_FOUND,
        ),
        ("orders.api.route.sale.not.found", orders::SALE_NOT_FOUND),
        (
            "orders.api.route.accepted.offers.count",
            orders::OFFERS_REFUSED,
        ),
    ] {
        said(WORDS, key, told);
    }
    let missing = "postagePolicies.api.route.policy.not.found";
    said(POSTAGE_WORDS, missing, postage::NOT_FOUND);
}
