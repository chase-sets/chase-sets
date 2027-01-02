//! What follows once somebody has shown who they are: a sign-in for one of their accounts, or a token to choose
//! the account with. `startInteractiveAuth` and `startAdminWorkspaceAuth` of `support/runtime-support/services.ts`.

use crate::{
    changes::{Changes, Command, Ended, Evidence, STARTED, Token},
    destinations::Destination,
    providers, secrets,
};
use chase_sets_api_mounts::{
    Failed, Hosted, coerce,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::generation;
use chase_sets_event_store::{NewEvent, Type, create_id, read_stream};
use chase_sets_owner_writes::transaction;
use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

pub const OVER: &str = "This sign-in is no longer valid. Sign in again.";

/// How somebody signs in without a company's login.
const METHODS: [&str; 4] = ["password", "magic-link", "passkey", "sms-code"];

/// `SESSION_START_GUARD_ATTEMPTS`
const TRIES: usize = 3;

const STATUS: &str = "SELECT status FROM auth_identity_users WHERE user_id = $1";
/// `listActiveAuthMembershipsForUser`
const MEMBERSHIPS: &str = "SELECT memberships.membership_id AS \"membershipId\", \
        memberships.account_id AS \"accountId\", memberships.role_key AS \"roleKey\", \
        memberships.status, memberships.role_permissions AS \"rolePermissions\" \
    FROM auth_identity_user_memberships AS memberships \
    INNER JOIN auth_identity_accounts AS accounts ON accounts.account_id = memberships.account_id \
    WHERE memberships.user_id = $1 AND memberships.status = 'active' AND accounts.status = 'active' \
    ORDER BY memberships.updated_at DESC";
/// `listActiveAuthAccountIds`
const IS_ACTIVE: &str =
    "SELECT 1 FROM auth_identity_accounts WHERE account_id = $1 AND status = 'active'";
/// `insertAccountSelectionToken`
const KEEP_CHOICE: &str = "INSERT INTO identity_account_selection_tokens \
        (token_id, user_id, authentication_method, token_hash, expires_at, admin_destination, created_at) \
    VALUES ($1, $2, $3, $4, $5::text::timestamptz, $6::text::jsonb, clock_timestamp())";

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;

/// How long a sign-in lasts, and how long somebody may take to choose an account, to use a passkey, a code or
/// a link, to come back from another company, or to check out as a guest, in milliseconds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Lifetimes {
    session: i64,
    choice: i64,
    challenge: i64,
    link: i64,
    company: i64,
    guest: i64,
}

pub const SESSION_LIFETIME: &str = "AUTH_SESSION_TTL_MS";
pub const CHOICE_LIFETIME: &str = "AUTH_ACCOUNT_SELECTION_TTL_MS";
pub const CHALLENGE_LIFETIME: &str = "AUTH_CHALLENGE_TTL_MS";
pub const LINK_LIFETIME: &str = "AUTH_MAGIC_LINK_TTL_MS";
pub const COMPANY_LIFETIME: &str = "AUTH_SOCIAL_LOGIN_STATE_TTL_MS";
pub const GUEST_LIFETIME: &str = "AUTH_GUEST_CHECKOUT_TTL_MS";

impl Lifetimes {
    pub fn of(hosted: &Hosted) -> Self {
        Self::set(|name| hosted.setting(name))
    }

    /// The TypeScript API does not start with a time out of these bounds, so here it counts as none.
    fn set<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> Self {
        let bounded = |name, usual: i64, least: i64, most: i64| {
            let given = setting(name).map(coerce::number_of);
            let given = given.filter(|ms| (least as f64..=most as f64).contains(ms));
            given.map_or(usual, |ms| ms as i64)
        };
        Self {
            session: bounded(SESSION_LIFETIME, 14 * DAY, HOUR, 30 * DAY),
            choice: bounded(CHOICE_LIFETIME, 10 * MINUTE, MINUTE, HOUR),
            challenge: bounded(CHALLENGE_LIFETIME, 10 * MINUTE, MINUTE, 30 * MINUTE),
            link: bounded(LINK_LIFETIME, 15 * MINUTE, 5 * MINUTE, HOUR),
            company: bounded(COMPANY_LIFETIME, 10 * MINUTE, MINUTE, HOUR),
            guest: bounded(GUEST_LIFETIME, DAY, HOUR, 30 * DAY),
        }
    }

