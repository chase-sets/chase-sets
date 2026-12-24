use crate::{Bought, PROVIDER, Refused, Return, Sold};
use chase_sets_easypost::{EasyPost, RefundStatus};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Handler,
        append::{Context, Decided, now},
        job::{Schedule, Write},
        steps::{Steps, run_steps_fenced},
        sweeps::Failed,
    },
};
use serde_json::json;
use std::{num::NonZeroU32, time::Duration};

const FULFILLMENT: &str = "fulfillment";

/// The incumbent's `limit`.
const BATCH: i64 = 100;
/// No item starts later in a pass than this, so one whose every request takes its
/// longest is still recorded before the pass ends.
pub(crate) const STARTING: Duration = Duration::from_secs(10);

/// Expires returns nobody shipped in time. Public so the host's registry reads its schedule.
pub struct DeadlineSweep;

impl DeadlineSweep {
    pub const SCHEDULE: Schedule = schedule("fulfillment.return-shipment-deadline-sweep");
}

/// Settles label purchases nobody settled. Public like the other.
pub struct PurchaseReconciliation;

impl PurchaseReconciliation {
    pub const SCHEDULE: Schedule = schedule("fulfillment.return-label-purchase-reconciliation");
}

const fn schedule(name: &'static str) -> Schedule {
    Schedule {
        name,
        target: FULFILLMENT,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    }
}

/// `listReturnShipmentDeadlineCandidates`.
pub(crate) const LAPSED_RETURNS: &str = "SELECT page.return_shipment_id
     FROM fulfillment_return_shipment_operator_pages AS page
     LEFT JOIN (
       SELECT return_shipment_id, max(updated_at) AS tried_at
       FROM fulfillment_return_shipment_label_operations
       WHERE operation_kind = 'void-label' AND status IN ('pending', 'failed')
       GROUP BY return_shipment_id
     ) AS void_attempt USING (return_shipment_id)
     WHERE page.status IN ('requested', 'ready-to-ship')
       AND page.ship_by_deadline_at <= $1::text::timestamptz
     ORDER BY void_attempt.tried_at ASC NULLS FIRST, page.ship_by_deadline_at ASC, page.return_shipment_id ASC
     LIMIT $2";
/// `listStaleReturnShipmentLabelOperations` for purchases, of what these jobs read.
pub(crate) const STALE_PURCHASES: &str = "SELECT operation_key, return_shipment_id, idempotency_key
     FROM fulfillment_return_shipment_label_operations
     WHERE status IN ('pending', 'provider-succeeded')
       AND updated_at <= $1::text::timestamptz - interval '5 minutes'
       AND operation_kind = 'purchase-label'
     ORDER BY updated_at ASC, operation_key ASC
     LIMIT $2";
/// `recordReturnShipmentLabelOperationPending`. What an earlier try left does not
/// matter to a void, so nothing is returned.
pub(crate) const RESERVE: &str = "INSERT INTO fulfillment_return_shipment_label_operations (
         operation_key,
         operation_kind,
         return_shipment_id,
         remedy_id,
         provider_name,
         provider_mode,
         idempotency_key,
         request_json,
         status,
         created_at,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, 'pending', $9::text::timestamptz, $9::text::timestamptz)
       ON CONFLICT (operation_key) DO UPDATE
       SET provider_name = EXCLUDED.provider_name,
           provider_mode = EXCLUDED.provider_mode,
           idempotency_key = EXCLUDED.idempotency_key,
           request_json = EXCLUDED.request_json,
           status = 'pending',
           provider_shipment_id = NULL,
           provider_label_id = NULL,
           tracking_identifier = NULL,
           error_message = NULL,
           completed_at = NULL,
           updated_at = EXCLUDED.updated_at
       WHERE fulfillment_return_shipment_label_operations.status = 'failed'
         AND fulfillment_return_shipment_label_operations.operation_kind <> 'purchase-label'";
