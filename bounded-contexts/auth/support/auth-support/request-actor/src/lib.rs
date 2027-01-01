//! Who a request acts as: `resolveActorFromRequest` and the agent grant fence around it, over the
//! same tables and streams in the same order. README.md names what is not here.

mod credentials;
#[cfg(test)]
mod incumbent_tests;
pub mod oauth;
mod permissions;
mod session;

pub use credentials::Credentials;
pub use permissions::{of_role, scopes_for};

use chase_sets_event_store::{Pool, Session, StoreError, Type, column, read_recorded, read_stream};
use permissions::User;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fmt,
    time::{SystemTime, UNIX_EPOCH},
};

/// The generation a person's sign-ins are in. Whoever starts one for them reads it first, and stores the start
/// only while the stream is at the version that was read.
pub mod generation {
    use crate::{Unresolved, session};
    use chase_sets_event_store::Stored;

    pub const MOST_EVENTS: usize = session::MOST_AUTHORITY_EVENTS;

    /// `toUserSessionAuthorityStreamId`
    pub fn stream(user_id: &str) -> String {
        format!("auth.user-session-authority-{user_id}")
    }

    /// Of the whole stream. 0 is that of somebody whose sign-ins were never superseded.
    pub fn of(user_id: &str, events: &[Stored]) -> Result<u64, Unresolved> {
        session::authority(user_id, events)
    }
}

/// `AUTH_BOOTSTRAP_TENANT_ID`, every actor's tenant.
const TENANT: &str = "tnt_identity";
/// What a token's text begins with when it is a connector's, which is never an actor's.
const CONNECTOR: &str = "cc_";
const LINKED_PLATFORM: &str = "ucp_at_";
/// A start, an end and every switch of account between them.
const MOST_SESSION_EVENTS: usize = 10_000;

const SESSION_TOKEN: &str = "SELECT session_id FROM identity_session_tokens WHERE token_hash = $1 AND expires_at > $2::text::timestamptz";
const USER_MEMBERSHIP: &str = "SELECT memberships.membership_id, memberships.role_key FROM auth_identity_user_memberships AS memberships INNER JOIN auth_identity_accounts AS accounts ON accounts.account_id = memberships.account_id WHERE memberships.user_id = $1 AND memberships.account_id = $2 AND memberships.status = 'active' AND accounts.status = 'active' AND NOT EXISTS (SELECT 1 FROM auth_identity_users AS users WHERE users.user_id = $1 AND users.status <> 'active') ORDER BY memberships.updated_at DESC LIMIT 1";
const MEMBERSHIP: &str = "SELECT memberships.membership_id, memberships.role_key FROM auth_identity_memberships AS memberships INNER JOIN auth_identity_accounts AS accounts ON accounts.account_id = memberships.account_id WHERE memberships.user_id = $1 AND memberships.account_id = $2 AND memberships.status = 'active' AND accounts.status = 'active' AND NOT EXISTS (SELECT 1 FROM auth_identity_users AS users WHERE users.user_id = $1 AND users.status <> 'active') ORDER BY memberships.updated_at DESC LIMIT 1";
const USER: &str =
    "SELECT primary_email, contact_methods FROM auth_identity_users WHERE user_id = $1";
const GUEST_TOKEN: &str = "SELECT token_id, account_id FROM identity_guest_checkout_tokens WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now() AND expires_at > $2::text::timestamptz";
const CAPABILITIES: &str = "SELECT capability_key, assignment_id, version FROM auth_identity_account_capabilities WHERE tenant_id = $1 AND account_id = $2 AND status = 'granted' ORDER BY capability_key";
const GRANT: &str = "SELECT authorization_id, user_id, account_id, scopes, platform_profile_url FROM identity_linked_platform_authorizations WHERE access_token_hash = $1 AND status = 'active' AND access_token_expires_at > now() LIMIT 1";

/// What an actor's `session_id` names.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Provenance {
    Session,
    GuestCheckout,
    LinkedPlatform,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Actor {
    pub session_id: String,
    pub provenance: Provenance,
    pub tenant_id: String,
    pub user_id: String,
    pub account_id: String,
    pub membership_id: String,
    pub role_key: String,
    pub permissions: Vec<&'static str>,
    /// What the role grants a member once their primary email is verified: `withheldPermissions`. An
    /// agent or a guest is told of none.
    pub withheld: Vec<&'static str>,
    /// The grant an agent acts under.
    pub agent_grant_id: Option<String>,
    /// When their Session's start was stored. None for who has no Session, or one that says it twice.
    pub signed_in_at: Option<String>,
    /// What that grant allows.
    pub agent_reach: Option<Reach>,
}

