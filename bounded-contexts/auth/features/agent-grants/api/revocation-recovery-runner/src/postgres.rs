use crate::{
    CLEANED, PUBLISHED, Phase, READS_ORDERS, RELEASE, Refused, Revocation, Stored, activated,
    affordance, affordances, digest,
    epoch::{self, Consumer, Entry, Guard, Journal, Source},
    permitted, queued_for,
};
use chase_sets_projection_runner::postgres::{
    Audit, Handler,
    append::{Append, Context, Decided, now},
    job::Schedule,
    row::node_row,
    steps::{Steps, run_steps_fenced},
    sweeps::Failed,
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use serde_json::Value;
use std::{
    collections::{HashSet, VecDeque},
    num::NonZeroU32,
    time::Duration,
};

const IDENTITY: &str = "identity";
const AUTH: &str = "auth";
const MARKETPLACE: &str = "marketplace";
const PAYMENTS: &str = "payments";

/// The contexts a pass opens beside Identity, which the host names
/// (`contexts::keep`) before the first.
pub const FURTHER: &[&str] = &[AUTH, MARKETPLACE, PAYMENTS];

/// Finishes revocations that were cut short. Public so the host's registry reads its
/// schedule.
pub struct RevocationRecovery;

impl RevocationRecovery {
    pub const SCHEDULE: Schedule = Schedule {
        name: "auth.agent-grant-revocation-recovery",
        target: IDENTITY,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// No grant is started later in a pass than this.
const STARTING: Duration = Duration::from_secs(10);
/// A grant takes no further step after this, so that the pass ends by itself.
const ENDING: Duration = Duration::from_secs(40);
/// How many waiting deliveries are read at a time.
const PAGE: usize = 500;

/// The first statement of a transaction that waits for a lock (`delegationTransaction`).
const WAIT_BRIEFLY: &str = "SELECT set_config('lock_timeout', '2s', true)";
/// `pending`, in the order the grants are due.
pub(crate) const LEASE: &str = "WITH due AS (
          SELECT account_id, grant_id, next_attempt_at, position FROM identity_agent_grant_revocation_work
          WHERE completed = false AND next_attempt_at <= now()
          ORDER BY next_attempt_at, position LIMIT 50 FOR UPDATE SKIP LOCKED
        ), leased AS (
          UPDATE identity_agent_grant_revocation_work AS work SET next_attempt_at = now() + interval '30 seconds'
          FROM due WHERE work.account_id = due.account_id AND work.grant_id = due.grant_id
          RETURNING work.account_id, work.grant_id, work.next_attempt_at::text AS leased_until, due.next_attempt_at, due.position
        ) SELECT account_id, grant_id, leased_until FROM leased ORDER BY next_attempt_at, position";
/// Makes grants a pass had no time for due again, if it still holds them. They come
/// before those that failed, whose lease lasts.
const PUT_BACK: &str =
    "UPDATE identity_agent_grant_revocation_work AS work SET next_attempt_at = now()
          FROM unnest($1::text[], $2::text[]) AS unreached(account_id, grant_id)
          WHERE work.account_id = unreached.account_id AND work.grant_id = unreached.grant_id
            AND work.completed = false AND work.next_attempt_at = $3::text::timestamptz";
pub(crate) const GRANT: &str =
    "SELECT status, revoked_at, revocation_reason FROM identity_linked_platform_authorizations
       WHERE account_id = $1 AND authorization_id = $2 FOR UPDATE";
pub(crate) const REVOKE: &str = "UPDATE identity_linked_platform_authorizations SET status = 'revoked', revoked_at = $3::text::timestamptz,
          revocation_reason = COALESCE(revocation_reason, $4), updated_at = now()
          WHERE account_id = $1 AND authorization_id = $2";
pub(crate) const COMPLETE: &str = "UPDATE identity_agent_grant_revocation_work SET completed = true WHERE account_id = $1 AND grant_id = $2";
/// One more event than any of these streams may have.
const HISTORY: &str =
    "SELECT stream_version, event_type, payload, tenant_id, performed_by_user_id, for_account_id
          FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version LIMIT 6";
const NEW_OPERATION: &str = "SELECT gen_random_uuid()::text";

// The configuration journals, which Identity and Marketplace keep alike.
pub(crate) const LOCK_KEY: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:' || $1::text, 0))";
const IDENTIFY: &str = "INSERT INTO event_configuration_store_identity (singleton, store_id, incarnation) VALUES (true, 'identity', gen_random_uuid()::text) ON CONFLICT DO NOTHING";
pub(crate) const STORE: &str =
    "SELECT store_id, incarnation FROM event_configuration_store_identity WHERE singleton = true";
pub(crate) const HEAD: &str =
    "SELECT sequence, digest FROM event_configuration_journal_heads WHERE role = $1 AND key = $2";
/// The record as the text its digest covers.
pub(crate) const ENTRIES: &str = "SELECT sequence, record::text, digest FROM event_configuration_guard_history WHERE role = $1 AND key = $2 ORDER BY event_configuration_guard_history.sequence";
pub(crate) const ADD_ENTRY: &str = "INSERT INTO event_configuration_guard_history (role, key, sequence, record, digest) VALUES ($1, $2, $3, $4::text::json, $5)";
pub(crate) const MOVE_HEAD: &str = "INSERT INTO event_configuration_journal_heads (role, key, sequence, digest) VALUES ($1, $2, $3, $4) ON CONFLICT (role, key) DO UPDATE SET sequence = EXCLUDED.sequence, digest = EXCLUDED.digest";
/// The journal of the store that owns a key, and that of one that reads it.
const SOURCE: &str = "source";
const CONSUMER: &str = "consumer";

/// `withAccountLock` of Payments: whoever changes an account's methods, or tells checkout of
/// them, holds it from its first read of them to its commit.
pub(crate) const LOCK_ACCOUNT: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
/// `recordRevokedAgentGrant`: from here on Payments saves no method under the grant. Under
/// the lock, a save that came before is seen by the removal, and one that comes after sees
/// this.
pub(crate) const MARK: &str = "INSERT INTO payments_revoked_agent_grants (
       account_id,
       agent_grant_id,
       revoked_at
     ) VALUES ($1, $2, $3::text::timestamptz)
     ON CONFLICT (account_id, agent_grant_id) DO UPDATE
     SET revoked_at = LEAST(payments_revoked_agent_grants.revoked_at, EXCLUDED.revoked_at)";
/// `assignSavedCheckoutInstrumentsToSetupGrant`: a method whose row names no grant belongs to
/// the one that asked for its latest setup, so the removal finds it.
pub(crate) const ASSIGN: &str = "UPDATE payments_saved_checkout_instruments AS instrument
     SET agent_grant_id = $2
     WHERE instrument.account_id = $1
       AND instrument.agent_grant_id IS NULL
       AND instrument.readiness <> 'removed'
       AND $2 = (
         SELECT setup.agent_grant_id
         FROM payments_saved_checkout_setup_sessions AS setup
         WHERE setup.account_id = $1
           AND setup.agent_grant_id IS NOT NULL
           AND (
             setup.consent_id = instrument.consent_id
             OR EXISTS (
               SELECT 1
               FROM payments_saved_checkout_instrument_audit AS audit
               WHERE audit.account_id = $1
                 AND audit.instrument_id = instrument.instrument_id
                 AND audit.action IN ('setup-completed', 'setup-webhook-saved')
                 AND audit.reason = setup.consent_id
             )
           )
         ORDER BY setup.completed_at DESC NULLS LAST, setup.created_at DESC, setup.setup_reference_id DESC
         LIMIT 1
       )";
/// `removeSavedCheckoutInstrumentForAgentGrant` of every method the incumbent lists for
/// the grant, together.
pub(crate) const REMOVE: &str = "WITH removed AS (
       UPDATE payments_saved_checkout_instruments
       SET readiness = 'removed', is_default = false,
           removed_at = COALESCE(removed_at, $3::text::timestamptz), updated_at = $3::text::timestamptz
       WHERE account_id = $1 AND agent_grant_id = $2
         AND (readiness <> 'removed' OR removed_at = $3::text::timestamptz OR (removed_at IS NULL AND is_default))
       RETURNING instrument_id
     )
       INSERT INTO payments_saved_checkout_instrument_audit
         (audit_id, instrument_id, account_id, action, reason, performed_by_account_id, created_at)
       SELECT 'audit_agent_grant_revoked_' || $2 || '_' || instrument_id, instrument_id, $1, 'agent-grant-revoked', $2, $1, $3::text::timestamptz FROM removed
       ON CONFLICT (audit_id) DO NOTHING";
