//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT,
    routes::{NO_PAGE, NO_SETTING, UNSAID},
};
use chase_sets_api_mounts::Refusals;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const SERVICES: &str = include_str!("../../services.ts");
const PREFERENCES: &str = include_str!("../../../../preferences/domain/preferences.ts");
const FEED: &str = include_str!("../../../../../../../infrastructure/web-notifications/index.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const WORKERS: &str = include_str!("../../../../../tests/worker-graph.contract.json");
const CENTER_WORDS: &str = include_str!("../../../ui/localization/locales/en.ts");
const PREFERENCE_WORDS: &str =
    include_str!("../../../../preferences/ui/localization/locales/en.ts");

/// Where the routes a provider calls begin, which this crate leaves alone.
const PROVIDERS: &str = "\nexport function buildNotificationsProviderWebhookApi(";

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
            part(API, "const defaultFeedSnapshotQuery", PROVIDERS),
            0xdc34_705e_1cc2_d8c6,
        ),
        (
            part(
                SERVICES,
                "function createPostgresNotificationPreferenceStore(",
                "\n}\n",
            ),
            0x16e6_52e6_dcf5_76c9,
        ),
        (
            part(
                PREFERENCES,
                "export const defaultNotificationPreferences",
                ";\n",
            ),
            0xb5c3_21eb_9388_e4e6,
        ),
        (
            part(
                PREFERENCES,
                "export function isNotificationPreferenceKey(",
                "\n}\n",
            ),
            0x797d_651b_2d46_444f,
        ),
        (
            part(
                FEED,
                "export function createPostgresWebNotificationFeed(",
                "\nfunction assertWebChannel(",
            ),
            0xcb0f_df6d_5ce9_2121,
        ),
        (
            part(
                FEED,
                "function rowToWebNotificationFeedItem(",
                "\nfunction assertSqlIdentifier(",
            ),
            0x5387_b229_a9b9_45ec,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// A route that `api.ts` gains must be moved here, or be left to TypeScript on purpose.
#[test]
fn every_route_is_here_except_those_a_provider_calls() {
    let context = json(CONTEXT_JSON);
    let [accounts, providers] = list(&context["apiMounts"]) else {
        panic!("two mounts");
    };
    let routes = |text: &str, mount: &Value| -> BTreeSet<String> {
        let mount = mount["mountPath"].as_str().unwrap();
        let named = text.split("\n  app.").skip(1).map(|route| {
            let (method, rest) = route.split_once("(\"").unwrap();
            let (path, _) = rest.split_once('"').unwrap();
            format!("{} {mount}{path}", method.to_uppercase())
        });
        named.collect()
    };
    let api = API.replace('\r', "");
    let (for_accounts, for_providers) = api.split_once(PROVIDERS).unwrap();
    let rules = CONTEXT.mount.rules.iter();
    let here: BTreeSet<String> = rules
        .map(|rule| {
            let path = rule.path.replace('{', ":").replace('}', "");
            format!("{} {path}", rule.method)
        })
        .collect();
    assert_eq!(routes(for_accounts, accounts), here);
    let left = [
        "POST /api/notifications/provider/email/webhooks",
        "POST /api/notifications/provider/mobile-messaging/webhooks",
    ];
    assert_eq!(
        routes(for_providers, providers),
        left.map(String::from).into()
    );
}

/// What a read can wait for is what the workers run for the context. None of it is applied inside
/// a request, which this host could not do.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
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

/// The context names no tables a read depends on, so each read waits for every projection.
#[test]
fn no_read_has_tables_of_its_own_to_wait_for() {
    for mount in list(&json(CONTEXT_JSON)["apiMounts"]) {
        assert_eq!(mount["readFreshnessRoutes"], Value::Null);
    }
}

#[test]
fn a_caller_who_is_refused_reads_the_same_words() {
    let said = |words: &str, key: &str| part(words, &format!("\"{key}\": \""), "\",\n");
    for rule in CONTEXT.mount.rules {
        let Refusals {
            signed_out: Some(signed_out),
            forbidden: Some(forbidden),
        } = rule.refusals
        else {
            panic!("{} has no words", rule.path);
        };
        for (key, told) in [
            ("notifications.api.authentication.required", signed_out),
            ("notifications.api.forbidden", forbidden),
        ] {
            assert_eq!(said(CENTER_WORDS, key), format!("\"{key}\": \"{told}"));
        }
    }
    for (words, key, told) in [
        (CENTER_WORDS, "notifications.api.page.invalid", NO_PAGE),
        (
            PREFERENCE_WORDS,
            "notifications.api.preference.invalid",
            NO_SETTING,
        ),
        (
            PREFERENCE_WORDS,
            "notifications.api.preference.unreadable",
            UNSAID,
        ),
    ] {
        assert_eq!(said(words, key), format!("\"{key}\": \"{told}"));
    }
}