/// How far an agent's grant reaches.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reach {
    /// Of the scopes there are, those the grant has, in order.
    pub scopes: Vec<&'static str>,
    /// `rolePermissions`: what the member the agent acts for holds, whether the scopes cover it or not.
    pub role_permissions: Vec<&'static str>,
}

impl Actor {
    pub fn may(&self, permission: &str) -> bool {
        self.permissions.contains(&permission)
    }
}

/// An actor, with what is told to whoever asks who they are. No rule needs it to let somebody in.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Described {
    pub actor: Actor,
    /// What the account was granted beside its roles. A member without a verified email has none of it.
    pub capabilities: Vec<Capability>,
    /// What the role grants and Auth withholds until the primary email is verified.
    pub withheld: Vec<&'static str>,
    pub agent: Option<Agent>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Capability {
    pub key: String,
    pub assignment_id: String,
    pub version: i32,
}

/// Whom somebody linked, how far that goes, and what the member themselves may do.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Agent {
    pub grant_id: String,
    pub profile_url: String,
    pub scopes: Vec<&'static str>,
    pub role_permissions: Vec<&'static str>,
}

/// Why nobody could say who a request acts as. It is then refused as a failure of the server's,
/// never treated as a request without an actor.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Unresolved {
    /// A Session or its User's authority has a history this code cannot read.
    Unreadable,
    Store(StoreError),
}

impl fmt::Display for Unresolved {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unreadable => f.write_str("a session or its authority is unreadable"),
            Self::Store(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for Unresolved {}

impl<E: Into<StoreError>> From<E> for Unresolved {
    fn from(error: E) -> Self {
        Self::Store(error.into())
    }
}

/// Auth's database, which holds Sessions, guests and its copy of Identity's members, and
/// Identity's, which holds the agent grants.
#[derive(Clone)]
pub struct Actors {
    auth: Pool,
    identity: Pool,
}

struct Grant {
    id: String,
    user_id: String,
    account_id: String,
    scopes: Value,
    profile_url: String,
}

/// The Session a request's own token names.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OwnSession {
    pub id: String,
    pub tenant_id: String,
    pub user_id: String,
    pub account_id: String,
}

/// A Session that is active, unexpired and of its User's current generation.
struct Live {
    id: String,
    user_id: String,
    account_id: String,
    signed_in_at: Option<String>,
}

/// An actor and what they were resolved from: a User who has a row, and the grant of an agent.
struct Found {
    actor: Actor,
    user: Option<User>,
    grant: Option<Grant>,
}

/// Which Sessions count.
#[derive(Clone, Copy, Eq, PartialEq)]
enum Of {
    Anybody,
    /// `resolveAdminActorFromSessionId`: not those of a social sign-in that was not made for the admin site.
    Staff,
}

struct Membership {
    id: String,
    role: String,
}

impl Actors {
    pub fn new(auth: Pool, identity: Pool) -> Self {
        Self { auth, identity }
    }

    /// The actor, or None for a request that names none who may act now.
    pub async fn resolve(&self, credentials: &Credentials) -> Result<Option<Actor>, Unresolved> {
        Ok(self.find(credentials).await?.map(|found| found.actor))
    }

    /// The same actor, with what `GET /session` tells of them.
    pub async fn describe(
        &self,
        credentials: &Credentials,
    ) -> Result<Option<Described>, Unresolved> {
        let found = self.find(credentials).await?;
        self.described(found).await
    }

    /// `resolveAdminActorFromRequest`: whoever may be asked about on the admin site. A guest or an
    /// agent is nobody there.
    pub async fn describe_staff(
        &self,
        credentials: &Credentials,
    ) -> Result<Option<Described>, Unresolved> {
        let Some(token) = credentials.own_session_token() else {
            return Ok(None);
        };
        let mut db = self.auth.session().await?;
        let found = member(&mut db, &token, Of::Staff).await?;
        drop(db);
        self.described(found).await
    }

    /// `resolveOwnSessionToEnd`: the live Session the request's own token names, whether or not its User may
    /// still act for the account. Whoever holds the token may end it.
    pub async fn own_session(
        &self,
        credentials: &Credentials,
    ) -> Result<Option<OwnSession>, Unresolved> {
        let Some(token) = credentials.own_session_token() else {
            return Ok(None);
        };
        let live = live(&mut self.auth.session().await?, &token, Of::Anybody).await?;
        Ok(live.map(|live| OwnSession {
            id: live.id,
            tenant_id: TENANT.to_owned(),
            user_id: live.user_id,
            account_id: live.account_id,
        }))
    }

    /// `isActiveMember`: whether a User may act for this account now.
    pub async fn is_member(&self, user_id: &str, account_id: &str) -> Result<bool, Unresolved> {
        is_member(&mut self.auth.session().await?, user_id, account_id).await
    }

