//! Ending what agents may do for a person: `endAgentGrantsOfUser` of
//! `identity/features/agent-grants/api/end-user-grants.ts`, which Auth's TypeScript asks Identity for.
//!
//! The grants and their streams are Identity's. It is here because Auth has the job that takes each revocation to
//! its end, `auth.agent-grant-revocation-recovery`, and with it the rules of their streams. A grant is over once
//! this has ended it. What follows from that in Payments and for webhooks is left to that job.

use crate::changes::{Ended, late};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_auth_revocation_recovery_runner::{
    Phase, RELEASE, Refused, Revocation, Stored, activated, adopted_reason, digest, stream,
};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, Session, Trace, Type, append_all, column, now,
};
use chase_sets_identity_api::for_auth;
use chase_sets_owner_writes::transaction;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// `listActiveForUser`
const ACTIVE: &str = "SELECT account_id, authorization_id FROM identity_linked_platform_authorizations \
    WHERE user_id = $1 AND status = 'active' AND granted_at <= $2::text::timestamptz \
    ORDER BY authorization_id";
/// One more event than any of these streams may have.
const HISTORY: &str = "SELECT stream_version, event_type, payload, tenant_id, performed_by_user_id, for_account_id \
    FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version LIMIT 6";
/// Whoever turns recovery on has this alone, and waits for whoever ends a grant as it was before.
const HOLD_RELEASE: &str = "SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))";
const GRANT: &str = "SELECT status, to_char(revoked_at AT TIME ZONE 'UTC', \
        'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), revocation_reason \
    FROM identity_linked_platform_authorizations \
    WHERE account_id = $1 AND authorization_id = $2 FOR UPDATE";
const WORK: &str = "INSERT INTO identity_agent_grant_revocation_work (account_id, grant_id) \
    VALUES ($1, $2) ON CONFLICT (account_id, grant_id) DO NOTHING";
const ATTEMPTS: &str = "SELECT count(*) FROM event_store_events \
    WHERE event_type = 'identity.agent-grant-revocation-attempt.admitted' AND payload->>'ownerStream' = $1";
const NEW_ID: &str = "SELECT gen_random_uuid()::text";
const REVOKE: &str = "UPDATE identity_linked_platform_authorizations \
    SET status = 'revoked', revoked_at = $3::text::timestamptz, \
        revocation_reason = COALESCE(revocation_reason, $4), updated_at = now() \
    WHERE account_id = $1 AND authorization_id = $2";
/// Before there was a stream for each: `revokeAuthorization`.
const REVOKE_AS_BEFORE: &str = "UPDATE identity_linked_platform_authorizations \
    SET status = 'revoked', revoked_at = $3::text::timestamptz, revocation_reason = $4, updated_at = now() \
    WHERE account_id = $1 AND authorization_id = $2 AND status = 'active'";
const IS_ACTIVE: &str = "SELECT 1 FROM identity_linked_platform_authorizations \
    WHERE account_id = $1 AND authorization_id = $2 AND status = 'active'";
const KEEP: &str = "SAVEPOINT delegation_work";
const TAKE_BACK: &str = "ROLLBACK TO SAVEPOINT delegation_work";

const ATTEMPTED: &str = "identity.agent-grant-revocation-attempt.admitted";
const REASON: &str = "account_consent_revoked";
/// The most requests that may be recorded for one grant.
const MOST_ATTEMPTS: i64 = 500;

pub struct AgentGrants<'a> {
    pub db: &'a Pool,
    /// Where grants are kept that rest on what an agent may do.
    pub marketplace: &'a Pool,
    pub trace: Option<Trace>,
}

/// What an agent may do for a person in one account.
struct Grant {
    account: String,
    id: String,
}

/// How far the end of one has come in one transaction.
enum Step {
    Done,
    /// Others who rely on it have to be asked first. Only that is kept.
    Closing,
    /// Recovery was turned on meanwhile, so it ends with a stream.
    Activated,
}

/// How one ends.
#[derive(Clone, Copy)]
enum Way<'a> {
    AsBefore,
    Recorded(&'a Revocation),
}

