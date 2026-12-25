//! The TypeScript this crate follows, and what the context says about itself. When a pinned file
//! changes, carry the change over, or see that nothing here depends on it, and then take the hash the
//! failure names.

use crate::CONTEXT;
use chase_sets_api_mounts::Waits;
use http::Method;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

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
            "saved-lists/api/route.ts",
            include_str!("../../route.ts"),
            0x0598_34b7_d051_8edf,
        ),
        (
            "saved-lists/api/query-route.ts",
            include_str!("../../query-route.ts"),
            0x725d_965f_91d3_7ac4,
        ),
        (
            "saved-lists/api/recovery-route.ts",
            include_str!("../../recovery-route.ts"),
            0x2766_e90c_2a35_9049,
        ),
        (
            "saved-lists/api/runtime.ts",
            include_str!("../../runtime.ts"),
            0x6873_0ec3_bf0a_2024,
        ),
        (
            "saved-lists/api/discovery-runtime.ts",
            include_str!("../../discovery-runtime.ts"),
            0x26da_fc67_b929_79ce,
        ),
        (
            "saved-lists/api/recovery-runtime.ts",
            include_str!("../../recovery-runtime.ts"),
            0xb3fa_34d4_ed69_4a08,
        ),
        (
            "saved-lists/api/account-access.ts",
            include_str!("../../account-access.ts"),
            0x4230_5f5a_44c6_f371,
        ),
        (
            "saved-lists/api/request-errors.ts",
            include_str!("../../request-errors.ts"),
            0x1a46_021b_556a_a000,
        ),
        (
            "saved-lists/api/analytics-telemetry.ts",
            include_str!("../../analytics-telemetry.ts"),
            0x068a_15a3_b13c_9f81,
        ),
        (
            "saved-lists/api/anonymous-owner.ts",
            include_str!("../../anonymous-owner.ts"),
            0x01e2_7a5b_5c16_f6e9,
        ),
        (
            "saved-lists/api/localization/locales/en.ts",
            include_str!("../../localization/locales/en.ts"),
            0x8ba3_694a_e232_d1a8,
        ),
        (
            "saved-lists/domain/domain.ts",
            include_str!("../../../domain/domain.ts"),
            0xdd4a_ee5f_5bf9_910c,
        ),
        (
            "saved-lists/domain/contracts.ts",
            include_str!("../../../domain/contracts.ts"),
            0x67fa_59ad_4c11_e82d,
        ),
        (
            "saved-lists/domain/codec.ts",
            include_str!("../../../domain/codec.ts"),
            0x7138_8927_236c_f484,
        ),
        (
            "saved-lists/read-model/queries.ts",
            include_str!("../../../read-model/queries.ts"),
            0xe084_f23c_c96c_a85d,
        ),
        (
            "saved-lists/read-model/picker-queries.ts",
            include_str!("../../../read-model/picker-queries.ts"),
            0x397d_ca4e_a88a_50c5,
        ),
        (
            "saved-lists/read-model/anonymous-owner-activation.ts",
            include_str!("../../../read-model/anonymous-owner-activation.ts"),
            0xb722_b331_4fc0_d696,
        ),
        (
            "saved-list-valuation/api/route.ts",
            include_str!("../../../../saved-list-valuation/api/route.ts"),
            0x56ce_508c_c563_3c26,
        ),
        (
            "saved-list-valuation/api/runtime.ts",
            include_str!("../../../../saved-list-valuation/api/runtime.ts"),
            0xc42b_3e9d_c1d8_b98b,
        ),
        (
            "saved-list-valuation/api/localization/locales/en.ts",
            include_str!("../../../../saved-list-valuation/api/localization/locales/en.ts"),
            0x7809_fbf3_4451_fe41,
        ),
        (
            "saved-list-valuation/domain/valuation.ts",
            include_str!("../../../../saved-list-valuation/domain/valuation.ts"),
            0xcb68_3f7a_f96e_46de,
        ),
        (
            "saved-list-valuation/read-model/queries.ts",
            include_str!("../../../../saved-list-valuation/read-model/queries.ts"),
            0x29d2_ce85_568e_fbd4,
        ),
        (
            "api.ts",
            include_str!("../../../../../api.ts"),
            0xffef_1919_b260_4190,
        ),
        (
            "support/runtime-support/api-auth.ts",
            include_str!("../../../../../support/runtime-support/api-auth.ts"),
            0xbb75_4841_24c1_6ab4,
        ),
        (
            "contracts/market-estimate-display/index.ts",
            include_str!("../../../../../../../contracts/market-estimate-display/index.ts"),
            0xf653_1396_c24b_e038,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .map(|(name, text, pin)| (name, hash(&text.replace('\r', "")), *pin))
        .filter(|(_, hash, pin)| hash != pin)
        .map(|(name, hash, _)| format!("{hash:#018x} {name}"))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context. None of it is applied inside
/// a request, which this host could not do.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ));
    let run: BTreeSet<[&str; 4]> = list(&graph["runners"])
        .iter()
        .map(|runner| {
            assert_eq!(runner["handlerKind"], "projection");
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

/// A read waits for the tables `context.json` names for it, and one it does not name waits for
/// every projection.
#[test]
fn a_read_waits_for_the_tables_the_context_names() {
    let context = json(include_str!("../../../../../context.json"));
    let filled_by = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    let [mount] = list(&context["apiMounts"]) else {
        panic!("one mount");
    };
    let named: BTreeMap<String, BTreeSet<&str>> = list(&mount["readFreshnessRoutes"])
        .iter()
        .map(|route| {
            let [base, path] =
                [&mount["mountPath"], &route["routePath"]].map(|it| it.as_str().unwrap());
            let tables = list(&route["dependencies"]).iter();
            let projections = tables.map(|table| filled_by(&table["readModelTable"]));
            let path = format!("{base}{path}").replace(":listId", "{listId}");
            (path, projections.collect())
        })
        .collect();
    let reads = CONTEXT.mount.rules.iter();
    let waits: BTreeMap<String, BTreeSet<&str>> = reads
        .filter(|rule| rule.method == Method::GET && rule.waits != Waits::All)
        .map(|rule| match &rule.waits {
            Waits::On(projections) => (rule.path.into(), projections.iter().copied().collect()),
            _ => panic!("{} waits for nothing", rule.path),
        })
        .collect();
    assert_eq!(waits, named);
}

/// The event store here sends no wake, so this context's appends must not be expected to.
#[test]
fn nobody_is_woken_by_an_append() {
    let entry = include_str!(
        "../../../../../../../infrastructure/platform-runtime/source-context-wake-registry/collections.ts"
    );
    assert!(entry.contains("rolloutState: \"not-eligible\""));
}