    async fn described(&self, found: Option<Found>) -> Result<Option<Described>, Unresolved> {
        let Some(Found { actor, user, grant }) = found else {
            return Ok(None);
        };
        let of_session = actor.provenance == Provenance::Session;
        let is_verified = permissions::is_verified(user.as_ref());
        let capabilities = if of_session && is_verified {
            self.capabilities(&actor.account_id).await?
        } else {
            Vec::new()
        };
        let withheld = if of_session {
            permissions::withheld(&actor.role_key, user.as_ref())
        } else {
            Vec::new()
        };
        let agent = grant.map(|grant| Agent {
            scopes: permissions::scopes(&grant.scopes),
            role_permissions: permissions::of_member(&actor.role_key, user.as_ref()),
            grant_id: grant.id,
            profile_url: grant.profile_url,
        });
        Ok(Some(Described {
            actor,
            capabilities,
            withheld,
            agent,
        }))
    }

    /// `listGrantedAuthAccountCapabilities`
    async fn capabilities(&self, account_id: &str) -> Result<Vec<Capability>, Unresolved> {
        let mut db = self.auth.session().await?;
        let asked = [(&TENANT as _, Type::TEXT), (&account_id as _, Type::TEXT)];
        let rows = db.query(CAPABILITIES, &asked).await?;
        rows.iter()
            .map(|row| {
                Ok(Capability {
                    key: column(row, 0)?,
                    assignment_id: column(row, 1)?,
                    version: column(row, 2)?,
                })
            })
            .collect()
    }

    async fn find(&self, credentials: &Credentials) -> Result<Option<Found>, Unresolved> {
        let bearer = credentials.bearer();
        if bearer.is_some_and(|token| token.starts_with(CONNECTOR)) {
            return Ok(None);
        }
        if let Some(token) = bearer.filter(|token| token.starts_with(LINKED_PLATFORM))
            && let Some(agent) = self.agent(token).await?
        {
            return Ok(Some(agent));
        }
        let (session, guest) = (credentials.session_token(), credentials.guest_token());
        if session.is_none() && guest.is_none() {
            return Ok(None);
        }
        let mut db = self.auth.session().await?;
        if let Some(token) = session
            && let Some(member) = member(&mut db, &token, Of::Anybody).await?
        {
            return Ok(Some(member));
        }
        match guest {
            Some(token) => checkout_guest(&mut db, &token).await,
            None => Ok(None),
        }
    }

    /// The grant is read again after the membership and the User, so an actor it names was active and
    /// for the same User and account at the last look. That look is also `fenceAgentGrantActor`'s.
    async fn agent(&self, token: &str) -> Result<Option<Found>, Unresolved> {
        let hash = hashed(token);
        let Some(grant) = self.grant(&hash).await? else {
            return Ok(None);
        };
        let (membership, user) = {
            let mut db = self.auth.session().await?;
            let Some(membership) = membership(&mut db, &grant.user_id, &grant.account_id).await?
            else {
                return Ok(None);
            };
            (membership, user(&mut db, &grant.user_id).await?)
        };
        let same = |again: &Grant| {
            again.id == grant.id
                && again.account_id == grant.account_id
                && again.user_id == grant.user_id
        };
        if !self.grant(&hash).await?.is_some_and(|again| same(&again)) {
            return Ok(None);
        }
        let actor = Actor {
            session_id: format!("ucp:{}", grant.id),
            provenance: Provenance::LinkedPlatform,
            tenant_id: TENANT.to_owned(),
            permissions: permissions::of_agent(&grant.scopes, &membership.role, user.as_ref()),
            agent_reach: Some(Reach {
                scopes: permissions::scopes(&grant.scopes),
                role_permissions: permissions::of_member(&membership.role, user.as_ref()),
            }),
            user_id: grant.user_id.clone(),
            account_id: grant.account_id.clone(),
            membership_id: membership.id,
            role_key: membership.role,
            withheld: Vec::new(),
            agent_grant_id: Some(grant.id.clone()),
            signed_in_at: None,
        };
        Ok(Some(Found {
            actor,
            user,
            grant: Some(grant),
        }))
    }

