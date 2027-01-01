//! Accepting an invitation, for Auth once somebody has shown the link they were sent:
//! `readInvitationAcceptanceAuthority` and `acceptInvitationOperation` of `invitations/api/acceptance-operation.ts`.
//!
//! Auth names each attempt, with whom it lets in and as what. What came of one is kept in a stream of its own, together
//! with the acceptance and the membership, so an attempt that is asked again is told what it did.

use crate::{
    NAME, changes,
    commands::{Commands, Ended, Told},
    members::{self, Member},
    owners::{Account, Invalid, Invitation, Owner, User, event, is_grantable},
    registering::{self, Lost},
    user_commands::Sort,
};
use chase_sets_api_mounts::rows::{self, Bind};
use chase_sets_event_store::{
    Append, Expected, NewEvent, Session, StoreError, Stored, now, read_stream,
};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const RECEIPT: &str = "identity.invitation-acceptance.completed";
const ACCEPTED: &str = "identity.invitation.accepted";
pub const ONBOARDED: &str = "identity.onboarding.completed";
/// All that is read in the transaction is as it was at one moment.
const AT_ONCE: &str = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY";
/// `getUserByEmail`
const BY_EMAIL: &str = "SELECT users.user_id FROM identity_user_emails AS emails \
    INNER JOIN identity_users AS users ON users.user_id = emails.user_id \
    WHERE emails.email = $1";
/// The first may be overtaken by a change of the person or the account. The second is not tried again.
const TRIES: usize = 2;

/// `InvitationAcceptanceOperation`: one attempt of somebody, as Auth keeps it.
#[derive(Clone, Copy, Debug)]
pub struct Attempt<'a> {
    pub id: &'a str,
    pub invitation: &'a str,
    pub account: &'a str,
    pub role: &'a str,
    /// Of the address that was invited: `fingerprint`.
    pub invited: &'a str,
    pub user: &'a str,
    pub membership: &'a str,
    /// Of all Auth keeps of the attempt.
    pub digest: &'a str,
}

/// What a link lets somebody accept: the answer of `/internal/auth/invitations/:id/acceptance-authority`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Authority {
    pub account: String,
    pub email: String,
    pub role: String,
    /// Whether this attempt accepted it.
    pub is_accepted: bool,
    /// Whether the link proves nothing any more. Only one that was accepted by it is still told then.
    pub is_link_over: bool,
    /// None before the person is made.
    pub person: Option<Person>,
}

/// Whoever accepts it, as far as Auth asks.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Person {
    pub id: String,
    pub ways: BTreeSet<String>,
    pub password: Option<String>,
    pub passkeys: BTreeSet<String>,
    /// Whether they have shown the invited address to be theirs.
    pub is_verified: bool,
}

/// `invitationEmailFingerprint`
pub fn fingerprint(email: &str) -> String {
    let email = Sort::Email.told(email);
    registering::digest(&format!("invitation-recipient:v1:{email}"))
}

impl Attempt<'_> {
    fn receipt(&self) -> Value {
        json!({
            "version": 1,
            "attemptId": self.id,
            "invitationId": self.invitation,
            "accountId": self.account,
            "roleKey": self.role,
            "emailFingerprint": self.invited,
            "userId": self.user,
            "membershipId": self.membership,
            "bindingDigest": self.digest,
        })
    }

    fn stream(&self) -> String {
        format!("{NAME}.invitation-acceptance-{}", self.id)
    }
}

/// Who the link is shown for.
#[derive(Clone, Copy)]
enum For<'a> {
    /// Nobody is known yet.
    Nobody,
    /// Somebody of this id, who has the address.
    User(&'a str),
    Attempt(&'a Attempt<'a>),
}

impl For<'_> {
    fn user(&self) -> Option<&str> {
        match self {
            Self::Nobody => None,
            Self::User(user) => Some(user),
            Self::Attempt(attempt) => Some(attempt.user),
        }
    }
}

/// What there is of it, each with its version.
#[derive(Default)]
struct Found {
    invitation: (Invitation, i64),
    account: (Account, i64),
    user: (User, i64),
    membership: (Member, i64),
    receipts: Vec<Value>,
}

