//! What Auth has recorded here of a person once they have proved who they are: the routes below `/internal/auth`
//! of `api.ts`, which Auth's TypeScript calls over HTTP with a secret of ours.
//!
//! No route leads here, and nobody is asked who they are. Whoever calls one of these has shown already that the
//! person may do what it records, and has stored its own part. Each can be called again: what is so already is not
//! recorded twice.

/// What Auth asks for before it ends what an agent may do for somebody: `delegationTransaction`.
pub use crate::closing::{begin, close, delegation, drive};
use crate::{
    NAME, accepting,
    commands::{Commands, Ended, Told, refused},
    guests, logins,
    owners::{self, Invitation, Owner, PROVABLE, User, event},
    registering,
    user_commands::{BY_CODE, UNMADE, VERIFIED, let_in_by, no_passkey_left},
};
pub use crate::{
    accepting::{Attempt, Authority, Person, fingerprint},
    contact_proof::ContactProof,
    logins::{IN_DISPUTE, Login, Owner as LoginOwner},
    owners::Contact,
    registering::{Named, Registered},
    registration_consent::{AHEAD, Agreed, FRESH, Keys, Required, UNAFFIRMED},
    user_commands::Sort,
};
use chase_sets_api_mounts::{Answer, Commits, Failed};
use chase_sets_event_store::{Context, Pool, Trace, read_recorded, read_stream};
use chase_sets_projection_runner::time;
use serde_json::json;
use std::time::{SystemTime, UNIX_EPOCH};

const PASSWORD: &str = "identity.user.password-credential-attached";
const PASSKEY: &str = "identity.user.passkey-registered";