impl From<Refused> for Ended {
    fn from(_: Refused) -> Self {
        Failed("the revocation of an agent's grant cannot be read".into()).into()
    }
}

impl AgentGrants<'_> {
    /// Ends every one they gave until then, in all their accounts. Again, it finds what is left.
    pub async fn end(&self, user: &str, until: &str) -> Result<(), Ended> {
        let of = [Bind::Text(user), Bind::Text(until)];
        for row in rows::all(self.db, ACTIVE, &of).await? {
            let text = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
            let account = text("account_id").ok_or_else(rows::unread)?;
            let id = text("authorization_id").ok_or_else(rows::unread)?;
            self.end_one(&Grant { account, id }).await?;
        }
        Ok(())
    }

    async fn end_one(&self, grant: &Grant) -> Result<(), Ended> {
        if !activated(&history(&mut self.db.session().await?, RELEASE).await?)?
            && self.revoke(grant, Way::AsBefore).await?
        {
            return Ok(());
        }
        let mut session = transaction::begin(self.db).await?;
        let admitted = self.admit(&mut session, grant).await;
        match transaction::finish(session, admitted).await? {
            Some(of) if of.phase == Phase::Admitted => {
                self.revoke(grant, Way::Recorded(&of)).await.map(drop)
            }
            _ => Ok(()),
        }
    }

    /// `admit`: records that it is to end, and has the job take it to its end. None where there is no such grant.
    async fn admit(
        &self,
        session: &mut Session,
        grant: &Grant,
    ) -> Result<Option<Revocation>, Ended> {
        let Some((status, revoked_at, reason)) = locked(session, grant).await? else {
            return Ok(None);
        };
        if !["active", "revoked"].contains(&status.as_str()) {
            return Err(Refused.into());
        }
        let id = session.query(NEW_ID, &[]).await.map_err(late)?;
        let id: String = column(id.first().ok_or(Refused)?, 0)?;
        let of = [
            (&grant.account as _, Type::TEXT),
            (&grant.id as _, Type::TEXT),
        ];
        let owner = stream(&digest(&grant.account, &grant.id));
        let known = Revocation::read(&history(session, &owner).await?, &grant.account, &grant.id)?;
        let revocation = match known {
            Some(known) => known,
            None => {
                let revoked_at = revoked_at.unwrap_or_else(now);
                let (id, reason) = (id.clone(), reason.as_deref().and_then(adopted_reason));
                let admitted = match status.as_str() {
                    "revoked" => {
                        Revocation::adopt(&grant.account, &grant.id, id, revoked_at, reason)?
                    }
                    _ => asked_for(grant, id, revoked_at),
                };
                self.record(session, &admitted, Phase::Admitted).await?;
                admitted
            }
        };
        session.execute(WORK, &of).await.map_err(late)?;

        let attempts = session.query(ATTEMPTS, &[(&owner, Type::TEXT)]).await;
        let attempts = attempts.map_err(late)?;
        let attempts: i64 = column(attempts.first().ok_or(Refused)?, 0)?;
        if attempts >= MOST_ATTEMPTS {
            return Err(Failed("an agent's grant was to end too often".into()).into());
        }
        let context = Context {
            trace: self.trace.clone(),
            ..context_of(&asked_for(grant, id.clone(), now()))
        };
        let attempted = NewEvent {
            kind: ATTEMPTED,
            payload: json!({ "bindingDigest": binding(grant, &id), "ownerStream": owner }),
            metadata: Value::Null,
        };
        let attempt = Append {
            stream: &format!("identity.agent-grant-revocation-attempt-{id}"),
            expected: Expected::Version(0),
            context: &context,
            events: &[attempted],
        };
        append_all(session, &[attempt]).await?;
        Ok(Some(revocation))
    }

    /// `delegationTransaction`: once, and once more after those who rely on it were asked. False where it was to
    /// end as before, and recovery is on by now.
    async fn revoke(&self, grant: &Grant, way: Way<'_>) -> Result<bool, Ended> {
        let key = for_auth::delegation(&grant.id);
        for is_again in [false, true] {
            let mut session = transaction::begin(self.db).await?;
            let done = self.try_once(&mut session, grant, (&key, way)).await;
            match transaction::finish(session, done).await? {
                Step::Done => return Ok(true),
                Step::Activated => return Ok(false),
                Step::Closing if is_again => break,
                Step::Closing => {}
            }
            let closure = for_auth::drive(self.db, self.marketplace, &key).await?;
            if !closure.pending.is_empty() {
                break;
            }
        }
        Err(Failed("others still rely on an agent's grant".into()).into())
    }

    async fn try_once(
        &self,
        session: &mut Session,
        grant: &Grant,
        (key, way): (&str, Way<'_>),
    ) -> Result<Step, Ended> {
        session.batch(KEEP).await.map_err(late)?;
        let step = match way {
            Way::AsBefore => self.as_before(session, grant, key).await?,
            Way::Recorded(of) => self.recorded(session, of, key).await?,
        };
        if matches!(step, Step::Closing) {
            session.batch(TAKE_BACK).await.map_err(late)?;
            for_auth::begin(self.db, session, key).await?;
        }
        Ok(step)
    }

    async fn as_before(
        &self,
        session: &mut Session,
        grant: &Grant,
        key: &str,
    ) -> Result<Step, Ended> {
        let held = session.query(HOLD_RELEASE, &[(&RELEASE, Type::TEXT)]).await;
        held.map_err(late)?;
        if activated(&history(session, RELEASE).await?)? {
            return Ok(Step::Activated);
        }
        let of = [
            (&grant.account as _, Type::TEXT),
            (&grant.id as _, Type::TEXT),
        ];
        let active = session.query(IS_ACTIVE, &of).await.map_err(late)?;
        if active.is_empty() {
            return Ok(Step::Done);
        }
        if !for_auth::close(self.db, session, key).await? {
            return Ok(Step::Closing);
        }
        let at = now();
        let of = [
            (&grant.account as _, Type::TEXT),
            (&grant.id as _, Type::TEXT),
            (&at as _, Type::TEXT),
            (&REASON as _, Type::TEXT),
        ];
        session.execute(REVOKE_AS_BEFORE, &of).await.map_err(late)?;
        Ok(Step::Done)
    }

    /// `advance` to `identity-terminal`.
    async fn recorded(
        &self,
        session: &mut Session,
        of: &Revocation,
        key: &str,
    ) -> Result<Step, Ended> {
        let grant = Grant {
            account: of.account.clone(),
            id: of.grant.clone(),
        };
        let (status, revoked_at, _) = locked(session, &grant).await?.ok_or(Refused)?;
        let current = Revocation::read(
            &history(session, &of.stream()).await?,
            &of.account,
            &of.grant,
        )?;
        let current = current.ok_or(Refused)?;
        if (&current.operation, &current.revoked_at) != (&of.operation, &of.revoked_at) {
            return Err(Refused.into());
        }
        if current.phase != Phase::Admitted {
            // The job was here first.
            return Ok(Step::Done);
        }
        let is_so = match status.as_str() {
            "active" => true,
            "revoked" => revoked_at.as_ref() == Some(&current.revoked_at),
            _ => false,
        };
        if !is_so {
            return Err(Refused.into());
        }
        if !for_auth::close(self.db, session, key).await? {
            return Ok(Step::Closing);
        }
        let revoked = [
            (&current.account as _, Type::TEXT),
            (&current.grant as _, Type::TEXT),
            (&current.revoked_at as _, Type::TEXT),
            (&current.reason as _, Type::TEXT),
        ];
        session.execute(REVOKE, &revoked).await.map_err(late)?;
        self.record(session, &current, Phase::IdentityTerminal)
            .await?;
        Ok(Step::Done)
    }

    async fn record(
        &self,
        session: &mut Session,
        of: &Revocation,
        phase: Phase,
    ) -> Result<(), Ended> {
        // Only what this request began is part of its trace.
        let is_ours = phase == Phase::Admitted && of.provenance != "adoption";
        let context = Context {
            trace: self.trace.clone().filter(|_| is_ours),
            ..context_of(of)
        };
        let append = Append {
            stream: &of.stream(),
            expected: Expected::Version(phase as i64),
            context: &context,
            events: &[NewEvent {
                kind: phase.kind(),
                payload: of.payload(),
                metadata: Value::Null,
            }],
        };
        append_all(session, &[append]).await?;
        Ok(())
    }
}

