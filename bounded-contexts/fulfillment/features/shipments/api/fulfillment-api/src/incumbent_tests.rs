//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, command_center, preferences, recovery, returns,
    routes::{RECOVERS, TAKE_IN},
    shipments,
};
use chase_sets_api_mounts::{Access, Waits};
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const ROUTES: &str = include_str!("../../route.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const COMMAND_CENTER: &str = include_str!("../../../read-model/command-center.ts");
const ACTIONS: &str = include_str!("../../../domain/shipment-action.ts");
const ATTEMPT: &str = include_str!("../../../domain/mutation-attempt.ts");
const LABEL_WORK: &str = include_str!("../../../read-model/postage-operation-authority.ts");
const PICKS: &str = include_str!("../../../../channel-fulfillment/api/pick-route.ts");
const POSTAGE: &str = include_str!("../../../../channel-fulfillment/api/postage-route.ts");
const PACKAGES: &str = include_str!("../../../../channel-fulfillment/api/package-route.ts");
const PREFERENCES: &str =
    include_str!("../../../../channel-fulfillment/api/shipping-preferences-route.ts");
const SAVED_PREFERENCES: &str =
    include_str!("../../../../channel-fulfillment/api/shipping-preferences.ts");
const PREFERENCE_RULES: &str =
    include_str!("../../../../channel-fulfillment/domain/shipping-preferences.ts");
const CHANNEL_WORDS: &str =
    include_str!("../../../../channel-fulfillment/ui/localization/locales/en.ts");
const MEASURES: &str = include_str!("../../../../../../../contracts/product-measures/index.ts");
const POLICIES: &str =
    include_str!("../../../../../../ordering/features/postage-policies/read-model/queries.ts");
const POLICY_RUNTIME: &str =
    include_str!("../../../../../../ordering/features/postage-policies/api/runtime.ts");
const UNSHIPPED: &str =
    include_str!("../../../../channel-fulfillment/api/unshipped-orders-route.ts");
const RETURNS: &str = include_str!("../../../../return-shipments/api/route.ts");
const RETURN_RUNTIME: &str = include_str!("../../../../return-shipments/api/runtime.ts");
const RETURN_QUERIES: &str = include_str!("../../../../return-shipments/read-model/queries.ts");
const RETURN_EVENTS: &str = include_str!("../../../../return-shipments/domain/domain.ts");
const SETUP: &str = include_str!("../../../../seller-checkout-readiness/api/route.ts");
const SETUP_RUNTIME: &str = include_str!("../../../../seller-checkout-readiness/api/runtime.ts");
const SETUP_RULES: &str =
    include_str!("../../../../seller-checkout-readiness/domain/shipping-setup.ts");
const SETUP_CONTRACT: &str =
    include_str!("../../../../seller-checkout-readiness/domain/contract.ts");
const ATTENTION: &str =
    include_str!("../../../../../../../contracts/seller-attention-queue/index.ts");
const DESK: &str = include_str!("../../../../../../../contracts/seller-desk/index.ts");
const WORDS: &str = include_str!("../../../ui/localization/locales/en.ts");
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
            "function requireShipmentAccess(",
            "\n}\n",
            0x05a2_1941_cdd6_c18a,
        ),
        (
            ROUTES,
            "function parseShipmentIds(",
            "\n}\n",
            0xdba9_c878_592b_4dc8,
        ),
        (
            ROUTES,
            "app.get(\"/shipments\"",
            "\n  });\n",
            0xf935_28ae_075c_d983,
        ),
        (
            ROUTES,
            "app.get(\"/shipments/:id\"",
            "\n  });\n",
            0xd4d4_05b5_d5ee_6a76,
        ),
        (
            ROUTES,
            "app.get(\"/sales/shipments\"",
            "\n  });\n",
            0x48b3_525e_fc74_89b2,
        ),
        (
            ROUTES,
            "app.get(\"/sales/shipments/command-center\"",
            "\n  });\n",
            0x95e5_b601_349b_a098,
        ),
        (
            ROUTES,
            "app.get(\"/sales/shipments/packing-slips\"",
            "\n  });\n",
            0x1e2d_85cf_409d_5ee9,
        ),
        (
            ROUTES,
            "app.get(\"/sales/shipments/:id\"",
            "\n  });\n",
            0x09e7_5302_c12b_6bf6,
        ),
        (
            RUNTIME,
            "    listBuyerShipments: (params) =>",
            "\n    listSellerPackingSlips",
            0x0b15_da00_dede_d266,
        ),
        (
            QUERIES,
            "const baseShipmentSelect",
            "\nexport async function getShipmentForPostageRecovery(",
            0x599f_ffdd_d864_55d0,
        ),
        (
            QUERIES,
            "export async function getSellerShipment(",
            "",
            0xe01f_877d_3737_8283,
        ),
        (
            COMMAND_CENTER,
            "const FULFILLMENT_ATTENTION_SOURCE:",
            "\nexport type ",
            0xc80b_54dd_631e_f34f,
        ),
        (
            COMMAND_CENTER,
            "function bucketForStatus(",
            "",
            0x74da_7936_5b30_6e00,
        ),
        (
            ACTIONS,
            "const RULES:",
            "\nexport const SHIPMENT_ACTION_RULES",
            0x7148_d17e_2f2a_22f7,
        ),
        (
            ACTIONS,
            "const TERMINAL_STATUSES:",
            "\n// Rejects an illegal transition",
            0x0abe_ca28_c6cd_a5c8,
        ),
        (
            ACTIONS,
            "const PRIMARY_BY_STATUS:",
            "\n// The lifecycle command issuers",
            0x1a4c_5ee2_4817_c405,
        ),
        (
            ATTENTION,
            "const TEMPORARY_OWNER_ROUTE_FALLBACKS:",
            "\nexport type BuildSellerAttentionItemInput",
            0x5235_31c8_141a_2cfb,
        ),
        (
            ATTENTION,
            "export function buildSellerAttentionItem(",
            "\n}\n",
            0x4bb1_02ca_4c41_9a02,
        ),
        (
            DESK,
            "export const SELLER_ATTENTION_SEVERITY_RANK:",
            "\n};\n",
            0x3ee6_cbfb_ad56_100e,
        ),
        (
            DESK,
            "function toTime(",
            "\n// ------",
            0x22f4_4569_0ac7_9759,
        ),
        (
            ROUTES,
            "const toldAsWritten = [",
            "\n}\n",
            0xf4b1_b42d_0381_e314,
        ),
        (
            ROUTES,
            "function readMutationAttemptId(",
            "\n}\n",
            0xa1af_a03a_bad1_b851,
        ),
        (
            ROUTES,
            "app.get(\"/sales/shipments/:id/mutation-recovery\"",
            "\n  });\n",
            0x376a_2ae2_731c_9478,
        ),
        (
            RUNTIME,
            "    recoverShipmentMutation: async (params, context) =>",
            "\n    listBuyerShipments:",
            0xe3ca_991e_464a_db19,
        ),
        (
            ATTEMPT,
            "export const CANONICAL_UUID_V4_PATTERN",
            "\n",
            0xb60f_da56_7b43_e3dd,
        ),
        (
            ATTEMPT,
            "export function fulfillmentMutationKeyDigest(",
            "\n}\n",
            0x734d_6ca9_d92f_98f0,
        ),
        (
            ATTEMPT,
            "export function fulfillmentMutationAttemptStreamId(",
            "\n}\n",
            0x948c_6bb8_34d8_d416,
        ),
        (
            ATTEMPT,
            "export function assertCompleteHistoryTenant(",
            "\n}\n",
            0xcf9f_4a63_70fd_07db,
        ),
        (
            ATTEMPT,
            "export async function readFulfillmentMutationAttempt(",
            "",
            0xee18_a851_3fa5_f2e5,
        ),
        (
            LABEL_WORK,
            "function resolvedSubjectAuthoritySql(",
            "\n}\n",
            0x30f9_4669_3706_46a7,
        ),
        (
            LABEL_WORK,
            "export async function findPostageOperationByDigest(",
            "\n}\n",
            0x4963_e7af_2ed4_7a0c,
        ),
        (
            LABEL_WORK,
            "export function postageOperationRecoveryStatus(",
            "",
            0x5123_20b9_ae94_a0fa,
        ),
        (
            PREFERENCES,
            "export function createChannelShippingPreferencesRoutes(",
            "\n  app.put(",
            0xc185_1207_43af_ea4f,
        ),
        (
            SAVED_PREFERENCES,
            "const prefix =",
            "\nexport type SaveShippingPreferencesResult",
            0x20ea_bb40_40cc_fb14,
        ),
        (
            SAVED_PREFERENCES,
            "  async function saved(",
            "\n    /**\n     * Saves the whole set",
            0x2419_9425_4563_8957,
        ),
        (
            PREFERENCE_RULES,
            "export const expeditedServices",
            "\n",
            0x0708_d23d_f43c_13bd,
        ),
        (
            PREFERENCE_RULES,
            "/** One ordinary trading card",
            "\n/** The first preference the limits",
            0x02c2_f969_2ce4_1c46,
        ),
        (
            MEASURES,
            "export const defaultPackagePlanPolicy",
            "\nexport function buildPackagePlan(",
            0x268c_f7c5_a6ef_f3a6,
        ),
        (
            POLICIES,
            "export async function getActivePostagePolicy(",
            "",
            0xafb2_1305_79b0_0a16,
        ),
        (
            POLICY_RUNTIME,
            "export async function getActivePolicy(",
            "\n}\n",
            0xaa9d_6afb_7194_a4b9,
        ),
        (
            SETUP,
            "  app.onError(",
            "\n  function save(",
            0x0d78_c0e4_5b5c_f16f,
        ),
        (
            SETUP_RUNTIME,
            "const eventTypes = [",
            "\ntype StateRow",
            0x9ad2_351f_bcd9_7574,
        ),
        (
            SETUP_RUNTIME,
            "function validateRecordedOperation(",
            "\nexport function createSellerShippingSetupServices(",
            0xc10b_0916_1229_a652,
        ),
        (
            SETUP_RUNTIME,
            "    async readSetup(",
            "\n    async saveSetup(",
            0xa4ad_f4f2_314e_1b34,
        ),
        (
            SETUP_RUNTIME,
            "  async function loadStarted(",
            "\n  }\n",
            0x8f7c_877f_f6fe_9a1a,
        ),
        (
            SETUP_RULES,
            "export function accountAwaitingShipping(",
            "\n}\n",
            0xffdf_e422_a289_cada,
        ),
        (
            SETUP_RULES,
            "export const sellerShippingLaunchPolicyId",
            "\n",
            0x2f80_888a_7b9b_5cad,
        ),
        (
            SETUP_RULES,
            "export function closedObject(",
            "\nexport function sameShippingOrigin(",
            0x3667_6cb3_02e9_47d5,
        ),
        (
            SETUP_CONTRACT,
            "export const sellerCheckoutLabelPreferences",
            "\n",
            0x5561_9b5c_4c13_e5b5,
        ),
        (
            RETURNS,
            "function jsonError(",
            "\n}\n",
            0xa71b_13cf_6f7d_ad45,
        ),
        (
            RETURNS,
            "function requireIntakeAccess(",
            "\n}\n",
            0x5baa_818c_bf10_d213,
        ),
        (
            RETURNS,
            "function requiredFacilityId(",
            "\n}\n",
            0x359b_05db_6a8d_a9b9,
        ),
        (
            RETURNS,
            "  app.get(\"/\"",
            "\n  });\n",
            0x104c_99a2_3da7_923f,
        ),
        (
            RETURNS,
            "  app.get(\"/resolve\"",
            "\n  });\n",
            0xc807_38cd_b76c_03cc,
        ),
        (
            RETURN_RUNTIME,
            "export function returnShipmentStreamId(",
            "\n}\n",
            0x44e9_a9e0_1417_c355,
        ),
        (
            RETURN_RUNTIME,
            "    getReturnShipmentVersion: async (",
            "\n    getUnidentifiedPackage",
            0x04a9_dd4a_0c43_9d06,
        ),
        (
            RETURN_QUERIES,
            "const operatorColumns",
            "\nexport ",
            0xdadd_5e39_fb96_4e2b,
        ),
        (
            RETURN_QUERIES,
            "export async function resolveOperatorReturnShipmentForIntake(",
            "\nexport type ",
            0x7fb4_7c92_4815_dd0f,
        ),
        (
            RETURN_QUERIES,
            "export async function listFacilityReturnIntakeQueue(",
            "\n}\n",
            0x086a_423f_5875_ff5f,
        ),
        (
            RETURN_QUERIES,
            "const unidentifiedColumns",
            "\nexport ",
            0x9b80_383b_495d_8590,
        ),
        (
            RETURN_QUERIES,
            "export async function listUnidentifiedReturnPackages(",
            "\n}\n",
            0x6dc2_26a0_ca1f_1bab,
        ),
        (
            RETURN_QUERIES,
            "export async function getReturnIntakeMetrics(",
            "",
            0xf3a1_c4a2_da6f_522a,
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

/// The words of a list that is written once, between two marks.
fn listed(source: &str, from: &str, to: &str) -> Vec<String> {
    let list = part(source, from, to);
    let words = list.split('"').skip(1).step_by(2);
    words.map(str::to_owned).collect()
}

#[test]
fn only_what_the_typescript_keeps_from_a_buyer_is_kept() {
    let kept = part(QUERIES, "const notForBuyer = {\n", "\n}");
    let kept: Vec<&str> = kept
        .lines()
        .skip(1)
        .map(|line| {
            let (column, value) = line.trim().split_once(": ").unwrap();
            assert_eq!(value, "null,", "{column}");
            column
        })
        .collect();
    assert_eq!(kept, shipments::SELLER_ONLY);
}

#[test]
fn what_needs_the_seller_is_named_in_the_same_words() {
    let buckets = "BUCKET_ORDER: readonly FulfillmentCommandCenterBucketId[] = [";
    let buckets = listed(COMMAND_CENTER, buckets, "]");
    assert_eq!(buckets, command_center::BUCKETS);
    let designed = listed(
        COMMAND_CENTER,
        "DESIGNED_CANCELLATION_REASONS = new Set([",
        "]",
    );
    assert_eq!(designed, command_center::DESIGNED);
    // The first source of the context is the one it asks for.
    let desk = DESK.replace('\r', "");
    let source = desk
        .split("\n  {\n    id: \"")
        .find(|source| source.contains("\n    ownerContext: \"fulfillment\","))
        .unwrap();
    let (source, about) = source.split_once('"').unwrap();
    assert_eq!(source, command_center::SOURCE);
    for (field, value) in [
        ("entity", command_center::ENTITY),
        ("target", command_center::ENTITY),
        ("peakSeverity", "critical"),
    ] {
        let line = format!("\n    {field}: \"{value}\",");
        let about = about.split("\n  },").next().unwrap();
        assert_eq!(about.matches(&line).count(), 1, "{field}");
    }
    let link = format!("\"{source}\": \"{}:id\",", command_center::LINK);
    assert_eq!(ATTENTION.matches(&link).count(), 1);
}

/// A history has a version only when everything in it is something the TypeScript knows.
#[test]
fn what_can_happen_to_a_return_is_named() {
    let known = part(
        RETURN_EVENTS,
        "export const evolveReturnShipment:",
        "assertNever(",
    );
    let known: Vec<&str> = known
        .split("case \"")
        .skip(1)
        .map(|case| case.split('"').next().unwrap())
        .collect();
    let named = returns::EVENTS.map(|(name, _)| format!("{}{name}", returns::EVENT));
    assert_eq!(known, named);
}

const BASE: &str = "/api/marketplace";

/// The reads the TypeScript still answers.
const LEFT: [&str; 4] = [
    "/api/marketplace/account/sales/channel-picks/ready",
    "/api/marketplace/operations/accounts/{accountId}/seller-shipping-support",
    "/api/marketplace/operations/accounts/{accountId}/unshipped-orders",
    "/api/marketplace/operations/return-intake/evidence/{attachmentId}",
];

/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 9] = [
    ("createAccountShipmentRoutes", ROUTES),
    ("createAccountSaleShipmentRoutes", ROUTES),
    ("createChannelPickRoutes", PICKS),
    ("createChannelPostageRoutes", POSTAGE),
    ("createChannelPackageRoutes", PACKAGES),
    ("createChannelShippingPreferencesRoutes", PREFERENCES),
    ("createReturnIntakeRoutes", RETURNS),
    ("createUnshippedOrderRoutes", UNSHIPPED),
    ("createSellerShippingSetupRoutes", SETUP),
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
            let (under, path) = (under.trim_end_matches('/'), path.trim_end_matches('/'));
            format!("{BASE}{under}{path}")
        })
        .collect()
}

