//! The TypeScript this crate follows. When one of the pinned parts changes, carry the change over, or
//! see that nothing here depends on it, and then take the hash the failure names.

use crate::{
    CONTEXT,
    groups::{self, APPENDS, END},
    health,
    operations::{COLUMNS, LOCK, PENDING},
    routes::{MAY_OPERATE, MAY_REBUILD, MAY_VIEW, READS, STATES},
};
use std::{collections::BTreeSet, time::Duration};

mod reads;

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
const GROUPS: &str = include_str!(
    "../../../../../../../infrastructure/bounded-context-runtime/projection-groups.ts"
);
const SUBSCRIPTIONS: &str =
    include_str!("../../../../../../../infrastructure/bounded-context-runtime/subscriptions.ts");
const CHECKPOINTS: &str = include_str!(
    "../../../../../../../infrastructure/bounded-context-runtime/subscription-store.ts"
);
const STUCK: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/projection-store.ts");
const EVENTS: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/event-store.ts");
const HEALTH: &str = include_str!("../../../../../../../infrastructure/platform-runtime/health.ts");
const HOST: &str = include_str!("../../../../../../../deployables/platform-api/src/main.ts");
const TRIAGE: &str = include_str!("../../../read-model/contracts.ts");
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
            function(STORE, "reapStaleProjectionOperations"),
            0x8be2_8b19_b521_79f5,
        ),
        (
            function(STORE, "appendProjectionOperationEvent"),
            0x9c4f_a2a0_30a5_97f7,
        ),
        (
            function(STORE, "recordWorkerQuiesce"),
            0xb61a_a506_a7ef_679a,
        ),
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
                "app.get(\"/operations/:operationId/events\"",
                "\n  });\n",
            ),
            0xc51e_58dd_ce41_7d54,
        ),
        (
            function(STORE, "listProjectionOperationEvents"),
            0x7486_dde9_260b_b4d5,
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
            function(HEALTH, "createHealthRoutes"),
            0x2796_c220_f029_ece5,
        ),
        (function(HEALTH, "resolveReadiness"), 0xfc65_e0af_6352_5c58),
        (function(HEALTH, "shareReading<T>"), 0xb61b_481f_fd2b_a9c6),
        (function(HEALTH, "settleWithin<T>"), 0x058e_9a3d_f47c_3c13),
        (function(HEALTH, "evaluateChecks"), 0x3633_d6af_4f8d_a619),
        (
            function(HEALTH, "resolveHealthStatus"),
            0x13a8_d6d4_23e6_3fee,
        ),
        (
            part(HOST, "    readinessChecks: [", "\n    ],\n"),
            0xf30b_299c_27a5_2f7f,
        ),
        (
            function(ROUTES, "readWakeStoreStatus"),
            0xc84e_53a8_8a89_7cc1,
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
            0x33ad_a1d6_b01f_0200,
        ),
        (
            function(ROUTES, "withoutConsumedEventTypes"),
            0xd617_0c06_3124_1c1b,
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
        (signal("summarizeCheckpointSignals"), 0x3747_e529_aa0a_7ff5),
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
            0x05c7_c519_ffcb_47e3,
        ),
        (
            part(ROUTES, "app.get(\"/\",", "\n  });\n"),
            0x90ca_ac73_0859_9c5b,
        ),
        (
            part(ROUTES, "app.post(\"/refresh\",", "\n  });\n"),
            0x7767_154e_c3f9_7e0f,
        ),
        (
            part(ROUTES, "app.post(\"/refresh-checkpoint\",", "\n  });\n"),
            0xaaf1_87ef_1622_356e,
        ),
        (
            part(
                ROUTES,
                "app.get(\"/:projectionKey/blocked-streams\"",
                "\n  });\n",
            ),
            0x16a6_2292_1222_2ffe,
        ),
        (
            part(
                ROUTES,
                "const PROJECTION_STATUS_SNAPSHOT_FRESH_MAX_AGE_MS",
                ";\n",
            ),
            0xa8e5_6a36_19c8_9eb8,
        ),
        (
            part(
                ROUTES,
                "const PROJECTION_STATUS_REFRESH_CACHE_TTL_MS",
                ";\n",
            ),
            0x5cfc_816c_1a7f_6338,
        ),
        (
            part(ROUTES, "const BLOCKED_PROJECTION_POISON_EVENT_LIMIT", ";\n"),
            0xee47_c85a_6c2d_0452,
        ),
        (
            function(ROUTES, "loadBlockedProjectionState"),
            0xa3d8_c3ef_f38a_bf62,
        ),
        (
            function(ROUTES, "createProjectionStatusRefresher"),
            0xe733_1983_162e_aa87,
        ),
        (
            function(ROUTES, "summarizeBlockedProjectionKeys"),
            0xb880_be04_80af_552c,
        ),
        (
            function(ROUTES, "readBlockedProjectionDetails"),
            0x1c65_3b87_60bc_9e42,
        ),
        (
            function(ROUTES, "listBlockedProjectionDetails"),
            0x7c9f_79a7_f694_df1a,
        ),
        (
            function(ROUTES, "overlayProjectionGroupSnapshots"),
            0x7c7d_4e79_96c2_dc12,
        ),
        (
            function(ROUTES, "readProjectionGroupSnapshots"),
            0x468c_3daa_390a_d425,
        ),
        (
            function(ROUTES, "readSnapshotFreshness"),
            0x47d7_e801_e5bf_01d6,
        ),
        (
            function(ROUTES, "readProjectionStatusSnapshotMetadata"),
            0xe30a_229e_5ec3_9703,
        ),
        (
            function(ROUTES, "withProjectionStatusSource"),
            0xa4e8_1f61_5971_473a,
        ),
        (function(ROUTES, "readBoundedName"), 0x6ebf_bf84_2bcb_c981),
        (
            part(
                STORE,
                "\n    listProjectionStatusSnapshots: async",
                ".rows,\n",
            ),
            0x3099_a3f9_62db_c4e9,
        ),
        (
            part(STORE, "\n    listRunnerStatuses: async", ".rows,\n"),
            0x1e22_b40d_521e_e57d,
        ),
        (
            part(
                GROUPS,
                "\n      refreshStatus: async (options) => {",
                "\n      },\n",
            ),
            0x5e56_6791_f9d4_c792,
        ),
        (
            part(
                GROUPS,
                "\n        getStatus: () => {\n          const baseStatus",
                "\n        },\n",
            ),
            0x12b4_afda_7921_093d,
        ),
        (
            function(GROUPS, "loadProjectionGroupRevision"),
            0xe60b_ca98_6e5e_5477,
        ),
        (
            function(GROUPS, "parseProjectionGroupGeneration"),
            0x5739_38fd_79ff_03b5,
        ),
        (
            function(GROUPS, "refreshProjectionGroupStatuses"),
            0xe586_96e3_bb91_3feb,
        ),
        (
            function(GROUPS, "listProjectionGroupStatuses"),
            0xea2d_c24c_c252_36d7,
        ),
        (
            function(GROUPS, "sortProjectionGroups"),
            0xf2f3_5052_7d07_963e,
        ),
        (
            function(GROUPS, "summarizeProjectionReplayStatuses"),
            0x1991_832a_92a5_c4b6,
        ),
        (
            part(
                SUBSCRIPTIONS,
                "    updatedAt: string;\n  } = {\n    checkpointKey,",
                "\n  };\n",
            ),
            0x73e4_b19a_6c7e_57a4,
        ),
        (
            part(
                SUBSCRIPTIONS,
                "\n    refreshStatus: async ({ sourceHead = true } = {}) => {",
                "\n    },\n",
            ),
            0x249b_b11f_2216_7671,
        ),
        (
            function(SUBSCRIPTIONS, "getProjectionOperationTargets"),
            0x4724_b7a2_86f9_cfd0,
        ),
        (
            function(SUBSCRIPTIONS, "listProjectionBlockedStreamDetails"),
            0x0986_d999_5332_1fb6,
        ),
        (
            part(
                CHECKPOINTS,
                "const subscriptionCheckpointRecoveryJoinSql",
                "`;\n",
            ),
            0xf7a8_2340_b12d_15a3,
        ),
        (
            part(CHECKPOINTS, "const subscriptionAppliedSql", "`;\n"),
            0xa9bf_2283_7bd2_7286,
        ),
        (
            function(CHECKPOINTS, "loadSubscriptionCheckpointRecoveryState"),
            0x92b9_7c0e_f16a_e3ad,
        ),
        (
            function(CHECKPOINTS, "loadSubscriptionRecoveryState"),
            0x4d45_910c_39c2_aa26,
        ),
        (
            function(CHECKPOINTS, "parseSubscriptionCheckpointRecoveryState"),
            0x752c_24ae_e600_a5ec,
        ),
        (
            function(CHECKPOINTS, "loadProjectionErrorSummary"),
            0x8a17_b3b3_269b_0c82,
        ),
        (
            function(CHECKPOINTS, "calculateOutstandingEventCount"),
            0xf002_9e3d_8860_b64e,
        ),
        (
            function(CHECKPOINTS, "applyLagMetrics"),
            0x7a48_5e6d_57e5_54a3,
        ),
        (
            function(CHECKPOINTS, "deriveSubscriptionReplayState"),
            0xedfe_1580_5db8_37e3,
        ),
        (
            function(CHECKPOINTS, "readSourceHeadGlobalPosition"),
            0xd815_55e8_4365_6921,
        ),
        (
            part(STUCK, "const listBlockedStreamsSql", "`;\n"),
            0x9709_a65a_bdcd_d9c3,
        ),
        (
            part(STUCK, "const listPoisonEventsSql", "`;\n"),
            0x979b_6e67_a52b_35f1,
        ),
        (function(STUCK, "mapPoisonEventRow"), 0x9a79_2c3e_4c8a_f9ba),
        (
            function(STUCK, "mapBlockedStreamRow"),
            0x3c5f_6f45_fbcf_330e,
        ),
        (
            function(STUCK, "coerceProjectionKind"),
            0xb20b_ec72_3505_0b1d,
        ),
        (function(STUCK, "coerceFailureKind"), 0x0bac_04b7_5101_f398),
        (
            function(STUCK, "coerceOptionalPositiveInteger"),
            0x692b_8b6d_6bf5_95a5,
        ),
        (
            function(STUCK, "coerceDbGlobalPosition"),
            0xa2af_52a6_1187_4efd,
        ),
        (
            function(STUCK, "coerceDbStreamVersion"),
            0x730b_c227_e7e5_3752,
        ),
        (function(STUCK, "coerceDbCount"), 0x1391_aebb_3fee_9b1f),
        (function(EVENTS, "gapSafeHeadSql"), 0xa678_1540_a6b0_4b59),
        (
            function(TRIAGE, "deriveProjectionTriage"),
            0xc5bb_38a7_e16a_7956,
        ),
        (
            function(TRIAGE, "buildProjectionRepairQueue"),
            0x555a_b503_bbb5_fa64,
        ),
        (
            function(TRIAGE, "buildAttentionItems"),
            0x8404_8168_ed99_2c1c,
        ),
        (function(TRIAGE, "buildBlockedRows"), 0x0dc8_b874_0ebd_82cc),
        (
            function(TRIAGE, "splitProjectionKey"),
            0x8afe_2649_c91d_eddb,
        ),
        (function(TRIAGE, "operationTarget"), 0x219f_f4ae_a7d3_3795),
        (function(TRIAGE, "repairKindOrder"), 0x2d2c_7512_1fd2_29a3),
        (function(TRIAGE, "activeWorkerCount"), 0xddb8_9f8d_d003_5095),
        (function(TRIAGE, "staleWorkerCount"), 0x3aec_d97b_c926_1dfb),
        (function(TRIAGE, "stateSeverity"), 0xa8c5_a58b_d2c5_aea2),
        (
            function(TRIAGE, "readProjectionState"),
            0x54d4_f850_9f6d_8894,
        ),
        (function(TRIAGE, "readNumber"), 0x61c3_54b8_4fe4_d4d8),
        (function(TRIAGE, "readString"), 0xbb37_78b5_fbfe_e547),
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