impl Found {
    /// None where a stream holds what cannot be in it.
    async fn of(db: &mut Session, invitation: &str, by: For<'_>) -> Result<Option<Self>, Ended> {
        let mut found = Self::default();
        let Ok(invitation) = read::<Invitation>(db, invitation).await? else {
            return Ok(None);
        };
        found.invitation = invitation;
        let Some(account) = found.invitation.0.account.clone() else {
            return Ok(Some(found));
        };
        let Ok(account) = read::<Account>(db, &account).await? else {
            return Ok(None);
        };
        found.account = account;
        if let Some(user) = by.user() {
            let Ok(user) = read::<User>(db, user).await? else {
                return Ok(None);
            };
            found.user = user;
        }
        if let For::Attempt(attempt) = by {
            let Ok(membership) = read::<Member>(db, attempt.membership).await? else {
                return Ok(None);
            };
            found.membership = membership;
            let receipts = read_stream(db, &attempt.stream(), usize::MAX).await?;
            let told = |it: Stored| match it.kind == RECEIPT {
                true => it.payload,
                false => Value::Null,
            };
            found.receipts = receipts.into_iter().map(told).collect();
        }
        Ok(Some(found))
    }

    /// `readInvitationAcceptanceAuthority`: None where the link does not let whoever shows it accept anything, or
    /// what is stored does not agree.
    fn authority(&self, by: For<'_>, hash: &str, now: i64) -> Option<Authority> {
        let (invitation, account) = (&self.invitation.0, &self.account.0);
        let is_accepted = !self.receipts.is_empty();
        let is_linked = invitation.was_linked_by(hash);
        let stands = match invitation.status {
            "pending" => invitation.is_proven_by(hash, now) && !is_accepted,
            "accepted" => is_linked && is_accepted,
            _ => false,
        };
        let is_granted = is_grantable(invitation.role.trim());
        if !stands || !is_granted || account.status != Some("active") {
            return None;
        }
        let user = by.user().filter(|_| self.user.1 > 0);
        let email = Sort::Email.told(&invitation.email);
        let mut own = self.user.0.contacts.iter();
        let own = own.find(|it| it.sort == "email" && Sort::Email.told(&it.value) == email);
        if user.is_some() && (self.user.0.is_suspended || own.is_none()) {
            return None;
        }
        match by {
            For::Nobody => {}
            For::User(_) => {
                user?;
            }
            For::Attempt(attempt) => {
                let is_of_it = invitation.account.as_deref() == Some(attempt.account)
                    && invitation.role == attempt.role
                    && fingerprint(&invitation.email) == attempt.invited;
                let member = &self.membership.0;
                let agrees = match self.receipts.as_slice() {
                    [] => self.membership.1 == 0,
                    [receipt] => {
                        *receipt == attempt.receipt()
                            && invitation.taken_by.as_deref() == Some(attempt.user)
                            && user.is_some()
                            && self.membership.1 > 0
                            && member.user() == Some(attempt.user)
                            && member.account() == Some(attempt.account)
                            && member.role() == attempt.role
                            && member.status() == "active"
                    }
                    _ => false,
                };
                if !is_of_it || !agrees {
                    return None;
                }
            }
        }
        // Contacts of the same address say the same, but only one of them has to be shown.
        let is_verified =
            self.user.0.contacts.iter().any(|it| {
                it.is_verified && it.sort == "email" && Sort::Email.told(&it.value) == email
            });
        Some(Authority {
            account: invitation.account.clone()?,
            email: invitation.email.clone(),
            role: invitation.role.clone(),
            is_accepted,
            is_link_over: invitation.is_link_over(now),
            person: user.map(|user| Person {
                id: user.to_owned(),
                ways: self.user.0.ways.clone(),
                password: self.user.0.password.clone(),
                passkeys: self.user.0.passkeys.clone(),
                is_verified,
            }),
        })
    }
}

/// One and its version, or that its stream cannot be read.
async fn read<T: Told + Clone>(
    session: &mut Session,
    id: &str,
) -> Result<Result<(T, i64), Invalid>, Ended> {
    let history = read_stream(session, &T::KIND.stream(id), usize::MAX).await?;
    let told = Owner::of(T::KIND, id, history.iter())
        .and_then(|owner| T::of(&owner).cloned().ok_or(Invalid));
    Ok(told.map(|told| (told, history.len() as i64)))
}

