//! Ending a grant: `POST /revoke` by whoever has one of its tokens, and
//! `POST /authorizations/{id}/revoke` by the person. An attempt is put on record first and then taken
//! through the steps of `auth.agent-grant-revocation-recovery`, which goes on with one that is cut short.

use crate::{
    AUTH, AgentAuthorizations, Fields, IDENTITY, MARKETPLACE, PAYMENTS, Person,
    clients::text,
    form, grants, hashed, refused,
    revocation::{
        self, ADMITTED, Binding, By, LOCK, MOST, Untold, history, is_activated, is_uuid, owner,
        receipt,
    },
    tokens::BRIEFLY,
};
use chase_sets_api_mounts::{Answer, Call, Failed};
use chase_sets_auth_revocation_recovery_runner::{
    Phase, Revocation, closing::Runs, postgres::finish,
};
use chase_sets_event_store::{
    Append, Client, Context, Expected, NewEvent, Param, Pool, Session, Type, append, column as at,
    now, read_to_head, room,
};
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler, row::node_row},
};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use tokio::{runtime::Handle, sync::oneshot, task::spawn_blocking};

/// `resolveRevocationToken`: a token that is over still ends its grant.
pub const BY_EITHER: &str =
    "SELECT account_id, authorization_id FROM identity_linked_platform_authorizations
         WHERE access_token_hash = $1 OR refresh_token_hash = $1 LIMIT 1";
pub const ADD_WORK: &str = "INSERT INTO identity_agent_grant_revocation_work (account_id, grant_id)
          VALUES ($1, $2) ON CONFLICT (account_id, grant_id) DO NOTHING";
pub const ATTEMPTS: &str = "SELECT count(*) AS count FROM event_store_events
          WHERE event_type = 'identity.agent-grant-revocation-attempt.admitted' AND payload->>'ownerStream' = $1";
/// `createAgentGrantRevocationContext`, for whoever only has a token.
pub const NOBODY: (&str, &str) = ("tnt_identity", "usr_identity_system");
/// The longest token that is looked up, in UTF-16 units.
const LONGEST: usize = 1024;
/// No step is begun later than this. The job goes on with what is left.
const ENDING: Duration = Duration::from_secs(20);

/// `POST /revoke`
pub async fn by_token(of: &AgentAuthorizations, call: Call) -> Result<Answer, Failed> {
    room::changes_only_databases();
    let key = call.header("idempotency-key");
    let sent = match form(call).await {
        Ok(sent) => sent,
        Err(unread) => return Ok(unread),
    };
    if !sent.contains_key("token") {
        let status = StatusCode::BAD_REQUEST;
        return Ok(refused(status, "invalid_request", "token is required."));
    }
    // Whoever sends one that is none learns nothing of it.
    let done = || Ok(Answer::text(StatusCode::OK, ""));
    let token = text(&sent, "token").filter(|token| js::length(token) <= LONGEST);
    let Some(token) = token.map(hashed) else {
        return done();
    };
    let mut session = of.identity.session().await?;
    let found = session.query(BY_EITHER, &[(&token, Type::TEXT)]).await?;
    let Some(row) = found.first() else {
        return done();
    };
    let (account, grant): (String, String) = (at(row, 0)?, at(row, 1)?);
    if !is_activated(&mut session).await? {
        return Ok(Answer::relayed());
    }
    drop(session);
    let usual = usual(&[&account, &grant, &token]);
    let ended = match attempt(key, &sent, usual) {
        Err(untold) => Err(untold),
        Ok(attempt) => {
            let binding = Binding {
                tenant: NOBODY.0,
                account: &account,
                grant: &grant,
                user: NOBODY.1,
                session: &token,
                by: By::Token,
                attempt,
            };
            end(of, &binding).await
        }
    };
    match ended {
        Ok(Some(_)) => done(),
        _ => Ok(Answer::new(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "error": "temporarily_unavailable" }),
        )),
    }
}

/// Ends a grant that was made after the person's first proof (`revokeActivatedGrant`). Nobody has its
/// tokens. `token` is the hash of the one it is renewed with.
pub async fn taken_back(
    of: &AgentAuthorizations,
    account: &str,
    grant: &str,
    token: &str,
) -> Result<(), Failed> {
    let binding = Binding {
        tenant: NOBODY.0,
        account,
        grant,
        user: NOBODY.1,
        session: token,
        by: By::Token,
        attempt: usual(&[account, grant, token]),
    };
    let ended = end(of, &binding).await;
    ended.map_err(|_| Failed("a grant made after a first proof did not end".into()))?;
    Ok(())
}