/// A revocation that a request asked for: the owner of `admit`. Whoever asked is Identity itself, as for every
/// change Auth has recorded there.
fn asked_for(grant: &Grant, id: String, revoked_at: String) -> Revocation {
    Revocation {
        account: grant.account.clone(),
        grant: grant.id.clone(),
        operation: id,
        revoked_at,
        reason: Some(REASON.into()),
        provenance: "session".into(),
        phase: Phase::Admitted,
        tenant: "tnt_identity".into(),
        user: "usr_identity_system".into(),
    }
}

fn context_of(of: &Revocation) -> Context {
    Context {
        tenant_id: of.tenant.clone(),
        performed_by_user_id: of.user.clone(),
        for_account_id: of.account.clone(),
        trace: None,
    }
}

/// `bindingDigest` of a request with this id, which is also what it names as its session.
fn binding(grant: &Grant, id: &str) -> String {
    let of = json!([
        id,
        "tnt_identity",
        grant.account,
        grant.id,
        "usr_identity_system",
        id,
        "session",
        REASON,
        "revoke",
        1
    ]);
    let hash = Sha256::digest(js::stringify(&of).as_bytes());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Its status, when it ended and why, held to the end of the transaction.
async fn locked(
    session: &mut Session,
    grant: &Grant,
) -> Result<Option<(String, Option<String>, Option<String>)>, Ended> {
    let of = [
        (&grant.account as _, Type::TEXT),
        (&grant.id as _, Type::TEXT),
    ];
    let rows = session.query(GRANT, &of).await.map_err(late)?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some((column(row, 0)?, column(row, 1)?, column(row, 2)?)))
}

