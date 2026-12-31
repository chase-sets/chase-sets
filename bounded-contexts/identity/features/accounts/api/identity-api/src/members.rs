//! Who belongs to an account and what they may do there, as a change of it needs them:
//! `memberships/domain/domain.ts`.

use crate::{
    attempts::{Action, Request},
    owners::{Asker, Invalid, Refused, event, is_within, rank},
    shapes::ROLES,
};
use chase_sets_event_store::NewEvent;
use serde_json::{Value, json};

pub const GRANTED: &str = "identity.membership.granted";
pub const ROLE_CHANGED: &str = "identity.membership.role-changed";
pub const REVOKED: &str = "identity.membership.revoked";
pub const REINSTATED: &str = "identity.membership.reinstated";

/// The role of which an account always has one.
pub const OWNER: &str = "owner";

/// The account a membership is of, from the event that makes it.
pub fn account_of(granted: &Value) -> Option<&str> {
    granted["accountId"].as_str()
}

/// A membership.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Member {
    /// None until it is made.
    account: Option<String>,
    user: Option<String>,
    role: &'static str,
    is_revoked: bool,
    was_reinstated: bool,
}

impl Member {
    /// `evolveMembership`, for an event that may come here.
    pub fn take(&mut self, id: &str, kind: &str, payload: &Value) -> Result<(), Invalid> {
        let role = ROLES.into_iter().find(|role| payload["roleKey"] == *role);
        let is_active = self.account.is_some() && !self.is_revoked;
        match kind {
            GRANTED if self.account.is_none() && payload["membershipId"] == id => {
                self.account = account_of(payload).map(str::to_owned);
                self.user = payload["userId"].as_str().map(str::to_owned);
                self.role = role.ok_or(Invalid)?;
            }
            ROLE_CHANGED if is_active && role != Some(self.role) => {
                self.role = role.ok_or(Invalid)?;
            }
            REVOKED if is_active => self.is_revoked = true,
            REINSTATED if self.is_revoked => {
                self.is_revoked = false;
                self.was_reinstated = true;
            }
            _ => return Err(Invalid),
        }
        Ok(())
    }

    pub fn account(&self) -> Option<&str> {
        self.account.as_deref()
    }

    pub fn user(&self) -> Option<&str> {
        self.user.as_deref()
    }

