//! The TypeScript of what the policy console tells and sets. When one of the pinned parts changes, carry the change over, or
//! see that nothing here depends on it, and then take the hash the failure names.

use super::{CONSOLE, FUNCTION, LIMIT_WORDS, ROUTE, SERVICES, hash, part};
use crate::policy_console::{MOUNT, NO_DOCUMENT, NO_POLICY, OWNERS, REGISTRY, SCHEDULES};
use chase_sets_api_mounts::Access;
use chase_sets_policy_documents::governed::UNREADABLE;
use http::Method;

const APP: &str = include_str!("../../../../../../../deployables/platform-api/src/app.ts");
const QUERIES: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");

#[test]
fn the_typescript_of_the_console_is_the_one_this_follows() {
    let pins = [
        (
            CONSOLE,
            "function requireAccess(",
            FUNCTION,
            0x9b23_c67b_a40b_8c56,
        ),
        (
            CONSOLE,
            "function findEntry(",
            FUNCTION,
            0xcd7b_079e_73ee_56c8,
        ),
        (
            CONSOLE,
            "  app.get(\"/\", async (c) => {",
            ROUTE,
            0x942d_0212_6501_eb8b,
        ),
        (
            CONSOLE,
            "  app.get(\"/:policyKey\", async (c) => {",
            ROUTE,
            0x8e4d_2998_495a_18bb,
        ),
        (
            CONSOLE,
            "  app.get(\"/:policyKey/documents/:documentId\", async (c) => {",
            ROUTE,
            0xefc7_606b_0680_ac79,
        ),
        (
            CONSOLE,
            "function requestBody(",
            FUNCTION,
            0xcf13_6a24_01e7_4b7a,
        ),
        (
            CONSOLE,
            "  app.post(\"/:policyKey/revisions\", async (c) => {",
            ROUTE,
            0x6c99_e56c_38f0_3112,
        ),
        (
            CONSOLE,
            "async function findUnreadableDocumentInEffect(",
            FUNCTION,
            0xf885_56bf_c505_2095,
        ),
        (
            CONSOLE,
            "async function createScheduledOrImmediateRevision(",
            FUNCTION,
            0x965b_288d_a051_a7c4,
        ),
        (
            CONSOLE,
            "async function loadOverview(",
            FUNCTION,
            0xe9cc_e5cc_7bbd_5ed2,
        ),
        (
            QUERIES,
            "const policyDocumentColumns = `",
            "`;\n",
            0x2bcf_d041_8989_da2b,
        ),
        (
            QUERIES,
            "function timestampToIso(",
            FUNCTION,
            0xfb08_6691_7f05_b37d,
        ),
        (
            QUERIES,
            "function optionalTimestampToIso(",
            FUNCTION,
            0x83c5_5d4d_76e4_ef7c,
        ),
        (
            QUERIES,
            "function normalizeActivePolicyDocumentRow(",
            FUNCTION,
            0x12f3_783c_0c97_290f,
        ),
        (
            QUERIES,
            "export async function listActivePolicyDocuments(",
            FUNCTION,
            0xb3fb_1f97_1f82_6e34,
        ),
        (
            QUERIES,
            "export async function getPolicyDocument(",
            FUNCTION,
            0xc6f6_a3b6_71d9_be27,
        ),
        (
            QUERIES,
            "export async function listPolicyDocumentHistory(",
            FUNCTION,
            0xb06d_ce62_42da_c76c,
        ),
        (
            QUERIES,
            "export async function listPolicyRegistry(",
            FUNCTION,
            0xf634_0505_e31c_4bc8,
        ),
        (
            QUERIES,
            "function withIsoTimes<",
            FUNCTION,
            0xf790_3745_3d7d_37f6,
        ),
        (
            SERVICES,
            "  const policyConsoleEntries: readonly PolicyConsoleEntry[] = [",
            "\n  ];\n",
            0x4fe8_1060_e639_3f34,
        ),
    ];
    let moved: Vec<_> = pins
        .into_iter()
        .filter_map(|(source, from, to, pin)| {
            let now = hash(&part(source, from, to));
            (now != pin).then(|| format!("{from} {now:#018x}"))
        })
        .collect();
    assert_eq!(moved, [""; 0]);
    assert!(QUERIES.replace('\r', "").contains(REGISTRY));
}

#[test]
fn the_console_uses_the_same_words() {
    for (key, words) in [
        ("policy.not.found", NO_POLICY),
        ("document.not.found", NO_DOCUMENT),
        ("authentication.required", "Authentication required."),
        ("forbidden", "Forbidden."),
    ] {
        let entry =
            format!("\"platformOperations.features.policyConsole.api.route.{key}\": \"{words}\",");
        assert!(LIMIT_WORDS.contains(&entry), "{key}");
    }
    assert!(CONSOLE.contains(&format!("\"{UNREADABLE}\"")));
    let schedules = format!("export const COMMERCIAL_TERMS_SCHEDULES_HREF = \"{SCHEDULES}\";");
    assert!(CONSOLE.contains(&schedules));
}

/// Every change of the console is here, for whoever the TypeScript lets make it.
#[test]
fn the_changes_of_the_console_are_the_same() {
    let changes = ["post", "put", "patch", "delete", "on", "all"];
    let starts = changes.map(|how| format!("  app.{how}(\""));
    let offered: Vec<&str> = starts
        .iter()
        .flat_map(|start| CONSOLE.split(start.as_str()).skip(1))
        .filter_map(|rest| rest.split('"').next())
        .collect();
    assert_eq!(offered, ["/:policyKey/revisions"]);
    let mut here = MOUNT.rules.iter().filter(|rule| rule.method != Method::GET);
    let rule = here.next().unwrap();
    assert!(here.next().is_none());
    assert_eq!(rule.method, Method::POST);
    let path = offered[0].replace(":policyKey", "{policyKey}");
    assert!(rule.path.ends_with(&path), "{}", rule.path);
    let Access::Permission(permission) = rule.access else {
        panic!("anybody may set a policy");
    };
    let route = part(CONSOLE, "  app.post(\"", ROUTE);
    assert!(route.contains(&format!("requireAccess(c, \"{permission}\")")));
}

/// The composition root says which contexts have policies in the console, and in which order after its own.
#[test]
fn the_policies_of_the_same_contexts_are_told() {
    let sources = part(
        APP,
        "  const policyConsoleCrossContextSources = [",
        "\n  ].filter(",
    );
    let named = sources.split("runtime?.services").skip(1).map(|rest| {
        let name = rest.trim_start_matches(['.', '[', '"']);
        let end = name.find(|c: char| !c.is_ascii_lowercase() && c != '-');
        &name[..end.unwrap()]
    });
    let named: Vec<_> = [crate::NAME].into_iter().chain(named).collect();
    assert_eq!(named, OWNERS);
}