/// What is there, as it was at one moment.
async fn look(
    commands: &Commands<'_>,
    invitation: &str,
    by: For<'_>,
) -> Result<Option<Found>, Ended> {
    let mut session = commands.db.session().await?;
    session.begin().await?;
    let found = async {
        session.batch(AT_ONCE).await?;
        Found::of(&mut session, invitation, by).await
    };
    let found = found.await;
    // Nothing was written. A connection that cannot say so is closed.
    let _ = session.rollback().await;
    found
}

/// What the link with this `hash` lets somebody accept now. Without an attempt it is told for whoever has the
/// address, by their registration before what is read of them.
pub async fn authority(
    commands: &Commands<'_>,
    (invitation, hash): (&str, &str),
    attempt: Option<&Attempt<'_>>,
    now: i64,
) -> Result<Option<Authority>, Ended> {
    if let Some(attempt) = attempt {
        if attempt.invitation != invitation {
            return Ok(None);
        }
        let by = For::Attempt(attempt);
        let found = look(commands, invitation, by).await?;
        return Ok(found.and_then(|found| found.authority(by, hash, now)));
    }
    let found = look(commands, invitation, For::Nobody).await?;
    let Some(told) = found.and_then(|found| found.authority(For::Nobody, hash, now)) else {
        return Ok(None);
    };
    let user = match registering::claimed_by(commands.db, &told.email).await? {
        Some(user) => Some(user),
        None => {
            let email = Sort::Email.told(&told.email);
            let rows = rows::all(commands.db, BY_EMAIL, &[Bind::Text(&email)]).await?;
            let user = rows
                .first()
                .map(|row| row["user_id"].as_str().map(str::to_owned));
            user.map(|user| user.ok_or_else(rows::unread)).transpose()?
        }
    };
    let Some(user) = user else {
        return Ok(Some(told));
    };
    let found = look(commands, invitation, For::User(&user)).await?;
    Ok(found.and_then(|found| found.authority(For::User(&user), hash, now)))
}

/// Accepts it by this attempt, once. False where nobody may by this link.
pub async fn accept(
    commands: &Commands<'_>,
    attempt: &Attempt<'_>,
    hash: &str,
    now: i64,
) -> Result<bool, Ended> {
    let by = For::Attempt(attempt);
    let mut tried = 0;
    loop {
        tried += 1;
        let Some(found) = look(commands, attempt.invitation, by).await? else {
            return Ok(false);
        };
        let Some(told) = found.authority(by, hash, now) else {
            return Ok(false);
        };
        if told.person.is_none() {
            return Ok(false);
        }
        if !told.is_accepted {
            let done = store(commands, attempt, &found).await;
            match done {
                Ok(()) => {}
                Err(Lost::Overtaken) if tried < TRIES => continue,
                Err(Lost::Overtaken) => {
                    return Err(StoreError::Conflict.into());
                }
                Err(Lost::Ended(ended)) => return Err(ended),
            }
        }
        onboarded(commands, attempt.account, attempt.user, attempt.invitation).await;
        return Ok(true);
    }
}

fn accepted(user: &str) -> NewEvent {
    event(ACCEPTED, json!({ "userId": user, "acceptedAt": now() }))
}

fn granted(id: &str, user: &str, account: &str, role: &str) -> NewEvent {
    let granted = json!({
        "membershipId": id,
        "userId": user,
        "accountId": account,
        "roleKey": role,
    });
    event(members::GRANTED, granted)
}

