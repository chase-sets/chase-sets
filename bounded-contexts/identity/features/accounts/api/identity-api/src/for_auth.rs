//! What Auth has recorded here of a person once they have proved who they are: the routes below `/internal/auth`
//! of `api.ts`, which Auth's TypeScript calls over HTTP with a secret of ours.
//!
//! No route leads here, and nobody is asked who they are. Whoever calls one of these has shown already that the
//! person may do what it records, and has stored its own part. Each can be called again: what is so already is not
//! recorded twice.

pub use crate::logins::Owner as LoginOwner;
use crate::{
    commands::{Commands, Ended, refused},
    logins,
    owners::{User, event},
    user_commands::{UNMADE, sign_in_by},
};
use chase_sets_api_mounts::{Commits, Failed};
use chase_sets_event_store::{Context, Pool, Trace};
use serde_json::json;

const PASSWORD: &str = "identity.user.password-credential-attached";
const PASSKEY: &str = "identity.user.passkey-registered";

pub struct ForAuth<'a> {
    commands: Commands<'a>,
}

impl<'a> ForAuth<'a> {
    /// `marketplace` is where grants are kept that rest on a person. Nothing below closes any.
    pub fn new(
        db: &'a Pool,
        marketplace: &'a Pool,
        trace: Option<Trace>,
        commits: &'a Commits,
    ) -> Self {
        // `createAuthBootstrapContext`: these are events of ours, whoever asked Auth for them.
        let context = Context {
            tenant_id: "tnt_identity".into(),
            performed_by_user_id: "usr_identity_system".into(),
            for_account_id: "acc_identity_system".into(),
            trace,
        };
        let commands = Commands {
            db,
            marketplace,
            context,
            commits,
        };
        Self { commands }
    }

    /// `enablePasswordCredentialForAuth`: that they sign in with a password, and Auth's id of it.
    pub async fn attach_password(&self, user: &str, credential: &str) -> Result<(), Failed> {
        let is_so = |it: &User| it.password.as_deref() == Some(credential);
        let added = self.add("password", user, (PASSWORD, credential), is_so);
        added.await.map_err(undone)
    }

    /// `registerPasskeyCredentialForAuth`: the same of a passkey, of which they may have more than one.
    pub async fn attach_passkey(&self, user: &str, credential: &str) -> Result<(), Failed> {
        let is_so = |it: &User| it.passkeys.contains(credential);
        let added = self.add("passkey", user, (PASSKEY, credential), is_so);
        added.await.map_err(undone)
    }

    /// `disablePasskeySignInForAuth`: that no passkey signs them in any more.
    pub async fn end_passkeys(&self, user: &str) -> Result<(), Failed> {
        let ended = sign_in_by(&self.commands, user, Some("passkey"), false).await;
        ended.map(drop).map_err(undone)
    }

    /// `resolveSocialLoginSubject`: whom a login with another company lets in. What that takes to find out is
    /// stored, and is no change of whoever asks.
    pub async fn login_owner(&self, provider: &str, subject: &str) -> Result<LoginOwner, Failed> {
        let Commands { db, context, .. } = &self.commands;
        let owner = logins::owner(db, context, provider, subject).await;
        owner.map_err(undone)
    }

    /// These are two changes, so the first may be all there is of it until it is called again.
    async fn add(
        &self,
        way: &str,
        user: &str,
        (kind, credential): (&'static str, &str),
        is_so: impl Fn(&User) -> bool,
    ) -> Result<(), Ended> {
        sign_in_by(&self.commands, user, Some(way), true).await?;
        let added = self.commands.carry_out(user, |it: &User| {
            if !it.is_made {
                return Err(refused(UNMADE));
            }
            let added = || event(kind, json!({ "credentialId": credential }));
            Ok((!is_so(it)).then(added))
        });
        added.await.map(drop)
    }
}

/// Auth has no answer of its own for a change that Identity did not make.
fn undone(ended: Ended) -> Failed {
    match ended {
        Ended::Failed(failed) => failed,
        Ended::Told(answer) => Failed(format!("Identity answered a change with {}", answer.status)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::Answer;
    use http::StatusCode;

    #[test]
    fn a_change_that_was_not_made_is_a_failure_that_holds_no_value() {
        let told = Answer::error(StatusCode::CONFLICT, "conflict", "usr_1");
        let failed = undone(told.into());
        assert!(failed.0.ends_with("409 Conflict") && !failed.0.contains("usr_1"));
    }
}
