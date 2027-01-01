//! What agents change of accounts and their people, for who operates the platform. Each tool ends in the command
//! of a route, and refuses before it in the order and the words of its `mcp.ts`. The host keeps the keys.

use super::{refusal, result, told};
use crate::{
    NAME, account_commands as account, accounts, api_key_changes,
    attempts::{Action, is_expiry},
    changes,
    closing::MARKETPLACE,
    commands::{Commands, Ended},
    invitations,
    members::OWNER,
    memberships,
    owners::{CANCELLED, RESENT, is_grantable},
    routes::{
        ACCOUNT, BADGE, BADGES, CANCEL, CLOSE, CONTACTS, DECLINE, INVITATIONS, REACTIVATE,
        REACTIVATE_USER, REINSTATE, RESEND, REVOKE, REVOKE_KEY, ROLE, SUSPEND, SUSPEND_USER, USER,
        VERIFY, WAY, WAYS,
    },
    user_commands as user,
    wallet::SETTLEMENT,
};
use chase_sets_api_mounts::{
    Answer, Caller, Commits, Failed, PLATFORM_ADMIN,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_event_store::{Pool, create_id};
use chase_sets_projection_runner::time;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const RENAME: &str = "identity.update-account-profile";
const SUSPEND_IT: &str = "identity.suspend-account";
const REACTIVATE_IT: &str = "identity.reactivate-account";
const CLOSE_IT: &str = "identity.close-account";
const ASSIGN: &str = "identity.assign-account-badge";
const REMOVE: &str = "identity.remove-account-badge";
const RENAME_USER: &str = "identity.update-user-profile";
const REACH: &str = "identity.add-user-contact-method";
const PROVE: &str = "identity.verify-user-contact-method";
const LET_IN: &str = "identity.enable-user-auth-method";
const LET_IN_NO_MORE: &str = "identity.disable-user-auth-method";
const SUSPEND_THEM: &str = "identity.suspend-user";
const REACTIVATE_THEM: &str = "identity.reactivate-user";
const INVITE_AND_SEND: &str = "identity.create-and-send-invitation";
const INVITE_AGAIN_AND_SEND: &str = "identity.resend-and-send-invitation";
const INVITE: &str = "identity.create-invitation";
const INVITE_AGAIN: &str = "identity.resend-invitation";
const CALL_OFF: &str = "identity.cancel-invitation";
const TURN_DOWN: &str = "identity.decline-invitation";
const CHANGE_ROLE: &str = "identity.change-membership-role";
const REVOKE_IT: &str = "identity.revoke-membership";
const REINSTATE_IT: &str = "identity.reinstate-membership";
const REVOKE_A_KEY: &str = "identity.revoke-api-key";

const fn tool(name: &'static str, method: Method, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (method, path),
        answers_once: false,
        reads_too: &[],
    }
}

/// These also have the link sent to who is invited, which is Auth's to do. So Auth offers them, and has [`invited`]
/// do the rest. The routes beside them send nothing.
pub static SENT: [Tool; 2] = [
    tool(INVITE_AND_SEND, Method::POST, INVITATIONS),
    tool(INVITE_AGAIN_AND_SEND, Method::POST, RESEND),
];

/// All but [`SENT`].
pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(RENAME, Method::PUT, ACCOUNT),
        tool(SUSPEND_IT, Method::POST, SUSPEND),
        tool(REACTIVATE_IT, Method::POST, REACTIVATE),
        tool(CLOSE_IT, Method::POST, CLOSE),
        tool(ASSIGN, Method::POST, BADGES),
        tool(REMOVE, Method::DELETE, BADGE),
        tool(RENAME_USER, Method::PUT, USER),
        tool(REACH, Method::POST, CONTACTS),
        tool(PROVE, Method::POST, VERIFY),
        tool(LET_IN, Method::POST, WAYS),
        tool(LET_IN_NO_MORE, Method::DELETE, WAY),
        tool(SUSPEND_THEM, Method::POST, SUSPEND_USER),
        tool(REACTIVATE_THEM, Method::POST, REACTIVATE_USER),
        tool(INVITE, Method::POST, INVITATIONS),
        tool(INVITE_AGAIN, Method::POST, RESEND),
        tool(CALL_OFF, Method::POST, CANCEL),
        tool(TURN_DOWN, Method::POST, DECLINE),
        tool(CHANGE_ROLE, Method::PUT, ROLE),
        tool(REVOKE_IT, Method::POST, REVOKE),
        tool(REINSTATE_IT, Method::POST, REINSTATE),
        tool(REVOKE_A_KEY, Method::POST, REVOKE_KEY),
    ],
    runs: |hosted| {
        Arc::new(Changes {
            db: hosted.database(NAME),
            marketplace: hosted.database(MARKETPLACE),
            settlement: hosted.database(SETTLEMENT),
        })
    },
};

