//! One delivery in the transactions of a pass. None is open on Inventory while
//! Marketplace has the message.
use crate::{Delivered, Event, Outcome, Refusal, recorded, refused, wait_ms};
pub use chase_sets_projection_runner::postgres::{Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{Handler, steps::Steps, sweeps::Failed};
use serde_json::Value;

/// The context whose outbox holds the messages.
pub const TARGET: &str = "inventory";

/// `CLAIM_TTL_MS`.
const CLAIM_MS: &str = "60000";
const TOKEN: &str = "SELECT gen_random_uuid()::text";
pub(crate) const CLAIM: &str = "WITH next_message AS (
       SELECT message_id FROM inventory_import_draft_listing_outbox
       WHERE next_attempt_at <= now()
         AND (state = 'pending' OR (state = 'sending' AND claimed_until <= now()))
       ORDER BY created_at, message_id
       FOR UPDATE SKIP LOCKED LIMIT 1
     )
     UPDATE inventory_import_draft_listing_outbox AS outbox
     SET state = 'sending', attempts = attempts + 1, claimed_at = now(),
         claimed_until = now() + ($2::text || ' milliseconds')::interval,
         claim_token = $1, updated_at = now()
     FROM next_message
     WHERE outbox.message_id = next_message.message_id
     RETURNING outbox.message_id, outbox.tenant_id, outbox.account_id,
       outbox.performed_by_user_id, outbox.message, outbox.attempts";
pub(crate) const REFUSE: &str = "UPDATE inventory_import_draft_listing_outbox
       SET state = CASE WHEN $3::boolean THEN 'failed' ELSE 'pending' END,
           last_error = $4, next_attempt_at = CASE WHEN $3::boolean THEN now()
             ELSE now() + ($5::text || ' milliseconds')::interval END,
           claimed_until = NULL, claim_token = NULL, updated_at = now()
       WHERE message_id = $1 AND state = 'sending' AND claim_token = $2";
pub(crate) const ACCEPT: &str = "UPDATE inventory_import_draft_listing_outbox
     SET state = 'accepted', receipt = $3::jsonb, accepted_at = COALESCE(accepted_at, now()),
         claimed_until = NULL, claim_token = NULL, next_attempt_at = now(), updated_at = now()
     WHERE message_id = $1 AND state = 'sending' AND claim_token = $2";
/// An item's stream, as `readCompleteStream` returns it.
const HISTORY: &str = "SELECT stream_version::bigint, event_type, payload FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version";

/// A message a pass has claimed, for whichever authority its row names.
pub struct Claimed {
    pub message_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub performed_by_user_id: String,
    pub message: Value,
    /// How often it was claimed, this time included.
    pub attempts: i32,
    /// What Inventory recorded of its item, for Marketplace to read. `None` when
    /// the account has no such item or that could not be read.
    pub recorded: Option<Value>,
    token: String,
}