    pub fn challenge_ends(self) -> Result<String, Failed> {
        after(self.challenge)
    }

    pub fn link_ends(self) -> Result<String, Failed> {
        after(self.link)
    }

    /// Of what somebody comes back with from another company.
    pub fn company_ends(self) -> Result<String, Failed> {
        after(self.company)
    }

    /// Of the token of a guest at checkout.
    pub fn guest_ends(self) -> Result<String, Failed> {
        after(self.guest)
    }

    /// Of the link the drill is given, which never lasts as long as others may.
    pub fn drill_ends(self) -> Result<String, Failed> {
        after(self.link.min(10 * MINUTE))
    }

    /// That of a link in milliseconds.
    pub fn link_ends_ms(self) -> Result<i64, Failed> {
        after_ms(self.link)
    }
}

/// Who has shown who they are, how, and what for.
#[derive(Clone, Copy, Debug)]
pub struct Proven<'a> {
    pub evidence: Evidence<'a>,
    pub method: &'a str,
    /// The account they named.
    pub account: Option<&'a str>,
    /// The page of the admin site they signed in for.
    pub destination: Option<&'a Destination>,
    /// Those of somebody who has just been made. Auth may not have read of them yet.
    pub memberships: Option<&'a [Membership]>,
}

/// What they are given, with what names it to this host when it has to be taken back.
pub enum Given {
    Session { id: String, told: Value },
    Choice { token: String, told: Value },
}

impl Given {
    pub fn told(self) -> Value {
        match self {
            Self::Session { told, .. } | Self::Choice { told, .. } => told,
        }
    }
}

pub type Membership = Map<String, Value>;

/// `isUserUnavailable` of a person's status. Somebody Auth has no row of yet may have just been made.
pub fn is_unavailable(status: Option<&str>) -> bool {
    status.is_some_and(|status| status != "active")
}

