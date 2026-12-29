//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, FORBIDDEN, SIGNED_OUT, accounts, addresses, api_keys, cohort, consents, hub,
    invitations, memberships, preferences, users,
};
use chase_sets_api_mounts::{Access, PLATFORM_ADMIN, Waits};
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../../../../api.ts");
const ACCOUNT_ROUTES: &str = include_str!("../../route.ts");
const ACCOUNT_RUNTIME: &str = include_str!("../../runtime.ts");
const ACCOUNT_DOMAIN: &str = include_str!("../../../domain/domain.ts");
const ACCOUNT_QUERIES: &str = include_str!("../../../read-model/queries.ts");
const ACCOUNT_SCHEMA: &str = include_str!("../../../read-model/schema.ts");
const REPORT_ROUTES: &str = include_str!("../../../../account-profile-reports/api/route.ts");
const HUB_ROUTES: &str = include_str!("../../../../access-hub/api/route.ts");
const HUB_RUNTIME: &str = include_str!("../../../../access-hub/api/runtime.ts");
const HUB_QUERIES: &str = include_str!("../../../../access-hub/read-model/queries.ts");
const CAPABILITY_ROUTES: &str = include_str!("../../../../account-capabilities/api/route.ts");
const KEY_ROUTES: &str = include_str!("../../../../api-keys/api/route.ts");
const KEY_QUERIES: &str = include_str!("../../../../api-keys/read-model/queries.ts");
const KEY_SCHEMA: &str = include_str!("../../../../api-keys/read-model/schema.ts");
const CONSENT_ROUTES: &str = include_str!("../../../../consents/api/route.ts");
const CONSENT_QUERIES: &str = include_str!("../../../../consents/read-model/queries.ts");
const CONSENT_SCHEMA: &str = include_str!("../../../../consents/read-model/schema.ts");
const ACTIVATION_ROUTES: &str =
    include_str!("../../../../consents/api/consent-activation-route.ts");
