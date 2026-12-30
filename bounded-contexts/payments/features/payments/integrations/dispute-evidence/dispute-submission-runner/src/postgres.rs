use crate::{
    Assembled, Dispute, REPLAY, SUBMITTED, Shipment, Stop, UNAVAILABLE, assemble, closed,
    nothing_to_send, open, payment, stands, submitted, unavailable,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        append::{Decided, now},
    },
    recovery::Reset,
    time::{self, Parsed},
};
use chase_sets_stripe::LIMIT;
use serde_json::Value;
use std::time::Duration;
use tokio_postgres::{Row, types::FromSql};

/// What `listPaymentOrderInputs` reads that evidence is made of.
pub(crate) const EMAILS: &str = "SELECT buyer_email
     FROM payments_order_inputs
     WHERE buyer_account_id = $1
       AND order_id = ANY($2)";
/// What `listFulfillmentDisputeEvidenceSources` reads that evidence is made of.
pub(crate) const SHIPMENTS: &str = "SELECT
       order_id,
       carrier_name,
       tracking_identifier,
       shipping_destination_snapshot,
       lines,
       label_attached_at::text AS label_attached_at,
       dispatched_at::text AS dispatched_at,
       delivered_at::text AS delivered_at
     FROM payments_fulfillment_dispute_evidence_sources
     WHERE order_id = ANY($1)
     ORDER BY delivered_at DESC NULLS LAST, dispatched_at DESC NULLS LAST, label_attached_at DESC NULLS LAST";
/// Whether `getPaymentProviderIdempotencyKey` finds one.
pub(crate) const SENT: &str =
    "SELECT 1 FROM payments_provider_idempotency_keys WHERE operation_key = $1";
/// `recordPaymentProviderOperationPending`. One that ended before keeps how it did.
pub(crate) const PENDING: &str = "INSERT INTO payments_provider_operations (
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       payment_id,
       idempotency_key,
       status,
       created_at,
       updated_at,
       creation_protocol
     ) VALUES ($1, $2, 'dispute-evidence-submit', $3, $4, $5, 'pending', $6::text::timestamptz, $6::text::timestamptz, NULL)
     ON CONFLICT (operation_key) DO UPDATE
     SET provider_name = EXCLUDED.provider_name,
         operation_kind = EXCLUDED.operation_kind,
         account_id = EXCLUDED.account_id,
         payment_id = EXCLUDED.payment_id,
         idempotency_key = EXCLUDED.idempotency_key,
         updated_at = EXCLUDED.updated_at";
/// `recordPaymentProviderOperationFailed`.
pub(crate) const FAIL: &str = "UPDATE payments_provider_operations
     SET status = 'failed',
         error_message = $2,
         completed_at = $3::text::timestamptz,
         updated_at = $3::text::timestamptz
     WHERE operation_key = $1
       AND status = 'pending'";
/// `recordPaymentProviderOperationSucceeded`, for a kind that can succeed after it failed.
pub(crate) const SUCCEED: &str = "UPDATE payments_provider_operations
     SET status = 'succeeded',
         provider_object_reference = $2,
         error_message = NULL,
         completed_at = $3::text::timestamptz,
         updated_at = $3::text::timestamptz
     WHERE operation_key = $1";
/// `recordPaymentProviderIdempotencyKey`.
pub(crate) const RECORD_KEY: &str = "INSERT INTO payments_provider_idempotency_keys (
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       provider_object_reference,
       idempotency_key,
       created_at
     ) VALUES ($1, 'stripe', 'dispute-evidence-submit', $2, $3, $4, $5::text::timestamptz)
     ON CONFLICT (operation_key) DO UPDATE
     SET provider_name = EXCLUDED.provider_name,
         operation_kind = EXCLUDED.operation_kind,
         account_id = EXCLUDED.account_id,
         provider_object_reference = EXCLUDED.provider_object_reference,
         idempotency_key = EXCLUDED.idempotency_key";