impl Changes<'_> {
    pub async fn status(&self, user: &str) -> Result<Option<String>, Failed> {
        let rows = rows::all(self.db, STATUS, &[Bind::Text(user)]).await?;
        let row = rows.first();
        row.map(|row| text(row, "status").map(str::to_owned))
            .transpose()
    }

    /// The accounts they may act for now, the one that changed last first. `listEligibleAdminWorkspaceMemberships`
    /// where they signed in for a page.
    pub async fn memberships(
        &self,
        user: &str,
        destination: Option<&Destination>,
    ) -> Result<Vec<Membership>, Failed> {
        let status = self.status(user).await?;
        match destination {
            Some(_) if status.as_deref() != Some("active") => return Ok(vec![]),
            None if is_unavailable(status.as_deref()) => {
                return Err(Failed("a person who is not active was to sign in".into()));
            }
            _ => {}
        }
        let mut memberships = rows::all(self.db, MEMBERSHIPS, &[Bind::Text(user)]).await?;
        if let Some(destination) = destination {
            memberships.retain(|one| {
                let role = one["roleKey"].as_str();
                role.is_some_and(|role| destination.is_open_to(role))
            });
        }
        Ok(memberships)
    }

    /// Of those they were just given, the ones to an account that is still active.
    async fn given(&self, user: &str, given: &[Membership]) -> Result<Vec<Membership>, Failed> {
        if is_unavailable(self.status(user).await?.as_deref()) {
            return Err(Failed("a person who is not active was to sign in".into()));
        }
        let mut memberships = given.to_vec();
        for (n, one) in given.iter().enumerate().rev() {
            let account = text(one, "accountId")?;
            let active = rows::all(self.db, IS_ACTIVE, &[Bind::Text(account)]).await?;
            if active.is_empty() {
                memberships.remove(n);
            }
        }
        Ok(memberships)
    }

    pub async fn sign_in(&self, lifetimes: Lifetimes, proven: Proven<'_>) -> Result<Given, Ended> {
        self.sign_in_as(lifetimes, proven, None).await
    }

    /// The same, with the id that the sign-in was given before.
    pub async fn sign_in_as(
        &self,
        lifetimes: Lifetimes,
        proven: Proven<'_>,
        id: Option<&str>,
    ) -> Result<Given, Ended> {
        let Proven {
            evidence,
            destination,
            ..
        } = proven;
        // Looked up here, and not before, so that they are what is so now.
        let memberships = match proven.memberships {
            Some(given) => self.given(evidence.user, given).await?,
            None => self.memberships(evidence.user, destination).await?,
        };
        let not_theirs = |why: &'static str| match destination {
            Some(_) => Ended::NotEligible,
            None => Failed(why.into()).into(),
        };
        if memberships.is_empty() {
            return Err(not_theirs("somebody without an account was to sign in"));
        }
        let accounts = memberships.iter().map(|one| text(one, "accountId"));
        let accounts: Vec<&str> = accounts.collect::<Result<_, _>>()?;
        let only = || (accounts.len() == 1).then(|| accounts[0]);
        let account = proven.account.or_else(only);
        let Some(account) = account.filter(|account| !account.is_empty()) else {
            return self.choice(lifetimes, proven, memberships).await;
        };
        if !accounts.contains(&account) {
            return Err(not_theirs("an account was named that is not theirs"));
        }
        let id = id.map_or_else(|| create_id("ses"), str::to_owned);
        self.session(lifetimes, proven, (id, account), &memberships)
            .await
    }

    /// `startSessionForUser` and the token of it.
    async fn session(
        &self,
        lifetimes: Lifetimes,
        proven: Proven<'_>,
        (id, account): (String, &str),
        memberships: &[Membership],
    ) -> Result<Given, Ended> {
        let Proven {
            evidence, method, ..
        } = proven;
        let accounts = memberships.iter().map(|one| text(one, "accountId"));
        let mut accounts: Vec<String> = accounts
            .map(|account| account.map(str::to_owned))
            .collect::<Result<_, _>>()?;
        js::sort(&mut accounts);
        accounts.dedup();
        let expires_at = after(lifetimes.session)?;
        let mut payload = json!({
            "sessionId": id,
            "userId": evidence.user,
            "accountId": account,
            "availableAccountIds": accounts,
            "authenticationMethod": method,
        });
        if proven.destination.is_some_and(Destination::is_workspace) {
            payload["adminWorkspaceSso"] = true.into();
        }
        payload["expiresAt"] = expires_at.as_str().into();
        let recorded = self.begin_guarded(&id, evidence.user, payload).await?;
        // Nothing writes another one, and what was begun lets nobody in.
        if !is_known(method) {
            return Err(Failed("somebody signed in in a way nobody knows".into()).into());
        }

        let token = secrets::opaque("session");
        let kept = Token {
            hash: &secrets::hashed(&token),
            expires_at: &expires_at,
            evidence,
        };
        if let Err(ended) = self.keep(&id, kept).await {
            // Nobody holds this sign-in, so it must not stay in the list of their own.
            if ended == Ended::Over {
                self.carry_out(&id, Command::Revoke).await?;
            }
            return Err(ended);
        }
        let told = json!({
            "type": "session-started",
            "userId": evidence.user,
            "sessionId": id,
            "sessionToken": token,
            "session": {
                "session_id": id,
                "user_id": evidence.user,
                "user_display_name": null,
                "user_primary_email": null,
                "account_id": account,
                "account_display_name": null,
                "account_name": null,
                "available_account_ids": accounts,
                "authentication_method": method,
                "status": "active",
                "expires_at": expires_at,
                "started_at": recorded,
                "updated_at": recorded,
            },
            "memberships": memberships,
        });
        Ok(Given::Session { id, told })
    }

    /// `startGenerationGuardedSession`: in the generation of the person's sign-ins that is the current one when it
    /// is stored.
    async fn begin_guarded(
        &self,
        id: &str,
        user: &str,
        mut payload: Value,
    ) -> Result<String, Ended> {
        let guard = generation::stream(user);
        let mut tries = 1;
        loop {
            let history = {
                let mut db = self.db.session().await?;
                read_stream(&mut db, &guard, generation::MOST_EVENTS).await?
            };
            let current = generation::of(user, &history).map_err(|why| Failed(why.to_string()))?;
            payload["sessionGeneration"] = current.into();
            let started = NewEvent {
                kind: STARTED,
                payload: payload.clone(),
                metadata: Value::Null,
            };
            let version = history.len() as i64;
            match self.begin(id, (&guard, version), started).await {
                Err(Ended::Conflict(_) | Ended::Unconfirmed(_)) if tries < TRIES => tries += 1,
                done => return done,
            }
        }
    }

    /// `issueAccountSelectionToken`
    async fn choice(
        &self,
        lifetimes: Lifetimes,
        proven: Proven<'_>,
        memberships: Vec<Membership>,
    ) -> Result<Given, Ended> {
        let Proven {
            evidence, method, ..
        } = proven;
        let token = secrets::opaque("acct");
        let expires_at = after(lifetimes.choice)?;
        let page = proven.destination.map(|page| page.kept().to_string());
        let mut session = self.db.session().await?;
        session.begin().await?;
        let done = async {
            evidence.stands(&mut session).await?;
            let kept = [
                (&create_id("cmd") as _, Type::TEXT),
                (&evidence.user as _, Type::TEXT),
                (&method as _, Type::TEXT),
                (&secrets::hashed(&token) as _, Type::TEXT),
                (&expires_at as _, Type::TEXT),
                (&page as _, Type::TEXT),
            ];
            session.execute(KEEP_CHOICE, &kept).await?;
            Ok::<_, Ended>(())
        };
        let done = done.await;
        transaction::finish(session, done).await?;
        let told = json!({
            "type": "account-selection-required",
            "userId": evidence.user,
            "selectionToken": token,
            "selectionExpiresAt": expires_at,
            "memberships": memberships,
        });
        Ok(Given::Choice { token, told })
    }
}

