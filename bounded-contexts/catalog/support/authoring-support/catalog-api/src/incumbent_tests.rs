//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, blueprints, categories, components, dimensions, fields, items, publishing, references,
    templates, uses,
};
use chase_sets_api_mounts::Waits;
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../api.ts");
const RESPONSE: &str = include_str!("../../api-command-response.ts");
const DRAFTS: &str = include_str!("../../draft-archive.ts");
const DIMENSIONS: &str = include_str!("../../../../features/dimensions/domain/domain.ts");
const DIMENSION_ROUTES: &str = include_str!("../../../../features/dimensions/api/route.ts");
const DIMENSION_RUNTIME: &str = include_str!("../../../../features/dimensions/api/runtime.ts");
const DIMENSION_QUERIES: &str =
    include_str!("../../../../features/dimensions/read-model/queries.ts");
const DIMENSION_WORDS: &str =
    include_str!("../../../../features/dimensions/ui/localization/locales/en/messages.ts");
const FIELDS: &str = include_str!("../../../../features/fields/domain/domain.ts");
const FIELD_ROUTES: &str = include_str!("../../../../features/fields/api/route.ts");
const FIELD_RUNTIME: &str = include_str!("../../../../features/fields/api/runtime.ts");
const FIELD_QUERIES: &str = include_str!("../../../../features/fields/read-model/queries.ts");
const FIELD_WORDS: &str =
    include_str!("../../../../features/fields/ui/localization/locales/en/messages.ts");
const COMPONENTS: &str = include_str!("../../../../features/components/domain/domain.ts");
const COMPONENT_ROUTES: &str = include_str!("../../../../features/components/api/route.ts");
const COMPONENT_RUNTIME: &str = include_str!("../../../../features/components/api/runtime.ts");
const COMPONENT_QUERIES: &str =
    include_str!("../../../../features/components/read-model/queries.ts");
const COMPONENT_WORDS: &str =
    include_str!("../../../../features/components/ui/localization/locales/en/messages.ts");
const BLUEPRINTS: &str = include_str!("../../../../features/blueprints/domain/domain.ts");
const BLUEPRINT_ROUTES: &str = include_str!("../../../../features/blueprints/api/route.ts");
const BLUEPRINT_RUNTIME: &str = include_str!("../../../../features/blueprints/api/runtime.ts");
const BLUEPRINT_QUERIES: &str =
    include_str!("../../../../features/blueprints/read-model/queries.ts");
const BLUEPRINT_WORDS: &str =
    include_str!("../../../../features/blueprints/ui/localization/locales/en/messages.ts");
const CATEGORIES: &str = include_str!("../../../../features/categories/domain/domain.ts");
const CATEGORY_ROUTES: &str = include_str!("../../../../features/categories/api/route.ts");
const CATEGORY_RUNTIME: &str = include_str!("../../../../features/categories/api/runtime.ts");
const CATEGORY_QUERIES: &str =
    include_str!("../../../../features/categories/read-model/queries.ts");
const CATEGORY_WORDS: &str =
    include_str!("../../../../features/categories/ui/localization/locales/en/messages.ts");
const ITEMS: &str = include_str!("../../../../features/catalog-items/domain/domain.ts");
const ITEM_ROUTES: &str = include_str!("../../../../features/catalog-items/api/route.ts");
const ITEM_RUNTIME: &str = include_str!("../../../../features/catalog-items/api/runtime.ts");
const ITEM_QUERIES: &str = include_str!("../../../../features/catalog-items/read-model/queries.ts");
const ITEM_WORDS: &str =
    include_str!("../../../../features/catalog-items/ui/localization/locales/en/messages.ts");
const GTINS: &str = include_str!("../../../../../../contracts/primitives/gtin.ts");
const CONTENT_ROUTES: &str = include_str!("../../../../features/product-contents/api/route.ts");
const CONTENT_RUNTIME: &str = include_str!("../../../../features/product-contents/api/runtime.ts");
const CONTENT_QUERIES: &str =
    include_str!("../../../../features/product-contents/read-model/queries.ts");
const TEMPLATES: &str = include_str!("../../../../features/display-templates/domain/domain.ts");
const TEMPLATE_CHECK: &str =
    include_str!("../../../../features/display-templates/api/validation.ts");