/// `recordReturnShipmentLabelOperationSucceeded`.
pub(crate) const SUCCEEDED: &str = "UPDATE fulfillment_return_shipment_label_operations
     SET status = 'succeeded',
         provider_shipment_id = $2,
         provider_label_id = $3,
         tracking_identifier = $4,
         error_message = NULL,
         completed_at = $5::text::timestamptz,
         updated_at = $5::text::timestamptz
     WHERE operation_key = $1
       AND status IN ('pending', 'provider-succeeded', 'succeeded', 'failed')";
/// `recordReturnShipmentLabelOperationFailed`.
pub(crate) const FAILED: &str = "UPDATE fulfillment_return_shipment_label_operations
     SET status = 'failed',
         error_message = $2,
         completed_at = $3::text::timestamptz,
         updated_at = $3::text::timestamptz
     WHERE operation_key = $1
       AND status IN ('pending', 'provider-succeeded', 'failed')";
/// Puts a purchase nobody could settle behind the others that are stale.
const PUT_BACK: &str = "UPDATE fulfillment_return_shipment_label_operations
     SET updated_at = $2::text::timestamptz
     WHERE operation_key = $1
       AND status IN ('pending', 'provider-succeeded')";

pub(crate) const VOID_FAILED: &str = "The return label void request failed.";
pub(crate) const VOID_REJECTED: &str = "The provider rejected the return label refund.";
pub(crate) const NOT_PURCHASED: &str =
    "No purchased provider label was recoverable for the stale return-label operation.";

/// One leased pass of `fulfillment.return-shipment-deadline-sweep`. The host names
/// the EasyPost account (`chase_sets_easypost::keep`) before the first.
///
/// Of the pass it returns, `due` counts the lapsed returns it read, `ran` those it
/// was done with and `acted` those it expired. `failed` names each it could not.
pub async fn run_deadline_sweep(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let easypost = chase_sets_easypost::kept().ok_or(Error::Session)?;
    let sweep = async |steps: &mut Steps<'_>| {
        // One time for the whole pass, as the incumbent has.
        let at = now()?;
        let lapsed = steps
            .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
                let lapsed = handler.prepare(LAPSED_RETURNS).await?;
                let rows = handler.query(&lapsed, &[&at, &BATCH]).await?;
                rows.iter()
                    .map(|row| row.try_get(0).map_err(|_| Error::State))
                    .collect::<Result<Vec<String>, Error>>()
            })
            .await?;
        let mut done = Tally::of(lapsed.len());
        for id in &lapsed {
            if steps.elapsed() >= STARTING {
                break;
            }
            done.count(id, expire(steps, easypost, id, &at).await)?;
        }
        Ok(done.into())
    };
    run_steps_fenced(
        &DeadlineSweep::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        sweep,
    )
    .await
}

/// One leased pass of `fulfillment.return-label-purchase-reconciliation`, for which
/// the host names the EasyPost account too.
///
/// `acted` counts the purchases whose label was found and settled. `failed` names the
/// return of each other one: `not-purchased` is final and the rest are tried again.
pub async fn run_purchase_reconciliation(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let easypost = chase_sets_easypost::kept().ok_or(Error::Session)?;
    let reconciliation = async |steps: &mut Steps<'_>| {
        let at = now()?;
        let stale = steps
            .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
                let stale = handler.prepare(STALE_PURCHASES).await?;
                let rows = handler.query(&stale, &[&at, &BATCH]).await?;
                rows.iter()
                    .map(|row| {
                        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
                        Ok(Purchase {
                            operation: text(0)?,
                            return_id: text(1)?,
                            key: text(2)?,
                        })
                    })
                    .collect::<Result<Vec<_>, Error>>()
            })
            .await?;
        let mut done = Tally::of(stale.len());
        for purchase in &stale {
            if steps.elapsed() >= STARTING {
                break;
            }
            let settled = reconcile(steps, easypost, purchase).await;
            done.count(&purchase.return_id, settled)?;
        }
        Ok(done.into())
    };
    run_steps_fenced(
        &PurchaseReconciliation::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        reconciliation,
    )
    .await
}

