//! Whether a caller may act for the platform, asked of Identity's own events: `operator-authority.ts`
//! and `platformAdmin` in `seller-checkout-readiness`.

use crate::setup::{FORBIDDEN, Said};
use chase_sets_api_mounts::{Acting, Caller, PLATFORM_ADMIN};
use chase_sets_event_store::{Pool, StoreError, Stored, read_stream};
use serde_json::Value;

const UNKNOWN: Said = "authority-unavailable";
/// Far more than ever happens to a membership.
const MOST: usize = 10_000;

/// `MembershipState`, of what is asked here.
#[derive(Debug, Default, PartialEq)]
struct Membership<'a> {
    id: Option<&'a str>,
    user: Option<&'a str>,
    account: Option<&'a str>,
    role: Option<&'a str>,
    is_revoked: bool,
}

impl<'a> Membership<'a> {
    /// `evolveMembership`. None for an event nobody knows.
    fn after(events: &'a [Stored]) -> Option<Self> {
        let mut now = Self::default();
        for event in events {
            let of = |name: &str| event.payload.get(name).and_then(Value::as_str);
            match event.kind.as_str() {
                "identity.membership.granted" => {
                    now = Self {
                        id: of("membershipId"),
                        user: of("userId"),
                        account: of("accountId"),
                        role: of("roleKey"),
                        is_revoked: false,
                    }
                }
                "identity.membership.role-changed" => now.role = of("roleKey"),
                "identity.membership.revoked" => now.is_revoked = true,
                "identity.membership.reinstated" => now.is_revoked = false,
                _ => return None,
            }
        }
        Some(now)
    }

    fn lets(&self, caller: &Caller, acting: &Acting) -> bool {
        !acting.membership_id.is_empty()
            && self.id == Some(&acting.membership_id)
            && self.user == Some(&caller.user_id)
            && self.account == Some(&caller.account_id)
            && self.role == Some(PLATFORM_ADMIN)
            && !self.is_revoked
    }
}

/// Nothing, or why the caller may not. The role a session has is a copy, so the membership is read too.
pub async fn admit(identity: &Pool, caller: &Caller, acting: &Acting) -> Result<(), Said> {
    if !acting.is_platform_admin() {
        return Err(FORBIDDEN);
    }
    let stream = format!("identity.membership-{}", acting.membership_id);
    let events = events(identity, &stream).await.map_err(|why| {
        tracing::error!(%why, "Whether a caller is an operator could not be read.");
        UNKNOWN
    })?;
    let membership = Membership::after(&events).ok_or(UNKNOWN)?;
    membership
        .lets(caller, acting)
        .then_some(())
        .ok_or(FORBIDDEN)
}

async fn events(identity: &Pool, stream: &str) -> Result<Vec<Stored>, StoreError> {
    read_stream(&mut identity.session().await?, stream, MOST).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(kind: &str, payload: Value) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: format!("identity.membership.{kind}"),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    fn granted(change: &Value) -> Stored {
        let mut granted = json!({
            "membershipId": "mbr_1", "userId": "usr_1", "accountId": "acc_1", "roleKey": PLATFORM_ADMIN,
        });
        for (name, value) in change.as_object().unwrap() {
            granted[name] = value.clone();
        }
        event("granted", granted)
    }

    #[test]
    fn only_an_active_platform_admin_s_own_membership_lets_a_caller_operate() {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec![],
        };
        let acting = |membership: &str| Acting {
            membership_id: membership.into(),
            role_key: PLATFORM_ADMIN.into(),
            session_id: Some("ses_1".into()),
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        };
        let role = |role: &str| event("role-changed", json!({ "roleKey": role }));
        let (revoked, back) = (
            || event("revoked", json!({})),
            || event("reinstated", json!({})),
        );
        for (events, lets) in [
            (vec![granted(&json!({}))], Some(true)),
            (vec![], Some(false)),
            (
                vec![granted(&json!({ "membershipId": "mbr_2" }))],
                Some(false),
            ),
            (vec![granted(&json!({ "userId": "usr_2" }))], Some(false)),
            (vec![granted(&json!({ "accountId": "acc_2" }))], Some(false)),
            (vec![granted(&json!({ "roleKey": "owner" }))], Some(false)),
            (
                vec![
                    granted(&json!({ "roleKey": "owner" })),
                    role(PLATFORM_ADMIN),
                ],
                Some(true),
            ),
            (vec![granted(&json!({})), role("owner")], Some(false)),
            (vec![granted(&json!({})), revoked()], Some(false)),
            (vec![granted(&json!({})), revoked(), back()], Some(true)),
            (vec![granted(&json!({})), event("noted", json!({}))], None),
        ] {
            let membership = Membership::after(&events);
            let told = membership.map(|it| it.lets(&caller, &acting("mbr_1")));
            assert_eq!(told, lets, "{events:?}");
        }
        let nameless = [granted(&json!({ "membershipId": "" }))];
        let membership = Membership::after(&nameless).unwrap();
        assert!(!membership.lets(&caller, &acting("")));
    }
}