/// Delivers the oldest message that is due, or returns `None` when none is.
///
/// `accept` hands it to Marketplace, whose receipt or refusal is recorded even if
/// the lease was lost meanwhile: the claim's token keeps out a delivery that is no
/// longer its message's. An error ends the pass and leaves the claim to run out
/// after a minute, so `accept` must be safe to repeat for one message.
pub async fn deliver_next(
    steps: &mut Steps<'_>,
    accept: impl AsyncFnOnce(&mut Steps<'_>, &Claimed) -> Result<Result<Value, Refusal>, Error>,
) -> Result<Option<Delivered>, Error> {
    let Some(mut claimed) = steps.on(TARGET, claim).await? else {
        return Ok(None);
    };
    claimed.recorded = facts(steps, &claimed).await?;
    let accepted = accept(steps, &claimed).await?;
    let outcome = steps
        .settle(TARGET, async |handler| {
            settle(handler, &claimed, &accepted).await
        })
        .await?;
    Ok(Some(Delivered {
        message: claimed.message_id,
        attempts: claimed.attempts,
        outcome,
    }))
}

async fn claim(handler: &mut Handler<'_>) -> Result<Option<Claimed>, Error> {
    let token = handler.prepare(TOKEN).await?;
    let token = handler.query(&token, &[]).await?;
    let token = token.first().ok_or(Error::State)?;
    let token: String = token.try_get(0).map_err(|_| Error::State)?;
    let claim = handler.prepare(CLAIM).await?;
    let rows = handler.query(&claim, &[&token, &CLAIM_MS]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let text = |column: usize| row.try_get(column).map_err(|_| Error::State);
    Ok(Some(Claimed {
        message_id: text(0)?,
        tenant_id: text(1)?,
        account_id: text(2)?,
        performed_by_user_id: text(3)?,
        message: row.try_get(4).map_err(|_| Error::State)?,
        attempts: row.try_get(5).map_err(|_| Error::State)?,
        recorded: None,
        token,
    }))
}

/// What Inventory recorded of the message's item. The incumbent asks only for a
/// draft Marketplace has yet to create; a failed read is of no consequence for
/// any other.
async fn facts(steps: &mut Steps<'_>, claimed: &Claimed) -> Result<Option<Value>, Error> {
    let Some(item) = claimed.message["snapshot"]["inventoryItemId"].as_str() else {
        return Ok(None);
    };
    let stream = format!("inventory.item-{item}");
    let history = steps
        .on(TARGET, async |handler| history(handler, &stream).await)
        .await;
    match history {
        Ok(history) => Ok(recorded(&history, item, &claimed.account_id)),
        Err(error @ (Error::Lease | Error::Drain)) => Err(error),
        Err(_) => Ok(None),
    }
}

async fn history(handler: &Handler<'_>, stream: &str) -> Result<Vec<Event>, Error> {
    let history = handler.prepare(HISTORY).await?;
    let rows = handler.query(&history, &[&stream]).await?;
    let events = rows
        .iter()
        .map(|row| Ok((row.try_get(0)?, row.try_get(1)?, row.try_get(2)?)));
    events
        .collect::<Result<_, _>>()
        .map_err(|_: tokio_postgres::Error| Error::State)
}

async fn settle(
    handler: &Handler<'_>,
    claimed: &Claimed,
    accepted: &Result<Value, Refusal>,
) -> Result<Outcome, Error> {
    let (id, token) = (&claimed.message_id, &claimed.token);
    let (outcome, settled) = match accepted {
        Ok(receipt) => {
            let accept = handler.prepare(ACCEPT).await?;
            let settled = handler.execute(&accept, &[id, token, receipt]).await?;
            (Outcome::Accepted, settled)
        }
        Err(refusal) => {
            let outcome = refused(claimed.attempts, *refusal);
            let last = matches!(outcome, Outcome::Failed(_));
            let wait = wait_ms(claimed.attempts, refusal.code).to_string();
            let refuse = handler.prepare(REFUSE).await?;
            let settled = handler
                .execute(&refuse, &[id, token, &last, &refusal.code, &wait])
                .await?;
            (outcome, settled)
        }
    };
    Ok(if settled == 1 { outcome } else { Outcome::Lost })
}

/// A delivery as the worker's reply counts it. One that was not accepted is
/// listed as failed, under `requeued.` or `failed.` with its message and how often
/// that was delivered.
pub fn done(delivered: Option<&Delivered>) -> Done {
    let accepted = delivered.is_some_and(|one| one.outcome == Outcome::Accepted);
    let pass = JobPass::Ran {
        due: delivered.is_some().into(),
        ran: accepted.into(),
        acted: accepted.into(),
    };
    let failed = delivered.and_then(|one| {
        let (how, code) = match one.outcome {
            Outcome::Accepted | Outcome::Lost => return None,
            Outcome::Requeued(code) => ("requeued", code),
            Outcome::Failed(code) => ("failed", code),
        };
        Some(Failed {
            item: format!("{how}.{}.{}", one.message, one.attempts),
            code: Some(reason(code).to_owned()),
        })
    });
    Done {
        failed: failed.into_iter().collect(),
        ..pass.into()
    }
}

/// A refusal's code without the part that says nothing more.
fn reason(code: &str) -> &str {
    match code.split_once(':') {
        Some(("inventory-draft-unavailable", why)) => why,
        Some((conflict, _)) => conflict,
        None => code,
    }
}
