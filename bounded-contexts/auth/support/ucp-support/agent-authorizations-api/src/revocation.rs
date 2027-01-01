//! How far the end of a grant has come, and what names an attempt to end one. `ending.rs` ends them.

use crate::Person;
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_auth_revocation_recovery_runner::{
    self as recovery, Phase, RELEASE, Refused, Revocation,
};
use chase_sets_event_store::{
    DbError, Param, Pool, Recorded, Session, StoreError, Type, read_to_head,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const LOCK: &str =
    "SELECT status, revoked_at, revocation_reason FROM identity_linked_platform_authorizations
       WHERE account_id = $1 AND authorization_id = $2 FOR UPDATE";
pub const ADMITTED: &str = "identity.agent-grant-revocation-attempt.admitted";
/// `MAX_HISTORY_EVENTS`
pub const MOST: usize = 500;

pub fn state(status: StatusCode, state: &str) -> Answer {
    Answer::new(status, json!({ "state": state }))
}

/// Why nothing is told of an attempt, or none is made.
#[derive(Debug, PartialEq)]
pub enum Untold {
    /// It was made for something else, or its id is none.
    Conflict,
    Unknown,
}

impl From<DbError> for Untold {
    fn from(_: DbError) -> Self {
        Self::Unknown
    }
}

impl From<StoreError> for Untold {
    fn from(_: StoreError) -> Self {
        Self::Unknown
    }
}

/// How somebody showed that they may end a grant.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum By {
    Session,
    Token,
}

impl By {
    /// Its name, and the reason that is kept.
    pub const fn words(self) -> (&'static str, &'static str) {
        match self {
            Self::Session => ("session", "account_consent_revoked"),
            Self::Token => ("token", "token_revocation"),
        }
    }
}

/// What somebody asked to end, and with which attempt (`RevocationBinding`).
pub struct Binding<'a> {
    pub tenant: &'a str,
    pub account: &'a str,
    pub grant: &'a str,
    pub user: &'a str,
    /// The session, or the token's hash.
    pub session: &'a str,
    pub by: By,
    /// In small letters, as its stream and its digest have it.
    pub attempt: String,
}

impl<'a> Binding<'a> {
    /// `sessionRevocationBinding`
    pub fn of(person: &'a Person, grant: &'a str, attempt: &str) -> Self {
        Self {
            tenant: &person.who.tenant_id,
            account: &person.who.account_id,
            grant,
            user: &person.who.user_id,
            session: &person.session,
            by: By::Session,
            attempt: attempt.to_ascii_lowercase(),
        }
    }

    /// `attemptStream`
    pub fn stream(&self) -> String {
        format!("identity.agent-grant-revocation-attempt-{}", self.attempt)
    }

    /// The payload of the event that says it was made.
    pub fn made(&self, digest: &str) -> Value {
        json!({ "bindingDigest": digest, "ownerStream": owner(self.account, self.grant) })
    }

    /// `bindingDigest`, of parts it takes.
    pub fn digest(&self) -> Option<String> {
        let parts = [
            self.tenant,
            self.account,
            self.grant,
            self.user,
            self.session,
        ];
        let fits = |part: &&str| (1..=256).contains(&js::length(part));
        if !is_uuid(&self.attempt) || !parts.iter().all(fits) {
            return None;
        }
        let [tenant, account, grant, user, session] = parts;
        let (by, reason) = self.by.words();
        let bound = json!([
            self.attempt,
            tenant,
            account,
            grant,
            user,
            session,
            by,
            reason,
            "revoke",
            1,
        ]);
        let digest = Sha256::digest(js::stringify(&bound));
        Some(digest.iter().map(|byte| format!("{byte:02x}")).collect())
    }

    /// `verifyAttempt`: whether it was made at all. One that was made otherwise is a conflict.
    pub fn was_made(&self, history: &[Recorded], digest: &str) -> Result<bool, Untold> {
        let made = match history {
            [] => return Ok(false),
            [made] => made,
            _ => return Err(Untold::Conflict),
        };
        let is_this = made.event.kind == ADMITTED
            && made.tenant_id == self.tenant
            && made.event.for_account_id == self.account
            && made.event.performed_by_user_id == self.user
            && made.event.payload == self.made(digest);
        is_this.then_some(true).ok_or(Untold::Conflict)
    }
}

