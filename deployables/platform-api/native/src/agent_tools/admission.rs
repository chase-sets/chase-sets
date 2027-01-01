//! Who may call a tool or read a resource, and what is said to who may not: `isOperatorToolAllowed`,
//! `authorizeMcpToolInvocation` and the checks of `mcp.ts` around them.

use super::catalog::{Boundary, Scope};
use chase_sets_api_mounts::{Acting, Caller, Failed, PLATFORM_ADMIN};
use chase_sets_auth_request_actor::{of_role, scopes_for};
use chase_sets_event_store::Pool;
use chase_sets_identity_api::denies_operator;

const OPERATE: &str = "operations:write";
const OBSERVE: &str = "operations:read";

/// `MCP_OPERATOR_CAPABILITY_UNAVAILABLE`: all that is said of an operator's tool, whatever the reason.
pub const UNAVAILABLE: &str = "This MCP capability is not available to the authenticated actor.";
pub const NOBODY: &str = "An authenticated actor is required.";

/// Who asks, as far as it decides what there is for them.
#[derive(Clone, Copy)]
pub struct Asker<'a> {
    pub caller: &'a Caller,
    pub acting: &'a Acting,
}

/// Why somebody is not let in.
#[derive(Debug, Eq, PartialEq)]
pub enum Refused {
    /// An agent whose grant lacks these scopes, which it can ask for.
    Scopes(String, Vec<&'static str>),
    Told(String),
}

impl Asker<'_> {
    /// Whether a grant's scopes reach an operator's tool at all. A person's session always does.
    fn reaches(&self, one: &Boundary) -> bool {
        (self.acting.scopes.as_ref())
            .is_none_or(|scopes| scopes.has(OPERATE) || (one.is_read && scopes.has(OBSERVE)))
    }

    /// Why the caller does not operate the platform. Identity is only asked where the scopes reach any
    /// operator's tool.
    pub async fn denied(&self, identity: &Pool) -> Result<Option<&'static str>, Failed> {
        let scopes = self.acting.scopes.as_ref();
        if scopes.is_none_or(|scopes| scopes.has(OPERATE) || scopes.has(OBSERVE)) {
            denies_operator(identity, self.caller, &self.acting.membership_id).await
        } else {
            Ok(None)
        }
    }

    /// `isOperatorToolAllowed`: why an operator's tool is not theirs. `denied` is what Identity has
    /// against it.
    pub fn refused_as_operator(
        &self,
        one: &Boundary,
        denied: Option<&'static str>,
    ) -> Option<String> {
        let may = |permission: &String| of_role(PLATFORM_ADMIN).contains(&permission.as_str());
        if !self.reaches(one) {
            Some("operator-grant-scope-missing".into())
        } else if let Some(denied) = denied {
            Some(format!("operator-authority-{denied}"))
        } else if !one.permissions.iter().all(may) {
            Some("operator-role-permission-missing".into())
        } else {
            None
        }
    }

    /// `mcpServicesVisibleToActor`, for what is no operator's: an agent sees what it may call, a person all.
    pub fn sees(&self, one: &Boundary) -> bool {
        (self.acting.scopes.as_ref()).is_none_or(|scopes| {
            one.permissions.iter().all(|it| self.caller.may(it))
                && one.scopes.iter().all(|it| scopes.has(it))
        })
    }

    /// `missingOAuthScopesForAuthorization`: the scopes that would let an agent do what the member it
    /// acts for may.
    fn lacks(&self, one: &Boundary, missing: &[&str]) -> Vec<&'static str> {
        let Some(scopes) = &self.acting.scopes else {
            return Vec::new();
        };
        if !missing.iter().all(|it| scopes.of_role.contains(it)) {
            return Vec::new();
        }
        let wanted: Vec<&str> = if one.scopes.is_empty() {
            let all: Vec<&str> = one.permissions.iter().map(String::as_str).collect();
            scopes_for(&all)
        } else {
            one.scopes.iter().map(String::as_str).collect()
        };
        let mut lacking = scopes_for(missing);
        lacking.retain(|scope| !scopes.has(scope) && wanted.contains(scope));
        lacking
    }
}