/// `POST /authorizations/{id}/revoke`
pub async fn by_person(
    of: &AgentAuthorizations,
    person: &Person,
    call: Call,
) -> Result<Answer, Failed> {
    room::changes_only_databases();
    let grant = call.params.get("id").to_owned();
    let key = call.header("idempotency-key");
    let sent = match form(call).await {
        Ok(sent) => sent,
        Err(unread) => return Ok(unread),
    };
    if !is_activated(&mut of.identity.session().await?).await? {
        return Ok(Answer::relayed());
    }
    let who = &person.who;
    let missing = || {
        let told = json!({ "error": "not_found" });
        Ok(Answer::new(StatusCode::NOT_FOUND, told))
    };
    let Some(linked) = grants::one(&of.identity, &who.account_id, &grant).await? else {
        return missing();
    };
    let had_ended = linked["status"] == "revoked";
    let usual = usual(&[
        &who.tenant_id,
        &who.user_id,
        &person.session,
        &who.account_id,
        &grant,
    ]);
    let ended = match attempt(key, &sent, usual) {
        Err(untold) => Err(untold),
        Ok(attempt) => {
            let binding = Binding::of(person, &grant, &attempt);
            let ended = end(of, &binding).await;
            ended.map(|ended| ended.map(|ended| receipt(&ended, &attempt, had_ended)))
        }
    };
    match ended {
        Ok(Some(Value::Object(mut told))) => {
            told.shift_insert(0, "revoked".into(), true.into());
            Ok(Answer::ok(told.into()))
        }
        Ok(_) => missing(),
        Err(Untold::Conflict) => Ok(revocation::state(StatusCode::CONFLICT, "conflict")),
        Err(Untold::Unknown) => {
            let status = StatusCode::SERVICE_UNAVAILABLE;
            Ok(revocation::state(status, "failed-safe"))
        }
    }
}

/// `legacyRevocationAttempt`: the attempt of a request that names none, which is the same each time.
fn usual(of: &[&str]) -> String {
    let digest = Sha256::digest(js::stringify(&json!(of)));
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-4{}-8{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..32]
    )
}

/// `readRevocationAttempt`
fn attempt(key: Option<String>, sent: &Fields, usual: String) -> Result<String, Untold> {
    let field = match sent.get("attempt_id") {
        None => None,
        Some(Value::String(field)) => Some(field),
        Some(_) => return Err(Untold::Conflict),
    };
    if let (Some(key), Some(field)) = (&key, field)
        && !key.is_empty()
        && !field.is_empty()
        && key.to_lowercase() != field.to_lowercase()
    {
        return Err(Untold::Conflict);
    }
    let attempt = key.or_else(|| field.cloned()).unwrap_or(usual);
    let attempt = attempt.to_ascii_lowercase();
    is_uuid(&attempt).then_some(attempt).ok_or(Untold::Conflict)
}

/// Puts the attempt on record and ends the grant. None where there is no such grant.
async fn end(
    of: &AgentAuthorizations,
    binding: &Binding<'_>,
) -> Result<Option<Revocation>, Untold> {
    let Some(admitted) = admit(&of.identity, binding).await? else {
        return Ok(None);
    };
    let ended = Revocation {
        phase: Phase::Completed,
        ..admitted.clone()
    };
    match run(of, admitted).await {
        Ok(()) => Ok(Some(ended)),
        Err(code) => {
            tracing::warn!(
                r#type = "auth.agent-grant-revocation.cut-short",
                code,
                "An agent's access was not ended to the last step. The recovery job goes on with it."
            );
            Err(Untold::Unknown)
        }
    }
}

/// `admit`, in one transaction. A revocation that is on record already is gone on with.
async fn admit(identity: &Pool, binding: &Binding<'_>) -> Result<Option<Revocation>, Untold> {
    let mut session = identity.session().await?;
    session.begin().await?;
    let admitted = admitted(&mut session, binding).await;
    if admitted.is_ok() {
        session.commit().await?;
    } else {
        // One that cannot be rolled back goes with its connection.
        let _ = session.rollback().await;
    }
    admitted
}

