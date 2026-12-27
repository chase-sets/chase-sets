//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{CONTEXT, dimensions, fields};
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../api.ts");
const RESPONSE: &str = include_str!("../../api-command-response.ts");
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
            0xb788_0766_548f_7ef4,
        ),
        (
            DIMENSION_ROUTES,
            "export function dimensionRoutes(",
            "",
            0x201c_b7b5_1522_1f01,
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
            "export function parseTypedIdBoundary<",
            "\nexport function parseOptionalTypedIdBoundary<",
            0xf0fc_1cef_444e_b778,
        ),
        (
            IDS,
            "export function parseTypedIdArrayBoundary<",
            "",
            0xfe0d_f211_55ff_4128,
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

const BASE: &str = "/api/catalog";

/// The features whose routes are here: where they are mounted, the function that registers them, and
/// the file that has it.
const FEATURES: [(&str, &str, &str); 2] = [
    ("/dimensions", "dimensionRoutes", DIMENSION_ROUTES),
    ("/fields", "fieldRoutes", FIELD_ROUTES),
];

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
            let path = format!("{BASE}{mount}{}", path.trim_end_matches('/'));
            (method.to_uppercase(), path)
        })
        .collect()
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose. A confirmed change
/// of many records is a job the TypeScript API queues.
#[test]
fn every_route_is_here_but_the_ones_that_queue_a_job() {
    let mut expected = Vec::new();
    for (mount, function, source) in FEATURES {
        let mut routes = offered(mount, function, source);
        let job = (
            "POST".to_owned(),
            format!("{BASE}{mount}/bulk-lifecycle/confirm"),
        );
        let count = routes.len();
        routes.retain(|route| *route != job);
        assert_eq!(routes.len(), count - 1, "{mount}");
        let is_taken = CONTEXT.mount.rules.iter().any(|rule| {
            let (wanted, given) = (rule.path.split('/'), job.1.split('/'));
            rule.method == Method::POST
                && wanted.clone().count() == given.clone().count()
                && wanted
                    .zip(given)
                    .all(|(wanted, given)| wanted.starts_with('{') || wanted == given)
        });
        assert!(!is_taken, "{mount}");
        expected.extend(routes);
    }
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

/// `context.json` names no projections for a read of these, so it waits for all of them.
#[test]
fn the_context_names_nothing_a_read_here_waits_for() {
    let context = json(CONTEXT_JSON);
    let mut mounts = context["apiMounts"].as_array().unwrap().iter();
    let mount = mounts.find(|mount| mount["mountPath"] == BASE).unwrap();
    for route in mount["readFreshnessRoutes"].as_array().unwrap() {
        let path = route["routePath"].as_str().unwrap();
        for (mount, ..) in FEATURES {
            assert!(!path.starts_with(mount), "{path}");
        }
        assert!(!path.starts_with("/:") && !path.starts_with("/*"), "{path}");
    }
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
