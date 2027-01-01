//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or
//! see that nothing here depends on it, and then take the hash the failure names.

use crate::{CONTEXT, grants, observer, requests, set_names, turn};
use chase_sets_catalog_provider_scope_refresh_runner::postgres::extension::LINES;
use chase_sets_catalog_scope_sync_batch_runner::postgres::answered;

const ROUTE: &str = include_str!("../../route.ts");
const REQUEST: &str = include_str!("../../request.ts");
const GRANTS: &str = include_str!("../../grants.ts");
const OPERATION: &str = include_str!("../../operation.ts");
const REQUESTS: &str = include_str!("../../market-observations.ts");
const SETS: &str = include_str!("../../set-name-observations.ts");
const CONTRACT: &str = include_str!("../../../domain/extension/set-names/contract.ts");
const ASKED: &str = include_str!("../../../domain/extension/set-names/request.ts");
const ANSWERS: &str =
    include_str!("../../../../source-observations/api/source-observation-set-name-requests.ts");
const DISCOVERY: &str = include_str!("../../../../provider-scope-discovery/api/runtime.ts");
const SEALED: &str =
    include_str!("../../../../source-observations/api/providers/tcgplayer/adapter.ts");
const PROTOCOL: &str = include_str!("../../../domain/extension/protocol.ts");
const MODULE: &str = include_str!("../../../../../index.ts");
const API: &str = include_str!("../../../../../support/authoring-support/api.ts");
const PERMISSIONS: &str =
    include_str!("../../../../../support/request-support/permission-middleware.ts");
const APP: &str = include_str!("../../../../../../../deployables/platform-api/src/app.ts");

/// What the extension sends with its grant, which the TypeScript API still answers.
const LEFT: [&str; 3] = [
    "PUT /api/public/catalog/operator-session/observation-batches/{batchId}/parts/{partIndex}",
    "POST /api/public/catalog/operator-session/observation-batches/{batchId}/complete",
    "POST /api/public/catalog/operator-session/catalog-observations/tcgplayer-sealed-products",
];