const TERMS_ROUTES: &str = include_str!("../../../../consents/api/terms-route.ts");
const COHORT_DOMAIN: &str = include_str!("../../../../founders-cohort/domain/domain.ts");
const COHORT_QUERIES: &str = include_str!("../../../../founders-cohort/read-model/queries.ts");
const INVITATION_ROUTES: &str = include_str!("../../../../invitations/api/route.ts");
const INVITATION_RUNTIME: &str = include_str!("../../../../invitations/api/runtime.ts");
const INVITATION_DOMAIN: &str = include_str!("../../../../invitations/domain/domain.ts");
const INVITATION_QUERIES: &str = include_str!("../../../../invitations/read-model/queries.ts");
const INVITATION_SCHEMA: &str = include_str!("../../../../invitations/read-model/schema.ts");
const MEMBERSHIP_ROUTES: &str = include_str!("../../../../memberships/api/route.ts");
const MEMBERSHIP_READER: &str = include_str!("../../../../memberships/api/reader.ts");
const MEMBERSHIP_RUNTIME: &str = include_str!("../../../../memberships/api/runtime.ts");
const MEMBERSHIP_DOMAIN: &str = include_str!("../../../../memberships/domain/domain.ts");
const MEMBERSHIP_QUERIES: &str = include_str!("../../../../memberships/read-model/queries.ts");
const MEMBERSHIP_SCHEMA: &str = include_str!("../../../../memberships/read-model/schema.ts");
const PREFERENCE_ROUTES: &str = include_str!("../../../../preferences/api/route.ts");
const PREFERENCE_DOMAIN: &str = include_str!("../../../../preferences/domain/domain.ts");
const PREFERENCE_QUERIES: &str = include_str!("../../../../preferences/read-model/queries.ts");
const PREFERENCE_SCHEMA: &str = include_str!("../../../../preferences/read-model/schema.ts");
const ADDRESS_ROUTES: &str = include_str!("../../../../shipping-addresses/api/route.ts");
const ADDRESS_QUERIES: &str = include_str!("../../../../shipping-addresses/read-model/queries.ts");
const ADDRESS_SCHEMA: &str = include_str!("../../../../shipping-addresses/read-model/schema.ts");
const USER_ROUTES: &str = include_str!("../../../../users/api/route.ts");
const USER_RUNTIME: &str = include_str!("../../../../users/api/runtime.ts");
const USER_DOMAIN: &str = include_str!("../../../../users/domain/domain.ts");
const USER_QUERIES: &str = include_str!("../../../../users/read-model/queries.ts");
const USER_SCHEMA: &str = include_str!("../../../../users/read-model/schema.ts");
const SHOWN: &str = include_str!("../../../../../support/shell-support/current-actor-display.ts");
const COMMON: &str = include_str!("../../../../../support/runtime-support/common.ts");
const LISTS: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/list-query.ts");
const IDS: &str = include_str!("../../../../../../../contracts/http/typed-id.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/identity.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const WORKERS: &str = include_str!("../../../../../tests/worker-graph.contract.json");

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
    let pins = [
        (
            API,
            "function requirePermission(",
            "\n}\n",
            0x55aa_dc3e_c84b_0a58,
        ),
        (
            API,
            "async function getCurrentActorMembershipDisplay(",
            "\n}\n",
            0xb9aa_4a18_9b54_f5e3,
        ),
        (
            API,
            "  app.get(\"/current-actor-display\", async (c) => {",
            "\n  });\n",
            0xfb55_53c2_503d_c5d0,
        ),
        (
            API,
            "  app.get(\"/founders-cohort\", ",
            "\n",
            0x3ba1_2325_083c_4c81,
        ),
        (
            SHOWN,
            "export function buildCurrentActorDisplay(",
            "",
            0xe14d_d227_d036_d87f,
        ),
        (
            ACCOUNT_ROUTES,
            "function canManageAccount(",
            "\n}\n",
            0xb28f_d0e2_a790_b041,
        ),
        (
            ACCOUNT_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xb1f1_6c10_739c_03cc,
        ),
        (
            ACCOUNT_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x27b8_bfaa_e47d_17a4,
        ),
        (
            ACCOUNT_RUNTIME,
            "function accountRowFromState(",
            "\n}\n",
            0x82bc_7322_49e9_b738,
        ),
        (
            ACCOUNT_RUNTIME,
            "    getAccountForRead: async (",
            "\n    },\n",
            0x8387_6470_ad38_1485,
        ),
        (
            ACCOUNT_QUERIES,
            "export const accountPublicColumns =",
            "",
            0x849b_f734_5248_beb1,
        ),
        (LISTS, "const defaultListLimit =", "", 0x2fc0_8bfd_251e_2a6d),
        (
            IDS,
            "export function parseTypedIdBoundary<",
            "\n}\n",
            0x6848_9291_50d0_3423,
        ),
        (
            ADDRESS_ROUTES,
            "function canAccessAccount(",
            "\n}\n",
            0xd58e_01cf_a26c_6c93,
        ),
        (
            ADDRESS_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xa157_492d_4977_87fe,
        ),
        (
            ADDRESS_QUERIES,
            "export async function listShippingAddresses(",
            "\n}\n",
            0x861b_c98f_2f25_44da,
        ),
        (
            COHORT_QUERIES,
            "export async function getFoundersCohortCount(",
            "\n}\n",
            0xd861_d079_1a51_c635,
        ),
        (
            CONSENT_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x7263_5d82_1c20_aef6,
        ),
        (
            CONSENT_QUERIES,
            "export async function listConsents(",
            "\n}\n",
            0x639b_fbb9_d67f_c03a,
        ),
        (
            INVITATION_ROUTES,
            "function canManageInvitation(",
            "\n}\n",
            0x30cb_c07c_863e_56e6,
        ),
        (
            INVITATION_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x4186_65d8_027c_4616,
        ),
        (
            INVITATION_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0xf151_f737_3854_9ad2,
        ),
        (
            INVITATION_RUNTIME,
            "function invitationRowFromState(",
            "\n}\n",
            0x5789_c2d1_13e2_300a,
        ),
        (
            INVITATION_RUNTIME,
            "    getInvitationForRead: async (",
            "\n    },\n",
            0xa9c0_b050_368d_d785,
        ),
        (
            INVITATION_DOMAIN,
            "export const evolveInvitation:",
            "\n};\n",
            0x9c6c_bbe4_4164_c98c,
        ),
        (
            INVITATION_QUERIES,
            "export async function listInvitations(",
            "\n}\n",
            0xee41_f3bc_762b_a07e,
        ),
        (
            INVITATION_QUERIES,
            "export async function getInvitation(",
            "\n}\n",
            0xb94b_9dda_b137_1bd5,
        ),
        (
            MEMBERSHIP_ROUTES,
            "function canManageMembership(",
            "\n}\n",
            0x407d_2958_8488_f120,
        ),
        (
            MEMBERSHIP_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xa001_8e6f_fc1e_a57c,
        ),
        (
            MEMBERSHIP_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0xbab6_1b24_4a87_4789,
        ),
        (
            MEMBERSHIP_READER,
            "export function membershipReader(",
            "\n}\n",
            0x8580_2830_0912_e8b6,
        ),
        (
            MEMBERSHIP_READER,
            "export function membershipForReader(",
            "\n}\n",
            0xec3c_e8a1_780a_7902,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export function withholdMemberContacts<",
            "\n}\n",
            0x7940_f386_3d0c_26be,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export function seesFormerMembers(",
            "\n}\n",
            0x47e7_957c_d50f_9c77,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export async function listMemberships(",
            "\n}\n",
            0x2ca0_0f8f_ae91_f42c,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export async function getMembership(",
            "\n}\n",
            0x19e1_2f43_19f0_604e,
        ),
        (
            MEMBERSHIP_RUNTIME,
            "    getMembershipState: async (",
            "\n    },\n",
            0x1f5d_120a_8dc4_8ab1,
        ),
        (
            MEMBERSHIP_DOMAIN,
            "export const evolveMembership:",
            "\n};\n",
            0x7674_9314_1304_b6d9,
        ),
        (
            MEMBERSHIP_QUERIES,
            "export async function getActiveMembershipForUserAccount(",
            "\n}\n",
            0x2872_fe14_bb15_9328,
        ),
        (
            PREFERENCE_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x52ea_a510_45c7_1864,
        ),
        (
            PREFERENCE_QUERIES,
            "export async function getUserPreferences(",
            "\n}\n",
            0xa573_1896_79dd_6cf5,
        ),
        (
            USER_ROUTES,
            "function canManageUser(",
            "\n}\n",
            0x3bbf_dc2f_b9dc_6812,
        ),
        (
            USER_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x40c3_1ea5_212a_d52d,
        ),
        (
            USER_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x9b6c_a61b_075a_d6af,
        ),
        (
            USER_QUERIES,
            "export async function listUsers(",
            "\n}\n",
            0x636d_61bd_ae1b_bf78,
        ),
        (
            USER_RUNTIME,
            "    getUserState: async (",
            "\n    },\n",
            0x4cd1_5237_2f1a_277f,
        ),
        (
            USER_DOMAIN,
            "export const evolveUser:",
            "\n};\n",
            0xb664_1607_41cb_47c5,
        ),
        (
            USER_QUERIES,
            "export async function getUser(",
            "\n}\n",
            0x0b7e_2cb5_5321_bddd,
        ),
        (
            HUB_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x8d1e_3912_b410_f8da,
        ),
        (
            HUB_ROUTES,
            "  app.get(\"/accounts/:accountId\", async (c) => {",
            "\n  });\n",
            0x4fc1_0750_ee61_b3b9,
        ),
        (
            HUB_ROUTES,
            "  app.get(\"/users/:userId/account\", async (c) => {",
            "\n  });\n",
            0x9e6f_f509_c231_d86a,
        ),
        (
            HUB_RUNTIME,
            "const MAX_FOCUS_ID_LENGTH =",
            "",
            0xdb6a_43e1_0df7_244e,
        ),
        (
            HUB_QUERIES,
            "const attentionLimit =",
            "",
            0x58ad_173e_bcde_4927,
        ),
        (
            KEY_ROUTES,
            "function canManageApiKey(",
            "\n}\n",
            0xcdbe_470a_8f5f_3f90,
        ),
        (
            KEY_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x3187_70d9_1aae_d155,
        ),
        (
            KEY_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0xd262_5d8d_2081_8d9e,
        ),
        (
            KEY_QUERIES,
            "export async function listApiKeys(",
            "",
            0x452d_0937_361a_21a2,
        ),
    ];
    let moved: Vec<String> = pins
        .iter()
        .filter_map(|&(source, from, to, pin)| {
            let now = hash(&part(source, from, to));
            (now != pin).then(|| format!("{pin:#x} {from} {now:#018x}"))
        })
        .collect();
    assert_eq!(moved, [""; 0]);
}

const BASE: &str = "/api/identity";
const PUBLIC: &str = "/api/public/identity";

/// Between services, about credentials, or proved from streams and what this release was built with.
const LEFT: [&str; 4] = [
    "/api/identity/account-management/attempts",
    "/api/identity/consents/terms-of-service",
    "/api/identity/internal/auth/registration-consent",
    "/api/identity/internal/auth/users/{id}/contact-proof",
];

/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 13] = [
    ("accountProfileReportRoutes", REPORT_ROUTES),
    ("accessHubRoutes", HUB_ROUTES),
    ("accountRoutes", ACCOUNT_ROUTES),
    ("shippingAddressRoutes", ADDRESS_ROUTES),
    ("userRoutes", USER_ROUTES),
    ("membershipRoutes", MEMBERSHIP_ROUTES),
    ("invitationRoutes", INVITATION_ROUTES),
    ("apiKeyRoutes", KEY_ROUTES),
    ("consentRoutes", CONSENT_ROUTES),
    ("consentActivationRoutes", ACTIVATION_ROUTES),
    ("accountCapabilityRoutes", CAPABILITY_ROUTES),
    ("termsOfServiceConsentRoutes", TERMS_ROUTES),
    ("userPreferencesRoutes", PREFERENCE_ROUTES),
];

/// The paths some code registers a `GET` for, with its parameters as a rule writes them.
fn reads(under: &str, code: &str) -> Vec<String> {
    // Another way to register a route would go unseen.
    for unseen in ["app.on(", "app.all(", ".basePath(", "app\n    .get("] {
        assert!(!code.contains(unseen), "{under} {unseen}");
    }
    let registered = code.split("app.get(").skip(1);
    registered
        .map(|rest| {
            let path = format!("{under}{}", rest.split('"').nth(1).unwrap());
            let segments = path.trim_end_matches('/').split('/');
            let segments = segments.map(|segment| match segment.strip_prefix(':') {
                Some(name) => format!("{{{name}}}"),
                None => segment.to_owned(),
            });
            segments.collect::<Vec<_>>().join("/")
        })
        .collect()
}

/// A read the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_read_is_here_or_left_on_purpose() {
    let api = part(API, "export function buildIdentityApi(", "\n}\n");
    let public = part(API, "export function buildIdentityPublicApi(", "\n}\n");
    assert!(!public.contains("app.route("));
    let mut offered = reads(BASE, &api);
    offered.extend(reads(PUBLIC, &public));
    let mounts: String = api.split_whitespace().collect();
    let mut mounted = Vec::new();
    for route in mounts.split("app.route(\"").skip(1) {
        let (under, rest) = route.split_once("\",").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        let mut parts = PARTS.iter();
        let (_, source) = parts
            .find(|(name, _)| *name == function)
            .unwrap_or_else(|| panic!("{function} is not known here"));
        let code = part(source, &format!("export function {function}("), "\n}\n");
        offered.extend(reads(&format!("{BASE}{under}"), &code));
        mounted.push(function);
    }
    assert_eq!(mounted, PARTS.map(|(name, _)| name));
    offered.sort_unstable();
    let mount = CONTEXT.mount;
    for left in LEFT {
        let mut rules = mount.rules.iter();
        assert!(!rules.any(|rule| takes(rule.path, left)), "{left}");
    }
    let here = mount.rules.iter().map(|rule| {
        assert_eq!(rule.method, Method::GET);
        rule.path
    });
    let mut here: Vec<&str> = here.chain(LEFT).collect();
    here.sort_unstable();
    assert_eq!(here, offered);
}

/// Whether a path is one a pattern stands for, whose parameters begin with a brace or a colon.
fn takes(pattern: &str, path: &str) -> bool {
    let (wanted, given) = (pattern.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(['{', ':']) || wanted == given)
}

/// The columns a table is created with, in their order.
fn created(schema: &str, table: &str) -> Vec<String> {
    let table = part(schema, &format!("TABLE IF NOT EXISTS {table} (\n"), "\n);");
    let columns = table.lines().skip(1);
    let columns = columns.map(|line| line.split_whitespace().next().unwrap().to_owned());
    columns.collect()
}

/// These answers are personal. A column a table gains is told only once somebody has said so here.
#[test]
fn every_column_is_told_or_kept_back_on_purpose() {
    let told = |columns: &str| -> Vec<String> { columns.split(", ").map(str::to_owned).collect() };
    // Of a list that joins others, what comes from its own table.
    let own = |columns: &str, table: &str| -> Vec<String> {
        let columns = columns.split(", ");
        let columns = columns.filter_map(|it| it.strip_prefix(table)?.strip_prefix('.'));
        columns.map(str::to_owned).collect()
    };
    let (consents, _) = consents::CONSENTS.columns.split_once(", EXISTS").unwrap();
    for (schema, table, told, kept) in [
        (
            ACCOUNT_SCHEMA,
            "identity_accounts",
            told(accounts::COLUMNS),
            &[
                "last_enforcement_action_id",
                "last_enforcement_reason",
                "last_enforcement_reference",
                "last_enforcement_at",
                "last_global_position",
            ][..],
        ),
        (
            ADDRESS_SCHEMA,
            "identity_shipping_addresses",
            told(addresses::COLUMNS),
            &[],
        ),
        (CONSENT_SCHEMA, "identity_consents", told(consents), &[]),
        (
            INVITATION_SCHEMA,
            "identity_invitations",
            own(invitations::INVITATIONS.columns, "invitations"),
            &[],
        ),
        (
            MEMBERSHIP_SCHEMA,
            "identity_memberships",
            own(memberships::MEMBERSHIPS.columns, "memberships"),
            &[],
        ),
        (
            KEY_SCHEMA,
            "identity_api_keys",
            own(api_keys::KEYS.columns, "api_keys"),
            &[],
        ),
        (USER_SCHEMA, "identity_users", told(users::COLUMNS), &[]),
        (
            PREFERENCE_SCHEMA,
            "identity_user_preferences",
            told("user_id, color_mode, density, reduced_motion, locale, time_zone"),
            &["updated_at"],
        ),
    ] {
        let mut created = created(schema, table);
        created.retain(|column| !kept.contains(&column.as_str()));
        assert_eq!(told, created, "{table}");
    }
}

/// The columns of a key are all that is told of one, and an event of the hub is known by its name, whom and
/// when. No statement here gets to what proves a key.
#[test]
fn what_proves_a_key_is_never_read() {
    assert_eq!(
        api_keys::KEYS.columns.split(", ").collect::<Vec<_>>(),
        [
            "api_keys.api_key_id",
            "api_keys.user_id",
            "users.display_name AS user_display_name",
            "users.primary_email AS user_primary_email",
            "api_keys.name",
            "api_keys.key_prefix",
            "api_keys.status",
            "api_keys.last_used_at",
            "api_keys.updated_at",
        ]
    );
    assert_eq!(
        hub::EVENT,
        "event_id, stream_id, event_type, performed_by_user_id, recorded_at"
    );
    let code = |source: &'static str| {
        let lines = source.lines();
        lines.filter(|line| !line.trim_start().starts_with("//"))
    };
    for source in [include_str!("api_keys.rs"), include_str!("hub.rs")] {
        for line in code(source) {
            for word in ["payload", "secret", "hash", "verifier", "SELECT *", ".*"] {
                assert!(!line.contains(word), "{line}");
            }
        }
    }
    // The other reads of streams are of accounts, users, memberships and invitations.
    for line in code(include_str!("history.rs")) {
        assert!(!line.contains("api-key"), "{line}");
    }
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, its reactions included. None of
/// it is applied inside a request, which this host could not do. Their order is the one
/// `sortProjectionGroups` gives them, in which an answer names those that are behind. Each has one source.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let mut runners: Vec<&Value> = list(&graph["runners"]).iter().collect();
    runners.sort_by_key(|runner| {
        let name = |key: &str| runner[key].as_str().unwrap();
        let order = runner["order"].as_i64().unwrap();
        (order, name("projectionName"))
    });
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
    let followed = CONTEXT.mount.projections.iter().flat_map(|it| {
        let subscriptions = it.subscriptions.iter();
        subscriptions.map(|of| [it.context, it.name, of.source, of.checkpoint])
    });
    assert_eq!(followed.collect::<Vec<_>>(), run);
}