/// The version of the stream that checkout reads.
const PUBLISHED_SO_FAR: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
/// `listSavedCheckoutInstruments`.
pub(crate) const INSTRUMENTS: &str = "SELECT
       instrument_id,
       account_id,
       agent_grant_id,
       payment_method_category,
       provider,
       provider_customer_reference,
       provider_reference,
       provider_fingerprint,
       display_label,
       confirmation_experience,
       is_default,
       readiness,
       allow_redisplay,
       consent_id,
       consent_text,
       removed_at,
       created_at,
       updated_at
     FROM payments_saved_checkout_instruments
     WHERE account_id = $1
     ORDER BY is_default DESC, readiness ASC, updated_at DESC, instrument_id ASC";

/// The deliveries `excludeRevokedGrant` reads.
pub(crate) const WAITING: &str = "SELECT outbox_id, delivery_id, client_id, account_id, grant_ids FROM identity_agent_webhook_deliveries
        WHERE account_id = $1 AND status = 'pending' AND (grant_ids IS NULL OR grant_ids ? $2)
        AND outbox_id > $3::bigint ORDER BY outbox_id LIMIT 500";
/// `createActiveAgentGrantFence` for all the clients of a page. The lock waits for a
/// revocation that is under way.
pub(crate) const ACTIVE: &str =
    "SELECT client_id, authorization_id FROM identity_linked_platform_authorizations
        WHERE account_id = $1 AND authorization_id = ANY($2::text[])
          AND status = 'active' AND scopes ? $3 ORDER BY authorization_id FOR SHARE";
