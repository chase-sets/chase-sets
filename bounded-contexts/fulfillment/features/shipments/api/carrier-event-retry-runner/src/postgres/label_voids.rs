//! `fulfillment.postage-label-void-reconciliation`: the voids of channel labels, which
//! `postage-operation-runner` follows, and then the refunds of shipments' labels that the
//! carrier accepted and never told the end of (`settleUndecidedLabelRefunds`).

use super::*;
use chase_sets_easypost::{EasyPost, RefundStatus};
pub use chase_sets_fulfillment_postage_operation_runner::postgres::{FURTHER, LabelVoids};
use chase_sets_fulfillment_postage_operation_runner::{PROVIDER, postgres::follow_label_voids};
use chase_sets_projection_runner::{
    js,
    postgres::steps::{Fault, Tally},
};
use serde_json::json;

/// How long a refund has been quiet before it is asked about, how long it is then left alone, and
/// from when it needs a person.
pub(crate) const QUIET_DAYS: i32 = 3;
pub(crate) const REST_DAYS: i32 = 1;
pub(crate) const ATTENTION_DAYS: i32 = 30;
pub(crate) const MOST: usize = 20;
/// No look begins later in a pass than this. The channel labels' voids begin none after ten
/// seconds, so one that EasyPost leaves without an answer for its fifteen still leaves time.
const LOOKING: Duration = Duration::from_secs(25);
/// A carrier that does not answer is left alone until the next pass.
pub(crate) const MOST_FAILED: usize = 3;

/// `claimNextUndecidedLabelRefund`. The carrier's own message matches the void by `updated_at`
/// and its generation, so both stay as they are.
pub(crate) const TAKE: &str = "WITH next AS (
       SELECT due.operation_id, authority.tenant_id, authority.seller_account_id
       FROM fulfillment_postage_label_operations AS due
       LEFT JOIN fulfillment_shipment_tenant_resolutions AS authority
         ON authority.shipment_id = due.subject_id AND authority.status = 'resolved'
       WHERE due.status = 'effect-applied'
         AND due.subject_kind = 'shipment'
         AND due.operation_kind IN ('void-label', 'orphan-label-void')
         AND COALESCE(due.provider_result_json->>'refundStatus', 'submitted') = 'submitted'
         AND COALESCE(due.provider_shipment_id, due.request_json->>'providerShipmentId') IS NOT NULL
         AND COALESCE(due.completed_at, due.created_at) <= now() - make_interval(days => $1)
         AND (due.claim_expires_at IS NULL OR due.claim_expires_at <= now())
       ORDER BY due.created_at, due.operation_id
       LIMIT 1
       FOR UPDATE OF due SKIP LOCKED
     )
     UPDATE fulfillment_postage_label_operations AS operation
     SET claim_token = gen_random_uuid()::text,
         claim_expires_at = now() + make_interval(days => $3),
         tenant_id = COALESCE(operation.tenant_id, next.tenant_id),
         seller_account_id = COALESCE(operation.seller_account_id, next.seller_account_id)
     FROM next
     WHERE operation.operation_id = next.operation_id
     RETURNING operation.operation_id, operation.provider_name, operation.provider_mode,
       COALESCE(operation.provider_shipment_id, operation.request_json->>'providerShipmentId'),
       COALESCE(operation.completed_at, operation.created_at) <= now() - make_interval(days => $2)";
/// `reservePostageProviderEvent`, for an event nobody else has.
const RESERVE: &str = "INSERT INTO fulfillment_postage_provider_events (
       provider_event_id, provider_name, provider_mode, event_kind, provider_object_reference,
       status, occurred_at, received_at, processing_result, payload_json, payload_hash,
       handoff_state, receipt_version, event_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::text::timestamptz, $7::text::timestamptz, 'reserved', '{}'::jsonb,
       encode(sha256(convert_to($8::text, 'UTF8')), 'hex'), 'reserved', 1, $9::text::jsonb)
     RETURNING payload_hash";
const RESULT: &str = "SELECT processing_result FROM fulfillment_postage_provider_events WHERE provider_event_id = $1";

/// One leased pass. The host names the EasyPost account (`chase_sets_easypost::keep`) and
/// Settlement's database before the first.
///
/// It names each void that is not settled and needs attention, by operation: a channel label's
/// with the codes of `postage-operation-runner`, a shipment's with those of this crate's README.
pub async fn run_label_voids(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let easypost = chase_sets_easypost::kept().ok_or(Error::Session)?;
    let work = async |steps: &mut Steps<'_>| {
        let mut done = follow_label_voids(steps, easypost).await?;
        check(steps, easypost, &mut done).await?;
        Ok(done.into())
    };
    let schedule = &LabelVoids::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}

/// A shipment's void that the carrier accepted and has not decided, as far as we know.
struct Undecided {
    operation: String,
    provider: String,
    mode: String,
    parcel: String,
    is_overdue: bool,
}