async fn admitted(
    session: &mut Session,
    binding: &Binding<'_>,
) -> Result<Option<Revocation>, Untold> {
    let digest = binding.digest().ok_or(Untold::Conflict)?;
    let (account, grant) = (binding.account, binding.grant);
    let own: [Param<'_>; 2] = [(&account, Type::TEXT), (&grant, Type::TEXT)];
    let held = session.query(LOCK, &own).await?;
    let Some(row) = held.first() else {
        return Ok(None);
    };
    let row = node_row(row).map_err(|_| Untold::Unknown)?;
    let made = read_to_head(session, &binding.stream(), MOST).await?;
    let was_made = binding.was_made(&made, &digest)?;
    let stream = owner(account, grant);
    let events = history(session, &stream).await?;
    let known = Revocation::read(&events, account, grant).map_err(|_| Untold::Unknown)?;
    let revocation = match known {
        Some(known) => known,
        None => {
            let begun = begun(binding, &row, now()).ok_or(Untold::Unknown)?;
            let (tenant, user) = (&begun.tenant, &begun.user);
            let context = context(tenant, user, account);
            add(
                session,
                &stream,
                &context,
                Phase::Admitted.kind(),
                begun.payload(),
            )
            .await?;
            begun
        }
    };
    session.execute(ADD_WORK, &own).await?;
    if !was_made {
        let attempts = session.query(ATTEMPTS, &[(&stream, Type::TEXT)]).await?;
        let attempts: i64 = at(attempts.first().ok_or(Untold::Unknown)?, 0)?;
        if attempts >= MOST as i64 {
            return Err(Untold::Unknown);
        }
        let context = context(binding.tenant, binding.user, account);
        let payload = binding.made(&digest);
        add(session, &binding.stream(), &context, ADMITTED, payload).await?;
    }
    Ok(Some(revocation))
}

/// The revocation this attempt begins. One of a grant that had ended before there were such records is
/// adopted. None of a grant in a state there is not.
fn begun(binding: &Binding<'_>, linked: &Fields, now: String) -> Option<Revocation> {
    let told = |name: &str| linked.get(name)?.as_str().map(str::to_owned);
    let revoked_at = told("revoked_at").unwrap_or(now);
    let (account, grant) = (binding.account, binding.grant);
    match linked.get("status")?.as_str()? {
        "revoked" => {
            let (operation, reason) = (binding.attempt.clone(), told("revocation_reason"));
            Revocation::adopt(account, grant, operation, revoked_at, reason).ok()
        }
        "active" => {
            let (by, reason) = binding.by.words();
            Some(Revocation {
                account: account.into(),
                grant: grant.into(),
                operation: binding.attempt.clone(),
                revoked_at,
                reason: Some(reason.into()),
                provenance: by.into(),
                phase: Phase::Admitted,
                tenant: binding.tenant.into(),
                user: binding.user.into(),
            })
        }
        _ => None,
    }
}

fn context(tenant: &str, user: &str, account: &str) -> Context {
    Context {
        tenant_id: tenant.into(),
        performed_by_user_id: user.into(),
        for_account_id: account.into(),
        trace: None,
    }
}

/// Appends the first event of a stream.
async fn add(
    session: &mut Session,
    stream: &str,
    context: &Context,
    kind: &'static str,
    payload: Value,
) -> Result<(), Untold> {
    let event = NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    };
    let append_ = Append {
        stream,
        expected: Expected::Version(0),
        context,
        events: &[event],
    };
    append(session, append_).await?;
    Ok(())
}

/// Takes it through the steps that are left, on a thread of its own, since they stay on one.
async fn run(of: &AgentAuthorizations, admitted: Revocation) -> Result<(), &'static str> {
    let pools = [
        (IDENTITY, of.identity.clone()),
        (PAYMENTS, of.payments.clone()),
        (AUTH, of.auth.clone()),
        (MARKETPLACE, of.marketplace.clone()),
    ];
    let (gone, awaited) = oneshot::channel::<()>();
    let runtime = Handle::current();
    let done = spawn_blocking(move || {
        let is_awaited = || !gone.is_closed();
        let mut steps = Asked {
            pools,
            is_awaited: &is_awaited,
            began: Instant::now(),
        };
        runtime.block_on(finish(&mut steps, admitted))
    });
    let done = done.await.unwrap_or(Err("lost"));
    drop(awaited);
    done
}