/// What became of a link to an invitation.
#[derive(Debug, Eq, PartialEq)]
pub enum Linked {
    /// It is the last one now, and this is the address that was invited.
    To(String),
    /// Nobody can accept it: there is none, or it has ended.
    Unavailable,
    /// It would last longer than the invitation does.
    Refused,
}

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

    /// `enablePasswordCredentialForAuth`: that they sign in with a password, and Auth's id of it. Where somebody
    /// switched that off it stays off, unless whoever adds it `turns_on` what is theirs, signed in by another way.
    pub async fn attach_password(
        &self,
        user: &str,
        credential: &str,
        turns_on: bool,
    ) -> Result<(), Failed> {
        let is_so = |it: &User| it.password.as_deref() == Some(credential);
        let added = self.add(("password", turns_on), user, (PASSWORD, credential), is_so);
        added.await.map_err(undone)
    }

    /// `registerPasskeyCredentialForAuth`: the same of a passkey, of which they may have more than one.
    pub async fn attach_passkey(
        &self,
        user: &str,
        credential: &str,
        turns_on: bool,
    ) -> Result<(), Failed> {
        let is_so = |it: &User| it.passkeys.contains(credential);
        let added = self.add(("passkey", turns_on), user, (PASSKEY, credential), is_so);
        added.await.map_err(undone)
    }

    /// `disablePasskeySignInForAuth`: that no passkey signs them in any more.
    pub async fn end_passkeys(&self, user: &str) -> Result<(), Failed> {
        let ended = no_passkey_left(&self.commands, user);
        ended.await.map_err(undone)
    }

    /// `resolveSocialLoginSubject`: whom a login with another company lets in. What that takes to find out is
    /// stored, and is no change of whoever asks.
    pub async fn login_owner(&self, provider: &str, subject: &str) -> Result<LoginOwner, Failed> {
        let Commands { db, context, .. } = &self.commands;
        let owner = logins::owner(db, context, provider, subject).await;
        owner.map_err(undone)
    }

    /// `linkSocialLogin` of the caller: that a login with another company is theirs. An answer says that it is somebody
    /// else's, or in dispute, or that there is no such person.
    pub async fn link_login(
        &self,
        user: &str,
        login: Login<'_>,
    ) -> Result<Result<(), Answer>, Failed> {
        let Commands {
            db,
            context,
            commits,
            ..
        } = &self.commands;
        match logins::link_to(db, context, user, login).await {
            Ok(stored) => {
                commits.record(NAME, &stored);
                Ok(Ok(()))
            }
            Err(ended) => ended.answer().map(Err),
        }
    }

    /// `issueInvitationAcceptanceTokenForAuth`: that a link holds what has this `hash`, until then, in milliseconds.
    /// The links before it prove nothing any more.
    pub async fn link_invitation(
        &self,
        invitation: &str,
        hash: &str,
        until: i64,
    ) -> Result<Linked, Failed> {
        let at = time::iso(until).ok_or_else(|| Failed("a time out of its range".into()))?;
        let (now, mut linked) = (now()?, Linked::Unavailable);
        let done = self.commands.carry_out(invitation, |it: &Invitation| {
            if !it.is_open(now) {
                return Ok(None);
            }
            if !it.outlives(until) {
                linked = Linked::Refused;
                return Ok(None);
            }
            linked = Linked::To(it.email.clone());
            let issued = json!({ "tokenHash": hash, "expiresAt": at });
            Ok(Some(event(PROVABLE, issued)))
        });
        done.await.map_err(undone)?;
        Ok(linked)
    }

    /// `verifyInvitationAcceptanceTokenForAuth`: whether what has this `hash` lets somebody accept an invitation now.
    pub async fn is_invited_by(&self, invitation: &str, hash: &str) -> Result<bool, Failed> {
        let now = now()?;
        let owner = self.read::<Invitation>(invitation).await?;
        Ok(Invitation::of(&owner).is_some_and(|it| it.is_proven_by(hash, now)))
    }

    /// What the link with this `hash` lets somebody accept, for this attempt or for whoever has the address. None
    /// where it lets nobody.
    pub async fn authority(
        &self,
        link: (&str, &str),
        attempt: Option<&Attempt<'_>>,
    ) -> Result<Option<Authority>, Failed> {
        let told = accepting::authority(&self.commands, link, attempt, now()?);
        told.await.map_err(undone)
    }

    /// Accepts the invitation of this attempt, once. False where nobody may by this link.
    pub async fn accept(&self, attempt: &Attempt<'_>, hash: &str) -> Result<bool, Failed> {
        let accepted = accepting::accept(&self.commands, attempt, hash, now()?);
        accepted.await.map_err(undone)
    }

    /// `createPersonalIdentityForAuth`: somebody new with this address or number, who has proved it or registers by a
    /// page. Who is there already is told as they are. An answer says why they are not registered. Whoever a wave of the waitlist let
    /// in is a founder from now on.
    pub async fn register(
        &self,
        contact: (Sort, &str),
        named: Named<'_>,
        is_founder: bool,
    ) -> Result<Result<Registered, Answer>, Failed> {
        let founding = is_founder.then(now).transpose()?;
        self.register_as(contact, named, founding, None).await
    }

    /// The same for somebody who was given an id before, and who may be a founder since a time before this one.
    pub async fn register_as(
        &self,
        contact: (Sort, &str),
        named: Named<'_>,
        founding: Option<i64>,
        user: Option<&str>,
    ) -> Result<Result<Registered, Answer>, Failed> {
        match registering::register(&self.commands, contact, named, founding, user).await {
            Ok(registered) => Ok(Ok(registered)),
            Err(ended) => ended.answer().map(Err),
        }
    }

    /// What somebody new has to agree to now.
    pub async fn required(&self) -> Result<Required, Failed> {
        Required::now(&mut self.commands.db.session().await?).await
    }

    /// `createGuestAccountForAuth`: the id of an account for a guest at checkout, who is nobody yet.
    pub async fn open_guest_account(&self) -> Result<String, Failed> {
        guests::open(&self.commands).await.map_err(undone)
    }

    /// `createUserForAuth`: the id of somebody new with this address. Nobody is asked whether another has it.
    pub async fn make_user(&self, email: &str, name: &str) -> Result<String, Failed> {
        let made = guests::make(&self.commands, email, name);
        made.await.map_err(undone)
    }

    /// `grantGuestAccountForAuth`: that the account of a guest is theirs, and the id of what says so. Called again
    /// it says so once more, as there.
    pub async fn give_guest_account(&self, account: &str, user: &str) -> Result<String, Failed> {
        let given = guests::give(&self.commands, account, user);
        given.await.map_err(undone)
    }

    /// `GET /internal/auth/users/:id/contact-proof`: where they are reached, which of that was confirmed, and whether
    /// they have proved any of it. Who is not there is reached nowhere.
    pub async fn contact_proof(&self, user: &str) -> Result<ContactProof, Failed> {
        let mut session = self.commands.db.session().await?;
        let history = read_recorded(&mut session, &User::KIND.stream(user), usize::MAX).await?;
        ContactProof::of(user, &history).map_err(unread)
    }

    /// `verifyContactMethodForAuth`: that they have shown it to be theirs. Nothing is stored of one they do not have.
    pub async fn verify(&self, user: &str, (sort, value): (Sort, &str)) -> Result<(), Failed> {
        let at = time::iso(now()?).ok_or_else(|| Failed("a time out of its range".into()))?;
        let verified = self.commands.carry_out(user, |it: &User| {
            let mut contacts = it.contacts.iter();
            let own = contacts.find(|own| own.sort == sort.name() && own.value == value);
            let verified = own.filter(|own| !own.is_verified).map(|own| {
                let verified = json!({ "contactMethodId": own.id, "verifiedAt": at });
                event(VERIFIED, verified)
            });
            Ok(verified)
        });
        verified.await.map(drop).map_err(undone)
    }

    /// `enableSmsCodeForAuth`: that a code to their phone signs them in, unless somebody switched that off.
    pub async fn sign_in_by_code(&self, user: &str) -> Result<(), Failed> {
        let added = let_in_by(&self.commands, user, BY_CODE, false);
        added.await.map_err(undone)
    }

    /// One as it is now, or before it is made.
    async fn read<T: Told>(&self, id: &str) -> Result<Owner, Failed> {
        let mut session = self.commands.db.session().await?;
        let history = read_stream(&mut session, &T::KIND.stream(id), usize::MAX).await?;
        Owner::of(T::KIND, id, history.iter()).map_err(unread)
    }

    /// These are two changes, so the first may be all there is of it until it is called again. The second is made also
    /// where the way stays off.
    async fn add(
        &self,
        (way, turns_on): (&'static str, bool),
        user: &str,
        (kind, credential): (&'static str, &str),
        is_so: impl Fn(&User) -> bool,
    ) -> Result<(), Ended> {
        let_in_by(&self.commands, user, way, turns_on).await?;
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

fn unread(_: owners::Invalid) -> Failed {
    Failed("an identity stream cannot be read".into())
}

fn now() -> Result<i64, Failed> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok();
    let now = now.and_then(|now| i64::try_from(now.as_millis()).ok());
    now.ok_or_else(|| Failed("the clock is out of its range".into()))
}

/// Auth has no answer of its own for a change that Identity did not make.
fn undone(ended: Ended) -> Failed {
    match ended.answer() {
        Err(failed) => failed,
        Ok(answer) => Failed(format!("Identity answered a change with {}", answer.status)),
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
