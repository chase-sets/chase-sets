//! What a stream says where a row is not there yet, or not up to date: `evolveAccount`, `evolveUser`,
//! `evolveMembership` and `evolveInvitation`, as far as a read needs them.

use crate::{Row, some};
use chase_sets_api_mounts::{Caller, Failed, PLATFORM_ADMIN};
use chase_sets_event_store::{Pool, Stored, read_stream};
use chase_sets_identity_account_state::{Status, fold};
use serde_json::Value;

pub async fn events(db: &Pool, stream: &str) -> Result<Vec<Stored>, Failed> {
    Ok(read_stream(&mut db.session().await?, stream, usize::MAX).await?)
}

/// No stream is named: its id is a person's.
fn unknown() -> Failed {
    Failed("an identity stream cannot be read".into())
}

/// `accountRowFromState`: an account as its row will be, but for when it changed.
pub async fn account(db: &Pool, id: &str) -> Result<Option<Row>, Failed> {
    account_of(&events(db, &format!("identity.account-{id}")).await?)
}

fn account_of(events: &[Stored]) -> Result<Option<Row>, Failed> {
    let history = events.iter().map(|it| (it.kind.as_str(), &it.payload));
    let account = fold(history).map_err(|_| unknown())?;
    if some(account.id).is_none() || some(account.account_type).is_none() {
        return Ok(None);
    }
    let name = account.name.filter(|name| !name.is_null());
    let status = match account.status {
        Status::Active => "active",
        Status::Suspended => "suspended",
        Status::Closed => "closed",
    };
    let started = account.window.and_then(|window| window.started_at);
    let ends = account.window.and_then(|window| window.ends_at);
    let or_null = |value: Option<&Value>| Some(value.cloned().unwrap_or_default());
    // What an event does not say is not told either.
    let told = [
        ("account_id", account.id.cloned()),
        ("account_type", account.account_type.cloned()),
        ("badges", Some(account.badges.into())),
        ("founder_number", or_null(account.founder_number)),
        ("founders_window_started_at", or_null(started)),
        ("founders_window_ends_at", or_null(ends)),
        ("display_name", account.display_name.cloned()),
        ("name", name.or(account.display_name).cloned()),
        ("status", Some(status.into())),
        ("updated_at", Some("".into())),
    ];
    let told = told.into_iter();
    let told = told.filter_map(|(name, value)| Some((name.to_owned(), value?)));
    Ok(Some(told.collect()))
}

/// What a user is called by, as far as their stream says.
#[derive(Debug, Default, Eq, PartialEq)]
pub struct User {
    pub display_name: Option<String>,
    pub primary_email: Option<String>,
}

/// None for a user whose stream was never begun.
pub async fn user(db: &Pool, id: &str) -> Result<Option<User>, Failed> {
    user_of(&events(db, &format!("identity.user-{id}")).await?)
}

fn user_of(events: &[Stored]) -> Result<Option<User>, Failed> {
    let mut user = None;
    let mut begun = User::default();
    for Stored { kind, payload, .. } in events {
        let text = |name: &str| payload[name].as_str().map(str::to_owned);
        match kind.strip_prefix("identity.user.").ok_or_else(unknown)? {
            "created" => {
                begun = User {
                    display_name: text("displayName"),
                    primary_email: text("primaryEmail"),
                };
                user = some(payload.get("userId")).map(|_| ());
            }
            "profile-updated" => begun.display_name = text("displayName"),
            "contact-method-added"
            | "contact-method-verified"
            | "auth-method-enabled"
            | "auth-method-disabled"
            | "password-credential-attached"
            | "passkey-registered"
            | "social-login-linked"
            | "suspended"
            | "reactivated" => {}
            _ => return Err(unknown()),
        }
    }
    Ok(user.map(|()| begun))
}

#[derive(Debug, Default, Eq, PartialEq)]
pub struct Membership {
    pub id: Option<String>,
    pub user_id: Option<String>,
    pub account_id: Option<String>,
    pub role_key: Option<String>,
    pub is_active: bool,
}

pub async fn membership(db: &Pool, id: &str) -> Result<Membership, Failed> {
    membership_of(&events(db, &format!("identity.membership-{id}")).await?)
}

/// `createIdentityOperatorAuthority`: whether the membership's own stream says that this caller operates the
/// platform. The role they come with is read from a projection and is not looked at.
pub async fn operates(db: &Pool, caller: &Caller, membership_id: &str) -> Result<bool, Failed> {
    let known = is_operator(db, caller, membership_id).await?;
    Ok(known.unwrap_or(false))
}

