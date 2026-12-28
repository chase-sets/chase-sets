use crate::{
    Fault, Outcome, Record, UNKNOWN,
    send::{Sender, Webhook},
};
use chase_sets_auth_revocation_recovery_runner::{READS_ORDERS, queued_for};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    postgres::{
        Handler,
        job::Schedule,
        steps::{Steps, run_steps_fenced},
        sweeps::Failed,
    },
    time,
};
use serde_json::Value;
use std::{
    num::NonZeroU32,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::task::JoinSet;

const AUTH: &str = "auth";
const IDENTITY: &str = "identity";

/// The context a pass opens beside Auth, which the host names (`contexts::keep`) before the
/// first.
pub const FURTHER: &[&str] = &[IDENTITY];

/// Sends the order updates that wait. Public so the host's registry reads its schedule.
pub struct WebhookDispatch;

impl WebhookDispatch {
    pub const SCHEDULE: Schedule = Schedule {
        name: "auth.agent-webhook-dispatcher",
        target: AUTH,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// `DEFAULT_BATCH_SIZE`: the most deliveries one pass takes up.
pub(crate) const BATCH: i64 = 25;
/// `DEFAULT_CLAIM_TTL_MS`: how long a delivery is this worker's. One attempt takes less.
pub(crate) const CLAIM_MS: i64 = 60_000;
/// No delivery is taken up later in a pass than this, so that what comes of the last one is
/// stored before the pass ends.
const STARTING: Duration = Duration::from_secs(15);

/// The codes of a delivery that is not listed by what came of it: its last attempt was cut
/// short, another worker took it up during this one, or the outcome could not be stored.
pub(crate) const CUT_SHORT: &str = "outcome-unknown";
pub(crate) const TAKEN_OVER: &str = "claim-lost";
pub(crate) const NOT_STORED: &str = "not-recorded";

/// Ends those whose last attempt was cut short. The receiver may have them.
pub(crate) const END: &str = "WITH exhausted AS (
           SELECT outbox_id
           FROM identity_agent_webhook_deliveries
           WHERE status = 'sending'
             AND claimed_until <= $1::text::timestamptz
             AND attempt_count >= max_attempts
           ORDER BY claimed_until ASC, outbox_id ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
           UPDATE identity_agent_webhook_deliveries AS outbox
           SET status = 'failed',
               claim_owner_id = NULL,
               claimed_until = NULL,
               last_error = $3,
               updated_at = $1::text::timestamptz
           FROM exhausted
           WHERE outbox.outbox_id = exhausted.outbox_id
           RETURNING outbox.outbox_id";
/// Takes up the delivery that has been due the longest, to any platform but those named,
/// with the secret it is signed with.
pub(crate) const CLAIM: &str = "WITH claimable AS (
           SELECT outbox_id
           FROM identity_agent_webhook_deliveries
           WHERE (
               (status = 'pending' AND next_attempt_at <= $1::text::timestamptz AND attempt_count < max_attempts)
               OR (status = 'sending' AND claimed_until <= $1::text::timestamptz AND attempt_count < max_attempts)
             )
             AND client_id <> ALL($2::text[])
           ORDER BY next_attempt_at ASC, outbox_id ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE identity_agent_webhook_deliveries AS outbox
         SET status = 'sending',
             attempt_count = outbox.attempt_count + 1,
             claim_owner_id = $3,
             claimed_until = $4::text::timestamptz,
             updated_at = $1::text::timestamptz
         FROM claimable
         WHERE outbox.outbox_id = claimable.outbox_id
         RETURNING
           outbox.outbox_id,
           outbox.delivery_id,
           outbox.client_id,
           outbox.account_id,
           outbox.callback_url,
           outbox.event_type,
           outbox.payload_json,
           outbox.attempt_count,
           outbox.max_attempts,
           outbox.grant_ids,
           (SELECT webhook_signing_secret FROM identity_ucp_oauth_clients AS client
             WHERE client.client_id = outbox.client_id) AS signing_secret";
/// Both only for the attempt that was claimed.
pub(crate) const MARK_SENT: &str = "UPDATE identity_agent_webhook_deliveries
         SET status = 'sent',
             last_response_status = $2,
             last_error = NULL,
             claim_owner_id = NULL,
             claimed_until = NULL,
             delivered_at = $1::text::timestamptz,
             updated_at = $1::text::timestamptz
         WHERE delivery_id = $3
           AND claim_owner_id = $4 AND attempt_count = $5 AND status = 'sending'";
pub(crate) const MARK_FAILED: &str = "UPDATE identity_agent_webhook_deliveries
         SET status = $2,
             claim_owner_id = NULL,
             claimed_until = NULL,
             next_attempt_at = COALESCE($3::text::timestamptz, next_attempt_at),
             last_error = $4,
             last_response_status = $5,
             updated_at = $1::text::timestamptz
         WHERE delivery_id = $6
           AND claim_owner_id = $7 AND attempt_count = $8 AND status = 'sending'";
/// A revocation holds a grant only briefly, and is not waited for longer.
const WAIT_BRIEFLY: &str = "SELECT set_config('lock_timeout', '2s', true)";
/// `createActiveAgentGrantFence`. Nobody can revoke a grant that is read here until the
/// transaction ends.
pub(crate) const ACTIVE: &str =
    "SELECT authorization_id FROM identity_linked_platform_authorizations
        WHERE account_id = $1 AND client_id = $2 AND authorization_id = ANY($3::text[])
          AND status = 'active' AND scopes ? $4 ORDER BY authorization_id FOR SHARE";

/// One leased pass of `auth.agent-webhook-dispatcher`, to public receivers alone.
///
/// Of the pass it returns, `due` counts the deliveries it took up, `ran` those that were
/// sent or ended with their grants and `acted` those sent. `failed` names every other one by
/// its number in the outbox.
pub async fn run_webhook_dispatch(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let sender = Sender::new().ok_or(Error::State)?;
    run_webhook_dispatch_through(&sender, interval_ms, target, control, owner).await
}

/// `run_webhook_dispatch` as far as `sender` reaches. Outside of tests that is no further
/// and no less far.
pub async fn run_webhook_dispatch_through(
    sender: &Sender,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let dispatch = Dispatch {
        sender,
        owner: format!("{owner}:auth-agent-webhooks"),
    };
    run_steps_fenced(
        &WebhookDispatch::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        async |steps: &mut Steps<'_>| dispatch.pass(steps).await,
    )
    .await
}

struct Dispatch<'a> {
    sender: &'a Sender,
    owner: String,
}

/// A delivery this worker took up, for one attempt.
struct Delivery {
    number: i64,
    id: String,
    client: String,
    account: String,
    url: String,
    event_type: String,
    body: String,
    attempt: i32,
    attempts: i32,
    grants: Option<Value>,
    secret: Option<String>,
}

/// Whether what came of an attempt was stored.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Stored {
    Yes,
    /// Another worker has taken the delivery up since.
    TakenOver,
    /// It could not be. The delivery stays as it is until its claim runs out.
    No,
}

impl Dispatch<'_> {
    async fn pass(&self, steps: &mut Steps<'_>) -> Result<Done, Error> {
        let ended = steps
            .on(AUTH, async |handler: &mut Handler<'_>| end(handler).await)
            .await?;
        let (mut due, mut ran, mut acted) = (ended.len() as u64, 0, 0);
        let named = |number: i64, code: String| Failed {
            item: number.to_string(),
            code: Some(code),
        };
        let mut failed: Vec<_> = ended
            .into_iter()
            .map(|number| named(number, CUT_SHORT.into()))
            .collect();
        // Platforms that did not answer, which a pass waits for once each.
        let mut silent = Vec::new();
        for _ in 0..BATCH {
            if steps.elapsed() >= STARTING {
                break;
            }
            let claimed = steps
                .on(AUTH, async |handler: &mut Handler<'_>| {
                    self.claim(handler, &silent).await
                })
                .await?;
            let Some(delivery) = claimed else { break };
            due += 1;
            let outcome = self.attempt(steps, &delivery).await?;
            let stored = self.store(steps, &delivery, outcome).await?;
            let code = match stored {
                Stored::Yes => outcome.code(),
                Stored::TakenOver => Some(TAKEN_OVER.into()),
                Stored::No => Some(NOT_STORED.into()),
            };
            match code {
                Some(code) => failed.push(named(delivery.number, code)),
                None => {
                    ran += 1;
                    acted += u64::from(outcome.sent());
                }
            }
            // Nothing more is sent while its outcome could not be stored, and no attempt is
            // spent on what cannot be checked.
            if stored == Stored::No || outcome == Outcome::Unchecked {
                break;
            }
            if matches!(outcome, Outcome::Unanswered { fault, .. } if fault != Fault::Refused) {
                silent.push(delivery.client);
            }
        }
        Ok(Done {
            pass: JobPass::Ran { due, ran, acted },
            failed,
            amounts: Vec::new(),
        })
    }

    async fn claim(
        &self,
        handler: &Handler<'_>,
        silent: &[String],
    ) -> Result<Option<Delivery>, Error> {
        let at = clock()?;
        let (at, until) = (iso(at)?, iso(at + CLAIM_MS)?);
        let claim = handler.prepare(CLAIM).await?;
        let rows = handler
            .query(&claim, &[&at, &silent, &self.owner, &until])
            .await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let secret: Option<String> = stored(row.try_get(10))?;
        Ok(Some(Delivery {
            number: stored(row.try_get(0))?,
            id: stored(row.try_get(1))?,
            client: stored(row.try_get(2))?,
            account: stored(row.try_get(3))?,
            url: stored(row.try_get(4))?,
            event_type: stored(row.try_get(5))?,
            body: stored(row.try_get(6))?,
            attempt: stored(row.try_get(7))?,
            attempts: stored(row.try_get(8))?,
            grants: stored(row.try_get(9))?,
            secret: secret.filter(|secret| !secret.is_empty()),
        }))
    }

    /// Sends a delivery if one of its grants permits it. An error means that nothing was
    /// sent and that the pass must end.
    async fn attempt(&self, steps: &mut Steps<'_>, of: &Delivery) -> Result<Outcome, Error> {
        let mut sending = JoinSet::new();
        let permitted = steps
            .on(IDENTITY, async |handler: &mut Handler<'_>| {
                let permitted = permitted(handler, of).await?;
                if permitted && let Some(secret) = &of.secret {
                    // Begun while nobody can revoke the grants, as the incumbent begins it.
                    // The answer is waited for afterwards, or a slow receiver could put off
                    // its own revocation.
                    let webhook = Webhook {
                        url: &of.url,
                        id: &of.id,
                        event_type: &of.event_type,
                        body: &of.body,
                    };
                    sending.spawn(self.sender.post(webhook, secret));
                }
                Ok(permitted)
            })
            .await;
        // What was begun is waited for whatever became of the transaction since.
        let Some(answer) = sending.join_next().await else {
            return match permitted {
                Ok(true) => Ok(Outcome::NoSecret),
                Ok(false) => Ok(Outcome::Revoked),
                Err(Error::Lease) => Err(Error::Lease),
                Err(_) => Ok(Outcome::Unchecked),
            };
        };
        let fault = match answer {
            Ok(Ok(status)) => return Ok(Outcome::Answered(status)),
            Ok(Err(fault)) => fault,
            Err(_) => Fault::NoReply,
        };
        // Whether there is to be another attempt. Where it was to go decides that by itself.
        let permitted = of.attempt < of.attempts
            && !matches!(fault, Fault::Refused | Fault::NoAddress)
            && steps
                .on(IDENTITY, async |handler: &mut Handler<'_>| {
                    self::permitted(handler, of).await
                })
                .await
                .unwrap_or(true);
        Ok(Outcome::Unanswered { fault, permitted })
    }

    /// Stores what came of an attempt, even when the lease is lost: it is done.
    async fn store(
        &self,
        steps: &mut Steps<'_>,
        of: &Delivery,
        outcome: Outcome,
    ) -> Result<Stored, Error> {
        let Record {
            status,
            error,
            response,
            retry_seconds,
        } = outcome.record(of.attempt, of.attempts);
        let at = clock()?;
        let retry = retry_seconds.map(|seconds| iso(at + seconds * 1000));
        let (at, retry) = (iso(at)?, retry.transpose()?);
        let response = response.map(i32::from);
        for _ in 0..3 {
            let changed = steps
                .settle(AUTH, async |handler: &mut Handler<'_>| {
                    let (id, owner, attempt) = (&of.id, &self.owner, &of.attempt);
                    if outcome.sent() {
                        let mark = handler.prepare(MARK_SENT).await?;
                        handler
                            .execute(&mark, &[&at, &response, id, owner, attempt])
                            .await
                    } else {
                        let mark = handler.prepare(MARK_FAILED).await?;
                        handler
                            .execute(
                                &mark,
                                &[&at, &status, &retry, &error, &response, id, owner, attempt],
                            )
                            .await
                    }
                })
                .await;
            match changed {
                Ok(0) => return Ok(Stored::TakenOver),
                Ok(_) => return Ok(Stored::Yes),
                Err(Error::Drain) => return Err(Error::Drain),
                Err(_) => {}
            }
        }
        Ok(Stored::No)
    }
}

