//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or
//! see that nothing here depends on it, and then take the hash the failure names.

use crate::{
    CONTEXT,
    operations::{COLUMNS, LOCK},
    routes::{MAY_OPERATE, MAY_REBUILD, MAY_VIEW, STATES},
};
use std::collections::BTreeSet;

const ROUTES: &str = include_str!(
    "../../../../../../../infrastructure/platform-runtime/projection-operations-routes.ts"
);
const STORE: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/control-plane.ts");
const SIGNALS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/work-signal-store.ts");
const NOTICES: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/work-signal-composite.ts");
const REGISTRY: &str = include_str!(
    "../../../../../../../infrastructure/platform-runtime/source-context-wake-registry.ts"
);
const RELAY: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/projection-wake-relay.ts");
const ATTENTION: &str = include_str!("../../../read-model/wake-status-contracts.ts");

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
    let function = |source: &str, name: &str| part(source, &format!("function {name}("), "\n}\n");
    let method = |name: &str| part(STORE, &format!("\n    {name}: async ("), "\n    },\n");
    let signal = |name: &str| part(SIGNALS, &format!("\n    async {name}() {{"), "\n    },\n");
    let pins = [
        (
            part(ROUTES, "app.get(\"/wake-status\"", "\n  });\n"),
            0x4601_4a48_2ab3_5c3c,
        ),
        (
            part(
                ROUTES,
                "app.post(\"/:projectionKey/blocked-streams/:streamId/retry\"",
                "app.get(\"/operations/:operationId/events\"",
            ),
            0x5417_b865_bd74_2d14,
        ),
        (
            part(
                ROUTES,
                "app.post(\"/operations/:operationId/cancel\"",
                "\n  });\n",
            ),
            0xef45_8b8f_f39b_2bfd,
        ),
        (function(ROUTES, "loadWakeStatus"), 0xff8f_ea5a_46a1_b00d),
        (
            function(ROUTES, "readWakeStoreStatus"),
            0xc5ad_b0f3_e59e_2cad,
        ),
        (
            function(ROUTES, "readWakeRelayStatus"),
            0x45e0_a431_cb0d_d9e9,
        ),
        (
            function(ROUTES, "readWakeSchedulerStatus"),
            0x997c_be38_dca0_8d04,
        ),
        (
            function(ROUTES, "readStructuralMetadataString"),
            0x34fe_03a1_42ae_3ccd,
        ),
        (function(ROUTES, "readFiniteNumber"), 0xc453_cc09_573b_e43e),
        (function(ROUTES, "toAgeMs"), 0x3ff4_8868_4b0e_b39d),
        (
            function(ROUTES, "requireProjectionOperationsActor"),
            0xdd5c_a0f8_e87a_1c28,
        ),
        (
            function(ROUTES, "classifyWorkerHeartbeats"),
            0xb1dd_c94e_0448_90dc,
        ),
        (function(ROUTES, "readJsonBody"), 0xf95e_0f9b_b0b8_d95f),
        (function(ROUTES, "readLimit"), 0xccd7_5619_9c52_d37e),
        (
            function(ROUTES, "readProjectionOperationState"),
            0x9c02_5024_f808_ea8d,
        ),
        (
            function(ROUTES, "enqueueProjectionOperation"),
            0xfc40_ba21_fcb1_09c6,
        ),
        (
            function(ROUTES, "readProjectionKeyContextName"),
            0x4e82_2abd_7c86_9e42,
        ),
        (
            part(STORE, "const readWorkerHeartbeatHistory = ", "\n  };\n"),
            0x575c_8700_0c42_fee0,
        ),
        (
            part(STORE, "const MINUTE_MS", "\n/**"),
            0x7e1a_15fc_e5cf_2410,
        ),
        (method("enqueueProjectionOperation"), 0xb80c_d301_15a4_6469),
        (method("cancelProjectionOperation"), 0xcac0_ede1_dfc8_c05f),
        (method("getProjectionOperation"), 0x6355_1c3d_5cbe_dd9c),
        (method("listProjectionOperations"), 0xde13_d23d_8d4e_a228),
        (
            method("summarizeProjectionOperations"),
            0xc492_2857_a4de_37bc,
        ),
        (
            method("listProjectionWakeRelayCursors"),
            0xdb99_da88_706b_f37b,
        ),
        (
            part(
                STORE,
                "function buildProjectionOperationPredicates(",
                "\nasync function listProjectionOperationEvents(",
            ),
            0xaa24_4138_8492_2c21,
        ),
        (function(STORE, "readJsonRecord"), 0x43dd_2e9c_1c94_3cc1),
        (
            signal("summarizeProjectionWakeIntents"),
            0x83be_466e_3b40_8668,
        ),
        (
            signal("summarizeProjectionWakeIntentBreakdown"),
            0x0f7d_d4fa_f5a5_38a4,
        ),
        (signal("summarizeCheckpointSignals"), 0xee47_da14_6ca9_17bb),
        (
            part(NOTICES, "function createWorkSignalEnvelope<", "\n}\n"),
            0xa1e4_efb2_c092_f31b,
        ),
        (
            function(REGISTRY, "isEventStoreWakeNotificationEmissionEnabled"),
            0xb786_0d30_2947_c5ce,
        ),
        (
            part(
                RELAY,
                "export const PROJECTION_WAKE_RELAY_ACTIVE_LEASE_NAME",
                ";\n",
            ),
            0x3844_9f53_2ef5_a809,
        ),
        (
            function(ATTENTION, "buildWakeAttentionItems"),
            0x622e_e0aa_c82a_5fe2,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| {
            format!(
                "{:#018x} {}",
                hash(text),
                text.trim().lines().next().unwrap()
            )
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_route_is_here_except_those_that_are_still_left() {
    let routes: BTreeSet<String> = ROUTES
        .split("\n  app.")
        .skip(1)
        .map(|route| {
            let (method, rest) = route.split_once("(\"").unwrap();
            let (path, _) = rest.split_once('"').unwrap();
            format!("{} {path}", method.to_uppercase())
        })
        .collect();
    let rules = CONTEXT.mount.rules.iter();
    let here: BTreeSet<String> = rules
        .map(|rule| {
            let path = rule.path.strip_prefix("/api/platform/projections").unwrap();
            format!(
                "{} {}",
                rule.method,
                path.replace('{', ":").replace('}', "")
            )
        })
        .collect();
    let left: BTreeSet<&str> = routes.difference(&here).map(String::as_str).collect();
    assert_eq!(
        left,
        BTreeSet::from([
            "GET /",
            "GET /:projectionKey/blocked-streams",
            "GET /operations/:operationId/events",
            "POST /refresh",
            "POST /refresh-checkpoint",
        ])
    );
    assert!(here.is_subset(&routes));
}

#[test]
fn a_caller_needs_what_the_typescript_asks_for() {
    for (name, permission) in [
        ("VIEW", MAY_VIEW),
        ("OPERATE", MAY_OPERATE),
        ("REBUILD", MAY_REBUILD),
    ] {
        let said = format!("const PROJECTION_OPERATIONS_{name}_PERMISSION = \"{permission}\";");
        assert!(ROUTES.contains(&said), "{name}");
    }
}

/// Two hosts that took different locks would do the same work twice.
#[test]
fn both_runtimes_take_the_same_lock_and_read_the_same_columns() {
    assert!(STORE.contains(&format!("\"{LOCK}\";")));
    let names = part(
        STORE,
        "const PROJECTION_OPERATION_COLUMN_NAMES = [",
        "] as const",
    );
    let names: Vec<&str> = names.split('"').skip(1).step_by(2).collect();
    assert_eq!(COLUMNS.split(", ").collect::<Vec<_>>(), names);
    let states = part(
        STORE,
        "\n  state text NOT NULL CHECK (\n    state IN ('queued'",
        ")",
    );
    let states: Vec<&str> = states.split('\'').skip(1).step_by(2).collect();
    assert_eq!(states, STATES);
}