/// As `operates`, or none where nothing is stored of the membership, which says neither yes nor no.
pub async fn is_operator(
    db: &Pool,
    caller: &Caller,
    membership_id: &str,
) -> Result<Option<bool>, Failed> {
    let denied = denies_operator(db, caller, membership_id).await?;
    Ok((denied != Some(UNKNOWN)).then_some(denied.is_none()))
}

/// The one of `OperatorAuthorityDenialReason` that is no answer: nobody could say.
pub const UNKNOWN: &str = "authority-unavailable";

/// `OperatorAuthorityDenialReason`: why this caller does not operate the platform. None where they do.
pub async fn denies_operator(
    db: &Pool,
    caller: &Caller,
    membership_id: &str,
) -> Result<Option<&'static str>, Failed> {
    if membership_id.is_empty() {
        return Ok(Some("no-membership"));
    }
    let told = membership(db, membership_id).await?;
    let is_theirs = told.user_id.as_ref() == Some(&caller.user_id)
        && told.account_id.as_ref() == Some(&caller.account_id);
    Ok(if told.id.is_none() {
        Some(UNKNOWN)
    } else if !is_theirs {
        Some("membership-mismatch")
    } else if !told.is_active {
        Some("inactive")
    } else if told.role_key.as_deref() != Some(PLATFORM_ADMIN) {
        Some("not-platform-admin")
    } else {
        None
    })
}

/// `forGrantCreator`: whether this person operates the platform still, by the streams of the membership, of
/// its account and of the person. All three have to be active.
pub async fn operates_still(db: &Pool, user_id: &str, membership_id: &str) -> Result<bool, Failed> {
    let told = membership(db, membership_id).await?;
    let is_operator = told.id.is_some()
        && told.user_id.as_deref() == Some(user_id)
        && told.is_active
        && told.role_key.as_deref() == Some(PLATFORM_ADMIN);
    let Some(account) = told.account_id.filter(|_| is_operator) else {
        return Ok(false);
    };
    // Both are read before either says no, since one that cannot be read says neither.
    let account = events(db, &format!("identity.account-{account}")).await?;
    let user = events(db, &format!("identity.user-{user_id}")).await?;
    let (account, user) = (is_active_account(&account)?, is_active_user(&user)?);
    Ok(account && user)
}

fn is_active_account(events: &[Stored]) -> Result<bool, Failed> {
    let history = events.iter().map(|it| (it.kind.as_str(), &it.payload));
    let account = fold(history).map_err(|_| unknown())?;
    Ok(some(account.id).is_some() && account.status == Status::Active)
}

fn is_active_user(events: &[Stored]) -> Result<bool, Failed> {
    let mut is_active = true;
    for Stored { kind, .. } in events {
        match kind.as_str() {
            "identity.user.created" | "identity.user.reactivated" => is_active = true,
            "identity.user.suspended" => is_active = false,
            _ => {}
        }
    }
    Ok(user_of(events)?.is_some() && is_active)
}

fn membership_of(events: &[Stored]) -> Result<Membership, Failed> {
    let mut membership = Membership::default();
    for Stored { kind, payload, .. } in events {
        let text = |name: &str| some(payload.get(name)).map(str::to_owned);
        match kind
            .strip_prefix("identity.membership.")
            .ok_or_else(unknown)?
        {
            "granted" => {
                membership = Membership {
                    id: text("membershipId"),
                    user_id: text("userId"),
                    account_id: text("accountId"),
                    role_key: text("roleKey"),
                    is_active: true,
                };
            }
            "role-changed" => membership.role_key = text("roleKey"),
            "revoked" => membership.is_active = false,
            "reinstated" => membership.is_active = true,
            _ => return Err(unknown()),
        }
    }
    Ok(membership)
}

/// An invitation, without what proves it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invitation {
    pub id: String,
    pub account_id: String,
    pub email: String,
    pub role_key: String,
    pub status: &'static str,
    pub expires_at: String,
    pub accepted_by: Option<String>,
}

/// None for an invitation whose stream does not say all of it.
pub async fn invitation(db: &Pool, id: &str) -> Result<Option<Invitation>, Failed> {
    invitation_of(&events(db, &format!("identity.invitation-{id}")).await?)
}