/// A read the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_read_is_here_or_left_on_purpose() {
    let mounts = part(API, "export function buildFulfillmentApi(", "\n}\n");
    let mounts: String = mounts.split_whitespace().collect();
    let (mut offered, mut mounted) = (Vec::new(), Vec::new());
    for route in mounts.split("app.route(\"").skip(1) {
        let (under, rest) = route.split_once("\",").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        let mut parts = PARTS.iter();
        let (_, source) = parts
            .find(|(name, _)| *name == function)
            .unwrap_or_else(|| panic!("{function} is not known here"));
        let code = part(source, &format!("export function {function}("), "\n}\n");
        offered.extend(reads(under, &code));
        mounted.push(function);
    }
    assert_eq!(mounted, PARTS.map(|(name, _)| name));
    offered.sort_unstable();
    let rules = CONTEXT.mount.rules;
    for left in LEFT {
        assert!(!rules.iter().any(|rule| takes(rule.path, left)), "{left}");
    }
    let here = rules.iter().map(|rule| {
        assert_eq!(rule.method, Method::GET);
        rule.path
    });
    let mut here: Vec<&str> = here.chain(LEFT).collect();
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

/// What a read can wait for is what the workers run for the context, its reactions included. None of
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

/// A read waits for the projections that own the tables `context.json` names for its path, and for
/// all of them where it names none.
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
    let mut named = Vec::new();
    for rule in CONTEXT.mount.rules {
        let path = rule.path.strip_prefix(BASE).unwrap();
        let mut routes = routes.iter();
        let route = routes.find(|route| takes(route["routePath"].as_str().unwrap(), path));
        let Some(route) = route else {
            assert_eq!(rule.waits, Waits::All, "{path}");
            continue;
        };
        named.push(route["routePath"].as_str().unwrap());
        let Waits::On(on) = rule.waits else {
            panic!("{path}");
        };
        let owners = list(&route["dependencies"]).iter().map(|one| {
            assert!(one["targetContextName"].is_null(), "{path}");
            owner(&one["readModelTable"])
        });
        let owners: BTreeSet<&str> = owners.collect();
        assert_eq!(on, owners.into_iter().collect::<Vec<_>>(), "{path}");
    }
    let mut routes = routes
        .iter()
        .map(|route| route["routePath"].as_str().unwrap());
    assert!(routes.all(|path| named.contains(&path)));
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    let said = |key: &str, told: &str| {
        let line = format!("\"fulfillment.features.shipments.api.route.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    };
    let rules = CONTEXT.mount.rules.iter();
    let refused = rules.filter(|rule| matches!(rule.access, Access::Permission(_)));
    for rule in refused.chain([&RECOVERS]) {
        let refusals = &rule.refusals;
        if rule.access == TAKE_IN {
            for told in [refusals.signed_out, refusals.forbidden] {
                let told = format!("\"{}\"", told.unwrap());
                assert!(RETURNS.contains(&told), "{told}");
            }
            continue;
        }
        said("authentication.required", rule.refusals.signed_out.unwrap());
        said("forbidden", rule.refusals.forbidden.unwrap());
    }
    for told in [returns::NO_FACILITY, returns::NO_IDENTIFIER] {
        assert!(RETURNS.contains(&format!("\"{told}\"")), "{told}");
    }
    said("idempotency.key.required", recovery::NO_KEY);
    said("request.failed", recovery::FAILED);
    for (source, told) in [
        (RUNTIME, recovery::UNAVAILABLE),
        (ATTEMPT, recovery::POISONED),
        (ATTEMPT, recovery::CONFLICTING),
    ] {
        assert_eq!(source.matches(&format!("\"{told}\"")).count(), 1, "{told}");
    }
    let words = CHANNEL_WORDS
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    for (key, told) in [
        ("unavailable", preferences::UNAVAILABLE),
        ("unavailableAction", preferences::NEXT),
    ] {
        let key = format!("fulfillment.features.channelFulfillment.shippingPreferences.{key}");
        let line = format!("\"{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    said("shipment.not.found", shipments::NOT_FOUND);
    said("shipment.not.found.2", shipments::NOT_FOUND);
    said("packing.slips.require.shipments", shipments::NO_SLIPS);
    said(
        "packing.slips.too.many.shipments",
        shipments::TOO_MANY_SLIPS,
    );
}