/// From the one place where a source says `from` to where it next says `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = rest.find(to).unwrap_or_else(|| panic!("no end of {from}"));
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
            part(
                ROUTE,
                "export function operatorSessionAdminRoutes(",
                "\n}\n",
            ),
            0xd97f_09ed_91a8_a7ce,
        ),
        (
            part(REQUEST, "export async function readBody(", "\n}\n"),
            0x6036_17b0_46a3_103a,
        ),
        (
            part(REQUEST, "export async function requireEmptyBody(", "\n}\n"),
            0xa497_c437_f079_36a9,
        ),
        (
            part(REQUEST, "export function readGrantBearer(", "\n}\n"),
            0x049a_21cc_297f_4abf,
        ),
        (
            part(
                GRANTS,
                "  async function requireUnendedGrant(",
                "  async function authenticate(",
            ),
            0xee39_e1ce_ba7c_1908,
        ),
        (
            part(GRANTS, "function grantsCatalogManage(", "\n}\n"),
            0x2c8a_ac0c_bff6_be1f,
        ),
        (
            part(GRANTS, "function authorityDecisionUnavailable(", "\n}\n"),
            0xd564_3d35_10ac_25d3,
        ),
        (
            part(GRANTS, "  const globalLimit = ", "  async function revoke("),
            0x0e88_f915_a8d0_4bf9,
        ),
        (
            part(GRANTS, "    async execute(action", "\n    },\n"),
            0x0711_d1d1_96b5_8614,
        ),
        (
            part(
                GRANTS,
                "  async function authorizeObservationGrant(",
                "\n  }\n",
            ),
            0x9070_0e00_2d8d_b29e,
        ),
        (
            part(REQUESTS, "  async function currentObservation(", "\n  }\n"),
            0xe3d9_0b06_9725_d1b4,
        ),
        (
            part(REQUESTS, "  async function currentRequest(", "\n  }\n"),
            0xb4ce_b736_18d7_d128,
        ),
        (
            part(SETS, "export function operatorExtensionContext(", "\n}\n"),
            0x75af_189c_63eb_7e16,
        ),
        (
            part(
                SETS,
                "export function createTcgplayerSetNameObservationPost(",
                "\n}\n",
            ),
            0xcf87_7071_bcd7_a545,
        ),
        (
            part(
                CONTRACT,
                "export const tcgplayerSetNameObservationLimits =",
                "\n});",
            ),
            0xa3fb_4542_2c26_81de,
        ),
        (
            part(CONTRACT, "const postKeys = [", "function isClockTime("),
            0x4b28_d131_3ca9_1086,
        ),
        (
            part(CONTRACT, "function isClockTime(", "\n}\n"),
            0x530e_3e0c_4441_f846,
        ),
        (
            part(
                ANSWERS,
                "  async function assertLiveGrant(",
                "  async function settleSealed(",
            ),
            0x0e00_de81_88a4_ac02,
        ),
        (
            part(
                DISCOVERY,
                "    async recordExtensionScopeObservations(",
                "    async processScheduledRefresh(",
            ),
            0xb9cc_1a0b_9219_7b12,
        ),
        (
            part(DISCOVERY, "function extensionSetNameTarget(", "\n}\n"),
            0xb006_1aab_4e12_30ec,
        ),
        (
            part(
                OPERATION,
                "export async function withOperatorSessionBackend<T>(",
                "\n}\n",
            ),
            0xcfee_52ac_9ad0_6efb,
        ),
        (
            part(
                PERMISSIONS,
                "export async function catalogApiPermissionMiddleware(",
                "\n}\n",
            ),
            0x071a_606f_b675_7700,
        ),
        (
            part(APP, "  const catalogOperatorAuthority", "\n  };\n"),
            0x202e_ea27_8fbc_b2a8,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

/// The statements are the TypeScript's, but for ids, which this crate sends and reads as texts.
#[test]
fn the_statements_are_the_same() {
    let one_line = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let theirs = one_line(GRANTS);
    for ours in [
        grants::LAST,
        grants::END_ALL,
        grants::ADD,
        grants::UNENDED,
        grants::FIND,
        grants::END_ONE,
        observer::WHOSE,
        observer::LOSE,
        observer::RENEW,
    ] {
        let ours = one_line(&ours.replace("::uuid", "").replace("::text", ""));
        assert!(theirs.contains(&format!("`{ours}`")), "{ours}");
    }
    assert!(theirs.contains("OperatorSessionRequestError(\"authority-unavailable\", 503);"));
    assert!(OPERATION.contains("const grantLockId = \"84518450\";"));
    assert!(OPERATION.contains("export const observationWriteLockId = \"84518451\";"));
    assert!(OPERATION.contains("\"SELECT pg_try_advisory_xact_lock($1::bigint) AS locked\""));
    for (ours, lock) in [(turn::GRANTS, "84518450"), (turn::WRITES, "84518451")] {
        let theirs = format!("SELECT pg_try_advisory_xact_lock({lock}::bigint) AS locked");
        assert_eq!(ours, theirs);
    }
}

/// An operator's pages are where the extension looks for them.
#[test]
fn the_environments_are_the_same() {
    let theirs = part(PROTOCOL, "export const operatorOrigins = {", "\n}");
    let ours = requests::ENVIRONMENTS.map(|(at, name)| format!("\n  {name}: \"{at}\","));
    assert_eq!(
        theirs,
        format!("export const operatorOrigins = {{{}", ours.concat())
    );
    assert!(PROTOCOL.contains("export const observationPollVersion = \"2\";"));
    assert!(REQUESTS.contains("json({ code: \"observation-store-unavailable\" }, 503)"));
}

/// The header that names a request, what may be said in place of sets, and the units of each line.
#[test]
fn what_the_extension_sends_is_the_same() {
    let header = part(ASKED, "export const setNameRequestHeader = \"", "\";");
    assert!(header.to_lowercase().ends_with(set_names::REQUEST));
    let theirs = part(ASKED, "export const setNameAnswerFailures = [", "\n]");
    let ours = answered::FAILURES.map(|code| format!("\n  \"{code}\","));
    let start = "export const setNameAnswerFailures = [";
    assert_eq!(theirs, format!("{start}{}", ours.concat()));

    let theirs = part(CONTRACT, "export const tcgplayerSetNameUnits:", "\n]);");
    let units: Vec<&str> = theirs.split("\n  Object.freeze(").skip(1).collect();
    let ours = LINES
        .map(|(line, (unit, _), _)| format!("{{ unitKey: \"{unit}\", productLineId: {line} }}),"));
    assert_eq!(units, ours);
    let theirs = part(
        SEALED,
        "export const tcgplayerExtensionSealedProductUnitKeys = Object.freeze([",
        "\n]",
    );
    let games: Vec<&str> = theirs
        .lines()
        .skip(1)
        .map(|name| {
            let named = format!(
                "export const {} = unit(\"",
                name.trim().trim_end_matches(',')
            );
            let game = part(SEALED, &named, "\", \"sealed-product\");");
            LINES
                .iter()
                .filter_map(|(_, _, sealed)| sealed.map(|(unit, _)| unit))
                .find(|unit| unit.split(':').nth(1) == game.strip_prefix(&named))
                .unwrap_or_else(|| panic!("{game}"))
        })
        .collect();
    let sealed = LINES.iter().filter(|(_, _, sealed)| sealed.is_some());
    assert_eq!(games.len(), sealed.count());
}

/// The routes a function registers itself.
fn registered(function: &str, mount: &str) -> Vec<String> {
    let code = part(ROUTE, &format!("export function {function}("), "\n}\n");
    let registered = code.split("\n  app.").skip(1);
    registered
        .filter(|rest| !rest.starts_with("use("))
        .map(|rest| {
            let (method, rest) = rest.split_once("(\"").unwrap();
            let (path, _) = rest.split_once('"').unwrap();
            let path = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = path.collect::<Vec<_>>().join("/");
            let path = path.trim_end_matches('/');
            format!("{} {mount}{path}", method.to_uppercase())
        })
        .collect()
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_route_is_here_but_the_ones_that_are_left() {
    let mounted = "app.route(\"/operator-session\", operatorSessionAdminRoutes(";
    assert!(API.contains(mounted));
    assert!(MODULE.contains("mountPath: \"/api/public/catalog/operator-session\""));
    let mut theirs = registered(
        "operatorSessionAdminRoutes",
        "/api/catalog/operator-session",
    );
    theirs.extend(registered(
        "operatorSessionPublicRoutes",
        "/api/public/catalog/operator-session",
    ));
    let rules = CONTEXT.mount.rules.iter();
    let mut ours: Vec<String> = rules
        .map(|rule| format!("{} {}", rule.method, rule.path))
        .chain(LEFT.map(str::to_owned))
        .collect();
    ours.sort_unstable();
    theirs.sort_unstable();
    assert_eq!(ours, theirs);
}
