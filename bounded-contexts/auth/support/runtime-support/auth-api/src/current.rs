//! Who is signed in, as a page asks before it draws anything: `GET /session` and
//! `GET /admin/session` of `session-routes.ts`.

use crate::SIGNED_OUT;
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_auth_request_actor::{Actors, Credentials, Described, Provenance};
use http::{HeaderMap, StatusCode};
use serde_json::{Value, json};

/// The person, guest or agent a request acts as. Looked up behind the wait, so that somebody who just
/// signed in or whose role just changed is told what is so now.
pub async fn anybody(actors: &Actors, headers: &HeaderMap) -> Result<Answer, Failed> {
    answered(actors.describe(&Credentials::of(headers)).await)
}

/// The same for the admin site, where a guest or an agent is nobody.
pub async fn staff(actors: &Actors, headers: &HeaderMap) -> Result<Answer, Failed> {
    answered(actors.describe_staff(&Credentials::of(headers)).await)
}

fn answered<E: std::fmt::Display>(found: Result<Option<Described>, E>) -> Result<Answer, Failed> {
    let found = found.map_err(|why| Failed(why.to_string()))?;
    Ok(match found {
        Some(described) => Answer::ok(json!({ "actor": told(&described) })),
        None => Answer::new(StatusCode::UNAUTHORIZED, json!({ "error": SIGNED_OUT })),
    })
}

/// A `ResolvedActor` without its `sessionProvenance`. What it does not have is left out, but for the
/// time of a sign-in that has none.
fn told(described: &Described) -> Value {
    let Described {
        actor,
        capabilities,
        withheld,
        agent,
    } = described;
    let mut told = json!({
        "sessionId": actor.session_id,
        "tenantId": actor.tenant_id,
        "userId": actor.user_id,
        "accountId": actor.account_id,
        "membershipId": actor.membership_id,
        "roleKey": actor.role_key,
        "permissions": actor.permissions,
    });
    if actor.provenance == Provenance::Session {
        told["authenticatedAt"] = json!(actor.signed_in_at);
    }
    if !capabilities.is_empty() {
        let capabilities = capabilities.iter().map(|one| {
            json!({ "key": one.key, "assignmentId": one.assignment_id, "version": one.version })
        });
        told["capabilityAssignments"] = capabilities.collect();
    }
    if !withheld.is_empty() {
        let withheld = withheld.iter().map(|permission| {
            json!({ "permission": permission, "reason": "email_verification_required" })
        });
        told["withheldPermissions"] = withheld.collect();
    }
    if let Some(agent) = agent {
        told["agentGrant"] = json!({
            "grantId": agent.grant_id,
            "platformProfileUrl": agent.profile_url,
            "scopes": agent.scopes,
            "rolePermissions": agent.role_permissions,
        });
    }
    told
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_auth_request_actor::{Actor, Agent, Capability};

    fn described(provenance: Provenance) -> Described {
        Described {
            actor: Actor {
                session_id: "ses_1".into(),
                provenance,
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                membership_id: "mbr_1".into(),
                role_key: "viewer".into(),
                permissions: vec!["accounts.view"],
                withheld: vec![],
                agent_grant_id: None,
                signed_in_at: None,
                agent_scopes: None,
            },
            capabilities: vec![],
            withheld: vec![],
            agent: None,
        }
    }

    const SAME: &str = r#"{"sessionId":"ses_1","tenantId":"tnt_1","userId":"usr_1","accountId":"acc_1","membershipId":"mbr_1","roleKey":"viewer","permissions":["accounts.view"]"#;

    #[test]
    fn an_actor_is_told_in_the_order_the_typescript_tells_it() {
        let guest = described(Provenance::GuestCheckout);
        assert_eq!(told(&guest).to_string(), format!("{SAME}}}"));
        let member = described(Provenance::Session);
        assert_eq!(
            told(&member).to_string(),
            format!(r#"{SAME},"authenticatedAt":null}}"#)
        );
        let mut member = Described {
            capabilities: vec![Capability {
                key: "k".into(),
                assignment_id: "a".into(),
                version: 2,
            }],
            withheld: vec!["offers.manage"],
            ..member
        };
        member.actor.signed_in_at = Some("2030".into());
        let more = r#""authenticatedAt":"2030","capabilityAssignments":[{"key":"k","assignmentId":"a","version":2}],"withheldPermissions":[{"permission":"offers.manage","reason":"email_verification_required"}]"#;
        assert_eq!(told(&member).to_string(), format!("{SAME},{more}}}"));
        let agent = Described {
            agent: Some(Agent {
                grant_id: "g".into(),
                profile_url: "https://agent.example.test".into(),
                scopes: vec!["account:read"],
                role_permissions: vec!["accounts.view"],
            }),
            ..described(Provenance::LinkedPlatform)
        };
        let more = r#""agentGrant":{"grantId":"g","platformProfileUrl":"https://agent.example.test","scopes":["account:read"],"rolePermissions":["accounts.view"]}"#;
        assert_eq!(told(&agent).to_string(), format!("{SAME},{more}}}"));
    }

    #[test]
    fn nobody_is_401_and_a_failure_is_never_nobody() {
        let nobody = answered(Ok::<_, String>(None)).unwrap();
        assert_eq!(nobody.status, StatusCode::UNAUTHORIZED);
        assert_eq!(
            nobody.body.to_string(),
            r#"{"error":"Authentication required."}"#
        );
        assert!(answered(Err("why")).is_err());
    }
}