    pub fn status(&self) -> &'static str {
        if self.is_revoked { "revoked" } else { "active" }
    }

    pub fn role(&self) -> &'static str {
        self.role
    }

    /// `canManageRole`: whether somebody of this role may change them.
    pub fn is_under(&self, role: &str) -> bool {
        is_within(self.role, role)
    }

    fn is_owner(&self) -> bool {
        !self.is_revoked && self.role == OWNER
    }

    /// Whether the account has one owner less after what is asked, also where that is then refused.
    pub fn is_owner_lost_by(&self, request: &Request) -> bool {
        let is_lost = match request.action {
            Action::Revoke => true,
            Action::ChangeRole => request.text("roleKey") != OWNER,
            _ => false,
        };
        is_lost && self.is_owner()
    }

    /// The same by the event that is stored.
    pub fn is_owner_lost_in(&self, event: &NewEvent) -> bool {
        let is_lost = match event.kind {
            REVOKED => true,
            ROLE_CHANGED => event.payload["roleKey"] != OWNER,
            _ => false,
        };
        is_lost && self.is_owner()
    }

    /// `ChangeMembershipRole`, `RevokeMembership` and `ReinstateMembership`, of somebody who asks may change.
    pub fn changed(
        &self,
        request: &Request,
        asker: Asker<'_>,
    ) -> Result<Option<NewEvent>, Refused> {
        match request.action {
            Action::ChangeRole => {
                let role = request.text("roleKey");
                let wanted = rank(role).ok_or(Refused::Forbidden)?;
                if self.is_revoked || rank(asker.role).is_none_or(|own| wanted > own) {
                    return Err(Refused::State);
                }
                let changed = || event(ROLE_CHANGED, json!({ "roleKey": role }));
                Ok((self.role != role).then(changed))
            }
            Action::Revoke => Ok((!self.is_revoked).then(|| event(REVOKED, json!({})))),
            Action::Reinstate if self.is_revoked => Ok(Some(event(REINSTATED, json!({})))),
            // Only of one that was away and came back is it done already.
            Action::Reinstate if self.was_reinstated => Ok(None),
            Action::Reinstate => Err(Refused::Over),
            _ => Err(Refused::State),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn granted(role: &str) -> (&'static str, Value) {
        let granted = json!({
            "membershipId": "mbr_1",
            "userId": "usr_2",
            "accountId": "acc_1",
            "roleKey": role,
        });
        (GRANTED, granted)
    }

    fn to(role: &str) -> (&'static str, Value) {
        (ROLE_CHANGED, json!({ "roleKey": role }))
    }

    fn told(events: &[(&str, Value)]) -> Result<Member, Invalid> {
        let mut member = Member::default();
        for (kind, payload) in events {
            member.take("mbr_1", kind, payload)?;
        }
        Ok(member)
    }

    fn asked(action: Action, role: Option<&str>) -> Request {
        let body = role.map_or_else(|| json!({}), |role| json!({ "roleKey": role }));
        Request::read(action, Some("mbr_1"), &body).unwrap()
    }

    fn changed(
        member: &Member,
        request: &Request,
        role: &str,
    ) -> Result<Option<(&'static str, Value)>, Refused> {
        let asker = Asker {
            user: "usr_1",
            account: "acc_1",
            role,
            now: 0,
        };
        let change = member.changed(request, asker)?;
        Ok(change.map(|event| (event.kind, event.payload)))
    }

    #[test]
    fn a_membership_is_made_once_and_ends_and_begins_again_in_turn() {
        let (revoked, back) = ((REVOKED, json!({})), (REINSTATED, json!({})));
        let member = told(&[
            granted("viewer"),
            to("owner"),
            revoked.clone(),
            back.clone(),
            to("manager"),
            revoked.clone(),
        ]);
        let member = member.unwrap();
        assert_eq!((member.account(), member.role), (Some("acc_1"), "manager"));
        assert_eq!(member.status(), "revoked");
        let mut of_another = granted("viewer");
        of_another.1["membershipId"] = "mbr_2".into();
        for events in [
            vec![of_another],
            vec![to("viewer")],
            vec![revoked.clone()],
            vec![back.clone()],
            vec![granted("viewer"), granted("viewer")],
            vec![granted("viewer"), to("viewer")],
            vec![granted("viewer"), back.clone()],
            vec![granted("viewer"), revoked.clone(), revoked.clone()],
            vec![granted("viewer"), revoked.clone(), to("owner")],
            vec![granted("viewer"), revoked, back.clone(), back],
            vec![granted("viewer"), ("identity.membership.moved", json!({}))],
        ] {
            assert_eq!(told(&events), Err(Invalid), "{events:?}");
        }
    }

    #[test]
    fn a_role_is_given_by_who_has_it_or_more_to_who_is_there() {
        let member = told(&[granted("fulfillment")]).unwrap();
        let ask = |role, own| changed(&member, &asked(Action::ChangeRole, role), own);
        assert_eq!(ask(Some(" manager "), "manager"), Ok(Some(to("manager"))));
        assert_eq!(ask(Some("viewer"), " owner "), Ok(Some(to("viewer"))));
        assert_eq!(ask(Some("fulfillment"), "fulfillment"), Ok(None));
        assert_eq!(ask(Some("owner"), "manager"), Err(Refused::State));
        assert_eq!(ask(None, "owner"), Err(Refused::Forbidden));
        let away = told(&[granted("fulfillment"), (REVOKED, json!({}))]).unwrap();
        for role in ["fulfillment", "viewer"] {
            let asked = asked(Action::ChangeRole, Some(role));
            assert_eq!(changed(&away, &asked, "owner"), Err(Refused::State));
        }
        let none = Request::read(
            Action::ChangeRole,
            Some("mbr_1"),
            &json!({ "roleKey": "platform-admin" }),
        );
        assert_eq!(none, None);
    }

    #[test]
    fn who_is_gone_is_not_removed_again_and_who_came_back_is_not_brought_back() {
        let (revoke, reinstate) = (asked(Action::Revoke, None), asked(Action::Reinstate, None));
        let (revoked, back) = ((REVOKED, json!({})), (REINSTATED, json!({})));
        let mut events = vec![granted("viewer")];
        for (next, removed, returned) in [
            (None, Ok(Some(revoked.clone())), Err(Refused::Over)),
            (Some(&revoked), Ok(None), Ok(Some(back.clone()))),
            (Some(&back), Ok(Some(revoked.clone())), Ok(None)),
        ] {
            events.extend(next.cloned());
            let member = told(&events).unwrap();
            assert_eq!(changed(&member, &revoke, "viewer"), removed);
            assert_eq!(changed(&member, &reinstate, "viewer"), returned);
        }
    }

    #[test]
    fn nobody_changes_who_is_above_them() {
        let member = told(&[granted("manager")]).unwrap();
        for (role, is_under) in [
            ("viewer", false),
            ("fulfillment", false),
            (" manager", true),
            ("platform-admin", true),
            ("clerk", false),
            ("", false),
        ] {
            assert_eq!(member.is_under(role), is_under, "{role}");
        }
    }

    #[test]
    fn an_owner_is_lost_when_they_go_or_become_something_else() {
        let owner = [granted("owner")];
        let away = [granted("owner"), (REVOKED, json!({}))];
        for (events, action, role, is_lost) in [
            (&owner[..], Action::Revoke, None, true),
            (&owner, Action::ChangeRole, Some("manager"), true),
            (&owner, Action::ChangeRole, None, true),
            (&owner, Action::ChangeRole, Some(" owner "), false),
            (&owner, Action::Reinstate, None, false),
            (&away, Action::Revoke, None, false),
            (&[granted("manager")], Action::Revoke, None, false),
        ] {
            let member = told(events).unwrap();
            assert_eq!(member.is_owner_lost_by(&asked(action, role)), is_lost);
        }
    }
}