pub(crate) const EXCLUDE: &str = "UPDATE identity_agent_webhook_deliveries SET status = 'failed', last_error = 'agent_grant_revoked', updated_at = $2::text::timestamptz
          WHERE delivery_id = ANY($1::text[]) AND status = 'pending'";

/// One leased pass of `auth.agent-grant-revocation-recovery`.
///
/// Of the pass it returns, `due` counts the grants it leased, `ran` those whose
/// revocation is complete and `acted` those it took further itself. `failed` names each
/// other one it reached by the digest of its account and grant.
pub async fn run_revocation_recovery(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let recovery = async |steps: &mut Steps<'_>| recover(steps).await;
    run_steps_fenced(
        &RevocationRecovery::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        recovery,
    )
    .await
}

async fn recover(steps: &mut Steps<'_>) -> Result<Done, Error> {
    let (until, mut leased) = steps
        .on(IDENTITY, async |handler: &mut Handler<'_>| {
            lease(handler).await
        })
        .await?;
    let mut done = Tally::of(leased.len());
    // Every revocation is on record before the first goes further, as in the incumbent.
    let mut admitted = VecDeque::new();
    while steps.elapsed() < STARTING
        && let Some((account, grant)) = leased.pop_front()
    {
        let found = steps
            .on(IDENTITY, async |handler: &mut Handler<'_>| {
                admit(handler, &account, &grant).await
            })
            .await;
        match found {
            Ok(revocation) => admitted.push_back(revocation),
            Err(error) => done.count(&account, &grant, Err(error.into()))?,
        }
    }
    while steps.elapsed() < STARTING
        && let Some(revocation) = admitted.pop_front()
    {
        let (account, grant) = (revocation.account.clone(), revocation.grant.clone());
        done.count(&account, &grant, resume(steps, revocation).await)?;
    }
    let unreached = admitted.into_iter().map(|of| (of.account, of.grant));
    let (accounts, grants): (Vec<_>, Vec<_>) = unreached.chain(leased).unzip();
    if !grants.is_empty() {
        steps
            .on(IDENTITY, async |handler: &mut Handler<'_>| {
                let put_back = handler.prepare(PUT_BACK).await?;
                handler
                    .execute(&put_back, &[&accounts, &grants, &until])
                    .await
            })
            .await?;
    }
    Ok(done.into())
}

/// Why a revocation did not end.
enum Fault {
    /// A code that is safe to log. The grant is due again when its lease ends.
    Failed(&'static str),
    /// The pass must end.
    Ends(Error),
}

impl From<Refused> for Error {
    fn from(_: Refused) -> Self {
        Self::State
    }
}

impl From<Refused> for Fault {
    fn from(_: Refused) -> Self {
        Error::State.into()
    }
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        match error {
            Error::Lease | Error::Drain => Self::Ends(error),
            Error::Handler | Error::State => Self::Failed("record-refused"),
            _ => Self::Failed("record-unavailable"),
        }
    }
}