/// A route the TypeScript gains must be moved here.
#[test]
fn every_route_is_here() {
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
        .filter_map(|rule| Some((rule, rule.path.strip_prefix("/api/platform/projections")?)))
        .map(|(rule, path)| {
            let path = if path.is_empty() { "/" } else { path };
            format!(
                "{} {}",
                rule.method,
                path.replace('{', ":").replace('}', "")
            )
        })
        .collect();
    assert_eq!(here, routes);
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

/// Two hosts that disagreed on what is the same work would do it twice, or not at all.
#[test]
fn both_runtimes_find_the_same_work_under_way() {
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let theirs = part(
        STORE,
        "const PENDING_PROJECTION_OPERATION_SQL = `SELECT ${PROJECTION_OPERATION_COLUMNS}",
        "`;\n",
    );
    let (_, theirs) = theirs
        .split_once("FROM platform_projection_operations")
        .unwrap();
    assert_eq!(words(theirs), words(PENDING));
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

/// It is written out here because the closure of the shared one cannot be held by a request.
#[test]
fn the_end_of_an_event_store_is_read_as_the_workers_read_it() {
    let shared = include_str!(
        "../../../../../../../infrastructure/event-core-postgres/native-read-model/src/lib.rs"
    );
    let shared = shared.replace('\r', "");
    assert!(shared.contains(END));
    let lock = shared.split_once("ADVISORY_LOCK_KEY: i64 = ").unwrap().1;
    let lock: String = lock.split(';').next().unwrap().replace('_', "");
    assert_eq!(lock.parse(), Ok(APPENDS));
}

#[test]
fn every_context_of_a_projection_is_read_and_no_other() {
    let groups = groups::GROUPS.iter();
    let named: BTreeSet<&str> = groups
        .flat_map(|group| {
            let sources = group.subscriptions.iter().map(|one| one.source.as_str());
            sources.chain([group.context.as_str()])
        })
        .collect();
    assert_eq!(named, READS.iter().copied().collect());
}

/// How long a reading is kept and waited for, and what a caller is told of one that failed.
#[test]
fn what_a_host_says_of_itself_is_the_same() {
    let millis = |name: &str| {
        let number = part(HEALTH, &format!("const {name} = "), ";\n");
        let (_, number) = number.split_once(" = ").unwrap();
        Duration::from_millis(number.replace('_', "").parse().unwrap())
    };
    assert_eq!(millis("READINESS_CHECK_CACHE_TTL_MS"), health::READY_KEPT);
    assert_eq!(
        millis("PROJECTION_STATUS_CACHE_TTL_MS"),
        health::REPLAY_KEPT
    );
    assert_eq!(millis("PROJECTION_STATUS_WAIT_MS"), health::PATIENCE);
    for (name, words) in [
        ("CHECK_FAILURE_MESSAGE", health::CHECK_FAILED),
        ("PROJECTION_STATUS_FAILURE_MESSAGE", health::REPLAY_FAILED),
        ("PROJECTION_STATUS_PENDING:", health::REPLAY_PENDING),
    ] {
        let told = part(HEALTH, &format!("const {name}"), ";\n");
        assert!(told.contains(&format!("\"{words}\"")), "{name}");
    }
    let checks = part(HOST, "    readinessChecks: [", "\n    ],\n");
    assert!(checks.contains(&format!("name: \"{}\"", health::CHECK)));
    let readiness = part(HEALTH, "function resolveReadiness(", "\n}\n");
    for words in [health::DRAINING, health::IS_DRAINING] {
        assert!(readiness.contains(&format!("\"{words}\"")), "{words}");
    }
}