/// All of it or nothing, and nothing where the person or the account changed since they were read.
async fn store(commands: &Commands<'_>, attempt: &Attempt<'_>, found: &Found) -> Result<(), Lost> {
    let streams = [
        format!("{NAME}.invitation-{}", attempt.invitation),
        format!("{NAME}.membership-{}", attempt.membership),
        attempt.stream(),
        format!("{NAME}.account-{}", attempt.account),
        format!("{NAME}.user-{}", attempt.user),
    ];
    let accepted = [accepted(attempt.user)];
    let granted = [granted(
        attempt.membership,
        attempt.user,
        attempt.account,
        attempt.role,
    )];
    let receipt = [event(RECEIPT, attempt.receipt())];
    let writes: [(i64, &[NewEvent]); 5] = [
        (found.invitation.1, &accepted),
        (0, &granted),
        (0, &receipt),
        (found.account.1, &[]),
        (found.user.1, &[]),
    ];
    let writes = streams.iter().zip(writes);
    let writes: Vec<Append<'_>> = writes
        .map(|(stream, (version, events))| Append {
            stream,
            expected: Expected::Version(version),
            context: &commands.context,
            events,
        })
        .collect();
    let scope = changes::account_scope(&commands.context.tenant_id, attempt.account);
    let scopes = [scope];
    let stored = registering::store_with(commands.db, &scopes, true, &writes);
    stored.await.map(drop)
}