    async fn grant(&self, hash: &str) -> Result<Option<Grant>, Unresolved> {
        let mut db = self.identity.session().await?;
        let rows = db.query(GRANT, &[(&hash, Type::TEXT)]).await?;
        rows.first()
            .map(|row| {
                Ok(Grant {
                    id: column(row, 0)?,
                    user_id: column(row, 1)?,
                    account_id: column(row, 2)?,
                    scopes: column(row, 3)?,
                    profile_url: column(row, 4)?,
                })
            })
            .transpose()
    }
}

async fn live(db: &mut Session, token: &str, of: Of) -> Result<Option<Live>, Unresolved> {
    let now = chase_sets_event_store::now();
    let rows = db
        .query(
            SESSION_TOKEN,
            &[(&hashed(token), Type::TEXT), (&now, Type::TEXT)],
        )
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let id: String = column(row, 0)?;
    // A guest's or an agent's handle never names a Session's stream.
    if id.starts_with("guest:") || id.starts_with("ucp:") {
        return Ok(None);
    }
    let recorded = read_recorded(db, &format!("auth.session-{id}"), MOST_SESSION_EVENTS).await?;
    let stored = recorded.into_iter().map(|one| (one.event, one.recorded_at));
    let (events, times): (Vec<_>, Vec<_>) = stored.unzip();
    let Some(started) = session::started(&events)? else {
        return Ok(None);
    };
    if of == Of::Staff && !started.is_for_staff() {
        return Ok(None);
    }
    let stream = generation::stream(started.user_id);
    let history = read_stream(db, &stream, generation::MOST_EVENTS).await?;
    let authority = generation::of(started.user_id, &history)?;
    let account_id = started.current(&id, authority, now_ms());
    Ok(account_id.map(|account_id| Live {
        user_id: started.user_id.to_owned(),
        account_id: account_id.to_owned(),
        signed_in_at: session::signed_in_at(&events, times),
        id,
    }))
}

/// `resolveActorFromSessionToken`
async fn member(db: &mut Session, token: &str, of: Of) -> Result<Option<Found>, Unresolved> {
    let Some(live) = live(db, token, of).await? else {
        return Ok(None);
    };
    let Some(membership) = membership(db, &live.user_id, &live.account_id).await? else {
        return Ok(None);
    };
    let user = user(db, &live.user_id).await?;
    let actor = Actor {
        session_id: live.id,
        provenance: Provenance::Session,
        tenant_id: TENANT.to_owned(),
        user_id: live.user_id,
        account_id: live.account_id,
        membership_id: membership.id,
        permissions: permissions::of_member(&membership.role, user.as_ref()),
        withheld: permissions::withheld(&membership.role, user.as_ref()),
        role_key: membership.role,
        agent_grant_id: None,
        signed_in_at: live.signed_in_at,
        agent_reach: None,
    };
    Ok(Some(Found {
        actor,
        user,
        grant: None,
    }))
}

/// `isActiveMember`, on a connection to Auth's database that its caller has.
pub async fn is_member(
    auth: &mut Session,
    user_id: &str,
    account_id: &str,
) -> Result<bool, Unresolved> {
    Ok(membership(auth, user_id, account_id).await?.is_some())
}

/// `getActingAuthMembershipForUserAccount`: none for a User whose status is not active. A User
/// who has no row yet still acts.
async fn membership(
    db: &mut Session,
    user_id: &str,
    account_id: &str,
) -> Result<Option<Membership>, Unresolved> {
    for sql in [USER_MEMBERSHIP, MEMBERSHIP] {
        let rows = db
            .query(sql, &[(&user_id, Type::TEXT), (&account_id, Type::TEXT)])
            .await?;
        if let Some(row) = rows.first() {
            return Ok(Some(Membership {
                id: column(row, 0)?,
                role: column(row, 1)?,
            }));
        }
    }
    Ok(None)
}

/// `getUser`, as far as the primary email goes.
async fn user(db: &mut Session, user_id: &str) -> Result<Option<User>, Unresolved> {
    let rows = db.query(USER, &[(&user_id, Type::TEXT)]).await?;
    rows.first()
        .map(|row| {
            Ok(User {
                primary_email: column(row, 0)?,
                contact_methods: column(row, 1)?,
            })
        })
        .transpose()
}

/// `resolveGuestCheckoutActor`
async fn checkout_guest(db: &mut Session, token: &str) -> Result<Option<Found>, Unresolved> {
    let now = chase_sets_event_store::now();
    let rows = db
        .query(
            GUEST_TOKEN,
            &[(&hashed(token), Type::TEXT), (&now, Type::TEXT)],
        )
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let id: String = column(row, 0)?;
    let actor = Actor {
        session_id: format!("guest:{id}"),
        provenance: Provenance::GuestCheckout,
        tenant_id: TENANT.to_owned(),
        user_id: "usr_guest_checkout".to_owned(),
        account_id: column(row, 1)?,
        membership_id: format!("guest:{id}"),
        role_key: "guest-buyer".to_owned(),
        permissions: vec!["guest-checkout.manage"],
        withheld: Vec::new(),
        agent_grant_id: None,
        signed_in_at: None,
        agent_reach: None,
    };
    Ok(Some(Found {
        actor,
        user: None,
        grant: None,
    }))
}

/// `hashSecret`: a token is kept as the hex of its SHA-256.
pub fn hashed(token: &str) -> String {
    Sha256::digest(token.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn now_ms() -> i64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
}
