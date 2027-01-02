//! What a request is called that no context of this build has a rule for. Metrics and the log name it by what is written
//! here or in the rules, and never by the path that was asked for, which may hold ids or be anything.

use crate::ownership::{matches, parameters};
use chase_sets_api_mounts::Context;
use corten::http::Method;

/// Routes of the TypeScript API that no crate has a rule for, all of them. What is asked for besides is no route of it,
/// and is counted by its area.
const READS: &[&str] = &[
    // The TypeScript Auth asks Identity these, over this host. They go with it.
    "/api/identity/internal/auth/registration-consent",
    "/api/identity/internal/auth/users/{userId}/contact-proof",
    // Left there on purpose.
    "/api/settlement/wallet/staging-proof-credits/{accountId}",
    // To be ported.
    "/api/inventory/items/{id}/slab-correction",
    "/api/marketplace/support-requests/ops/{id}/attachments/access-audit",
];
const CHANGES: &[&str] = &[
    // The TypeScript Auth asks Identity these, over this host. They go with it.
    "/api/identity/internal/auth/guest-accounts",
    "/api/identity/internal/auth/guest-accounts/{accountId}/claim",
    "/api/identity/internal/auth/personal-identities",
    "/api/identity/internal/auth/social-login-subjects/resolve",
    "/api/identity/internal/auth/users",
    "/api/identity/internal/auth/users/{userId}/agent-grants/end",
    "/api/identity/internal/auth/users/{userId}/email-verification",
    "/api/identity/internal/auth/users/{userId}/passkey-credential",
    "/api/identity/internal/auth/users/{userId}/passkey-credential/disable",
    "/api/identity/internal/auth/users/{userId}/password-credential",
    "/api/identity/internal/auth/users/{userId}/phone-verification",
    "/api/identity/internal/auth/users/{userId}/sms-code",
    "/api/identity/internal/auth/users/{userId}/social-login-link",
    "/api/identity/internal/auth/invitations/{invitationId}/accept",
    "/api/identity/internal/auth/invitations/{invitationId}/acceptance-authority",
    "/api/identity/internal/auth/invitations/{invitationId}/acceptance-token",
    "/api/identity/internal/auth/invitations/{invitationId}/verify-acceptance-token",
    // Left there on purpose.
    "/api/settlement/wallet/staging-proof-credits",
    // To be ported.
    "/api/inventory/items/{id}/slab-correction",
    "/api/inventory/items/{id}/slab-correction/draft",
    "/api/marketplace/account/listings/{id}/activate-channel",
    "/api/marketplace/account/listings/{id}/target-price",
    "/api/marketplace/support-requests/ops/{id}/attachment-operations/{operationId}/cleanup",
];
const REPLACEMENTS: &[&str] = &[
    // To be ported.
    "/api/catalog/reference-records/{id}/artwork",
];
/// What a browser asks before it sends an agent's call from another site. The TypeScript API answers in front of its
/// routes, so its list of routes doesn't have these.
const PREFLIGHTS: &[&str] = &["/mcp", "/ucp/mcp"];

const LEFT: [(Method, &[&str]); 4] = [
    (Method::GET, READS),
    (Method::POST, CHANGES),
    (Method::PUT, REPLACEMENTS),
    (Method::OPTIONS, PREFLIGHTS),
];

/// The route of such a request. None is one that is not listed.
pub fn route_of(method: &Method, path: &str) -> Option<&'static str> {
    let (_, listed) = LEFT.iter().find(|(of, _)| of == method)?;
    let asked = listed.iter().filter(|template| matches(template, path));
    asked.copied().min_by_key(|template| parameters(template))
}