pub(crate) const SIGNED_OUT: &str = "An authenticated operator is required.";
pub(crate) const NO_ADMIN: &str = "Platform-admin authority is required.";
pub(crate) const LAST_WAY: &str =
    "Nothing was changed: this is the only way left to sign in to this account.";
pub(crate) const NO_SUCH_ROLE: &str = "roleKey is invalid.";
pub(crate) const NO_SUCH_END: &str = "expiresAt must be a valid timestamp.";
pub(crate) const BY_PEOPLE_ALONE: &str =
    "Platform-admin membership changes require human presence.";
pub(crate) const ABOVE: &str =
    "The authenticated actor cannot manage a member whose role is above their own.";
pub(crate) const LAST_OWNER: &str = "Cannot remove the last owner.";
/// The rows of an account's members are not up to date yet. Nothing was changed.
pub(crate) const UNSURE: &str = "INDETERMINATE";

/// How long an invitation may be accepted.
const LASTS: i64 = 7 * 24 * 60 * 60 * 1_000;

impl From<Ended> for Stopped {
    fn from(ended: Ended) -> Self {
        match ended {
            Ended::Told(answer) => refusal(&answer),
            Ended::Unsure => told(UNSURE),
            Ended::Failed(failed) => Self::Failed(failed),
        }
    }
}

struct Changes {
    db: Pool,
    marketplace: Pool,
    settlement: Pool,
}

impl Runs for Changes {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.make(&call).await })
    }
}

/// Who changes something. The host lets in nobody else.
fn operator(call: &ToolCall) -> Result<&Caller, Stopped> {
    let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
    if call.is_admins() {
        Ok(caller)
    } else {
        Err(told(NO_ADMIN))
    }
}

/// What a tool of [`SENT`] stores, and tells once the link was sent. `commits` is how far Auth has to read
/// to know of it.
pub async fn invited(
    (db, marketplace): (&Pool, &Pool),
    call: &ToolCall,
    commits: &Commits,
) -> Result<Value, Stopped> {
    let commands = &Commands {
        db,
        marketplace,
        // As in `createActorEventStoreContext`.
        context: changes::context(operator(call)?, None),
        commits,
    };
    result(match call.tool.name {
        INVITE_AND_SEND => invite(commands, call).await?,
        _ => of_an_invitation(commands, call).await?,
    })
}

impl Changes {
    async fn make(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let caller = operator(call)?;
        let commits = Commits::default();
        let commands = &Commands {
            db: &self.db,
            marketplace: &self.marketplace,
            // As in `createActorEventStoreContext`.
            context: changes::context(caller, None),
            commits: &commits,
        };
        let done = match call.tool.name {
            RENAME | SUSPEND_IT | REACTIVATE_IT | CLOSE_IT | ASSIGN | REMOVE => {
                self.of_an_account(commands, call).await?
            }
            RENAME_USER | REACH | PROVE | LET_IN | LET_IN_NO_MORE | SUSPEND_THEM
            | REACTIVATE_THEM => of_a_user(commands, call).await?,
            INVITE => invite(commands, call).await?,
            INVITE_AGAIN | CALL_OFF | TURN_DOWN => of_an_invitation(commands, call).await?,
            CHANGE_ROLE | REVOKE_IT | REINSTATE_IT => of_a_membership(commands, call).await?,
            REVOKE_A_KEY => {
                let key = call.id("apiKeyId", "key")?;
                api_key_changes::revoke(commands, &caller.user_id, true, &key).await?
            }
            _ => return Err(Failed("a tool has no handler".into()).into()),
        };
        result(done)
    }

