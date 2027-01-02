//! The routes of Authenticity's cases. No role grants their permissions, so whoever asks is refused, and that is all
//! there is here. Should a caller ever have one, the TypeScript API answers.

use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Mount, Refusals, Rule, Waits,
};
use chase_sets_event_store::room;
use corten::http::Method;
use std::sync::Arc;

/// The context's own name. Nothing here reads its database.
pub const NAME: &str = "authenticity";

/// `buildAuthenticityApi`.
const fn rule(method: Method, path: &'static str) -> Rule {
    let permission = match method {
        Method::GET => "authenticity.view",
        _ => "authenticity.manage",
    };
    Rule {
        method,
        path,
        access: Access::Permission(permission),
        refusals: Refusals {
            signed_out: Some("Authentication required."),
            forbidden: Some("Forbidden."),
        },
        waits: Waits::None,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            rule(Method::POST, "/api/authenticity/cases"),
            rule(Method::GET, "/api/authenticity/cases"),
            rule(Method::GET, "/api/authenticity/cases/by-order/{orderId}"),
            rule(Method::GET, "/api/authenticity/cases/{id}"),
            rule(
                Method::POST,
                "/api/authenticity/cases/{id}/inbound-tracking",
            ),
            rule(Method::POST, "/api/authenticity/cases/{id}/receive"),
            rule(
                Method::POST,
                "/api/authenticity/cases/{id}/inspection/start",
            ),
            rule(Method::POST, "/api/authenticity/cases/{id}/verdict"),
            rule(Method::POST, "/api/authenticity/cases/{id}/forward"),
            rule(Method::POST, "/api/authenticity/cases/{id}/return"),
        ],
        relayed: &[],
        projections: &[],
    },
    reads: &[],
    settings: &[],
    answers: |_| Arc::new(Left),
};

struct Left;

impl Answers for Left {
    fn answer(self: Arc<Self>, _: &'static Rule, _: Call) -> Answering {
        Box::pin(async {
            room::changes_only_databases();
            Ok(Answer::relayed())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::incumbent_tests::part;

    const API: &str = include_str!("../../../../bounded-contexts/authenticity/api.ts");
    const ROUTES: &str =
        include_str!("../../../../bounded-contexts/authenticity/features/cases/api/route.ts");
    const WORDS: &str = include_str!(
        "../../../../bounded-contexts/authenticity/features/cases/api/localization/locales/en.ts"
    );
    const PERMISSIONS: &str = include_str!("../../../../contracts/auth-context/index.ts");

    #[test]
    fn the_routes_are_the_typescript_apis() {
        let named = ROUTES.lines().filter_map(|line| {
            let (method, rest) = line.strip_prefix("  app.")?.split_once("(\"")?;
            let path = rest.split_once('"')?.0.trim_end_matches('/');
            let parts = path.split('/').map(|part| match part.strip_prefix(':') {
                Some(name) => format!("{{{name}}}"),
                None => part.to_owned(),
            });
            let path = parts.collect::<Vec<_>>().join("/");
            Some(format!(
                "{} /api/authenticity/cases{path}",
                method.to_ascii_uppercase()
            ))
        });
        let rules = CONTEXT.mount.rules.iter();
        let rules = rules.map(|rule| format!("{} {}", rule.method, rule.path));
        assert_eq!(named.collect::<Vec<_>>(), rules.collect::<Vec<_>>());
    }

    #[test]
    fn a_caller_is_refused_as_the_typescript_api_refuses() {
        let needed = part(API, "function requiredPermissionForMethod(", "\n}\n");
        let asked = "case \"GET\":\n    case \"HEAD\":\n      return \"authenticity.view\";\n    default:\n      return \"authenticity.manage\";";
        assert!(needed.contains(asked), "{needed}");
        let gate = part(API, "  app.use(\"*\", async (c, next) => {", "\n  });\n");
        for told in [
            "\"authentication_required\", message: t(\"authenticity.api.authentication.required\")",
            "\"authorization_forbidden\", message: t(\"authenticity.api.forbidden\")",
            "401",
            "403",
        ] {
            assert!(gate.contains(told), "{told}");
        }
        for (key, words) in [
            (
                "authentication.required",
                CONTEXT.mount.rules[0].refusals.signed_out,
            ),
            ("forbidden", CONTEXT.mount.rules[0].refusals.forbidden),
        ] {
            let line = format!("\"authenticity.api.{key}\": \"{}\"", words.unwrap());
            assert!(WORDS.contains(&line), "{line}");
        }
    }

    /// Once a role grants one of the two, these routes need their handlers here.
    #[test]
    fn no_role_grants_what_they_need() {
        let listed = "  // Authenticity's API checks these; no role grants them.\n  \"authenticity.manage\",\n  \"authenticity.view\",\n";
        let all = PERMISSIONS.replace('\r', "");
        assert!(all.contains(listed));
        assert_eq!(all.matches("\"authenticity.").count(), 2);
    }
}