/// What a dispute needs at most: two requests to Stripe, and the statements that record
/// what came of them. One that has less left of its pass waits for the next.
pub(crate) const ASKING: Duration = Duration::from_secs(2 * LIMIT.as_secs() + 4);

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(DisputeSubmission, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(DisputeSubmission, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(DisputeSubmission, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(DisputeSubmission, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Shape => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct DisputeSubmission;
impl Projection for DisputeSubmission {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay finds the key of evidence that was sent. What had no
    // tracking before is sent if it has some now, as the incumbent's replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    const ASKS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(dispute) = open(row).map_err(stopped)? else {
            return Ok(());
        };
        let stream = format!("payments.payment-{}", dispute.payment);
        let shipments = shipments(handler, &dispute).await?;
        let emails = emails(handler, &dispute).await?;
        let Some(assembled) = assemble(&dispute, &emails, &shipments).map_err(stopped)? else {
            let summary = nothing_to_send(&dispute, &shipments).map_err(stopped)?;
            let decide = |history: &[Fact], at: &str| unavailable(history, dispute.id, summary, at);
            return record(handler, &stream, UNAVAILABLE, &now()?, decide).await;
        };
        let operation = dispute.operation();
        if !handler.rows(SENT, &[&operation]).await?.is_empty() {
            return Ok(());
        }
        // Evidence is final once Stripe has it, so nothing is sent for a payment whose
        // history could not record it.
        payment(&handler.target_stream(&stream).await?).map_err(stopped)?;
        let sent = send(handler, &dispute, &operation, &assembled, row).await?;
        let Some((own, status)) = sent else {
            return Ok(());
        };
        let at = now()?;
        handler.run(SUCCEED, &[&operation, &own, &at]).await?;
        let key = dispute.key();
        handler
            .run(RECORD_KEY, &[&operation, &dispute.buyer, &own, &key, &at])
            .await?;
        let decide =
            |history: &[Fact], at: &str| submitted(history, (&own, &status), assembled.summary, at);
        record(handler, &stream, SUBMITTED, &at, decide).await
    }
}

/// Sends the evidence: what Stripe calls the dispute, and how it stands. None when it ended
/// before Stripe had any, which ends the work without a word in the payment's history.
async fn send(
    handler: &Handler<'_>,
    dispute: &Dispute<'_>,
    operation: &str,
    assembled: &Assembled,
    row: &Fact,
) -> Result<Option<(String, String)>, Error> {
    let stripe = chase_sets_stripe::kept().ok_or(Error::State)?;
    let Dispute {
        payment,
        buyer,
        processor,
        disputed_at,
        ..
    } = dispute;
    handler.time_for(ASKING)?;
    let key = &assembled.evidence.idempotency_key;
    handler
        .run(
            PENDING,
            &[&operation, processor, buyer, payment, key, disputed_at],
        )
        .await?;
    let sent = match stripe.submit_evidence(&assembled.evidence).await {
        Ok(sent) => sent,
        Err(error) => {
            let holds = stands(error, &row.recorded_at, now_ms()?).map_err(stopped)?;
            return Err(if holds {
                Error::Handler
            } else {
                Error::Database
            });
        }
    };
    // The incumbent throws for an answer that does not name the dispute.
    let own = sent.dispute.ok_or(Error::Handler)?;
    if sent.taken {
        return Ok(Some((own, sent.status)));
    }
    let why = closed(&sent.status);
    handler.run(FAIL, &[&operation, &why, &now()?]).await?;
    Ok(None)
}

/// Appends what the payment's history, as it is now, decides at `at`.
async fn record(
    handler: &mut Handler<'_>,
    stream: &str,
    kind: &'static str,
    at: &str,
    decide: impl FnOnce(&[Fact], &str) -> Result<Option<Value>, Stop>,
) -> Result<(), Error> {
    let history = handler.target_stream(stream).await?;
    let Some(payload) = decide(&history, at).map_err(stopped)? else {
        return Ok(());
    };
    let loaded = history.last().map_or(0, |event| event.version);
    let context = handler.source_context().await?;
    let event = Decided { kind, payload };
    handler.append(&context, stream, loaded, &[event]).await
}

async fn emails(
    handler: &Handler<'_>,
    dispute: &Dispute<'_>,
) -> Result<Vec<Option<String>>, Error> {
    if dispute.orders.is_empty() {
        return Ok(Vec::new());
    }
    let rows = handler
        .rows(EMAILS, &[&dispute.buyer, &dispute.orders])
        .await?;
    rows.iter().map(|row| column(row, 0)).collect()
}

async fn shipments(handler: &Handler<'_>, dispute: &Dispute<'_>) -> Result<Vec<Shipment>, Error> {
    if dispute.orders.is_empty() {
        return Ok(Vec::new());
    }
    let rows = handler.rows(SHIPMENTS, &[&dispute.orders]).await?;
    let shipment = |row: &Row| {
        Ok(Shipment {
            order: column(row, 0)?,
            carrier: column(row, 1)?,
            tracking: column(row, 2)?,
            address: column(row, 3)?,
            lines: column(row, 4)?,
            labelled_at: column(row, 5)?,
            dispatched_at: column(row, 6)?,
            delivered_at: column(row, 7)?,
        })
    };
    rows.iter().map(shipment).collect()
}

fn column<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

fn now_ms() -> Result<i64, Error> {
    match time::parse(&now()?) {
        Parsed::Ms(ms) => Ok(ms),
        _ => Err(Error::State),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_the_incumbent_throws_holds_the_payment() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        assert!(matches!(stopped(Stop::Shape), Error::State));
    }

    #[test]
    fn it_is_a_reaction_that_a_reset_only_replays() {
        const { assert!(DisputeSubmission::REACTION && !DisputeSubmission::SIGNALS) }
        const { assert!(DisputeSubmission::ASKS) }
        assert!(matches!(DisputeSubmission::RESET, Some(Reset::ReplayOnly)));
    }
}
