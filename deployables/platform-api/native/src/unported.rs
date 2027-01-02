//! What a request is called that no context of this build has a rule for. Metrics and the log name it by what is written
//! here or in the rules, and never by the path that was asked for, which may hold ids or be anything.

use crate::ownership::{matches, parameters};
use chase_sets_api_mounts::Context;
use corten::http::Method;

/// Routes of the TypeScript API that no crate has a rule for. What is not among them is still counted, by its area.
const READS: &[&str] = &[
    // The TypeScript Auth asks Identity these, over this host. They go with it.
    "/api/identity/internal/auth/registration-consent",
    "/api/identity/internal/auth/users/{userId}/contact-proof",
    // Left there on purpose.
    "/api/settlement/wallet/staging-proof-credits/{accountId}",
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
    "/api/catalog/source-observations/merge-candidates/generate",
    "/api/public/catalog/operator-session/catalog-observations/tcgplayer-sealed-products",
];

/// The route of such a request. None is one that is not listed.
pub fn route_of(method: &Method, path: &str) -> Option<&'static str> {
    let listed = match *method {
        Method::GET => READS,
        Method::POST => CHANGES,
        _ => return None,
    };
    let asked = listed.iter().filter(|template| matches(template, path));
    asked.copied().min_by_key(|template| parameters(template))
}

/// Where such a request belongs: `/api/` and one name, or the first name of another path, if a route that is known
/// begins with it. None is a path that no route begins like.
pub fn area_of(path: &str, contexts: &[&'static Context]) -> Option<&'static str> {
    let asked = beginning(path);
    let rules = contexts.iter().flat_map(|context| context.mount.rules);
    let rules = rules.map(|rule| rule.path);
    let mut known = rules.chain(READS.iter().chain(CHANGES).copied());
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
        for (method, paths) in [(Method::GET, READS), (Method::POST, CHANGES)] {
            for (at, path) in paths.iter().enumerate() {
                let mut rules = CONTEXTS.iter().flat_map(|context| context.mount.rules);
                let has = rules.any(|rule| rule.method == method && rule.path == *path);
                assert!(!has && !paths[..at].contains(path), "{method} {path}");
            }
        }
    }

    #[test]
    fn a_route_without_a_rule_is_named_by_its_template_or_its_area() {
        let user = "/api/identity/internal/auth/users/usr_1/contact-proof";
        let template = "/api/identity/internal/auth/users/{userId}/contact-proof";
        assert_eq!(route_of(&Method::GET, user), Some(template));
        assert_eq!(route_of(&Method::POST, user), None);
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