/// Where such a request belongs: `/api/` and one name, or the first name of another path, if a route that is known
/// begins with it. None is a path that no route begins like.
pub fn area_of(path: &str, contexts: &[&'static Context]) -> Option<&'static str> {
    let asked = beginning(path);
    let rules = contexts.iter().flat_map(|context| context.mount.rules);
    let rules = rules.map(|rule| rule.path);
    let mut known = rules.chain(LEFT.iter().flat_map(|(_, paths)| paths.iter().copied()));
    known
        .find(|template| beginning(template) == asked)
        .map(beginning)
        .filter(|area| !area.contains('{'))
}

fn beginning(path: &str) -> &str {
    let names = if path.starts_with("/api/") { 2 } else { 1 };
    let ends = path.match_indices('/').map(|(at, _)| at);
    ends.skip(1).nth(names - 1).map_or(path, |end| &path[..end])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CONTEXTS;

    /// An entry that a context answers by now has to go.
    #[test]
    fn nothing_here_has_a_rule() {
        for (method, paths) in LEFT {
            for (at, path) in paths.iter().enumerate() {
                let mut rules = CONTEXTS.iter().flat_map(|context| context.mount.rules);
                let has = rules.any(|rule| rule.method == method && rule.path == *path);
                assert!(!has && !paths[..at].contains(path), "{method} {path}");
            }
        }
    }

    /// Told to answer alone, the host says of an address without a route that nobody has it. So each route of the
    /// TypeScript API has a rule here, or is known to be missing.
    #[test]
    fn every_route_of_the_typescript_api_is_known() {
        let routes: Vec<&str> =
            serde_json::from_str(include_str!("typescript-routes.json")).unwrap();
        assert!(routes.len() > 1_000);
        let rules = || CONTEXTS.iter().map(|context| &context.mount);
        let ruled = rules().flat_map(|mount| mount.rules);
        let ruled = ruled.map(|rule| (rule.method.as_str(), rule.path));
        let left = rules().flat_map(|mount| mount.relayed);
        // One that is left in some cases only has a rule for the others.
        let left = left.filter(|one| one.asked.is_none());
        let left = left.map(|one| (one.method.as_str(), one.path));
        let listed = LEFT
            .iter()
            .flat_map(|(method, paths)| paths.iter().map(|path| (method.as_str(), *path)));
        let known = ruled.chain(left).chain(listed);
        let known = known.map(|(method, path)| format!("{method} {}", shape(path)));
        let known: std::collections::BTreeSet<_> = known.collect();
        // The relay asks for the host's own health below `/api`.
        let named = |route: &str| match route.strip_prefix("GET /health") {
            Some(rest) => format!("GET /api/health{rest}"),
            None => route.to_owned(),
        };
        let unknown = routes.iter().filter(|route| !known.contains(&named(route)));
        let unknown: Vec<_> = unknown.collect();
        assert!(
            unknown.is_empty(),
            "without a native rule: port them, or add them to LEFT in src/unported.rs, by their method: {unknown:#?}"
        );
    }

    /// A template without the names of its parameters, which the two APIs choose for themselves.
    fn shape(path: &str) -> String {
        let names = path.split('/').map(|name| match name {
            name if name.starts_with("{*") => "*",
            name if name.starts_with('{') => "{}",
            name => name,
        });
        names.collect::<Vec<_>>().join("/")
    }

    #[test]
    fn a_route_without_a_rule_is_named_by_its_template_or_its_area() {
        let user = "/api/identity/internal/auth/users/usr_1/contact-proof";
        let template = "/api/identity/internal/auth/users/{userId}/contact-proof";
        assert_eq!(route_of(&Method::GET, user), Some(template));
        assert_eq!(route_of(&Method::POST, user), None);
        assert_eq!(route_of(&Method::OPTIONS, "/mcp"), Some("/mcp"));
        for (path, area) in [
            (user, Some("/api/identity")),
            ("/api/identity", Some("/api/identity")),
            ("/api/identity/usr_1/x", Some("/api/identity")),
            ("/api/marketplace/anything", Some("/api/marketplace")),
            ("/api/identity2/usr_1", None),
            ("/api/usr_1", None),
            ("/api", None),
            ("/.well-known/odd", Some("/.well-known")),
            ("/ucp/odd", Some("/ucp")),
            ("/wp-login.php", None),
            ("/", None),
        ] {
            assert_eq!(area_of(path, CONTEXTS), area, "{path}");
        }
    }

    /// The areas are labels, so there are few, and none of them is a parameter.
    #[test]
    fn there_are_few_areas() {
        let rules = CONTEXTS.iter().flat_map(|context| context.mount.rules);
        let areas = rules.filter_map(|rule| area_of(rule.path, CONTEXTS));
        let areas: std::collections::BTreeSet<_> = areas.collect();
        assert!(areas.len() < 50, "{areas:?}");
    }
}
