//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or
//! see that nothing here depends on it, and then take the hash the failure names.

use crate::{CONTEXT, grants, turn};

const ROUTE: &str = include_str!("../../route.ts");
const REQUEST: &str = include_str!("../../request.ts");
const GRANTS: &str = include_str!("../../grants.ts");
const OPERATION: &str = include_str!("../../operation.ts");
const MODULE: &str = include_str!("../../../../../index.ts");
const API: &str = include_str!("../../../../../support/authoring-support/api.ts");
const PERMISSIONS: &str =
    include_str!("../../../../../support/request-support/permission-middleware.ts");
const APP: &str = include_str!("../../../../../../../deployables/platform-api/src/app.ts");

/// What the extension sends and asks for with its grant, which the TypeScript API still answers.
const LEFT: [&str; 5] = [
    "GET /api/public/catalog/operator-session/observation-requests/current",
    "PUT /api/public/catalog/operator-session/observation-batches/{batchId}/parts/{partIndex}",
    "POST /api/public/catalog/operator-session/observation-batches/{batchId}/complete",
    "POST /api/public/catalog/operator-session/scope-observations/tcgplayer-set-names",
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
    ] {
        let ours = one_line(&ours.replace("::uuid", "").replace("::text", ""));
        assert!(theirs.contains(&format!("`{ours}`")), "{ours}");
    }
    assert!(theirs.contains("OperatorSessionRequestError(\"authority-unavailable\", 503);"));
    assert!(OPERATION.contains("const grantLockId = \"84518450\";"));
    assert!(OPERATION.contains("\"SELECT pg_try_advisory_xact_lock($1::bigint) AS locked\""));
    assert_eq!(
        turn::LOCK,
        "SELECT pg_try_advisory_xact_lock(84518450::bigint) AS locked"
    );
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