/// `isAuthMethod`
pub fn is_known(method: &str) -> bool {
    METHODS.contains(&method) || providers::KNOWN.iter().any(|(name, _)| *name == method)
}

fn text<'a>(row: &'a Map<String, Value>, column: &str) -> Result<&'a str, Failed> {
    row.get(column)
        .and_then(Value::as_str)
        .ok_or_else(rows::unread)
}

/// `createExpiryTimestamp`
fn after(ms: i64) -> Result<String, Failed> {
    time::iso(after_ms(ms)?).ok_or_else(out_of_range)
}

fn after_ms(ms: i64) -> Result<i64, Failed> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    let now = now.ok().and_then(|now| i64::try_from(now.as_millis()).ok());
    now.map(|now| now + ms).ok_or_else(out_of_range)
}

fn out_of_range() -> Failed {
    Failed("the clock is out of its range".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lifetime_is_as_it_is_set_within_its_bounds() {
        let usual = Lifetimes {
            session: 1_209_600_000,
            choice: 600_000,
            challenge: 600_000,
            link: 900_000,
            company: 600_000,
            guest: DAY,
        };
        let set = |session: Option<&'static str>, choice: Option<&'static str>| {
            Lifetimes::set(|name| match name {
                SESSION_LIFETIME => session,
                CHOICE_LIFETIME => choice,
                _ => None,
            })
        };
        assert_eq!(set(None, None), usual);
        assert_eq!(
            set(Some("3600000"), Some("6e4")),
            Lifetimes {
                session: HOUR,
                choice: MINUTE,
                ..usual
            }
        );
        let challenge = |set: &'static str| {
            Lifetimes::set(|name| (name == CHALLENGE_LIFETIME).then_some(set)).challenge
        };
        assert_eq!(challenge("1800000"), HOUR / 2);
        assert_eq!(challenge("1800001"), usual.challenge);
        let link =
            |set: &'static str| Lifetimes::set(|name| (name == LINK_LIFETIME).then_some(set)).link;
        assert_eq!([link("300000"), link("299999")], [5 * MINUTE, usual.link]);
        for refused in ["", "0", "-1", "soon", "3599999", "2592000001", "Infinity"] {
            assert_eq!(set(Some(refused), Some("59999")), usual, "{refused}");
        }
    }

    #[test]
    fn somebody_who_is_not_active_may_not_sign_in() {
        assert!(is_unavailable(Some("suspended")) && is_unavailable(Some("")));
        assert!(!is_unavailable(Some("active")) && !is_unavailable(None));
    }
}