/// `appendOnboardingCompleted`
async fn onboarded(commands: &Commands<'_>, account: &str, user: &str, invitation: &str) {
    let key = format!("{NAME}:onboarding:invitation:{invitation}:{user}");
    let told = json!({
        "accountId": account,
        "userId": user,
        "onboardingPath": "invitation",
        "invitationId": invitation,
    });
    let stream = format!("{NAME}.onboarding-{}", registering::digest(&key));
    registering::tell(commands, &stream, &key, event(ONBOARDED, told)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    const HASH: &str = "ab";
    const NOW: i64 = 1_800_000_000_000;

    fn hash() -> String {
        HASH.repeat(32)
    }

    fn told<T: Told + Clone>(id: &str, events: &[(&str, Value)]) -> (T, i64) {
        let events = events.iter().map(|(kind, payload)| Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: format!("identity.{kind}"),
            payload: payload.clone(),
            metadata: json!({}),
            performed_by_user_id: "usr_0".into(),
            for_account_id: "acc_0".into(),
        });
        let events: Vec<Stored> = events.collect();
        let owner = Owner::of(T::KIND, id, events.iter()).unwrap();
        (T::of(&owner).cloned().unwrap(), events.len() as i64)
    }

    fn invitation(is_accepted: bool) -> (Invitation, i64) {
        let mut events = vec![
            (
                "invitation.created",
                json!({
                    "invitationId": "ivt_1",
                    "accountId": "acc_1",
                    "email": "Ada@Example.test",
                    "roleKey": "viewer",
                    "expiresAt": "2027-02-01T00:00:00.000Z",
                }),
            ),
            (
                "invitation.acceptance-token-issued",
                json!({ "tokenHash": hash(), "expiresAt": "2027-01-20T00:00:00.000Z" }),
            ),
        ];
        if is_accepted {
            let accepted = json!({ "userId": "usr_1", "acceptedAt": "2027-01-15T00:00:00.000Z" });
            events.push(("invitation.accepted", accepted));
        }
        told("ivt_1", &events)
    }

    fn account() -> (Account, i64) {
        let created = json!({
            "accountId": "acc_1",
            "accountType": "business",
            "name": "",
            "displayName": "Cards",
        });
        told("acc_1", &[("account.created", created)])
    }

    fn user(email: &str, is_verified: bool) -> (User, i64) {
        let created = json!({
            "userId": "usr_1",
            "displayName": "Ada",
            "givenName": "",
            "familyName": "",
            "primaryEmail": email,
            "primaryContactMethod": {
                "contactMethodId": "ctm_1",
                "type": "email",
                "value": email,
                "verifiedAt": is_verified.then_some("2027-01-01T00:00:00.000Z"),
            },
        });
        told("usr_1", &[("user.created", created)])
    }

    fn member(role: &str) -> (Member, i64) {
        let granted = json!({
            "membershipId": "mbr_1",
            "userId": "usr_1",
            "accountId": "acc_1",
            "roleKey": role,
        });
        told("mbr_1", &[("membership.granted", granted)])
    }

    fn with(attempt: impl FnOnce(&Attempt<'_>)) {
        let invited = fingerprint(" ada@example.TEST ");
        attempt(&Attempt {
            id: "0b0e5f0a-0000-4000-8000-000000000001",
            invitation: "ivt_1",
            account: "acc_1",
            role: "viewer",
            invited: &invited,
            user: "usr_1",
            membership: "mbr_1",
            digest: "0",
        });
    }

    fn before() -> Found {
        Found {
            invitation: invitation(false),
            account: account(),
            ..Found::default()
        }
    }

    fn after(attempt: &Attempt<'_>) -> Found {
        Found {
            invitation: invitation(true),
            user: user("ada@example.test", false),
            membership: member("viewer"),
            receipts: vec![attempt.receipt()],
            ..before()
        }
    }

    #[test]
    fn a_link_is_worth_something_until_it_is_over_or_used() {
        let found = before();
        let told = found.authority(For::Nobody, &hash(), NOW).unwrap();
        assert_eq!((told.role.as_str(), told.person), ("viewer", None));
        assert!(!told.is_accepted && !told.is_link_over);
        assert!(found.authority(For::Nobody, &"0".repeat(64), NOW).is_none());
        // The link, and later the invitation, are over.
        for later in [6 * 86_400_000, 30 * 86_400_000] {
            assert!(found.authority(For::Nobody, &hash(), NOW + later).is_none());
        }
        let used = Found {
            invitation: invitation(true),
            ..before()
        };
        assert!(used.authority(For::Nobody, &hash(), NOW).is_none());
        let closed = Found {
            account: Default::default(),
            ..before()
        };
        assert!(closed.authority(For::Nobody, &hash(), NOW).is_none());
        let mut ungranted = before();
        ungranted.invitation.0.role = "platform-admin".into();
        assert!(ungranted.authority(For::Nobody, &hash(), NOW).is_none());
    }

    #[test]
    fn only_whoever_has_the_address_accepts() {
        let by = For::User("usr_1");
        assert!(before().authority(by, &hash(), NOW).is_none(), "nobody yet");
        for (email, is_verified, is_theirs) in [
            ("ADA@example.test", true, true),
            ("ada@example.test", false, true),
            ("bob@example.test", true, false),
        ] {
            let found = Found {
                user: user(email, is_verified),
                ..before()
            };
            let person = found
                .authority(by, &hash(), NOW)
                .and_then(|told| told.person);
            assert_eq!(
                person.map(|it| it.is_verified),
                is_theirs.then_some(is_verified)
            );
        }
        let mut found = Found {
            user: user("ada@example.test", true),
            ..before()
        };
        found.user.0.is_suspended = true;
        assert!(found.authority(by, &hash(), NOW).is_none());
    }

    #[test]
    fn an_attempt_is_told_what_it_did_and_no_other() {
        with(|attempt| {
            let by = For::Attempt(attempt);
            let told = after(attempt).authority(by, &hash(), NOW).unwrap();
            assert!(told.is_accepted && told.person.is_some() && !told.is_link_over);
            // It is still told once the link is over.
            let late = after(attempt).authority(by, &hash(), NOW + 30 * 86_400_000);
            assert!(late.is_some_and(|told| told.is_link_over));
            let first = before().authority(by, &hash(), NOW).unwrap();
            assert!(!first.is_accepted && first.person.is_none());

            let mut other = after(attempt);
            other.receipts[0]["bindingDigest"] = "1".into();
            let mut twice = after(attempt);
            twice.receipts.push(attempt.receipt());
            let mut without = after(attempt);
            without.receipts.clear();
            let raised = Found {
                membership: member("owner"),
                ..after(attempt)
            };
            let unmade = Found {
                user: Default::default(),
                ..after(attempt)
            };
            let half = Found {
                membership: member("viewer"),
                ..before()
            };
            for (n, found) in [other, twice, without, raised, unmade, half]
                .iter()
                .enumerate()
            {
                assert!(found.authority(by, &hash(), NOW).is_none(), "{n}");
            }
        });
    }

    #[test]
    fn an_attempt_is_of_the_invitation_as_it_was() {
        with(|attempt| {
            let elsewhere = fingerprint("bob@example.test");
            for other in [
                Attempt {
                    account: "acc_2",
                    ..*attempt
                },
                Attempt {
                    role: "owner",
                    ..*attempt
                },
                Attempt {
                    invited: &elsewhere,
                    ..*attempt
                },
            ] {
                let by = For::Attempt(&other);
                assert!(before().authority(by, &hash(), NOW).is_none());
            }
        });
    }
}