/// What a pass did so far.
struct Tally {
    due: u64,
    ran: u64,
    acted: u64,
    failed: Vec<Failed>,
}

impl Tally {
    fn of(due: usize) -> Self {
        Self {
            due: due as u64,
            ran: 0,
            acted: 0,
            failed: Vec::new(),
        }
    }

    /// Counts what came of one grant. An error ends the pass.
    fn count(
        &mut self,
        account: &str,
        grant: &str,
        ended: Result<bool, Fault>,
    ) -> Result<(), Error> {
        match ended {
            Ok(acted) => {
                self.ran += 1;
                self.acted += u64::from(acted);
            }
            Err(Fault::Ends(error)) => return Err(error),
            Err(Fault::Failed(code)) => self.failed.push(Failed {
                item: digest(account, grant),
                code: Some(code.into()),
            }),
        }
        Ok(())
    }
}

impl From<Tally> for Done {
    fn from(tally: Tally) -> Self {
        let Tally {
            due, ran, acted, ..
        } = tally;
        Self {
            pass: JobPass::Ran { due, ran, acted },
            failed: tally.failed,
            amounts: Vec::new(),
        }
    }
}

/// Whether a grant may take another step in this pass.
fn in_time(steps: &Steps<'_>) -> Result<(), Fault> {
    (steps.elapsed() < ENDING)
        .then_some(())
        .ok_or(Fault::Failed("cut-short"))
}

/// Takes one revocation to its end (`resumeAgentGrantRevocation`). Whether this pass took
/// it any further.
async fn resume(steps: &mut Steps<'_>, admitted: Revocation) -> Result<bool, Fault> {
    let (mut state, mut acted) = (admitted, false);
    while state.phase != Phase::Completed {
        in_time(steps)?;
        // What a phase is about is done before it is recorded, and is safe to repeat.
        match state.phase {
            Phase::IdentityTerminal => clean(steps, &state).await?,
            Phase::PaymentsTerminal => exclude(steps, &state).await?,
            _ => {}
        }
        in_time(steps)?;
        let (next, moved) = advance(steps, &state).await?;
        if next.phase <= state.phase {
            return Err(Error::State.into());
        }
        acted |= moved;
        state = next;
    }
    Ok(acted)
}

/// Leases the grants that are due, none while recovery is not turned on. Also until when.
async fn lease(handler: &mut Handler<'_>) -> Result<(String, VecDeque<(String, String)>), Error> {
    if !activated(&history(handler, RELEASE).await?)? {
        return Ok(Default::default());
    }
    let lease = handler.prepare(LEASE).await?;
    let (mut until, mut leased) = (String::new(), VecDeque::new());
    for row in handler.query(&lease, &[]).await? {
        until = stored(row.try_get(2))?;
        leased.push_back((stored(row.try_get(0))?, stored(row.try_get(1))?));
    }
    Ok((until, leased))
}

/// The revocation on record for a leased grant. One revoked before there were such records
/// is adopted.
async fn admit(handler: &mut Handler<'_>, account: &str, grant: &str) -> Result<Revocation, Error> {
    let linked = lock_grant(handler, account, grant).await?;
    if let Some(known) = load(handler, account, grant).await? {
        return Ok(known);
    }
    let linked = linked.filter(|linked| linked.status == "revoked");
    let Grant {
        revoked_at, reason, ..
    } = linked.ok_or(Refused)?;
    let operation = handler.prepare(NEW_OPERATION).await?;
    let operation = handler.query(&operation, &[]).await?;
    let operation = stored(operation.first().ok_or(Refused)?.try_get(0))?;
    let revoked_at = revoked_at.ok_or(Refused)?;
    let adopted = Revocation::adopt(account, grant, operation, revoked_at, reason)?;
    record(handler, &adopted, Phase::Admitted).await?;
    Ok(adopted)
}

/// Records the next phase of a revocation (`advance`), once every store that reads the
/// grant has closed its key. Also whether it was not on record yet.
async fn advance(steps: &mut Steps<'_>, of: &Revocation) -> Result<(Revocation, bool), Fault> {
    for _ in 0..2 {
        let step = steps
            .on(IDENTITY, async |handler: &mut Handler<'_>| {
                step(handler, of).await
            })
            .await?;
        match step {
            Step::At(state, moved) => return Ok((state, moved)),
            Step::Closing(closing) => close(steps, &epoch::key(&of.grant)?, &closing).await?,
        }
    }
    Err(Fault::Failed("closure-pending"))
}

