//! The platform's own administrator, whom each release makes sure of: `bootstrapPlatformAdminIdentity` of
//! `support/runtime-support/production-bootstrap.ts`.
//!
//! No route leads here. Whoever runs the platform names them in its settings, so nobody has to prove the address. What
//! is there already stays as it is, except that the membership always has the role of an administrator.

use crate::{
    commands::{Commands, Ended, refused},
    members::{self, Member},
    names,
    owners::{Account, User, event},
    user_commands::{self, Sort},
};
use chase_sets_api_mounts::{Commits, Failed, PLATFORM_ADMIN};
use chase_sets_event_store::{Context, NewEvent, Pool, now};
use chase_sets_projection_runner::js;
use serde_json::json;

pub const USER: &str = "usr_platform_admin";
/// Auth's id of their password.
pub const CREDENTIAL: &str = "crd_platform_admin_password";
const ACCOUNT: &str = "acc_platform_admin";
const MEMBERSHIP: &str = "mbr_platform_admin";
const PASSWORD: &str = "password";
const ATTACHED: &str = "identity.user.password-credential-attached";
const ENDED: &str = "Only active memberships can change roles.";

/// Who they are, as the settings say it.
#[derive(Clone, Copy)]
pub struct Named<'a> {
    pub email: &'a str,
    pub name: &'a str,
    pub account: &'a str,
}

/// What was missing, and is there now.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Made {
    pub account: bool,
    pub user: bool,
    pub membership: bool,
    /// They belonged to the account in another role.
    pub role: bool,
}

/// Three changes, one after the other. A run that ends between them is finished by the next one. `marketplace` is
/// asked only where the role changes, because grants may rest on the earlier one.
pub async fn ensure(db: &Pool, marketplace: &Pool, named: Named<'_>) -> Result<Made, Failed> {
    let commits = Commits::default();
    let commands = Commands {
        db,
        marketplace,
        context: Context {
            tenant_id: "tnt_identity".into(),
            performed_by_user_id: "usr_identity_system".into(),
            for_account_id: "acc_identity_system".into(),
            trace: None,
        },
        commits: &commits,
    };
    let mut made = Made::default();
    let done = async {
        let account = |it: &Account| {
            let created = it
                .status
                .is_none()
                .then(|| new_account(named))
                .transpose()?;
            made.account = created.is_some();
            Ok(created)
        };
        commands.carry_out(ACCOUNT, account).await?;
        let user = |it: &User| {
            made.user = !it.is_made;
            if it.is_made {
                return Ok(vec![]);
            }
            new_user(named, &now())
        };
        commands.carry_out_all(USER, user).await?;
        let member = |it: &Member| {
            let change = membership(it)?;
            made.membership = change
                .as_ref()
                .is_some_and(|it| it.kind == members::GRANTED);
            made.role = change.is_some() && !made.membership;
            Ok(change)
        };
        commands.carry_out(MEMBERSHIP, member).await?;
        Ok(())
    };
    done.await.map_err(why)?;
    Ok(made)
}

fn new_account(named: Named<'_>) -> Result<NewEvent, Ended> {
    let name = js::trim(named.account);
    if let Some(why) = names::refusal(name) {
        return Err(refused(why));
    }
    let created = json!({
        "accountId": ACCOUNT,
        "name": name,
        "accountType": "business",
        "displayName": name,
    });
    Ok(event("identity.account.created", created))
}

/// All in one append, so that nobody is left who cannot sign in.
fn new_user(named: Named<'_>, now: &str) -> Result<Vec<NewEvent>, Ended> {
    let email = Sort::Email.told(named.email);
    if email.is_empty() {
        return Err(refused("Primary contact method is required."));
    }
    let mut words = named
        .name
        .split(js::is_whitespace)
        .filter(|word| !word.is_empty());
    let given = words.next().unwrap_or_default();
    let family: Vec<_> = words.collect();
    let created = json!({
        "userId": USER,
        "displayName": js::trim(named.name),
        "givenName": given,
        "familyName": family.join(" "),
        "primaryEmail": email,
        "primaryContactMethod": {
            "contactMethodId": format!("{USER}-primary-email"),
            "type": Sort::Email.name(),
            "value": email,
            "verifiedAt": now,
        },
    });
    Ok(vec![
        event(user_commands::CREATED, created),
        event(user_commands::ENABLED, json!({ "authMethod": PASSWORD })),
        event(ATTACHED, json!({ "credentialId": CREDENTIAL })),
    ])
}