    async fn of_an_account(
        &self,
        commands: &Commands<'_>,
        call: &ToolCall,
    ) -> Result<Answer, Stopped> {
        let id = &call.id("accountId", "acc")?;
        let badge = || one_of(call, "badgeKey", &accounts::BADGES);
        Ok(match call.tool.name {
            RENAME => {
                let names = json!({
                    "name": required(call, "name")?,
                    "displayName": required(call, "displayName")?,
                });
                account::rename(commands, id, &names).await?
            }
            SUSPEND_IT => {
                let why = enforcement(call, &account::REASONS)?;
                account::suspend(commands, id, &why).await?
            }
            REACTIVATE_IT => {
                let why = enforcement(call, &account::REVERSAL_REASONS)?;
                account::reactivate(commands, id, &why).await?
            }
            CLOSE_IT => {
                let why = enforcement(call, &account::REASONS)?;
                account::close(commands, &self.settlement, id, true, &why).await?
            }
            ASSIGN => account::give(commands, id, badge()?).await?,
            _ => account::take(commands, id, badge()?).await?,
        })
    }
}

async fn of_a_user(commands: &Commands<'_>, call: &ToolCall) -> Result<Answer, Stopped> {
    let id = &call.id("userId", "usr")?;
    let way = || one_of(call, "authMethod", &user::WAYS).map(Some);
    Ok(match call.tool.name {
        RENAME_USER => {
            let names = json!({
                "displayName": required(call, "displayName")?,
                "givenName": required(call, "givenName")?,
                "familyName": required(call, "familyName")?,
            });
            user::rename(commands, id, &names).await?
        }
        REACH => {
            let sorts = [user::Sort::Email, user::Sort::Phone].map(user::Sort::name);
            let contact = json!({
                "contactMethodType": one_of(call, "contactMethodType", &sorts)?,
                "value": required(call, "value")?,
                "contactMethodId": create_id("ctm"),
            });
            user::reach(commands, id, &contact).await?
        }
        PROVE => {
            let given = call.text("contactMethodId").unwrap_or_default();
            let contact = user::contact(&given, id).map_err(|answer| refusal(&answer))?;
            user::verify(commands, id, contact, changes::now() as i64).await?
        }
        LET_IN => user::sign_in_by(commands, id, way()?, true).await?,
        LET_IN_NO_MORE => {
            let done = user::sign_in_no_more_by(commands, id, way()?).await;
            done.map_err(|ended| match Stopped::from(ended) {
                Stopped::Told(words) if words == user::LAST => told(LAST_WAY),
                stopped => stopped,
            })?
        }
        name => user::suspend(commands, id, name == SUSPEND_THEM).await?,
    })
}

async fn invite(commands: &Commands<'_>, call: &ToolCall) -> Result<Answer, Stopped> {
    let account = call.id("accountId", "acc")?;
    let there = accounts::read(commands.db, &account).await?;
    there.ok_or_else(|| told(accounts::NOT_FOUND))?;
    let role = role(call)?;
    let email = required(call, "email")?;
    let until = time::iso(changes::now() as i64 + LASTS);
    let until = until.ok_or_else(|| Failed("an invitation has no end".into()))?;
    let id = create_id("ivt");
    let email = || Ok(email.as_str());
    Ok(invitations::invite(commands, &id, &account, &role, email, &until).await?)
}

async fn of_an_invitation(commands: &Commands<'_>, call: &ToolCall) -> Result<Answer, Stopped> {
    let id = &call.id("invitationId", "ivt")?;
    let row = invitations::read(commands.db, id).await?;
    let row = row.ok_or_else(|| told(invitations::NOT_FOUND))?;
    if crate::some(row.get("status")) != Some("pending") {
        return Err(told(invitations::OVER));
    }
    let (kind, payload) = match call.tool.name {
        INVITE_AGAIN | INVITE_AGAIN_AND_SEND => {
            let until = required(call, "expiresAt")?;
            if !is_expiry(&until) {
                return Err(told(NO_SUCH_END));
            }
            (RESENT, json!({ "expiresAt": until }))
        }
        CALL_OFF => (CANCELLED, json!({})),
        _ => (invitations::DECLINED, json!({})),
    };
    Ok(invitations::settle(commands, id, kind, payload).await?)
}