enum Step {
    At(Revocation, bool),
    /// Nothing changed yet: the grant's key is closing.
    Closing(Source),
}

async fn step(handler: &mut Handler<'_>, of: &Revocation) -> Result<Step, Error> {
    let linked = lock_grant(handler, &of.account, &of.grant).await?;
    let linked = linked.ok_or(Refused)?;
    let current = load(handler, &of.account, &of.grant).await?;
    let current = current.ok_or(Refused)?;
    if (&current.operation, &current.revoked_at) != (&of.operation, &of.revoked_at) {
        return Err(Refused.into());
    }
    let next = match current.phase.next() {
        Some(next) if current.phase == of.phase => next,
        // Another worker went on with it.
        _ => return Ok(Step::At(current, false)),
    };
    let revoked =
        linked.status == "revoked" && linked.revoked_at.as_deref() == Some(&*current.revoked_at);
    if next == Phase::IdentityTerminal {
        if !revoked && linked.status != "active" {
            return Err(Refused.into());
        }
        if let Some(closing) = enroll(handler, &epoch::key(&of.grant)?).await? {
            return Ok(Step::Closing(closing));
        }
        let revoke = handler.prepare(REVOKE).await?;
        let values = (&current.account, &current.grant, &current.revoked_at);
        handler
            .execute(&revoke, &[values.0, values.1, values.2, &current.reason])
            .await?;
    } else if !revoked {
        return Err(Refused.into());
    }
    record(handler, &current, next).await?;
    if next == Phase::Completed {
        let complete = handler.prepare(COMPLETE).await?;
        handler
            .execute(&complete, &[&current.account, &current.grant])
            .await?;
    }
    let state = Revocation {
        phase: next,
        ..current
    };
    Ok(Step::At(state, true))
}

/// A grant as Identity holds it.
struct Grant {
    status: String,
    revoked_at: Option<String>,
    reason: Option<String>,
}

/// The grant, held until the transaction ends. Whoever changes its revocation takes this
/// first.
async fn lock_grant(
    handler: &Handler<'_>,
    account: &str,
    grant: &str,
) -> Result<Option<Grant>, Error> {
    let wait = handler.prepare(WAIT_BRIEFLY).await?;
    handler.query(&wait, &[]).await?;
    let lock = handler.prepare(GRANT).await?;
    let rows = handler.query(&lock, &[&account, &grant]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let row = node_row(row)?;
    let text = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
    Ok(Some(Grant {
        status: text("status").ok_or(Refused)?,
        revoked_at: text("revoked_at"),
        reason: text("revocation_reason"),
    }))
}

async fn load(
    handler: &Handler<'_>,
    account: &str,
    grant: &str,
) -> Result<Option<Revocation>, Error> {
    let stream = crate::stream(&digest(account, grant));
    let events = history(handler, &stream).await?;
    Ok(Revocation::read(&events, account, grant)?)
}

async fn history(handler: &Handler<'_>, stream: &str) -> Result<Vec<Stored>, Error> {
    let history = handler.prepare(HISTORY).await?;
    let rows = handler.query(&history, &[&stream]).await?;
    rows.iter()
        .map(|row| {
            Ok(Stored {
                version: stored(row.try_get(0))?,
                kind: stored(row.try_get(1))?,
                payload: stored(row.try_get(2))?,
                tenant: stored(row.try_get(3))?,
                user: stored(row.try_get(4))?,
                account: stored(row.try_get(5))?,
            })
        })
        .collect()
}

/// A column, which must hold what the incumbent stores there.
fn stored<T, E>(column: Result<T, E>) -> Result<T, Error> {
    column.map_err(|_| Error::State)
}

/// Appends the event of a phase, which follows the one before.
async fn record(handler: &mut Handler<'_>, of: &Revocation, phase: Phase) -> Result<(), Error> {
    let event = Decided {
        kind: phase.kind(),
        payload: of.payload(),
    };
    handler
        .append(&acting(of), &of.stream(), phase as i64, &[event])
        .await
}

/// Whom everything about a revocation is recorded for (`effectContext`).
fn acting(of: &Revocation) -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: of.user.clone(),
            for_account_id: of.account.clone(),
            tenant_id: of.tenant.clone(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

/// Lets the transaction change a grant (`enrollDelegation`). Returns how its key stands
/// when other stores must close it first.
async fn enroll(handler: &mut Handler<'_>, key: &str) -> Result<Option<Source>, Error> {
    lock_key(handler, key).await?;
    let identify = handler.prepare(IDENTIFY).await?;
    handler.execute(&identify, &[]).await?;
    let (mut journal, mut source) = source(handler, key).await?;
    if !source.closing {
        let record = source.closing_record();
        source = extend(handler, key, &mut journal, &source, record).await?;
    }
    if !source.pending().is_empty() {
        return Ok(Some(source));
    }
    let record = source.applied_record();
    extend(handler, key, &mut journal, &source, record).await?;
    Ok(None)
}

/// Has every store that reads the grant close its key (`driveClosure`). One that cannot be
/// reached leaves it closing.
async fn close(steps: &mut Steps<'_>, key: &str, closing: &Source) -> Result<(), Fault> {
    let guard = closing.guard();
    for consumer in closing.pending() {
        in_time(steps)?;
        // No other store can be asked.
        let closed = if consumer.store == MARKETPLACE {
            steps
                .on(MARKETPLACE, async |handler: &mut Handler<'_>| {
                    close_there(handler, key, consumer, &guard).await
                })
                .await
        } else {
            Err(Error::Session)
        };
        if let Err(error) = closed {
            if let ends @ Fault::Ends(_) = error.into() {
                return Err(ends);
            }
            steps
                .on(IDENTITY, async |handler: &mut Handler<'_>| {
                    block(handler, key, closing, consumer).await
                })
                .await?;
            return Err(Fault::Failed("closure-pending"));
        }
        steps
            .on(IDENTITY, async |handler: &mut Handler<'_>| {
                receive(handler, key, closing, consumer).await
            })
            .await?;
    }
    Ok(())
}