/// A purchase that was started and never settled.
struct Purchase {
    operation: String,
    return_id: String,
    key: String,
}

/// Why an item was not settled.
enum Fault {
    /// Itself, for a reason that is short and safe to log.
    Failed(String),
    /// The pass must end.
    Ends(Error),
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        match error {
            Error::Lease | Error::Drain => Self::Ends(error),
            Error::Handler | Error::State => Self::Failed("record-refused".into()),
            _ => Self::Failed("record-unavailable".into()),
        }
    }
}

impl From<chase_sets_easypost::Error> for Fault {
    fn from(error: chase_sets_easypost::Error) -> Self {
        use chase_sets_easypost::Error;
        Self::Failed(match error {
            Error::Unreachable => "carrier-unreachable".into(),
            Error::Refused(status) => format!("carrier-refused-{status}"),
            Error::Unreadable => "carrier-unreadable".into(),
        })
    }
}

/// A return whose facts are not what the incumbent writes, or that has moved on.
fn refused(_: Refused) -> Error {
    Error::Handler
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

    /// Counts what came of one item. An error ends the pass.
    fn count(&mut self, item: &str, settled: Result<bool, Fault>) -> Result<(), Error> {
        match settled {
            Ok(acted) => {
                self.ran += 1;
                self.acted += u64::from(acted);
            }
            Err(Fault::Ends(error)) => return Err(error),
            Err(Fault::Failed(code)) => self.failed.push(Failed {
                item: item.to_owned(),
                code: Some(code),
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

fn stream(return_id: &str) -> String {
    format!("fulfillment.return-shipment-{return_id}")
}

/// Expires one lapsed return, once its label's money has been asked back
/// (`expireLapsedReturnShipment`). False when it was no longer waiting.
async fn expire(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    id: &str,
    expired_at: &str,
) -> Result<bool, Fault> {
    enum Began {
        Settled(bool),
        Asks(Bought),
    }
    let stream = stream(id);
    let operation = format!("return-shipment:{id}:void-label");
    let requested_at = now()?;
    let began = steps
        .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let history = handler.target_stream(&stream).await?;
            let state = Return::read(&history).map_err(refused)?;
            if !state.waiting() {
                return Ok(Began::Settled(false));
            }
            if let Some(label) = state.bought() {
                let remedy = state.remedy().map_err(refused)?;
                let mode = easypost.mode().as_str();
                let request = js::stringify(&json!({
                    "providerShipmentId": label.shipment_id,
                    "providerLabelId": label.label_id,
                    "trackingIdentifier": label.tracking,
                }));
                let reserve = handler.prepare(RESERVE).await?;
                handler
                    .execute(
                        &reserve,
                        &[
                            &operation,
                            &"void-label",
                            &id,
                            &remedy,
                            &PROVIDER,
                            &mode,
                            &operation,
                            &request,
                            &requested_at,
                        ],
                    )
                    .await?;
                return Ok(Began::Asks(label.clone()));
            }
            let events = vec![state.expire(id, expired_at).map_err(refused)?];
            let write = Write {
                stream: stream.clone(),
                length: history.len(),
                events,
            };
            handler.append_as_system(vec![write]).await?;
            Ok(Began::Settled(true))
        })
        .await?;
    let label = match began {
        Began::Settled(expired) => return Ok(expired),
        Began::Asks(label) => label,
    };
    let refund = easypost.refund(&label.shipment_id).await;
    let at = now()?;
    let refund = match refund {
        Err(error) => {
            fail(steps, &operation, VOID_FAILED, &at).await?;
            return Err(error.into());
        }
        // The label was used, so its parcel may be on the way. An expired return
        // would refuse its scans.
        Ok(refund) if refund.status == RefundStatus::Rejected => {
            fail(steps, &operation, VOID_REJECTED, &at).await?;
            return Err(Fault::Failed("refund-refused".into()));
        }
        Ok(refund) => refund,
    };
    // Until this is recorded the operation stays pending, and the next pass asks how
    // the refund stands rather than for another.
    let expired = steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let history = handler.target_stream(&stream).await?;
            let state = Return::read(&history).map_err(refused)?;
            let voided = state.void(
                &operation,
                refund.status.as_str(),
                refund.reference.as_deref(),
                &at,
            );
            let mut events = Vec::from_iter(voided.map_err(refused)?);
            let expires = state.waiting();
            if expires {
                events.push(state.expire(id, expired_at).map_err(refused)?);
            }
            let write = Write {
                stream: stream.clone(),
                length: history.len(),
                events,
            };
            handler.append_as_system(vec![write]).await?;
            succeed(handler, &operation, &label, &at).await?;
            Ok(expires)
        })
        .await?;
    Ok(expired)
}

/// Finds out what one stale purchase bought and settles it
/// (`reconcileStaleReturnLabelPurchase`).
async fn reconcile(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    purchase: &Purchase,
) -> Result<bool, Fault> {
    let found = easypost.purchased(&purchase.key).await;
    let at = now()?;
    let label = match found {
        Err(error) => {
            put_back(steps, &purchase.operation, &at).await?;
            return Err(error.into());
        }
        Ok(None) => {
            fail(steps, &purchase.operation, NOT_PURCHASED, &at).await?;
            return Err(Fault::Failed("not-purchased".into()));
        }
        Ok(Some(label)) => label,
    };
    let bought = Bought {
        shipment_id: label.shipment_id,
        label_id: label.label_id,
        tracking: label.tracking,
    };
    let sold = Sold {
        bought: &bought,
        carrier: &label.carrier,
        document_url: &label.document_url,
        mode: label.mode.as_str(),
        amount_cents: label.amount_cents,
        currency: &label.currency,
    };
    let settled = steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let stream = stream(&purchase.return_id);
            let history = handler.target_stream(&stream).await?;
            let state = Return::read(&history).map_err(refused)?;
            if state.requested() {
                let (kind, payload) = state
                    .attach(&purchase.operation, &purchase.key, &sold, &at)
                    .map_err(refused)?;
                let loaded = i64::try_from(history.len()).map_err(|_| Error::State)?;
                let events = [Decided { kind, payload }];
                handler.append(&acting(), &stream, loaded, &events).await?;
            }
            succeed(handler, &purchase.operation, &bought, &at).await
        })
        .await;
    match settled {
        Ok(()) => Ok(true),
        Err(Error::Drain) => Err(Fault::Ends(Error::Drain)),
        Err(error) => {
            put_back(steps, &purchase.operation, &at).await?;
            Err(error.into())
        }
    }
}

/// The incumbent's `RECONCILIATION_CONTEXT`.
fn acting() -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: "usr_fulfillment_system".into(),
            for_account_id: "acc_fulfillment_system".into(),
            tenant_id: "tnt_fulfillment".into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

async fn succeed(
    handler: &Handler<'_>,
    operation: &str,
    label: &Bought,
    at: &str,
) -> Result<(), Error> {
    let succeeded = handler.prepare(SUCCEEDED).await?;
    let ids = (&label.shipment_id, &label.label_id, &label.tracking);
    handler
        .execute(&succeeded, &[&operation, ids.0, ids.1, ids.2, &at])
        .await
        .map(drop)
}

async fn fail(steps: &mut Steps<'_>, operation: &str, why: &str, at: &str) -> Result<(), Error> {
    steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let failed = handler.prepare(FAILED).await?;
            handler
                .execute(&failed, &[&operation, &why, &at])
                .await
                .map(drop)
        })
        .await
}

async fn put_back(steps: &mut Steps<'_>, operation: &str, at: &str) -> Result<(), Error> {
    steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let put_back = handler.prepare(PUT_BACK).await?;
            handler
                .execute(&put_back, &[&operation, &at])
                .await
                .map(drop)
        })
        .await
}
