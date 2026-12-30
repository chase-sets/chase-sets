//! What a role grants, and what an unverified email or an agent's scopes leave of it.

use chase_sets_auth_identity_membership_runner::ROLE_PERMISSIONS;
use chase_sets_projection_runner::js;
use serde_json::Value;

/// `EMAIL_VERIFICATION_RESTRICTED_PERMISSIONS`
const NEED_A_VERIFIED_EMAIL: [&str; 5] = [
    "listings.manage",
    "memberships.manage",
    "offers.manage",
    "orders.manage",
    "pricing.manage",
];

/// What each scope of `AGENT_OAUTH_COMMERCE_SCOPE_FAMILIES` allows. The operator scopes allow
/// nothing here, and neither does a scope this table does not name.
const SCOPES: &[(&str, &[&str])] = &[
    ("catalog:read", &["catalog.view"]),
    (
        "dev.ucp.shopping.checkout:manage",
        &["orders.view", "orders.manage"],
    ),
    ("dev.ucp.shopping.order:read", &["orders.view"]),
    ("inventory:read", &["inventory.view"]),
    ("inventory:write", &["inventory.manage"]),
    ("listings:read", &["listings.view"]),
    ("listings:write", &["listings.manage"]),
    ("offers:read", &["offers.view"]),
    ("offers:write", &["offers.manage"]),
    ("fulfillment:read", &["fulfillment.view"]),
    ("fulfillment:write", &["fulfillment.manage"]),
    ("payouts:read", &["payouts.view"]),
    ("payouts:request", &["payouts.request", "payouts.setup"]),
    (
        "account:read",
        &["accounts.view", "memberships.view", "reputation.view"],
    ),
    (
        "account:manage",
        &["accounts.manage", "memberships.manage", "security.manage"],
    ),
    ("support:read", &["support.view"]),
    ("support:write", &["support.manage"]),
];

/// `resolveRolePermissions`: an unknown role grants nothing.
pub fn of_role(role: &str) -> &'static [&'static str] {
    ROLE_PERMISSIONS
        .iter()
        .find(|(key, _)| *key == role)
        .map_or(&[], |(_, permissions)| permissions)
}

/// A grant's scopes, also those that are none.
pub fn granted(scopes: &Value) -> impl Iterator<Item = &str> {
    scopes
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

/// What the member an agent acts for holds, as far as the grant's scopes cover it.
pub fn of_agent(scopes: &Value, role: &str, user: Option<&User>) -> Vec<&'static str> {
    let granted: Vec<&str> = granted(scopes).collect();
    let covers = |permission: &str| {
        SCOPES
            .iter()
            .any(|(scope, allowed)| granted.contains(scope) && allowed.contains(&permission))
    };
    let mut held = of_member(role, user);
    held.retain(|permission| covers(permission));
    held
}

/// A User as Auth's projection has it.
pub struct User {
    pub primary_email: Option<String>,
    pub contact_methods: Value,
}

/// The role's permissions, less the ones Auth withholds until the primary email is verified.
pub fn of_member(role: &str, user: Option<&User>) -> Vec<&'static str> {
    let withheld = withheld(role, user);
    let granted = of_role(role).iter().copied();
    granted
        .filter(|permission| !withheld.contains(permission))
        .collect()
}

/// Those it withholds.
pub fn withheld(role: &str, user: Option<&User>) -> Vec<&'static str> {
    if user.is_some_and(has_verified_email) {
        return Vec::new();
    }
    let granted = of_role(role).iter().copied();
    granted
        .filter(|permission| NEED_A_VERIFIED_EMAIL.contains(permission))
        .collect()
}

/// `hasVerifiedEmailForCommerce` of a User the projection has. Only their own contact method for the
/// primary email says it is verified, and without a primary email there is nothing to verify.
fn has_verified_email(user: &User) -> bool {
    let Some(email) = user.primary_email.as_deref().filter(|it| !it.is_empty()) else {
        return true;
    };
    let primary = normalized(email);
    let mut methods = user.contact_methods.as_array().into_iter().flatten();
    methods
        .find(|method| {
            method["type"] == "email"
                && method["value"]
                    .as_str()
                    .is_some_and(|text| normalized(text) == primary)
        })
        .is_some_and(|method| truthy(&method["verifiedAt"]))
}

