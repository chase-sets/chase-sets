//! Who a request acts as: `resolveActorFromRequest` and the agent grant fence around it, over the
//! same tables and streams in the same order. README.md names what is not here.

mod credentials;
#[cfg(test)]
mod incumbent_tests;
mod permissions;
mod session;

pub use credentials::Credentials;
pub use permissions::of_role;

use chase_sets_event_store::{Pool, Session, StoreError, Type, column, read_recorded, read_stream};
use permissions::User;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fmt,
    time::{SystemTime, UNIX_EPOCH},
};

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
const GRANT: &str = "SELECT authorization_id, user_id, account_id, scopes FROM identity_linked_platform_authorizations WHERE access_token_hash = $1 AND status = 'active' AND access_token_expires_at > now() LIMIT 1";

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
    /// What that grant allows, as its row says it.
    pub agent_scopes: Option<Vec<String>>,
}

impl Actor {
    pub fn may(&self, permission: &str) -> bool {
        self.permissions.contains(&permission)
    }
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
        let bearer = credentials.bearer();
        if bearer.is_some_and(|token| token.starts_with(CONNECTOR)) {
            return Ok(None);
        }
        if let Some(token) = bearer.filter(|token| token.starts_with(LINKED_PLATFORM))
            && let Some(actor) = self.agent(token).await?
        {
            return Ok(Some(actor));
        }
        let (session, guest) = (credentials.session_token(), credentials.guest_token());
        if session.is_none() && guest.is_none() {
            return Ok(None);
        }
        let mut db = self.auth.session().await?;
        if let Some(token) = session
            && let Some(actor) = member(&mut db, &token).await?
        {
            return Ok(Some(actor));
        }
        match guest {
            Some(token) => checkout_guest(&mut db, &token).await,
            None => Ok(None),
        }
    }

    /// The grant is read again after the membership and the User, so an actor it names was active and
    /// for the same User and account at the last look. That look is also `fenceAgentGrantActor`'s.
    async fn agent(&self, token: &str) -> Result<Option<Actor>, Unresolved> {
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
        Ok(Some(Actor {
            session_id: format!("ucp:{}", grant.id),
            provenance: Provenance::LinkedPlatform,
            tenant_id: TENANT.to_owned(),
            permissions: permissions::of_agent(&grant.scopes, &membership.role, user.as_ref()),
            agent_scopes: Some(
                permissions::granted(&grant.scopes)
                    .map(str::to_owned)
                    .collect(),
            ),
            user_id: grant.user_id,
            account_id: grant.account_id,
            membership_id: membership.id,
            role_key: membership.role,
            withheld: Vec::new(),
            agent_grant_id: Some(grant.id),
            signed_in_at: None,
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
                })
            })
            .transpose()
    }
}

/// `resolveActorFromSessionToken`
async fn member(db: &mut Session, token: &str) -> Result<Option<Actor>, Unresolved> {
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
    let stream = format!("auth.user-session-authority-{}", started.user_id);
    let history = read_stream(db, &stream, session::MOST_AUTHORITY_EVENTS).await?;
    let authority = session::authority(started.user_id, &history)?;
    let Some(account_id) = started.current(&id, authority, now_ms()) else {
        return Ok(None);
    };
    let Some(membership) = membership(db, started.user_id, account_id).await? else {
        return Ok(None);
    };
    let user = user(db, started.user_id).await?;
    Ok(Some(Actor {
        session_id: id,
        provenance: Provenance::Session,
        tenant_id: TENANT.to_owned(),
        user_id: started.user_id.to_owned(),
        account_id: account_id.to_owned(),
        membership_id: membership.id,
        permissions: permissions::of_member(&membership.role, user.as_ref()),
        withheld: permissions::withheld(&membership.role, user.as_ref()),
        role_key: membership.role,
        agent_grant_id: None,
        signed_in_at: session::signed_in_at(&events, times),
        agent_scopes: None,
    }))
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
async fn checkout_guest(db: &mut Session, token: &str) -> Result<Option<Actor>, Unresolved> {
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
    Ok(Some(Actor {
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
        agent_scopes: None,
    }))
}

/// `hashSecret`: a token is kept as the hex of its SHA-256.
fn hashed(token: &str) -> String {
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