fn membership(member: &Member) -> Result<Option<NewEvent>, Ended> {
    if member.account().is_none() {
        let granted = json!({
            "membershipId": MEMBERSHIP,
            "userId": USER,
            "accountId": ACCOUNT,
            "roleKey": PLATFORM_ADMIN,
        });
        return Ok(Some(event(members::GRANTED, granted)));
    }
    if member.role() == PLATFORM_ADMIN {
        return Ok(None);
    }
    if member.status() != "active" {
        return Err(refused(ENDED));
    }
    let role = json!({ "roleKey": PLATFORM_ADMIN });
    Ok(Some(event(members::ROLE_CHANGED, role)))
}

/// The texts of a refusal are the rules above and hold nothing of a setting.
fn why(ended: Ended) -> Failed {
    match ended {
        Ended::Failed(failed) => failed,
        Ended::Told(answer) => {
            let said = answer.body["error"]["message"].as_str();
            Failed(format!(
                "Identity refused it: {}",
                said.unwrap_or("no reason")
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NAMED: Named<'_> = Named {
        email: " Ada@Example.test ",
        name: " Ada  King Lovelace ",
        account: " Chase Sets Platform ",
    };

    fn member(events: &[(&str, serde_json::Value)]) -> Member {
        let mut member = Member::default();
        for (kind, payload) in events {
            member.take(MEMBERSHIP, kind, payload).unwrap();
        }
        member
    }

    #[test]
    fn somebody_new_can_sign_in_from_the_first_event_on() {
        let events = new_user(NAMED, "2026-12-31T00:00:00.000Z").unwrap();
        let told: Vec<_> = events.iter().map(|it| (it.kind, &it.payload)).collect();
        let created = json!({
            "userId": "usr_platform_admin",
            "displayName": "Ada  King Lovelace",
            "givenName": "Ada",
            "familyName": "King Lovelace",
            "primaryEmail": "ada@example.test",
            "primaryContactMethod": {
                "contactMethodId": "usr_platform_admin-primary-email",
                "type": "email",
                "value": "ada@example.test",
                "verifiedAt": "2026-12-31T00:00:00.000Z",
            },
        });
        assert_eq!(told[0], ("identity.user.created", &created));
        let (way, id) = (
            json!({ "authMethod": "password" }),
            json!({ "credentialId": "crd_platform_admin_password" }),
        );
        assert_eq!(told[1], ("identity.user.auth-method-enabled", &way));
        assert_eq!(told[2], (ATTACHED, &id));
        assert!(
            new_user(
                Named {
                    email: " ",
                    ..NAMED
                },
                ""
            )
            .is_err()
        );
    }

    #[test]
    fn an_account_name_that_nobody_may_have_is_refused_without_being_told() {
        let created = new_account(NAMED).unwrap();
        assert_eq!(created.payload["name"], "Chase Sets Platform");
        let hidden = Named {
            account: "a\u{202e}b",
            ..NAMED
        };
        let refused = why(new_account(hidden).unwrap_err());
        assert_eq!(refused.0, "Identity refused it: text_direction_override");
    }

    #[test]
    fn they_are_an_administrator_whatever_they_were() {
        let granted = membership(&member(&[])).unwrap().unwrap();
        assert_eq!(granted.kind, members::GRANTED);
        let is = |role: &str| {
            let mut of = granted.payload.clone();
            of["roleKey"] = role.into();
            (members::GRANTED, of)
        };
        assert_eq!(membership(&member(&[is(PLATFORM_ADMIN)])).unwrap(), None);
        let changed = membership(&member(&[is("viewer")])).unwrap().unwrap();
        assert_eq!(changed.kind, members::ROLE_CHANGED);
        assert_eq!(changed.payload, json!({ "roleKey": PLATFORM_ADMIN }));
        let ended = (members::REVOKED, json!({}));
        assert!(membership(&member(&[is("viewer"), ended.clone()])).is_err());
        assert_eq!(
            membership(&member(&[is(PLATFORM_ADMIN), ended])).unwrap(),
            None
        );
    }
}