/// What one look came to.
enum Looked {
    Settled,
    /// Why it is not decided, which somebody should know once it is overdue.
    Waits(&'static str),
    /// The carrier decided, and its event ended with this result.
    Unapplied(String),
}

async fn check(steps: &mut Steps<'_>, easypost: &EasyPost, done: &mut Tally) -> Result<(), Error> {
    let mut failures = 0;
    for _ in 0..MOST {
        if failures == MOST_FAILED || steps.elapsed() >= LOOKING {
            break;
        }
        // Kept whatever the look comes to, so nobody asks about this one again for a day.
        let Some(refund) = steps.on(FULFILLMENT, take).await? else {
            break;
        };
        done.found(1);
        let looked = look(steps, easypost, &refund).await;
        failures += usize::from(matches!(looked, Err(_) | Ok(Looked::Unapplied(_))));
        let settled = match looked {
            Ok(Looked::Settled) => Ok(true),
            Ok(Looked::Waits(why)) if refund.is_overdue => Err(Fault::Failed(why.into())),
            Ok(Looked::Waits(_)) => Ok(false),
            Ok(Looked::Unapplied(result)) => Err(Fault::Failed(result)),
            Err(fault) => Err(fault),
        };
        done.count(&refund.operation, settled)?;
    }
    Ok(())
}

async fn take(handler: &mut Handler<'_>) -> Result<Option<Undecided>, Error> {
    let found = rows(handler, TAKE, &[&QUIET_DAYS, &ATTENTION_DAYS, &REST_DAYS]).await?;
    let taken = found.first().map(|row| {
        Ok(Undecided {
            operation: column(row, 0)?,
            provider: column(row, 1)?,
            mode: column(row, 2)?,
            parcel: column(row, 3)?,
            is_overdue: column(row, 4)?,
        })
    });
    taken.transpose()
}

/// Reads at the carrier how the refund stands, and applies a decision as the carrier's own message
/// would be. It never asks for a refund.
async fn look(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    refund: &Undecided,
) -> Result<Looked, Fault> {
    // Another account knows nothing of it.
    if refund.provider != PROVIDER || refund.mode != easypost.mode().as_str() {
        return Ok(Looked::Waits("other-postage-account"));
    }
    let standing = easypost.standing(&refund.parcel).await;
    let standing = standing.map_err(|unclear| Fault::Failed(unclear.error.code()))?;
    let Some(standing) = standing else {
        return Ok(Looked::Waits("no-refund-at-carrier"));
    };
    if standing.status == RefundStatus::Submitted {
        return Ok(Looked::Waits("undecided"));
    }
    let at = now()?;
    let told = Decision {
        id: format!("refund-check:{}:{at}", refund.operation),
        mode: &refund.mode,
        reference: standing.reference.as_deref().unwrap_or(&refund.parcel),
        parcel: &refund.parcel,
        status: standing.status.as_str(),
        at: &at,
    };
    // Once it is stored, `fulfillment.carrier-event-retry` finishes what stops halfway here.
    let (sealed, event) = (told.sealed(), js::stringify(&told.event()));
    let reserving = async |handler: &mut Handler<'_>| {
        let values: [&(dyn ToSql + Sync); 9] = [
            &told.id,
            &PROVIDER,
            &told.mode,
            &REFUNDED,
            &told.reference,
            &told.status,
            &told.at,
            &sealed,
            &event,
        ];
        let reserved = rows(handler, RESERVE, &values).await?;
        column(reserved.first().ok_or(Error::State)?, 0)
    };
    let due = Due {
        hash: steps.settle(FULFILLMENT, reserving).await?,
        id: told.id,
        tries: 1,
    };
    match settle(steps, &due).await.map_err(Fault::Ends)? {
        Err(code) => return Err(Fault::Failed(code.into())),
        Ok(Came::Taken) => return Ok(Looked::Unapplied("pending".into())),
        Ok(Came::Settled | Came::Nowhere) => {}
    }
    let asking = async |handler: &mut Handler<'_>| {
        let found = rows(handler, RESULT, &[&due.id]).await?;
        column::<String>(found.first().ok_or(Error::State)?, 0)
    };
    let result = steps.on(FULFILLMENT, asking).await?;
    Ok(if is_applied(&result) {
        Looked::Settled
    } else {
        Looked::Unapplied(result)
    })
}

/// Whether the event's result says that the refund is decided now, by it or by the carrier's message.
pub(crate) fn is_applied(result: &str) -> bool {
    result.starts_with("refund-") || result == "terminal-refund-status-ignored"
}

/// The carrier's decision, as its message would have told it.
pub(crate) struct Decision<'a> {
    pub id: String,
    pub mode: &'a str,
    pub reference: &'a str,
    pub parcel: &'a str,
    pub status: &'a str,
    pub at: &'a str,
}

impl Decision<'_> {
    /// `storedCarrierEvent`
    pub(crate) fn event(&self) -> Value {
        json!({
            "providerEventId": self.id,
            "providerName": PROVIDER,
            "providerMode": self.mode,
            "eventKind": REFUNDED,
            "providerObjectReference": self.reference,
            "providerShipmentId": self.parcel,
            "status": self.status,
            "occurredAt": self.at,
        })
    }

    /// What `fulfillmentMutationRequestHash` hashes of it, which has the names in order.
    pub(crate) fn sealed(&self) -> String {
        let text = |text: &str| js::stringify(&json!(text));
        format!(
            "{{\"eventKind\":{},\"occurredAt\":{},\"payload\":{{}},\"providerMode\":{},\"providerName\":{},\"providerObjectReference\":{},\"schemaVersion\":1,\"status\":{},\"statusDetail\":null,\"trackingIdentifier\":null}}",
            text(REFUNDED),
            text(self.at),
            text(self.mode),
            text(PROVIDER),
            text(self.reference),
            text(self.status),
        )
    }
}