/// In the store that reads the key: it accepts nothing of the closing epoch any more
/// (`closeConsumer`).
async fn close_there(
    handler: &mut Handler<'_>,
    key: &str,
    consumer: &Consumer,
    guard: &Guard,
) -> Result<(), Error> {
    lock_key(handler, key).await?;
    // Not a store that took the place of the one that read the key.
    if store(handler).await?.as_ref() != Some(consumer) {
        return Err(Refused.into());
    }
    let mut journal = journal(handler, CONSUMER, key).await?;
    let last = Guard::read(&journal)?;
    if last.as_ref() == Some(guard) {
        return Ok(());
    }
    if !guard.follows(last.as_ref()) {
        return Err(Refused.into());
    }
    let entry = journal.add(guard.record())?;
    keep(handler, CONSUMER, key, &entry).await
}

/// Records that a store closed the key, unless another worker did or went on.
async fn receive(
    handler: &mut Handler<'_>,
    key: &str,
    closing: &Source,
    consumer: &Consumer,
) -> Result<(), Error> {
    lock_key(handler, key).await?;
    let (mut journal, source) = source(handler, key).await?;
    if source.closes(closing) && source.pending().contains(&consumer) {
        let record = source.receipt_record(consumer);
        extend(handler, key, &mut journal, &source, record).await?;
    }
    Ok(())
}

/// Records which store keeps the key closing, once.
async fn block(
    handler: &mut Handler<'_>,
    key: &str,
    closing: &Source,
    consumer: &Consumer,
) -> Result<(), Error> {
    lock_key(handler, key).await?;
    let (mut journal, source) = source(handler, key).await?;
    let reason = format!("consumer {} closure unavailable", consumer.store);
    if source.closes(closing) && !source.blocked_by(&reason) {
        let record = epoch::blocked_record(&reason);
        extend(handler, key, &mut journal, &source, record).await?;
    }
    Ok(())
}

async fn lock_key(handler: &Handler<'_>, key: &str) -> Result<(), Error> {
    let lock = handler.prepare(LOCK_KEY).await?;
    handler.query(&lock, &[&key]).await.map(drop)
}

/// How a key stands in Identity's own journal.
async fn source(handler: &Handler<'_>, key: &str) -> Result<(Journal, Source), Error> {
    let identity = store(handler).await?;
    let identity = identity.filter(|found| found.store == IDENTITY);
    let journal = journal(handler, SOURCE, key).await?;
    let source = Source::read(&journal, &identity.ok_or(Refused)?.incarnation)?;
    Ok((journal, source))
}