fn invitation_of(events: &[Stored]) -> Result<Option<Invitation>, Failed> {
    let mut begun = None;
    let mut status = "pending";
    let mut expires_at = None;
    let mut accepted_by = None;
    for Stored { kind, payload, .. } in events {
        let text = |name: &str| some(payload.get(name)).map(str::to_owned);
        match kind
            .strip_prefix("identity.invitation.")
            .ok_or_else(unknown)?
        {
            "created" => {
                let named = text("invitationId").zip(text("accountId"));
                begun = named.zip(text("email").zip(text("roleKey")));
                (status, expires_at, accepted_by) = ("pending", text("expiresAt"), None);
            }
            "resent" => expires_at = text("expiresAt"),
            "acceptance-token-issued" => {}
            "cancelled" => status = "cancelled",
            "accepted" => (status, accepted_by) = ("accepted", text("userId")),
            "declined" => status = "declined",
            "expired" => status = "expired",
            _ => return Err(unknown()),
        }
    }
    let whole = begun.zip(expires_at);
    Ok(whole.map(
        |(((id, account_id), (email, role_key)), expires_at)| Invitation {
            id,
            account_id,
            email,
            role_key,
            status,
            expires_at,
            accepted_by,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn stream(of: &str, events: &[(&str, Value)]) -> Vec<Stored> {
        let stored = events
            .iter()
            .zip(1..)
            .map(|((kind, payload), version)| Stored {
                id: format!("evt_{version}"),
                version,
                position: version,
                kind: format!("identity.{of}.{kind}"),
                payload: payload.clone(),
                metadata: json!({}),
                performed_by_user_id: "usr_1".into(),
                for_account_id: "acc_1".into(),
            });
        stored.collect()
    }

    #[test]
    fn an_account_is_told_from_its_stream() {
        let created = json!({ "accountId": "acc_1", "name": "Seller", "accountType": "personal", "displayName": "Shop" });
        let told = |events: &[(&str, Value)]| {
            let told = account_of(&stream("account", events)).unwrap();
            told.map(|row| Value::Object(row).to_string())
        };
        assert_eq!(told(&[]), None);
        assert_eq!(told(&[("suspended", json!({}))]), None);
        assert_eq!(
            told(&[("created", created.clone())]).unwrap(),
            r#"{"account_id":"acc_1","account_type":"personal","badges":[],"founder_number":null,"founders_window_started_at":null,"founders_window_ends_at":null,"display_name":"Shop","name":"Seller","status":"active","updated_at":""}"#
        );
        let window = json!({ "betaAccessStartedAt": "1", "foundersWindowEndsAt": "2" });
        let badge = json!({ "badgeKey": "founding-account", "founderNumber": 7 });
        assert_eq!(
            told(&[
                ("created", created.clone()),
                ("founders-window-opened", window),
                ("badge-assigned", badge),
                ("profile-updated", json!({ "displayName": "Shop Two" })),
                ("suspended", json!({})),
            ])
            .unwrap(),
            r#"{"account_id":"acc_1","account_type":"personal","badges":["founding-account"],"founder_number":7,"founders_window_started_at":"1","founders_window_ends_at":"2","display_name":"Shop Two","name":"Shop Two","status":"suspended","updated_at":""}"#
        );
        let odd = stream("account", &[("created", created), ("renamed", json!({}))]);
        assert_eq!(account_of(&odd), Err(unknown()));
    }

    #[test]
    fn a_user_is_told_from_their_stream() {
        let user = |name: &str, email: Option<&str>| {
            Ok(Some(User {
                display_name: Some(name.into()),
                primary_email: email.map(str::to_owned),
            }))
        };
        let created = |email: Value| {
            let data = json!({ "userId": "usr_1", "displayName": "A", "primaryEmail": email });
            ("created", data)
        };
        let told = |events: &[(&str, Value)]| user_of(&stream("user", events));
        assert_eq!(told(&[]), Ok(None));
        assert_eq!(told(&[("suspended", json!({}))]), Ok(None));
        assert_eq!(told(&[created(Value::Null)]), user("A", None));
        assert_eq!(
            told(&[
                created("a@example.test".into()),
                ("passkey-registered", json!({ "credentialId": "1" })),
                ("profile-updated", json!({ "displayName": "B" })),
            ]),
            user("B", Some("a@example.test"))
        );
        assert_eq!(
            told(&[created(Value::Null), ("renamed", json!({}))]),
            Err(unknown())
        );
    }

    #[test]
    fn nobody_operates_from_an_account_or_as_a_person_that_is_not_active() {
        let user = json!({ "userId": "usr_1", "displayName": "A", "primaryEmail": null });
        let told = |events: &[(&str, Value)]| is_active_user(&stream("user", events));
        assert_eq!(told(&[]), Ok(false));
        let mut events = vec![("created", user)];
        assert_eq!(told(&events), Ok(true));
        events.push(("suspended", json!({})));
        events.push(("profile-updated", json!({ "displayName": "B" })));
        assert_eq!(told(&events), Ok(false));
        events.push(("reactivated", json!({})));
        assert_eq!(told(&events), Ok(true));
        events.push(("renamed", json!({})));
        assert_eq!(told(&events), Err(unknown()));

        let account = json!({ "accountId": "acc_1", "name": "Shop", "accountType": "personal", "displayName": "Shop" });
        let told = |events: &[(&str, Value)]| is_active_account(&stream("account", events));
        assert_eq!(told(&[]), Ok(false));
        let mut events = vec![("created", account)];
        assert_eq!(told(&events), Ok(true));
        events.push(("suspended", json!({})));
        assert_eq!(told(&events), Ok(false));
        events.push(("renamed", json!({})));
        assert_eq!(told(&events), Err(unknown()));
    }

    #[test]
    fn a_membership_is_told_from_its_stream() {
        let granted = json!({ "membershipId": "mem_1", "userId": "usr_1", "accountId": "acc_1", "roleKey": "viewer" });
        let told = |events: &[(&str, Value)]| membership_of(&stream("membership", events));
        assert_eq!(told(&[]), Ok(Membership::default()));
        let of = |role: &str, is_active| {
            Ok(Membership {
                id: Some("mem_1".into()),
                user_id: Some("usr_1".into()),
                account_id: Some("acc_1".into()),
                role_key: Some(role.into()),
                is_active,
            })
        };
        let mut events = vec![("granted", granted)];
        assert_eq!(told(&events), of("viewer", true));
        events.push(("role-changed", json!({ "roleKey": "owner" })));
        events.push(("revoked", json!({})));
        assert_eq!(told(&events), of("owner", false));
        events.push(("reinstated", json!({})));
        assert_eq!(told(&events), of("owner", true));
        events.push(("archived", json!({})));
        assert_eq!(told(&events), Err(unknown()));
    }

    #[test]
    fn an_invitation_is_told_from_its_stream() {
        let created = json!({ "invitationId": "ivt_1", "accountId": "acc_1", "email": "a@example.test", "roleKey": "viewer", "expiresAt": "1" });
        let told = |events: &[(&str, Value)]| invitation_of(&stream("invitation", events));
        let of = |status, expires_at: &str, accepted_by: Option<&str>| {
            Ok(Some(Invitation {
                id: "ivt_1".into(),
                account_id: "acc_1".into(),
                email: "a@example.test".into(),
                role_key: "viewer".into(),
                status,
                expires_at: expires_at.into(),
                accepted_by: accepted_by.map(str::to_owned),
            }))
        };
        assert_eq!(told(&[]), Ok(None));
        assert_eq!(told(&[("resent", json!({ "expiresAt": "2" }))]), Ok(None));
        let mut events = vec![("created", created.clone())];
        assert_eq!(told(&events), of("pending", "1", None));
        let issued = json!({ "tokenHash": "x", "expiresAt": "9" });
        events.push(("acceptance-token-issued", issued));
        events.push(("resent", json!({ "expiresAt": "2" })));
        assert_eq!(told(&events), of("pending", "2", None));
        for status in ["cancelled", "declined", "expired"] {
            let ended = [&events[..], &[(status, json!({}))]].concat();
            assert_eq!(told(&ended), of(status, "2", None));
        }
        events.push(("accepted", json!({ "userId": "usr_1", "acceptedAt": "3" })));
        assert_eq!(told(&events), of("accepted", "2", Some("usr_1")));
        events.push(("created", created.clone()));
        assert_eq!(told(&events), of("pending", "1", None));
        events.push(("resent", json!({})));
        assert_eq!(told(&events), Ok(None));
        for missing in ["invitationId", "accountId", "email", "roleKey", "expiresAt"] {
            let mut less = created.clone();
            less[missing] = "".into();
            assert_eq!(told(&[("created", less)]), Ok(None), "{missing}");
        }
        let odd = [("created", created), ("renamed", json!({}))];
        assert_eq!(told(&odd), Err(unknown()));
    }
}