const TEMPLATE_ROUTES: &str = include_str!("../../../../features/display-templates/api/route.ts");
const TEMPLATE_RUNTIME: &str =
    include_str!("../../../../features/display-templates/api/runtime.ts");
const TEMPLATE_QUERIES: &str =
    include_str!("../../../../features/display-templates/read-model/queries.ts");
const TEMPLATE_WORDS: &str =
    include_str!("../../../../features/display-templates/ui/localization/locales/en/messages.ts");
const REFERENCES: &str = include_str!("../../../../features/reference-data/domain/domain.ts");
const REFERENCE_ROUTES: &str = include_str!("../../../../features/reference-data/api/route.ts");
const REFERENCE_RUNTIME: &str = include_str!("../../../../features/reference-data/api/runtime.ts");
const REFERENCE_QUERIES: &str =
    include_str!("../../../../features/reference-data/read-model/queries.ts");
const REFERENCE_WORDS: &str =
    include_str!("../../../../features/reference-data/ui/localization/locales/en/messages.ts");
const RELEASE_DATE: &str =
    include_str!("../../../../features/reference-data/domain/release-date.ts");
const DATES: &str = include_str!("../../../runtime-support/catalog-dates.ts");
const INSTANTS: &str = include_str!("../../../../../../contracts/primitives/iso-utc-timestamp.ts");
const PERMISSIONS: &str = include_str!("../../../request-support/permission-middleware.ts");
const COMMON: &str = include_str!("../../../runtime-support/common.ts");
const BULK: &str = include_str!("../../../runtime-support/bulk-lifecycle.ts");
const EVERY_ID: &str = include_str!("../../../runtime-support/filtered-ids.ts");
const TIMES: &str = include_str!("../../../runtime-support/iso-utc-timestamp.ts");
const LOCALIZATION: &str = include_str!("../../../../../../contracts/localization/core.ts");
const IDS: &str = include_str!("../../../../../../contracts/http/typed-id.ts");
const REFUSALS: &str = include_str!("../../../../../../contracts/http/responses.ts");
const LISTS: &str =
    include_str!("../../../../../../infrastructure/event-core-postgres/list-query.ts");