/// A request's steps. Each transaction takes a connection for itself, so none is held between two.
struct Asked<'a> {
    pools: [(&'static str, Pool); 4],
    is_awaited: &'a dyn Fn() -> bool,
    began: Instant,
}

impl Runs for Asked<'_> {
    async fn on<T>(
        &mut self,
        context: &'static str,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let pool = self.pools.iter().find(|(name, _)| *name == context);
        let (_, pool) = pool.ok_or(Error::Session)?;
        let wakes = pool.wakes().is_some();
        let mut session = pool.session().await.map_err(|_| Error::Session)?;
        let refused = |_| Error::Database;
        session.begin().await.map_err(refused)?;
        session.batch(&BRIEFLY.join("; ")).await.map_err(refused)?;
        let lent = async |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, context, wakes);
            work(&mut handler).await
        };
        let done = session.lend_here(self.is_awaited, lent).await;
        match done.map_err(refused)? {
            Ok(done) => {
                session.commit().await.map_err(refused)?;
                Ok(done)
            }
            Err(error) => {
                // One that cannot be rolled back goes with its connection.
                let _ = session.rollback().await;
                Err(error)
            }
        }
    }

    fn has_time(&self) -> bool {
        self.began.elapsed() < ENDING
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ATTEMPT: &str = "eea0342d-079b-460e-9dfe-06c42a0a8a70";

    fn sent(of: Value) -> Fields {
        of.as_object().unwrap().clone()
    }

    #[test]
    fn an_attempt_is_the_one_named_and_else_always_the_same() {
        let usual = usual(&["acc_1", "upa_1", "hash"]);
        assert!(is_uuid(&usual));
        assert_eq!(usual, super::usual(&["acc_1", "upa_1", "hash"]));
        assert_ne!(usual, super::usual(&["acc_1", "upa_2", "hash"]));
        let (upper, other) = (ATTEMPT.to_uppercase(), ATTEMPT.replace("eea0", "eeb0"));
        let none = json!({});
        for (key, body, expected) in [
            (None, none.clone(), Ok(usual.clone())),
            (Some(upper.clone()), none.clone(), Ok(ATTEMPT.into())),
            (None, json!({ "attempt_id": upper }), Ok(ATTEMPT.into())),
            (
                Some(ATTEMPT.into()),
                json!({ "attempt_id": upper }),
                Ok(ATTEMPT.into()),
            ),
            (
                Some(ATTEMPT.into()),
                json!({ "attempt_id": other }),
                Err(Untold::Conflict),
            ),
            (
                Some(ATTEMPT.into()),
                json!({ "attempt_id": "" }),
                Ok(ATTEMPT.into()),
            ),
            (
                Some(ATTEMPT.into()),
                json!({ "attempt_id": 5 }),
                Err(Untold::Conflict),
            ),
            (None, json!({ "attempt_id": null }), Err(Untold::Conflict)),
            (None, json!({ "attempt_id": "" }), Err(Untold::Conflict)),
            (Some(String::new()), none.clone(), Err(Untold::Conflict)),
            (Some("none".into()), none, Err(Untold::Conflict)),
        ] {
            assert_eq!(attempt(key, &sent(body), usual.clone()), expected);
        }
    }

    #[test]
    fn a_grant_that_had_ended_is_adopted_as_it_ended() {
        let binding = Binding {
            tenant: NOBODY.0,
            account: "acc_1",
            grant: "upa_1",
            user: NOBODY.1,
            session: "hash",
            by: By::Token,
            attempt: ATTEMPT.into(),
        };
        let (now, then) = ("2026-12-31T10:00:00.000Z", "2026-12-01T10:00:00.000Z");
        let begun = |status: &str, at: Value, reason: Value| {
            let linked = json!({ "status": status, "revoked_at": at, "revocation_reason": reason });
            begun(&binding, &sent(linked), now.into())
        };
        let active = begun("active", Value::Null, Value::Null).unwrap();
        let told = (&*active.provenance, active.reason.as_deref(), &*active.user);
        assert_eq!(told, ("token", Some("token_revocation"), NOBODY.1));
        assert_eq!((&*active.revoked_at, &*active.operation), (now, ATTEMPT));
        let adopted = begun("revoked", then.into(), " ".into()).unwrap();
        let told = (&*adopted.provenance, adopted.reason, &*adopted.revoked_at);
        assert_eq!(told, ("adoption", None, then));
        assert_eq!(adopted.user, "usr_identity_revocation_adoption");
        let undated = begun("revoked", Value::Null, "said so".into()).unwrap();
        assert_eq!(
            (undated.reason.as_deref(), &*undated.revoked_at),
            (Some("said so"), now)
        );
        assert_eq!(begun("expired", Value::Null, Value::Null), None);
    }
}