fn normalized(email: &str) -> String {
    js::trim(email).to_lowercase()
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const AUTH_CONTEXT_TS: &str = include_str!("../../../../../../contracts/auth-context/index.ts");

    /// The texts between quotes in one array literal.
    fn quoted(literal: &str) -> Vec<&str> {
        literal.split('"').skip(1).step_by(2).collect()
    }

    fn between<'a>(source: &'a str, from: &str, to: &str) -> &'a str {
        let (_, rest) = source.split_once(from).unwrap();
        rest.split_once(to).unwrap().0
    }

    #[test]
    fn the_tables_are_the_contract_s() {
        let families = between(
            AUTH_CONTEXT_TS,
            "export const AGENT_OAUTH_COMMERCE_SCOPE_FAMILIES = [",
            "] as const satisfies",
        );
        let scopes: Vec<(&str, Vec<&str>)> = families
            .split("scope: \"")
            .skip(1)
            .map(|entry| {
                let (scope, rest) = entry.split_once('"').unwrap();
                (scope, quoted(between(rest, "permissions: [", "]")))
            })
            .collect();
        let ours: Vec<(&str, Vec<&str>)> = SCOPES
            .iter()
            .map(|(scope, allowed)| (*scope, allowed.to_vec()))
            .collect();
        assert_eq!(ours, scopes);
        let operator = between(
            AUTH_CONTEXT_TS,
            "export const AGENT_OAUTH_OPERATOR_SCOPE_FAMILY = {",
            "} as const",
        );
        assert_eq!(operator.matches("scope: \"").count(), 2);
        assert_eq!(operator.matches("permissions: [],").count(), 2);
        let restricted = between(
            AUTH_CONTEXT_TS,
            "export const EMAIL_VERIFICATION_RESTRICTED_PERMISSIONS = [",
            "]",
        );
        assert_eq!(quoted(restricted), NEED_A_VERIFIED_EMAIL);
    }

    #[test]
    fn the_role_table_is_the_contract_s() {
        let roles = between(
            AUTH_CONTEXT_TS,
            "export const ROLE_PERMISSIONS = {",
            "\n} satisfies",
        );
        let mut listed: Vec<(String, Vec<&str>)> = Vec::new();
        for line in roles.lines().map(str::trim) {
            if let Some(role) = line.strip_suffix(": [") {
                listed.push((role.trim_matches('"').to_owned(), Vec::new()));
            } else if let Some(preset) = line.strip_prefix("...PERMISSION_PRESETS.") {
                let preset = format!("  {}: [", preset.trim_end_matches(','));
                let presets = between(
                    AUTH_CONTEXT_TS,
                    "export const PERMISSION_PRESETS = {",
                    "\n}",
                );
                listed
                    .last_mut()
                    .unwrap()
                    .1
                    .extend(quoted(between(presets, &preset, "]")));
            } else if line.starts_with('"') {
                listed.last_mut().unwrap().1.extend(quoted(line));
            }
        }
        let ours: Vec<(String, Vec<&str>)> = ROLE_PERMISSIONS
            .iter()
            .map(|(role, permissions)| ((*role).to_owned(), permissions.to_vec()))
            .collect();
        assert_eq!(ours, listed);
    }

    fn user(email: Option<&str>, methods: Value) -> User {
        User {
            primary_email: email.map(str::to_owned),
            contact_methods: methods,
        }
    }

    /// A User whose own contact method for the primary email says this of its verification.
    fn whose_email_is(verified: Value) -> User {
        let methods = json!([
            null,
            { "type": "phone", "value": "a@b.c", "verifiedAt": "x" },
            { "type": "email", "value": " A@B.C", "verifiedAt": verified },
        ]);
        user(Some("a@b.c "), methods)
    }

    #[test]
    fn an_agent_holds_what_both_its_scopes_and_the_role_allow() {
        let verified = whose_email_is(json!("2030"));
        let of_agent = |scopes: &Value, role: &str| of_agent(scopes, role, Some(&verified));
        let scopes = json!([
            "account:read",
            "operations:write",
            "made:up",
            7,
            "offers:write"
        ]);
        assert_eq!(
            of_agent(&scopes, "viewer"),
            ["accounts.view", "memberships.view", "reputation.view"]
        );
        assert_eq!(
            of_agent(&scopes, "manager"),
            [
                "accounts.view",
                "memberships.view",
                "offers.manage",
                "reputation.view"
            ]
        );
        assert!(of_agent(&scopes, "nobody").is_empty());
        assert!(of_agent(&json!({ "0": "account:read" }), "owner").is_empty());
    }

    #[test]
    fn an_agent_holds_nothing_its_member_does_not() {
        let scopes: Vec<&str> = SCOPES.iter().map(|(scope, _)| *scope).collect();
        let restricted = |user: Option<&User>| {
            let mut held = of_agent(&json!(scopes), "owner", user);
            held.retain(|permission| NEED_A_VERIFIED_EMAIL.contains(permission));
            held.sort_unstable();
            held
        };
        // No scope covers prices.
        assert_eq!(
            restricted(Some(&whose_email_is(json!("2030")))),
            [
                "listings.manage",
                "memberships.manage",
                "offers.manage",
                "orders.manage"
            ]
        );
        assert!(restricted(Some(&whose_email_is(Value::Null))).is_empty());
        assert!(restricted(None).is_empty());
    }

    #[test]
    fn some_permissions_need_a_verified_primary_email() {
        let mut twice = whose_email_is(json!(""));
        let second = json!({ "type": "email", "value": "a@b.c", "verifiedAt": "2030" });
        twice.contact_methods.as_array_mut().unwrap().push(second);
        for (says, user, verified) in [
            ("verified", Some(whose_email_is(json!("2030"))), true),
            ("not verified", Some(whose_email_is(Value::Null)), false),
            ("the first of that address counts", Some(twice), false),
            (
                "no contact method",
                Some(user(Some("a@b.c"), json!([]))),
                false,
            ),
            ("no list", Some(user(Some("a@b.c"), json!({}))), false),
            ("no primary email", Some(user(None, json!([]))), true),
            ("an empty one", Some(user(Some(""), json!([]))), true),
            ("no such User", None, false),
        ] {
            for role in ["owner", "manager"] {
                let held = of_member(role, user.as_ref());
                let withheld = withheld(role, user.as_ref());
                for permission in of_role(role) {
                    let open = verified || !NEED_A_VERIFIED_EMAIL.contains(permission);
                    assert_eq!(held.contains(permission), open, "{says}: {permission}");
                    assert_eq!(withheld.contains(permission), !open, "{says}: {permission}");
                }
            }
        }
    }
}