const CONTEXT_JSON: &str = include_str!("../../../../context.json");
const WORKERS: &str = include_str!("../../../../tests/worker-graph.contract.json");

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
    let bulk = "const bulkLifecycle = createBulkLifecycleOperations<";
    let pins = [
        (
            DIMENSIONS,
            "export const decideDimension:",
            "",
            0x78ac_25f5_e40f_d00b,
        ),
        (
            DIMENSION_ROUTES,
            "export function dimensionRoutes(",
            "",
            0x2d75_b8e7_28a9_0ae1,
        ),
        (
            DIMENSION_RUNTIME,
            bulk,
            "\n  return {",
            0x8f1e_b01d_7e12_e558,
        ),
        (
            DIMENSION_QUERIES,
            "function dimensionListQuery(",
            "\nexport type ",
            0xf4ef_3eb5_539a_f75a,
        ),
        (
            FIELDS,
            "export const decideField:",
            "",
            0xeab5_d5c4_d38c_4773,
        ),
        (
            FIELD_ROUTES,
            "export function fieldRoutes(",
            "",
            0x4057_faaa_8351_b5ed,
        ),
        (FIELD_RUNTIME, bulk, "\n  return {", 0x63fc_c2bf_77c5_7d46),
        (
            FIELD_QUERIES,
            "function fieldListQuery(",
            "",
            0x67bd_3a83_de26_e746,
        ),
        (
            COMPONENTS,
            "export const initialComponentState:",
            "\n};",
            0x71dd_b24a_7334_cb74,
        ),
        (
            COMPONENTS,
            "export const decideComponent:",
            "",
            0x3df3_3f02_70b6_f45f,
        ),
        (
            COMPONENT_ROUTES,
            "export function componentRoutes(",
            "",
            0xa23d_f7c5_6c68_cf5c,
        ),
        (
            COMPONENT_RUNTIME,
            bulk,
            "\n  return {",
            0x6b55_26e3_02a7_a5de,
        ),
        (
            COMPONENT_QUERIES,
            "function componentListQuery(",
            "",
            0x69b3_48b4_ca11_9927,
        ),
        (
            BLUEPRINTS,
            "export const initialBlueprintState:",
            "\n};",
            0xdd36_4a0c_c537_7acd,
        ),
        (
            BLUEPRINTS,
            "export const decideBlueprint:",
            "",
            0xc658_fdfb_3bc4_679a,
        ),
        (
            BLUEPRINT_ROUTES,
            "export function blueprintRoutes(",
            "",
            0x4a38_34ef_cbe8_3775,
        ),
        (
            BLUEPRINT_RUNTIME,
            bulk,
            "\n  return {",
            0x2336_5ff8_39f5_4efc,
        ),
        (
            BLUEPRINT_QUERIES,
            "function blueprintListQuery(",
            "\nexport async function getBlueprintProductResolutionRules(",
            0x716d_9b26_4167_ba5c,
        ),
        (
            CATEGORIES,
            "export const initialCategoryState:",
            "\n};",
            0xa9c5_28bb_692d_fd94,
        ),
        (CATEGORIES, "const INT32_MIN", "", 0x39d5_6ee4_0cb4_a3bd),
        (
            CATEGORY_ROUTES,
            "export function categoryRoutes(",
            "",
            0xb7b6_8185_49ae_6721,
        ),
        (
            CATEGORY_RUNTIME,
            "async function assertParentIsNotBelow(",
            "\n  const projectors",
            0x5a0f_3aa4_a849_f461,
        ),
        (
            CATEGORY_RUNTIME,
            bulk,
            "\n  return {",
            0xf7a1_a0df_67b7_a1d1,
        ),
        (
            CATEGORY_QUERIES,
            "function categoryListQuery(",
            "\nexport async function getCategoryItemCounts(",
            0x1497_f456_aa82_0bbf,
        ),
        (
            ITEMS,
            "export const initialCatalogItemState:",
            "\n};",
            0xa63f_6ce4_f0e5_7727,
        ),
        (
            ITEMS,
            "export const decideCatalogItem:",
            "",
            0x4a45_c010_6920_6172,
        ),
        (
            ITEM_ROUTES,
            "export function catalogItemRoutes(",
            "",
            0x5621_70a7_1e38_60c7,
        ),
        (
            ITEM_RUNTIME,
            "export type BulkPublishCandidateStatus =",
            "\nexport type BulkPublishPreview =",
            0xe19e_e96f_361f_6ce7,
        ),
        (
            ITEM_RUNTIME,
            "export function createCatalogItemRuntime(",
            "\nasync function publishBulk(",
            0xe43b_a6d1_7baf_eb1b,
        ),
        (
            ITEM_RUNTIME,
            "async function resolveBulkPublishItemIds(",
            "\nasync function removeDraftsBulk(",
            0x4941_ff99_6db8_53f2,
        ),
        (
            ITEM_RUNTIME,
            "async function resolveBulkEditItemIds(",
            "",
            0xa032_9078_0b0f_1a48,
        ),
        (
            ITEM_QUERIES,
            "const catalogItemListPageResponseColumns",
            "",
            0x4016_3569_9cdb_8357,
        ),
        (GTINS, "const GTIN_INPUT_LENGTHS", "", 0xdb13_b1b5_cb8f_1a9a),
        (
            CONTENT_ROUTES,
            "export function productContentRoutes(",
            "",
            0x0ec2_5099_20d9_95db,
        ),
        (
            CONTENT_RUNTIME,
            "const resolverVersion",
            "\n    projectors: [",
            0x43d7_80ed_0703_4015,
        ),
        (
            CONTENT_RUNTIME,
            "async function replaceProductContents(",
            "",
            0xf425_8b71_7ad1_55e6,
        ),
        (
            CONTENT_QUERIES,
            "export async function listProductContentTypes(",
            "",
            0x76cd_eb5c_c69e_3f9b,
        ),
        (
            TEMPLATES,
            "export const initialDisplayTemplateState:",
            "\n};",
            0x8435_bdcf_f36d_3a50,
        ),
        (
            TEMPLATES,
            "export const decideDisplayTemplate:",
            "",
            0x2f7c_810e_2502_272e,
        ),
        (
            TEMPLATE_CHECK,
            "export async function validatePublishedDisplayTemplate(",
            "",
            0x1d52_5cfd_d5e3_1f65,
        ),
        (
            TEMPLATE_ROUTES,
            "export function displayTemplateRoutes(",
            "",
            0xbd29_621b_d6cc_bb39,
        ),
        (
            TEMPLATE_RUNTIME,
            "const commandHandler: DisplayTemplateServices[",
            "\n  return {",
            0x6cc7_4364_905a_178b,
        ),
        (
            TEMPLATE_QUERIES,
            "export async function listDisplayTemplates(",
            "",
            0xaa53_e231_dfe8_1662,
        ),
        (
            REFERENCES,
            "export const initialReferenceTypeState:",
            "\n};",
            0x06ef_d9ce_4301_0258,
        ),
        (
            REFERENCES,
            "export const initialReferenceRecordState:",
            "\n};",
            0xa866_c2c9_9241_94e0,
        ),
        (
            REFERENCES,
            "export const decideReferenceType:",
            "",
            0x6f4c_8e0a_2a29_7e7f,
        ),
        (
            REFERENCE_ROUTES,
            "export function parseReferenceRecordCreateInput(",
            "",
            0x8546_8df0_87b2_ee85,
        ),
        (
            REFERENCE_RUNTIME,
            "const referenceTypeBulkLifecycle = createBulkLifecycleOperations<",
            "\n    listReferenceTypes:",
            0x91f6_1588_6b77_e1af,
        ),
        (
            REFERENCE_RUNTIME,
            "const decideRecord:",
            "\n  const projectionHandlers",
            0x59a2_8098_bcb4_a626,
        ),
        (
            RELEASE_DATE,
            "export function assertReleaseDateExists(",
            "",
            0xb95d_b367_13cc_8df5,
        ),
        (
            DATES,
            "export function isCatalogDate(",
            "",
            0x42b3_bdf4_3ed1_f5a6,
        ),
        (INSTANTS, "const ISO_INSTANT_RE", "", 0xd83e_ce28_ca7b_e0c0),
        (
            REFERENCE_QUERIES,
            "function referenceTypeListQuery(",
            "",
            0xa32d_dff0_c056_acd2,
        ),
        (
            API,
            "function withOperatorReferenceRecords(",
            "\n}\n",
            0x523a_8f2e_da1f_6910,
        ),
        (DRAFTS, "const publishedUses", "", 0xea97_98b0_2629_dad9),
        (
            RESPONSE,
            "export function commandSnapshotResponse<",
            "",
            0x3ecf_f09b_c126_73e7,
        ),
        (
            PERMISSIONS,
            "export async function ",
            "",
            0x021e_8181_fd35_40c9,
        ),
        (
            COMMON,
            "export function normalizeLocaleCode(",
            "\nexport function assertNever(",
            0x25f9_41c3_d730_5e8e,
        ),
        (
            COMMON,
            "export function ensureUniqueBy<",
            "",
            0x48bc_e31d_fb52_2a49,
        ),
        (
            BULK,
            "async function preview(",
            "\n  async function execute(",
            0xa696_6253_b16d_9a53,
        ),
        (
            BULK,
            "export function normalizeBulkSelection<",
            "\nfunction stateStatus(",
            0xad15_f99f_4ffe_9eb4,
        ),
        (
            EVERY_ID,
            "const generatedListSql",
            "",
            0x0043_3541_1972_8eac,
        ),
        (
            TIMES,
            "export function catalogIsoUtcTimestamp(",
            "",
            0x98db_21ce_9c8f_4596,
        ),
        (
            LOCALIZATION,
            "export function localizedTextMapFromString(",
            "\nexport function resolveLocalizedTextMap(",
            0xf815_bc98_e928_2bbe,
        ),
        (
            IDS,
            "export class TypedIdBoundaryDomainError ",
            "",
            0x87df_b078_87d5_1f9c,
        ),
        (LISTS, "const defaultListLimit", "", 0x2fc0_8bfd_251e_2a6d),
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

/// What an operator writes of a record goes through the check of a set's key, which `keys.rs` is.
#[test]
fn an_operator_gives_a_set_a_key_that_is_free() {
    let mounted = "referenceDataRoutes(withOperatorReferenceRecords(services.referenceData), ";
    assert!(API.contains(mounted));
}

/// Where the uses of a draft are looked for is the same on both sides, besides how it is laid out.
#[test]
fn the_uses_of_a_draft_are_looked_for_where_the_typescript_does() {
    let source = DRAFTS.split_whitespace().collect::<Vec<_>>().join(" ");
    for (kind, sql) in [
        ("category", uses::CATEGORY),
        ("blueprint", uses::BLUEPRINT),
        ("item", uses::ITEM),
    ] {
        assert!(source.contains(&format!("{kind}: `{sql}`")), "{kind}");
    }
}

const BASE: &str = "/api/catalog";

/// The features whose routes are here: where they are mounted, the function that registers them, the
/// file that has it, and what of theirs many records can be changed of at once.
const FEATURES: [(&str, &str, &str, &[&str]); 9] = [
    (
        "/dimensions",
        "dimensionRoutes",
        DIMENSION_ROUTES,
        &["/dimensions"],
    ),
    ("/fields", "fieldRoutes", FIELD_ROUTES, &["/fields"]),
    (
        "/components",
        "componentRoutes",
        COMPONENT_ROUTES,
        &["/components"],
    ),
    (
        "/blueprints",
        "blueprintRoutes",
        BLUEPRINT_ROUTES,
        &["/blueprints"],
    ),
    (
        "/categories",
        "categoryRoutes",
        CATEGORY_ROUTES,
        &["/categories"],
    ),
    ("/items", "catalogItemRoutes", ITEM_ROUTES, &["/items"]),
    (
        "/product-contents",
        "productContentRoutes",
        CONTENT_ROUTES,
        &[],
    ),
    (
        "/display-templates",
        "displayTemplateRoutes",
        TEMPLATE_ROUTES,
        &[],
    ),
    (
        "/",
        "referenceDataRoutes",
        REFERENCE_ROUTES,
        &["/reference-types", "/reference-records"],
    ),
];

/// What the TypeScript API still answers about items, besides the jobs of their lifecycle.
const LEFT: [(&str, &str); 6] = [
    ("POST", "/api/catalog/items/bulk-edit/confirm"),
    ("POST", "/api/catalog/items/bulk-publish/confirm"),
    ("POST", "/api/catalog/items/bulk-remove-drafts/confirm"),
    ("DELETE", "/api/catalog/items/{id}/categories/{categoryId}"),
    ("POST", "/api/catalog/items/{id}/categories/{categoryId}"),
    (
        "POST",
        "/api/catalog/items/{id}/detach-promotion-target-references",
    ),
];

/// Whether a rule takes the requests of a route.
fn is_taken(method: &str, path: &str) -> bool {
    CONTEXT.mount.rules.iter().any(|rule| {
        let (wanted, given) = (rule.path.split('/'), path.split('/'));
        rule.method == method
            && wanted.clone().count() == given.clone().count()
            && wanted
                .zip(given)
                .all(|(wanted, given)| wanted.starts_with('{') || wanted == given)
    })
}

/// The routes a feature registers, as rules write them.
fn offered(mount: &str, function: &str, source: &str) -> Vec<(String, String)> {
    let mounted = format!("app.route(\"{mount}\", {function}(");
    assert_eq!(API.matches(&mounted).count(), 1, "{mounted}");
    let code = part(source, &format!("export function {function}("), "\n}\n");
    let registered = code.split("\n  app.").skip(1);
    registered
        .map(|rest| {
            let (method, rest) = rest.split_once("(\"").unwrap();
            let (path, _) = rest.split_once('"').unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            let mount = mount.trim_end_matches('/');
            let path = format!("{BASE}{mount}{}", path.trim_end_matches('/'));
            (method.to_uppercase(), path)
        })
        .collect()
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose. A confirmed change
/// of many records is a job the TypeScript API queues.
#[test]
fn every_route_is_here_but_the_ones_that_are_left() {
    let mut expected = Vec::new();
    for (mount, function, source, many) in FEATURES {
        let mut routes = offered(mount, function, source);
        for many in many {
            let job = format!("{BASE}{many}/bulk-lifecycle/confirm");
            let count = routes.len();
            routes.retain(|(method, path)| method != "POST" || *path != job);
            assert_eq!(routes.len(), count - 1, "{many}");
            assert!(!is_taken("POST", &job), "{many}");
        }
        expected.extend(routes);
    }
    for (method, path) in LEFT {
        let count = expected.len();
        expected.retain(|(a, b)| (a.as_str(), b.as_str()) != (method, path));
        assert_eq!(expected.len(), count - 1, "{method} {path}");
        assert!(!is_taken(method, path), "{method} {path}");
    }
    let queued = expected
        .iter()
        .filter(|(_, path)| path.ends_with("/confirm"));
    assert_eq!(queued.count(), 0);
    let rules = CONTEXT.mount.rules.iter();
    let mut here: Vec<(String, String)> = rules
        .map(|rule| (rule.method.to_string(), rule.path.to_owned()))
        .collect();
    here.sort_unstable();
    expected.sort_unstable();
    assert_eq!(here, expected);
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

/// What a read can wait for is what the workers run for the context, its reaction included. None of
/// it is applied inside a request, which this host could not do. A read that waited in vain names
/// what is behind, first the ones that run first.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let mut runners: Vec<&Value> = graph["runners"].as_array().unwrap().iter().collect();
    runners.sort_by_key(|runner| runner["order"].as_u64().unwrap());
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

/// `context.json` names the tables that some reads need. Any other read waits for every projection.
#[test]
fn a_read_waits_for_the_tables_the_context_names() {
    let context = json(CONTEXT_JSON);
    let list = |value: &Value| value.as_array().unwrap().clone();
    let mounts = list(&context["apiMounts"]);
    let mount = mounts.iter().find(|mount| mount["mountPath"] == BASE);
    let routes = list(&mount.unwrap()["readFreshnessRoutes"]);
    let groups = list(&context["projectionGroups"]);
    let mut named = 0;
    for rule in CONTEXT.mount.rules {
        if rule.method != Method::GET {
            continue;
        }
        let is_named = |route: &&Value| {
            let wanted = route["routePath"].as_str().unwrap().split('/');
            let path = rule.path[BASE.len()..].split('/');
            wanted.clone().count() == path.clone().count()
                && wanted
                    .zip(path)
                    .all(|(wanted, given)| wanted.starts_with(':') || wanted == given)
        };
        let Some(route) = routes.iter().find(is_named) else {
            assert_eq!(rule.waits, Waits::All, "{}", rule.path);
            continue;
        };
        named += 1;
        let needed = list(&route["dependencies"]).into_iter().map(|needed| {
            if let Some(name) = needed["projectionName"].as_str() {
                return name.to_owned();
            }
            let owns =
                |group: &&Value| list(&group["ownedTables"]).contains(&needed["readModelTable"]);
            let group = groups.iter().find(owns).unwrap();
            group["projectionName"].as_str().unwrap().to_owned()
        });
        let Waits::On(waits) = rule.waits else {
            panic!("{} waits for {:?}", rule.path, rule.waits);
        };
        // Several tables can be of one projection.
        let mut names: Vec<String> = Vec::new();
        for name in needed {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        assert_eq!(names, waits, "{}", rule.path);
    }
    assert_eq!(named, 4);
}

#[test]
fn a_caller_reads_the_same_words() {
    let said = |words: &str, line: &str| assert_eq!(words.matches(line).count(), 1, "{line}");
    let missing = |feature: &str, one: &str, told: &str| {
        format!("\"catalog.features.{feature}.api.route.{one}.not.found\": \"{told}\"")
    };
    let told = dimensions::NOT_FOUND;
    said(DIMENSION_WORDS, &missing("dimensions", "dimension", told));
    said(FIELD_WORDS, &missing("fields", "field", fields::NOT_FOUND));
    let told = components::NOT_FOUND;
    said(COMPONENT_WORDS, &missing("components", "component", told));
    let told = blueprints::NOT_FOUND;
    said(BLUEPRINT_WORDS, &missing("blueprints", "blueprint", told));
    let told = categories::NOT_FOUND;
    said(CATEGORY_WORDS, &missing("categories", "category", told));
    for (one, told) in [
        ("gtin.was", items::GTIN_NOT_FOUND),
        ("catalog.item", publishing::NOT_FOUND),
    ] {
        said(ITEM_WORDS, &missing("catalogItems", one, told));
    }
    let told = templates::NOT_FOUND;
    said(
        TEMPLATE_WORDS,
        &missing("displayTemplates", "display.template", told),
    );
    for (one, told) in [
        ("reference.type", references::types::NOT_FOUND),
        ("reference.record", references::records::NOT_FOUND),
    ] {
        said(REFERENCE_WORDS, &missing("referenceData", one, told));
    }
    for rule in CONTEXT.mount.rules {
        let refusals = [
            ("authenticationRequiredResponse", rule.refusals.signed_out),
            ("forbiddenResponse", rule.refusals.forbidden),
        ];
        for (function, told) in refusals {
            let code = part(REFUSALS, &format!("export function {function}("), "\n}\n");
            said(&code, &format!("\"{}\"", told.unwrap()));
        }
    }
}