/// A UUID of a version there is, in small letters.
pub fn is_uuid(text: &str) -> bool {
    let is_right = |(at, byte): (usize, u8)| match at {
        8 | 13 | 18 | 23 => byte == b'-',
        14 => matches!(byte, b'1'..=b'8'),
        19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
        _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
    };
    text.len() == 36 && text.bytes().enumerate().all(is_right)
}

pub fn owner(account: &str, grant: &str) -> String {
    recovery::stream(&recovery::digest(account, grant))
}

/// A stream as the rules of a revocation read it.
pub async fn history(
    session: &mut Session,
    stream: &str,
) -> Result<Vec<recovery::Stored>, StoreError> {
    let read = read_to_head(session, stream, MOST).await?;
    Ok(read.into_iter().map(stored).collect())
}

pub fn stored(of: Recorded) -> recovery::Stored {
    recovery::Stored {
        version: of.event.version,
        kind: of.event.kind,
        payload: of.event.payload,
        tenant: of.tenant_id,
        user: of.event.performed_by_user_id,
        account: of.event.for_account_id,
    }
}

fn invalid(_: Refused) -> Failed {
    Failed("the history of a revocation is not valid".into())
}

/// Whether revocations are turned on. They are never turned off again.
pub async fn is_activated(session: &mut Session) -> Result<bool, Failed> {
    let release = history(session, RELEASE).await?;
    recovery::activated(&release).map_err(invalid)
}

/// Whether the grant's revocation is complete. None as long as revocations are not turned on.
pub async fn is_complete(
    identity: &Pool,
    account: &str,
    grant: &str,
) -> Result<Option<bool>, Failed> {
    let mut session = identity.session().await?;
    if !is_activated(&mut session).await? {
        return Ok(None);
    }
    let events = history(&mut session, &owner(account, grant)).await?;
    let of = Revocation::read(&events, account, grant).map_err(invalid)?;
    Ok(Some(of.is_some_and(|of| of.phase == Phase::Completed)))
}

/// What came of one attempt to end the grant.
pub async fn told(identity: &Pool, person: &Person, grant: &str, attempt: &str) -> Answer {
    let binding = Binding::of(person, grant, attempt);
    match read(identity, &binding).await {
        Ok(Some(of)) => Answer::ok(receipt(&of, attempt, false)),
        Ok(None) => Answer::ok(json!({ "attempt_id": attempt, "state": "ambiguous" })),
        Err(Untold::Conflict) => state(StatusCode::CONFLICT, "conflict"),
        Err(Untold::Unknown) => state(StatusCode::SERVICE_UNAVAILABLE, "ambiguous"),
    }
}

async fn read(identity: &Pool, binding: &Binding<'_>) -> Result<Option<Revocation>, Untold> {
    let digest = binding.digest().ok_or(Untold::Conflict)?;
    let mut session = identity.session().await?;
    session.begin().await?;
    let found = find(&mut session, binding, &digest).await;
    if found.is_ok() {
        session.commit().await?;
    } else {
        // One that cannot be rolled back goes with its connection.
        let _ = session.rollback().await;
    }
    found
}

async fn find(
    session: &mut Session,
    binding: &Binding<'_>,
    digest: &str,
) -> Result<Option<Revocation>, Untold> {
    let (account, grant) = (binding.account, binding.grant);
    // Held, so that no step of its end is stored in between.
    let own: [Param<'_>; 2] = [(&account, Type::TEXT), (&grant, Type::TEXT)];
    if session.query(LOCK, &own).await?.is_empty() {
        return Ok(None);
    }
    let made = read_to_head(session, &binding.stream(), MOST).await?;
    if !binding.was_made(&made, digest)? {
        return Ok(None);
    }
    let events = history(session, &owner(account, grant)).await?;
    Revocation::read(&events, account, grant).map_err(|_| Untold::Unknown)
}

/// `revocationReceipt`
pub fn receipt(of: &Revocation, attempt: &str, had_ended: bool) -> Value {
    let state = match (of.phase == Phase::Completed, had_ended) {
        (false, _) => "ambiguous",
        (true, false) => "succeeded",
        (true, true) => "already-revoked-cleanup-complete",
    };
    json!({
        "attempt_id": attempt,
        "operation_id": of.operation,
        "phase": of.phase.kind().rsplit('.').next(),
        "state": state,
    })
}