/// Adds a record to Identity's journal of the key, if it follows from `source`.
async fn extend(
    handler: &Handler<'_>,
    key: &str,
    journal: &mut Journal,
    source: &Source,
    record: String,
) -> Result<Source, Error> {
    let entry = journal.add(record)?;
    let source = source.after(journal)?;
    keep(handler, SOURCE, key, &entry).await?;
    Ok(source)
}

/// What the store calls itself.
async fn store(handler: &Handler<'_>) -> Result<Option<Consumer>, Error> {
    let store = handler.prepare(STORE).await?;
    let rows = handler.query(&store, &[]).await?;
    let store = rows.first().map(|row| {
        Ok(Consumer {
            store: stored(row.try_get(0))?,
            incarnation: stored(row.try_get(1))?,
        })
    });
    store.transpose()
}

async fn journal(handler: &Handler<'_>, role: &str, key: &str) -> Result<Journal, Error> {
    let head = handler.prepare(HEAD).await?;
    let head = handler.query(&head, &[&role, &key]).await?;
    let head = head.first().map(|row| {
        let (sequence, digest) = (stored(row.try_get(0))?, stored(row.try_get(1))?);
        Ok::<(i64, String), Error>((sequence, digest))
    });
    let entries = handler.prepare(ENTRIES).await?;
    let entries = handler.query(&entries, &[&role, &key]).await?;
    let entries = entries
        .iter()
        .map(|row| {
            Ok(Entry {
                sequence: stored(row.try_get(0))?,
                record: stored(row.try_get(1))?,
                digest: stored(row.try_get(2))?,
            })
        })
        .collect::<Result<Vec<_>, Error>>()?;
    Ok(Journal::read(head.transpose()?, &entries)?)
}

async fn keep(handler: &Handler<'_>, role: &str, key: &str, entry: &Entry) -> Result<(), Error> {
    let Entry {
        sequence,
        record,
        digest,
    } = entry;
    let add = handler.prepare(ADD_ENTRY).await?;
    handler
        .execute(&add, &[&role, &key, sequence, record, digest])
        .await?;
    let head = handler.prepare(MOVE_HEAD).await?;
    handler
        .execute(&head, &[&role, &key, sequence, digest])
        .await
        .map(drop)
}

/// Removes the payment methods saved under the grant and tells checkout
/// (`revokeSavedCheckoutInstrumentsForAgentGrant` of a revocation's owner).
async fn clean(steps: &mut Steps<'_>, of: &Revocation) -> Result<(), Fault> {
    let done = steps
        .on(PAYMENTS, async |handler: &mut Handler<'_>| {
            let done = cleaned(handler, of).await?;
            if !done {
                lock_account(handler, &of.account).await?;
                let mark = handler.prepare(MARK).await?;
                handler
                    .execute(&mark, &[&of.account, &of.grant, &of.revoked_at])
                    .await?;
                let assign = handler.prepare(ASSIGN).await?;
                handler
                    .execute(&assign, &[&of.account, &of.grant])
                    .await?;
            }
            Ok(done)
        })
        .await?;
    if done {
        return Ok(());
    }
    in_time(steps)?;
    // Committed by itself: the methods are gone even when checkout cannot be told yet.
    steps
        .on(PAYMENTS, async |handler: &mut Handler<'_>| {
            lock_account(handler, &of.account).await?;
            let remove = handler.prepare(REMOVE).await?;
            handler
                .execute(&remove, &[&of.account, &of.grant, &of.revoked_at])
                .await
        })
        .await?;
    in_time(steps)?;
    let published = steps
        .on(PAYMENTS, async |handler: &mut Handler<'_>| {
            publish(handler, of).await
        })
        .await;
    let Err(error) = published else {
        return Ok(());
    };
    let fault = error.into();
    if let Fault::Ends(_) = fault {
        return Err(fault);
    }
    // Another worker may have recorded it, or this one without being told.
    let done = steps
        .on(PAYMENTS, async |handler: &mut Handler<'_>| {
            cleaned(handler, of).await
        })
        .await?;
    done.then_some(()).ok_or(fault)
}

/// Holds an account's payment methods until the transaction ends.
async fn lock_account(handler: &Handler<'_>, account: &str) -> Result<(), Error> {
    let wait = handler.prepare(WAIT_BRIEFLY).await?;
    handler.query(&wait, &[]).await?;
    let lock = handler.prepare(LOCK_ACCOUNT).await?;
    let key = account_key(account);
    handler.query(&lock, &[&key]).await.map(drop)
}