/// Ends deliveries whose attempts are used up, and gives their numbers.
async fn end(handler: &Handler<'_>) -> Result<Vec<i64>, Error> {
    let at = iso(clock()?)?;
    let end = handler.prepare(END).await?;
    let ended = handler.query(&end, &[&at, &BATCH, &UNKNOWN]).await?;
    ended.iter().map(|row| stored(row.try_get(0))).collect()
}

/// Whether one of the grants a delivery was queued for still permits it.
async fn permitted(handler: &Handler<'_>, of: &Delivery) -> Result<bool, Error> {
    let Some(grants) = queued_for(of.grants.as_ref()) else {
        return Ok(false);
    };
    let wait = handler.prepare(WAIT_BRIEFLY).await?;
    handler.query(&wait, &[]).await?;
    let active = handler.prepare(ACTIVE).await?;
    let active = handler
        .query(&active, &[&of.account, &of.client, &grants, &READS_ORDERS])
        .await?;
    Ok(!active.is_empty())
}

/// A column, which must hold what the incumbent stores there.
fn stored<T, E>(column: Result<T, E>) -> Result<T, Error> {
    column.map_err(|_| Error::State)
}

/// The time in the milliseconds the incumbent counts.
fn clock() -> Result<i64, Error> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .ok_or(Error::State)
}

fn iso(ms: i64) -> Result<String, Error> {
    time::iso(ms).ok_or(Error::State)
}