async fn history(session: &mut Session, stream: &str) -> Result<Vec<Stored>, Ended> {
    let rows = session.query(HISTORY, &[(&stream, Type::TEXT)]).await;
    let rows = rows.map_err(late)?;
    let read = rows.iter().map(|row| {
        Ok(Stored {
            version: column(row, 0)?,
            kind: column(row, 1)?,
            payload: column(row, 2)?,
            tenant: column(row, 3)?,
            user: column(row, 4)?,
            account: column(row, 5)?,
        })
    });
    read.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b6f7a52-6b0f-4f0e-9a55-0d6b9a3c1e11";

    fn grant() -> Grant {
        Grant {
            account: "acc_1".into(),
            id: "upa_1".into(),
        }
    }

    /// What the TypeScript makes of the same request.
    #[test]
    fn a_request_is_named_as_the_typescript_names_it() {
        assert_eq!(
            binding(&grant(), ID),
            "bf36136e84eb59adfea9802d0e164724eff250b95d19fd5c0930d49e17d1e68a"
        );
    }

    #[test]
    fn what_is_recorded_can_be_read_again() {
        let of = asked_for(&grant(), ID.into(), "2026-01-02T03:04:05.678Z".into());
        let stored = |phase: Phase| Stored {
            version: phase as i64 + 1,
            kind: phase.kind().into(),
            payload: of.payload(),
            tenant: of.tenant.clone(),
            user: of.user.clone(),
            account: of.account.clone(),
        };
        let mut history = vec![stored(Phase::Admitted)];
        let read = Revocation::read(&history, "acc_1", "upa_1").unwrap();
        assert_eq!(read, Some(of.clone()));
        history.push(stored(Phase::IdentityTerminal));
        let read = Revocation::read(&history, "acc_1", "upa_1").unwrap();
        assert_eq!(read.unwrap().phase, Phase::IdentityTerminal);
    }
}