pub(crate) fn account_key(account: &str) -> String {
    format!("payments:account:{account}")
}

async fn cleaned(handler: &Handler<'_>, of: &Revocation) -> Result<bool, Error> {
    let events = history(handler, &of.cleanup_stream()).await?;
    Ok(of.cleaned(&events)?)
}

/// Tells checkout which methods the account still has, together with the record that the
/// grant's are removed.
async fn publish(handler: &mut Handler<'_>, of: &Revocation) -> Result<(), Error> {
    lock_account(handler, &of.account).await?;
    let stream = format!("payments.checkout-affordances-{}", of.account);
    let published = handler.prepare(PUBLISHED_SO_FAR).await?;
    let published = handler.query(&published, &[&stream]).await?;
    let loaded = published.first().map(|row| stored(row.try_get(0)));
    let instruments = handler.prepare(INSTRUMENTS).await?;
    let instruments = handler.query(&instruments, &[&of.account]).await?;
    let instruments = instruments
        .iter()
        .map(|row| Ok(affordance(&node_row(row)?)))
        .collect::<Result<Vec<_>, Error>>()?;
    let affordances: Vec<_> = affordances(&of.account, instruments, &of.revoked_at)
        .into_iter()
        .map(|payload| Decided {
            kind: PUBLISHED,
            payload,
        })
        .collect();
    let cleanup = Decided {
        kind: CLEANED,
        payload: of.cleanup(),
    };
    let writes = [
        Append {
            stream: &stream,
            loaded: loaded.transpose()?.unwrap_or(0),
            events: &affordances,
        },
        Append {
            stream: &of.cleanup_stream(),
            loaded: 0,
            events: &[cleanup],
        },
    ];
    handler.append_all(&acting(of), &writes).await
}

/// A webhook delivery that was not sent yet.
struct Waiting {
    position: i64,
    delivery: String,
    client: String,
    grants: Option<Value>,
}

/// Ends the deliveries that waited for the grant, unless another grant still permits one
/// (`excludeRevokedGrant`).
async fn exclude(steps: &mut Steps<'_>, of: &Revocation) -> Result<(), Fault> {
    let mut after = 0_i64;
    loop {
        in_time(steps)?;
        let page = steps
            .on(AUTH, async |handler: &mut Handler<'_>| {
                let waiting = handler.prepare(WAITING).await?;
                let rows = handler
                    .query(&waiting, &[&of.account, &of.grant, &after])
                    .await?;
                rows.iter()
                    .map(|row| {
                        Ok(Waiting {
                            position: stored(row.try_get(0))?,
                            delivery: stored(row.try_get(1))?,
                            client: stored(row.try_get(2))?,
                            grants: stored(row.try_get(4))?,
                        })
                    })
                    .collect::<Result<Vec<_>, Error>>()
            })
            .await?;
        let named = page.iter().filter_map(|of| queued_for(of.grants.as_ref()));
        let named: HashSet<&str> = named.flatten().collect();
        let named = Vec::from_iter(named);
        let mut active = HashSet::new();
        if !named.is_empty() {
            active = steps
                .on(IDENTITY, async |handler: &mut Handler<'_>| {
                    let wait = handler.prepare(WAIT_BRIEFLY).await?;
                    handler.query(&wait, &[]).await?;
                    let active = handler.prepare(ACTIVE).await?;
                    let rows = handler
                        .query(&active, &[&of.account, &named, &READS_ORDERS])
                        .await?;
                    rows.iter()
                        .map(|row| Ok((stored(row.try_get(0))?, stored(row.try_get(1))?)))
                        .collect::<Result<HashSet<(String, String)>, Error>>()
                })
                .await?;
        }
        let ended = page
            .iter()
            .filter(|of| !permitted(of.grants.as_ref(), &of.client, &active));
        let ended: Vec<&str> = ended.map(|of| &*of.delivery).collect();
        if !ended.is_empty() {
            let at = now()?;
            steps
                .on(AUTH, async |handler: &mut Handler<'_>| {
                    let exclude = handler.prepare(EXCLUDE).await?;
                    handler.execute(&exclude, &[&ended, &at]).await
                })
                .await?;
        }
        match page.last() {
            Some(last) if page.len() == PAGE => after = last.position,
            _ => return Ok(()),
        }
    }
}