/// `loadMembership` and what follows it. Whoever operates the platform may do whatever its administrators may.
async fn of_a_membership(commands: &Commands<'_>, call: &ToolCall) -> Result<Answer, Stopped> {
    let id = &call.id("membershipId", "mbr")?;
    let row = memberships::read(commands.db, id).await?;
    let row = row.ok_or_else(|| told(memberships::NOT_FOUND))?;
    let of = crate::some(row.get("role_key")).unwrap_or_default();
    if of == PLATFORM_ADMIN {
        return Err(told(BY_PEOPLE_ALONE));
    }
    if !is_grantable(of) {
        return Err(told(ABOVE));
    }
    let (action, wanted) = match call.tool.name {
        CHANGE_ROLE => (Action::ChangeRole, role(call)?),
        REVOKE_IT => (Action::Revoke, String::new()),
        // It takes no owner away.
        _ => (Action::Reinstate, OWNER.to_owned()),
    };
    if memberships::takes_the_last_owner(commands.db, &row, &wanted).await? {
        return Err(told(LAST_OWNER));
    }
    Ok(memberships::apply(commands, id, PLATFORM_ADMIN, action, &wanted).await?)
}

/// `requiredString`
fn required(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = call.text(name);
    text.ok_or_else(|| Stopped::Told(format!("{name} is required.")))
}

/// `enumString`
fn one_of(call: &ToolCall, name: &str, known: &[&'static str]) -> Result<&'static str, Stopped> {
    let given = required(call, name)?;
    let one = known.iter().find(|one| **one == given);
    let refused = || Stopped::Told(format!("{name} must be one of: {}.", known.join(", ")));
    one.copied().ok_or_else(refused)
}

/// `parseGrantableRoleKey`
fn role(call: &ToolCall) -> Result<String, Stopped> {
    let role = required(call, "roleKey")?;
    if is_grantable(&role) {
        Ok(role)
    } else {
        Err(told(NO_SUCH_ROLE))
    }
}

/// `enforcementRequest`, as the body of a route.
fn enforcement(call: &ToolCall, reasons: &[&'static str]) -> Result<Vec<u8>, Stopped> {
    let reason = one_of(call, "reason", reasons)?;
    let reference = call.arguments.get("reference");
    Ok(json!({ "reason": reason, "reference": reference })
        .to_string()
        .into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::StatusCode;

    fn call(arguments: Value) -> ToolCall {
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are named")
        };
        ToolCall {
            tool: &TOOLS.tools[0],
            arguments,
            caller: None,
            acting: None,
            is_operators: true,
            is_repeat: false,
            origin: String::new(),
            address: None,
            trace: None,
        }
    }

    #[test]
    fn what_is_missing_or_unknown_is_told_by_its_name() {
        let call =
            call(json!({ "name": " Shop\u{feff}", "blank": " ", "way": "fax", "roleKey": "king" }));
        assert_eq!(required(&call, "name"), Ok("Shop".into()));
        for name in ["blank", "missing"] {
            let words = format!("{name} is required.");
            assert_eq!(required(&call, name), Err(told(&words)));
            assert_eq!(one_of(&call, name, &user::WAYS), Err(told(&words)));
        }
        let words = "way must be one of: password, magic-link, passkey, sms-code, social-login.";
        assert_eq!(one_of(&call, "way", &user::WAYS), Err(told(words)));
        assert_eq!(role(&call), Err(told(NO_SUCH_ROLE)));
    }

    #[test]
    fn a_role_of_the_platform_is_nobodys_to_give() {
        let of = |role_key: &str| role(&call(json!({ "roleKey": role_key })));
        assert_eq!(of(" owner "), Ok("owner".into()));
        assert_eq!(of(PLATFORM_ADMIN), Err(told(NO_SUCH_ROLE)));
    }

    #[test]
    fn a_reason_is_asked_as_its_route_is() {
        let given = json!({ "reason": "payment-risk", "reference": null });
        let asked = enforcement(&call(given.clone()), &account::REASONS).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&asked).unwrap(), given);
        assert!(enforcement(&call(given), &account::REVERSAL_REASONS).is_err());
    }

    #[test]
    fn a_refusal_without_words_is_told_by_its_code() {
        let unsafe_name = Answer::refused(StatusCode::BAD_REQUEST, "text_unsafe_link", None);
        assert_eq!(
            Stopped::from(Ended::from(unsafe_name)),
            told("text_unsafe_link")
        );
        let lost = Ended::Failed(Failed("a connection was lost".into()));
        assert!(matches!(Stopped::from(lost), Stopped::Failed(_)));
    }
}
