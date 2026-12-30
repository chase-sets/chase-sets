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
        (part(ROUTES, "app.get(\"/wake-status\"", "\n  });\n"), 0),
        (
            part(
                ROUTES,
                "app.post(\"/:projectionKey/blocked-streams/:streamId/retry\"",
                "app.get(\"/operations/:operationId/events\"",
            ),
            0,
        ),
        (
            part(
                ROUTES,
                "app.post(\"/operations/:operationId/cancel\"",
                "\n  });\n",
            ),
            0,
        ),
        (function(ROUTES, "loadWakeStatus"), 0),
        (function(ROUTES, "readWakeStoreStatus"), 0),
        (function(ROUTES, "readWakeRelayStatus"), 0),
        (function(ROUTES, "readWakeSchedulerStatus"), 0),
        (function(ROUTES, "readStructuralMetadataString"), 0),
        (function(ROUTES, "readFiniteNumber"), 0),
        (function(ROUTES, "toAgeMs"), 0),
        (function(ROUTES, "requireProjectionOperationsActor"), 0),
        (function(ROUTES, "classifyWorkerHeartbeats"), 0),
        (function(ROUTES, "readJsonBody"), 0),
        (function(ROUTES, "readLimit"), 0),
        (function(ROUTES, "readProjectionOperationState"), 0),
        (function(ROUTES, "enqueueProjectionOperation"), 0),
        (function(ROUTES, "readProjectionKeyContextName"), 0),
        (
            part(STORE, "const readWorkerHeartbeatHistory = ", "\n  };\n"),
            0,
        ),
        (part(STORE, "const MINUTE_MS", "\n/**"), 0),
        (method("enqueueProjectionOperation"), 0),
        (method("cancelProjectionOperation"), 0),
        (method("getProjectionOperation"), 0),
        (method("listProjectionOperations"), 0),
        (method("summarizeProjectionOperations"), 0),
        (method("listProjectionWakeRelayCursors"), 0),
        (
            part(
                STORE,
                "function buildProjectionOperationPredicates(",
                "\nasync function listProjectionOperationEvents(",
            ),
            0,
        ),
        (function(STORE, "readJsonRecord"), 0),
        (signal("summarizeProjectionWakeIntents"), 0),
        (signal("summarizeProjectionWakeIntentBreakdown"), 0),
        (signal("summarizeCheckpointSignals"), 0),
        (function(NOTICES, "createWorkSignalEnvelope"), 0),
        (
            function(REGISTRY, "isEventStoreWakeNotificationEmissionEnabled"),
            0,
        ),
        (
            part(
                RELAY,
                "export const PROJECTION_WAKE_RELAY_ACTIVE_LEASE_NAME",
                ";\n",
            ),
            0,
        ),
        (function(ATTENTION, "buildWakeAttentionItems"), 0),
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