/// `authorizeMcpToolInvocation`, for what asks for no confirmation.
pub fn refused(one: &Boundary, asker: Option<Asker<'_>>) -> Option<Refused> {
    if asker.is_none() && one.scope != Scope::Public {
        return Some(Refused::Told(NOBODY.into()));
    }
    let missing: Vec<&str> = (one.permissions.iter().map(String::as_str))
        .filter(|it| !asker.is_some_and(|asker| asker.caller.may(it)))
        .collect();
    if !missing.is_empty() {
        let scopes = asker.map_or(Vec::new(), |asker| asker.lacks(one, &missing));
        return Some(if scopes.is_empty() {
            let missing = missing.join(", ");
            Refused::Told(format!("Missing required permission: {missing}."))
        } else {
            let words = format!("Missing required OAuth scope: {}.", scopes.join(", "));
            Refused::Scopes(words, scopes)
        });
    }
    let has_account = asker.is_some_and(|asker| !asker.caller.account_id.is_empty());
    (one.is_of_an_account && !has_account)
        .then(|| Refused::Told("An account-scoped actor is required.".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::Scopes;

    fn boundary(scope: Scope, permissions: &[&str], scopes: &[&str]) -> Boundary {
        let owned = |all: &[&str]| all.iter().map(|it| (*it).to_owned()).collect();
        Boundary {
            scope,
            is_read: true,
            is_of_an_account: scope == Scope::Account,
            permissions: owned(permissions),
            scopes: owned(scopes),
        }
    }

    fn who(permissions: &[&'static str], scopes: Option<Scopes>) -> (Caller, Acting) {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: permissions.to_vec(),
        };
        let acting = Acting {
            membership_id: "mem_1".into(),
            role_key: "account-owner".into(),
            session_id: None,
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes,
        };
        (caller, acting)
    }

    fn granted(granted: &[&'static str], of_role: &[&'static str]) -> Option<Scopes> {
        Some(Scopes {
            granted: granted.to_vec(),
            of_role: of_role.to_vec(),
        })
    }

    #[test]
    fn an_operator_s_tool_is_refused_for_the_first_reason_there_is() {
        let tool = boundary(Scope::Operator, &["google-shopping.manage"], &[]);
        let refused = |scopes, one: &Boundary, denied| {
            let (caller, acting) = who(&[], scopes);
            Asker {
                caller: &caller,
                acting: &acting,
            }
            .refused_as_operator(one, denied)
        };
        assert_eq!(refused(None, &tool, None), None);
        assert_eq!(refused(granted(&[OBSERVE], &[]), &tool, None), None);
        let missing = Some("operator-grant-scope-missing".to_owned());
        assert_eq!(
            refused(granted(&["catalog:read"], &[]), &tool, Some("inactive")),
            missing
        );
        let change = Boundary {
            is_read: false,
            ..tool.clone()
        };
        assert_eq!(refused(granted(&[OBSERVE], &[]), &change, None), missing);
        assert_eq!(refused(granted(&[OPERATE], &[]), &change, None), None);
        assert_eq!(
            refused(None, &tool, Some("inactive")).as_deref(),
            Some("operator-authority-inactive")
        );
        let unknown = boundary(Scope::Operator, &["nobody.may"], &[]);
        assert_eq!(
            refused(None, &unknown, None).as_deref(),
            Some("operator-role-permission-missing")
        );
    }

    #[test]
    fn an_agent_is_told_the_scopes_it_can_ask_for() {
        let cart = boundary(
            Scope::Account,
            &["orders.view"],
            &[
                "dev.ucp.shopping.checkout:manage",
                "dev.ucp.shopping.order:read",
            ],
        );
        let told = |permissions: &[&'static str], scopes, one: &Boundary| {
            let (caller, acting) = who(permissions, scopes);
            refused(
                one,
                Some(Asker {
                    caller: &caller,
                    acting: &acting,
                }),
            )
        };
        assert_eq!(told(&["orders.view"], None, &cart), None);
        let without = Refused::Told("Missing required permission: orders.view.".into());
        assert_eq!(told(&[], None, &cart).as_ref(), Some(&without));
        // Its member may not either, so no scope would help.
        let less = granted(&["catalog:read"], &["catalog.view"]);
        assert_eq!(told(&[], less, &cart).as_ref(), Some(&without));
        let more = || granted(&["catalog:read"], &["catalog.view", "orders.view"]);
        let both = vec![
            "dev.ucp.shopping.checkout:manage",
            "dev.ucp.shopping.order:read",
        ];
        let words = "Missing required OAuth scope: dev.ucp.shopping.checkout:manage, dev.ucp.shopping.order:read.";
        assert_eq!(
            told(&[], more(), &cart),
            Some(Refused::Scopes(words.into(), both.clone()))
        );
        // One that names no scopes wants those its permissions come with.
        let unnamed = boundary(Scope::Account, &["orders.view"], &[]);
        assert_eq!(
            told(&[], more(), &unnamed),
            Some(Refused::Scopes(words.into(), both))
        );
        let other = boundary(Scope::Account, &["orders.view"], &["payouts:read"]);
        assert_eq!(told(&[], more(), &other), Some(without));
    }

    #[test]
    fn nobody_is_let_into_what_is_somebody_s() {
        assert_eq!(refused(&boundary(Scope::Public, &[], &[]), None), None);
        assert_eq!(
            refused(&boundary(Scope::Account, &[], &[]), None),
            Some(Refused::Told(NOBODY.into()))
        );
        let (mut caller, acting) = who(&[], None);
        caller.account_id.clear();
        let asker = Asker {
            caller: &caller,
            acting: &acting,
        };
        assert_eq!(
            refused(&boundary(Scope::Account, &[], &[]), Some(asker)),
            Some(Refused::Told("An account-scoped actor is required.".into()))
        );
    }
}