/// A read waits for the projections that `context.json` names for its path by a table, and for all
/// of them where it names none.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let mounts = list(&context["apiMounts"]);
    let paths: Vec<&Value> = mounts.iter().map(|mount| &mount["mountPath"]).collect();
    assert_eq!(paths, [BASE, PUBLIC]);
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    for rule in CONTEXT.mount.rules {
        let route = mounts.iter().find_map(|mount| {
            let path = rule.path.strip_prefix(mount["mountPath"].as_str()?)?;
            let mut routes = mount["readFreshnessRoutes"].as_array()?.iter();
            routes.find(|route| takes(route["routePath"].as_str().unwrap(), path))
        });
        let Some(route) = route else {
            assert_eq!(rule.waits, Waits::All, "{}", rule.path);
            continue;
        };
        let Waits::On(on) = rule.waits else {
            panic!("{}", rule.path);
        };
        let owners = list(&route["dependencies"]).iter().map(|one| {
            assert!(one["targetContextName"].is_null(), "{}", rule.path);
            owner(&one["readModelTable"])
        });
        assert_eq!(on, owners.collect::<Vec<_>>(), "{}", rule.path);
    }
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    for (key, told) in [
        ("accounts.api.route.forbidden", FORBIDDEN),
        ("accounts.api.route.account.not.found", accounts::NOT_FOUND),
        ("apiKeys.api.route.forbidden", FORBIDDEN),
        ("apiKeys.api.route.api.key.not.found", api_keys::NOT_FOUND),
        ("consents.api.route.authentication.required", SIGNED_OUT),
        ("invitations.api.route.forbidden", FORBIDDEN),
        (
            "invitations.api.route.invitation.not.found",
            invitations::NOT_FOUND,
        ),
        ("memberships.api.route.forbidden", FORBIDDEN),
        (
            "memberships.api.route.membership.not.found",
            memberships::NOT_FOUND,
        ),
        ("preferences.api.route.authentication.required", SIGNED_OUT),
        ("shippingAddresses.api.route.forbidden", FORBIDDEN),
        ("users.api.route.forbidden", FORBIDDEN),
        ("users.api.route.user.not.found", users::NOT_FOUND),
    ] {
        let line = format!("\"identity.features.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
}

/// Who is an administrator, which badges there are, how many founders, and what pages look like to
/// one who never said.
#[test]
fn what_is_fixed_here_is_fixed_there() {
    let quoted = accounts::BADGES
        .map(|badge| format!("\"{badge}\""))
        .join(", ");
    for (source, line) in [
        (
            COMMON,
            format!("export const PLATFORM_ADMIN_ROLE_KEY = \"{PLATFORM_ADMIN}\""),
        ),
        (
            ACCOUNT_DOMAIN,
            format!("export const accountBadgeKeys = [{quoted}] as const;"),
        ),
        (
            COHORT_DOMAIN,
            format!("export const FOUNDERS_COHORT_CAP = {};", cohort::CAP),
        ),
        (
            HUB_QUERIES,
            format!("const attentionLimit = {};", hub::ATTENTION),
        ),
        (
            HUB_QUERIES,
            format!("const ACCOUNT_ACCESS_HUB_PAGE_SIZE = {};", hub::PAGE),
        ),
        (
            HUB_QUERIES,
            format!("const ACCOUNT_ACCESS_HUB_AUDIT_LIMIT = {};", hub::AUDIT),
        ),
        (
            HUB_RUNTIME,
            format!("const MAX_FOCUS_ID_LENGTH = {};", hub::LONGEST_ID),
        ),
        (HUB_QUERIES, "const apiKeyRotationIntervalDays = 90;".into()),
        (HUB_QUERIES, "const apiKeyRotationWarningDays = 14;".into()),
    ] {
        assert_eq!(source.matches(&line).count(), 1, "{line}");
    }
    let usual = part(
        PREFERENCE_DOMAIN,
        "export const defaultUserPresentationPreferences = {",
        "\n}",
    );
    let usual = usual.lines().skip(1).map(|line| {
        let (name, value) = line.trim().trim_end_matches(',').split_once(": ").unwrap();
        (name.to_owned(), json(value))
    });
    let mut here = preferences::usual("usr_1");
    let here = here.as_object_mut().unwrap();
    assert_eq!(here.shift_remove("userId"), Some("usr_1".into()));
    assert_eq!(
        here.clone().into_iter().collect::<Vec<_>>(),
        usual.collect::<Vec<_>>()
    );
}

/// The host lets nobody without a session or a grant to a path of Identity that `anonymousRoutes` does
/// not name, whatever the mount says of itself.
#[test]
fn nobody_reads_without_being_known() {
    let context = json(CONTEXT_JSON);
    let open = list(&context["anonymousRoutes"]).iter();
    let open: Vec<&str> = open.map(|it| it["routePath"].as_str().unwrap()).collect();
    for rule in CONTEXT.mount.rules {
        assert_ne!(rule.access, Access::Open, "{}", rule.path);
        assert!(!open.contains(&rule.path), "{}", rule.path);
    }
}
