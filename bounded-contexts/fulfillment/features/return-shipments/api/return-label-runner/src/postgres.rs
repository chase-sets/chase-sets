use crate::{Bought, LAPSED, Marks, PROVIDER, Refused, Return, Sold, Unsettled};
use chase_sets_easypost::{EasyPost, RefundStatus};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Handler,
        append::{Context, Decided, now},
        job::{Schedule, Write},
        steps::{Fault, Steps, Tally, run_steps_fenced},
    },
};
use serde_json::{Value, json};
use std::{num::NonZeroU32, time::Duration};

pub(crate) mod support;

pub use support::{SupportLabels, run_support_labels};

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

/// Settles label purchases nobody settled, and gives back the labels no return used. Public
/// like the other.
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
/// `listStaleReturnShipmentLabelOperations` for purchases, of what these jobs read, and
/// whether the incumbent's `unknownPurchaseWaitMs` and `replacedAccountWaitMs` are still
/// running for each.
pub(crate) const STALE_PURCHASES: &str = "SELECT operation_key, return_shipment_id, provider_name, provider_mode,
            idempotency_key, provider_shipment_id, provider_label_id, tracking_identifier, error_message,
            created_at > $1::text::timestamptz - interval '30 minutes',
            created_at > $1::text::timestamptz - interval '48 hours'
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
/// `recordReturnShipmentLabelOperationProviderSucceeded`.
pub(crate) const PROVIDER_SUCCEEDED: &str = "UPDATE fulfillment_return_shipment_label_operations
     SET status = 'provider-succeeded',
         provider_shipment_id = $2,
         provider_label_id = $3,
         tracking_identifier = $4,
         error_message = NULL,
         updated_at = $5::text::timestamptz
     WHERE operation_key = $1
       AND status IN ('pending', 'provider-succeeded', 'failed')";
/// `recordReturnShipmentLabelOperationFailed`.
pub(crate) const FAILED: &str = "UPDATE fulfillment_return_shipment_label_operations
     SET status = 'failed',
         error_message = $2,
         completed_at = $3::text::timestamptz,
         updated_at = $3::text::timestamptz
     WHERE operation_key = $1
       AND status IN ('pending', 'provider-succeeded', 'failed')";
/// `openUnusedReturnLabelVoid`. No row when another worker closed the purchase.
pub(crate) const OPEN: &str = "WITH closed AS (
       UPDATE fulfillment_return_shipment_label_operations
       SET status = 'succeeded',
           provider_shipment_id = $2,
           provider_label_id = $3,
           tracking_identifier = $4,
           error_message = NULL,
           completed_at = $5::text::timestamptz,
           updated_at = $5::text::timestamptz
       WHERE operation_key = $1
         AND operation_kind = 'purchase-label'
         AND status IN ('pending', 'provider-succeeded')
       RETURNING return_shipment_id, remedy_id, provider_name, provider_mode, provider_shipment_id,
                 provider_label_id, tracking_identifier, completed_at
     )
     INSERT INTO fulfillment_return_shipment_label_operations (
       operation_key, operation_kind, return_shipment_id, remedy_id, provider_name, provider_mode,
       idempotency_key, status, provider_shipment_id, provider_label_id, tracking_identifier, created_at, updated_at
     )
     SELECT void_key, 'orphan-label-void', return_shipment_id, remedy_id, provider_name, provider_mode,
            void_key, 'pending', provider_shipment_id, provider_label_id, tracking_identifier, completed_at, completed_at
     FROM closed
     CROSS JOIN LATERAL (
       SELECT 'return-shipment:' || return_shipment_id || ':void-unused-label:' || provider_shipment_id AS void_key
     ) AS keyed
     ON CONFLICT (operation_key) DO NOTHING
     RETURNING operation_key, return_shipment_id, provider_name, provider_mode, idempotency_key,
               provider_shipment_id, status";
/// `claimUnusedReturnLabelVoid` for an account that can ask for refunds, with the waits its
/// caller counts back from the claim.
pub(crate) const CLAIM: &str = "UPDATE fulfillment_return_shipment_label_operations
     SET updated_at = $1::text::timestamptz
     WHERE operation_key = (
       SELECT due.operation_key
       FROM fulfillment_return_shipment_label_operations AS due
       WHERE due.operation_kind = 'orphan-label-void'
         AND due.status IN ('pending', 'provider-succeeded')
         AND CASE
           WHEN due.provider_name <> $2 OR due.provider_mode <> $3 THEN due.updated_at <= $1::text::timestamptz - interval '48 hours'
           WHEN due.status = 'pending' THEN due.updated_at <= $1::text::timestamptz - interval '5 minutes'
           ELSE due.updated_at <= $1::text::timestamptz - interval '24 hours'
         END
       ORDER BY due.updated_at ASC, due.operation_key ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING operation_key, return_shipment_id, provider_name, provider_mode, idempotency_key,
               provider_shipment_id, status";
/// `recordUnusedReturnLabelVoidAnswer`. It changes nothing once the void was claimed again.
pub(crate) const ANSWER: &str = "UPDATE fulfillment_return_shipment_label_operations
     SET status = $3,
         error_message = $4,
         completed_at = CASE WHEN $3 = 'provider-succeeded' THEN NULL ELSE $5::text::timestamptz END,
         updated_at = $5::text::timestamptz
     WHERE operation_key = $1
       AND updated_at = $2::text::timestamptz
       AND status IN ('pending', 'provider-succeeded')";
/// Puts a purchase nobody could settle behind the others that are stale.
const PUT_BACK: &str = "UPDATE fulfillment_return_shipment_label_operations
     SET updated_at = $2::text::timestamptz
     WHERE operation_key = $1
       AND status IN ('pending', 'provider-succeeded')";

pub(crate) const VOID_FAILED: &str = "The return label void request failed.";
pub(crate) const VOID_REJECTED: &str = "The provider rejected the return label refund.";
/// Why the void of a return's own label failed that another account bought.
pub(crate) const ELSEWHERE: &str = "This return label was bought with another postage account, so its refund has to be requested there.";
/// The same, as a pass names it.
const ACCOUNT_CHANGED: &str = "postage-account-changed";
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
/// the host names the EasyPost account too. First the stale purchases, then the voids of
/// unused labels that are due.
///
/// `due` counts both. `acted` counts the purchases whose label was found and settled and
/// the labels the carrier newly took back or agreed to look at. `ran` also counts what can
/// only wait, and a label that stays paid for when support was told why. `failed` names the
/// return of each other one: `not-purchased` and the reasons of `Unsettled` are final and
/// the rest are tried again.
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
                stale(handler, &at).await
            })
            .await?;
        let mut came = Vec::new();
        for purchase in &stale {
            if steps.elapsed() >= STARTING {
                break;
            }
            let settled = kept_going(reconcile(steps, easypost, purchase).await)?;
            came.push((purchase.operation.return_id.clone(), settled));
        }
        let mut voids = 0;
        // One at a time, so that a slow carrier does not outlast the claim on the ones that wait.
        while voids < BATCH && steps.elapsed() < STARTING {
            let claimed = steps
                .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
                    claim(handler, easypost, now()?).await
                })
                .await?;
            let Some(unused) = claimed else {
                break;
            };
            voids += 1;
            let settled = kept_going(give_back(steps, easypost, &unused).await)?;
            came.push((unused.operation.return_id, settled));
        }
        let mut done = Tally::of(stale.len() + voids as usize);
        for (return_id, settled) in came {
            done.count(&return_id, settled)?;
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

/// What came of one item, unless it ends the pass.
fn kept_going(settled: Result<bool, Fault>) -> Result<Result<bool, Fault>, Error> {
    match settled {
        Err(Fault::Ends(error)) => Err(error),
        settled => Ok(settled),
    }
}

/// An open operation, as it is kept.
struct Operation {
    key: String,
    return_id: String,
    /// The account it was made with.
    provider: String,
    mode: String,
    /// What the carrier knows it by.
    asked_as: String,
}

impl Operation {
    /// From the first five columns of a row.
    fn read(text: impl Fn(usize) -> Result<String, Error>) -> Result<Self, Error> {
        Ok(Self {
            key: text(0)?,
            return_id: text(1)?,
            provider: text(2)?,
            mode: text(3)?,
            asked_as: text(4)?,
        })
    }

    fn is_ours(&self, easypost: &EasyPost) -> bool {
        ours(easypost, Some(&self.provider), Some(&self.mode))
    }
}

/// Whether this is the account in use. Another can neither look a label up nor ask for its
/// refund.
fn ours(easypost: &EasyPost, provider: Option<&str>, mode: Option<&str>) -> bool {
    provider == Some(PROVIDER) && mode == Some(easypost.mode().as_str())
}

/// A purchase that was started and never settled.
struct Purchase {
    operation: Operation,
    /// The label it is known to have bought, whether or not it can be looked up now.
    label: Option<Bought>,
    /// What stopped it.
    message: Option<String>,
    /// A label may still appear, so none found yet is no answer.
    waits: bool,
    /// The account that made it may be back.
    account_waits: bool,
}

async fn stale(handler: &Handler<'_>, at: &str) -> Result<Vec<Purchase>, Error> {
    let stale = handler.prepare(STALE_PURCHASES).await?;
    let rows = handler.query(&stale, &[&at, &BATCH]).await?;
    rows.iter()
        .map(|row| {
            let kept = |at: usize| {
                let kept: Option<String> = row.try_get(at).map_err(|_| Error::State)?;
                Ok::<_, Error>(kept.filter(|kept| !kept.is_empty()))
            };
            let label = match (kept(5)?, kept(6)?, kept(7)?) {
                (Some(shipment_id), Some(label_id), Some(tracking)) => Some(Bought {
                    shipment_id,
                    label_id,
                    tracking,
                }),
                _ => None,
            };
            Ok(Purchase {
                operation: Operation::read(|at| row.try_get(at).map_err(|_| Error::State))?,
                label,
                message: row.try_get(8).map_err(|_| Error::State)?,
                waits: row.try_get(9).map_err(|_| Error::State)?,
                account_waits: row.try_get(10).map_err(|_| Error::State)?,
            })
        })
        .collect()
}

/// A label its return never used, held to ask for its money back (`orphan-label-void`).
struct Unused {
    operation: Operation,
    shipment_id: Option<String>,
    /// The carrier has not agreed to look at it yet.
    pending: bool,
    /// When it was taken. Nobody else has it for as long as the row keeps this time.
    taken_at: String,
}

/// Closes a purchase whose return cannot use the label it bought and takes the void of that
/// label. None when another worker closed the purchase.
async fn open(
    handler: &Handler<'_>,
    purchase: &str,
    label: &Bought,
    at: &str,
) -> Result<Option<Unused>, Error> {
    let open = handler.prepare(OPEN).await?;
    let ids = (&label.shipment_id, &label.label_id, &label.tracking);
    let rows = handler
        .query(&open, &[&purchase, ids.0, ids.1, ids.2, &at])
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Unused::read(
        |at| row.try_get(at).map_err(|_| Error::State),
        row.try_get(5).map_err(|_| Error::State)?,
        at.into(),
    )
    .map(Some)
}

/// Takes the void that has waited longest, if one is due, so that no other worker asks for
/// it too.
async fn claim(
    handler: &Handler<'_>,
    easypost: &EasyPost,
    at: String,
) -> Result<Option<Unused>, Error> {
    let claim = handler.prepare(CLAIM).await?;
    let rows = handler
        .query(&claim, &[&at, &PROVIDER, &easypost.mode().as_str()])
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Unused::read(
        |at| row.try_get(at).map_err(|_| Error::State),
        row.try_get(5).map_err(|_| Error::State)?,
        at,
    )
    .map(Some)
}

impl Unused {
    /// From a row of `OPEN` or `CLAIM`.
    fn read(
        text: impl Fn(usize) -> Result<String, Error>,
        shipment_id: Option<String>,
        taken_at: String,
    ) -> Result<Self, Error> {
        Ok(Self {
            pending: text(6)? == "pending",
            operation: Operation::read(text)?,
            shipment_id,
            taken_at,
        })
    }
}

/// A return whose facts are not what the incumbent writes, or that has moved on.
fn refused(_: Refused) -> Error {
    Error::Handler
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
        Elsewhere,
        Asks(Bought),
    }
    let stream = stream(id);
    let operation = void_key(id);
    let requested_at = now()?;
    let began = steps
        .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let history = handler.target_stream(&stream).await?;
            let state = Return::read(&history).map_err(refused)?;
            if !state.waiting() {
                return Ok(Began::Settled(false));
            }
            if let Some(label) = state.bought() {
                let asks = begins_void(handler, easypost, &state, id, &label, &requested_at);
                return Ok(if asks.await? {
                    Began::Asks(label)
                } else {
                    Began::Elsewhere
                });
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
        Began::Elsewhere => return Err(Fault::Failed(ACCOUNT_CHANGED.into())),
        Began::Asks(label) => label,
    };
    let refund = easypost.refund(&label.shipment_id).await;
    let at = now()?;
    let refund = match refund {
        Err(error) => {
            fail(steps, &operation, VOID_FAILED, &at).await?;
            return Err(Fault::Failed(error.code()));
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
                LAPSED,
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

/// The key of the void of a return's own label.
fn void_key(return_id: &str) -> String {
    format!("return-shipment:{return_id}:void-label")
}

/// Writes down the void of a return's own label before the carrier is asked for the money.
/// False when another account bought the label, for which it has failed already.
async fn begins_void(
    handler: &Handler<'_>,
    easypost: &EasyPost,
    state: &Return,
    return_id: &str,
    label: &Bought,
    at: &str,
) -> Result<bool, Error> {
    let operation = void_key(return_id);
    let (provider, mode) = state.account();
    let void = Reserve {
        operation: &operation,
        kind: "void-label",
        return_id,
        remedy: state.remedy().map_err(refused)?,
        provider: provider.unwrap_or(PROVIDER),
        mode: mode.unwrap_or(easypost.mode().as_str()),
        request: json!({
            "providerShipmentId": label.shipment_id,
            "providerLabelId": label.label_id,
            "trackingIdentifier": label.tracking,
        }),
    };
    void.pending(handler, at).await?;
    let asks = ours(easypost, provider, mode);
    if !asks {
        failed(handler, &operation, ELSEWHERE, at).await?;
    }
    Ok(asks)
}

/// An operation at the carrier, as it is written down before the carrier is asked.
struct Reserve<'a> {
    /// Its key, for the carrier too.
    operation: &'a str,
    kind: &'a str,
    return_id: &'a str,
    remedy: &'a str,
    /// The account it is made with.
    provider: &'a str,
    mode: &'a str,
    request: Value,
}

impl Reserve<'_> {
    /// False when an earlier try reserved a purchase, or left any other operation open.
    async fn pending(&self, handler: &Handler<'_>, at: &str) -> Result<bool, Error> {
        let reserve = handler.prepare(RESERVE).await?;
        let request = js::stringify(&self.request);
        let reserved = handler
            .execute(
                &reserve,
                &[
                    &self.operation,
                    &self.kind,
                    &self.return_id,
                    &self.remedy,
                    &self.provider,
                    &self.mode,
                    &self.operation,
                    &request,
                    &at,
                ],
            )
            .await?;
        Ok(reserved == 1)
    }
}

/// What came of a purchase, once that is recorded.
enum Reconciled {
    /// Its label is the return's.
    Attached,
    /// Its return cannot use the label. None when another worker closed the purchase.
    Unused(Option<Unused>),
    Waits,
    /// Support has to find out whether there is a label.
    Unconfirmed,
}

/// Finds out what one stale purchase bought and settles it
/// (`reconcileStaleReturnLabelPurchase`). Only the account it was made with can look that up,
/// so another one leaves it open for that account, and then has support check. False when it
/// can only wait.
async fn reconcile(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    purchase: &Purchase,
) -> Result<bool, Fault> {
    let operation = &purchase.operation;
    let ours = operation.is_ours(easypost);
    let found = if ours {
        easypost.purchased(&operation.asked_as).await
    } else {
        Ok(None)
    };
    let at = now()?;
    let found = match found {
        Err(error) => {
            put_back(steps, &operation.key, &at).await?;
            return Err(Fault::Failed(error.code()));
        }
        Ok(found) => found,
    };
    let label = match &found {
        Some(found) => Some(Bought {
            shipment_id: found.shipment_id.clone(),
            label_id: found.label_id.clone(),
            tracking: found.tracking.clone(),
        }),
        None => purchase.label.clone(),
    };
    if label.is_none() && ours {
        if purchase.waits {
            put_back(steps, &operation.key, &at).await?;
            return Ok(false);
        }
        let why = purchase.message.as_deref().unwrap_or(NOT_PURCHASED);
        fail(steps, &operation.key, why, &at).await?;
        return Err(Fault::Failed("not-purchased".into()));
    }
    let sold = found
        .as_ref()
        .zip(label.as_ref())
        .map(|(found, bought)| Sold {
            bought,
            carrier: &found.carrier,
            document_url: &found.document_url,
            mode: found.mode.as_str(),
            amount_cents: found.amount_cents,
            currency: &found.currency,
        });
    let settled = steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let stream = stream(&operation.return_id);
            let history = handler.target_stream(&stream).await?;
            let state = Return::read(&history).map_err(refused)?;
            // A return never goes back to waiting for a label, so one it does not have now it
            // never will.
            if let Some(label) = label.as_ref().filter(|_| !state.requested()) {
                if state.known() && !state.knows(label) {
                    let unused = open(handler, &operation.key, label, &at).await?;
                    return Ok(Reconciled::Unused(unused));
                }
                succeed(handler, &operation.key, label, &at).await?;
                return Ok(Reconciled::Attached);
            }
            let Some(sold) = &sold else {
                if purchase.account_waits {
                    puts_back(handler, &operation.key, &at).await?;
                    return Ok(Reconciled::Waits);
                }
                let why = Unsettled::Unconfirmed;
                failed(handler, &operation.key, why.detail(), &at).await?;
                tell(handler, operation, why, &at).await?;
                return Ok(Reconciled::Unconfirmed);
            };
            let marks = Marks {
                causation: &format!("{}:recover", operation.key),
                key: &operation.asked_as,
                policy: None,
            };
            let (kind, payload) = state.attach(&marks, sold, &at).map_err(refused)?;
            append(handler, &stream, history.len(), Decided { kind, payload }).await?;
            succeed(handler, &operation.key, sold.bought, &at).await?;
            Ok(Reconciled::Attached)
        })
        .await;
    match settled {
        Ok(Reconciled::Attached) => Ok(true),
        // One another account bought waits for that account first, and one this pass has no
        // time left for is due again in five minutes.
        Ok(Reconciled::Unused(Some(unused))) if ours && steps.elapsed() < STARTING => {
            give_back(steps, easypost, &unused).await
        }
        Ok(Reconciled::Unused(_) | Reconciled::Waits) => Ok(false),
        Ok(Reconciled::Unconfirmed) => Err(Fault::Failed(Unsettled::Unconfirmed.reason().into())),
        Err(Error::Drain) => Err(Fault::Ends(Error::Drain)),
        Err(error) => {
            put_back(steps, &operation.key, &at).await?;
            Err(error.into())
        }
    }
}

/// Asks the carrier to take back a label its return never used, and records the answer
/// (`settleUnusedLabelVoid`). Another account can neither ask nor look, so it leaves the
/// label to support. False when nothing new came of it.
async fn give_back(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    unused: &Unused,
) -> Result<bool, Fault> {
    let (status, why) = if unused.operation.is_ours(easypost) {
        let shipment = unused.shipment_id.as_deref().ok_or(Error::State)?;
        // Without an answer it stays open, and is due again five minutes after it was taken.
        let refund = easypost.refund(shipment).await;
        match refund.map_err(|error| Fault::Failed(error.code()))?.status {
            RefundStatus::Submitted => ("provider-succeeded", None),
            RefundStatus::Refunded => ("succeeded", None),
            RefundStatus::Rejected => ("failed", Some(Unsettled::Refused)),
        }
    } else {
        ("failed", Some(Unsettled::AccountChanged))
    };
    let at = now()?;
    let detail = why.map(Unsettled::detail);
    // Whether support was told, once the answer is this pass's to record.
    let told = steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let answer = handler.prepare(ANSWER).await?;
            let answered = handler
                .execute(
                    &answer,
                    &[
                        &unused.operation.key,
                        &unused.taken_at,
                        &status,
                        &detail,
                        &at,
                    ],
                )
                .await?;
            Ok(match why {
                _ if answered == 0 => None,
                None => Some(true),
                Some(why) => Some(tell(handler, &unused.operation, why, &at).await?),
            })
        })
        .await?;
    match (told, why) {
        (None, _) | (Some(true), Some(_)) => Ok(false),
        (Some(_), None) => Ok(unused.pending),
        // The return has a label of its own, so only the pass can say it.
        (Some(false), Some(why)) => Err(Fault::Failed(why.reason().into())),
    }
}

/// Tells support, on the return's record, why a label may stay paid for
/// (`recordUnsettledLabel`). False when that record has no room for it.
async fn tell(
    handler: &mut Handler<'_>,
    operation: &Operation,
    why: Unsettled,
    at: &str,
) -> Result<bool, Error> {
    let stream = stream(&operation.return_id);
    let history = handler.target_stream(&stream).await?;
    let state = Return::read(&history).map_err(refused)?;
    if !state.hears() {
        return Ok(false);
    }
    let marks = Marks {
        causation: &format!("{}:{}", operation.key, why.reason()),
        key: &operation.asked_as,
        policy: None,
    };
    let account = (&*operation.provider, &*operation.mode);
    let event = state.unsettled(why, &marks, account, at).map_err(refused)?;
    if let Some((kind, payload)) = event {
        append(handler, &stream, history.len(), Decided { kind, payload }).await?;
    }
    Ok(true)
}

/// One event on a stream of `length` events, for a pass that no request asked for.
async fn append(
    handler: &mut Handler<'_>,
    stream: &str,
    length: usize,
    event: Decided,
) -> Result<(), Error> {
    let loaded = i64::try_from(length).map_err(|_| Error::State)?;
    handler.append(&acting(), stream, loaded, &[event]).await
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
    record(handler, SUCCEEDED, operation, label, at).await
}

/// Writes an operation's label down with `SUCCEEDED` or `PROVIDER_SUCCEEDED`.
async fn record(
    handler: &Handler<'_>,
    how: &'static str,
    operation: &str,
    label: &Bought,
    at: &str,
) -> Result<(), Error> {
    let record = handler.prepare(how).await?;
    let ids = (&label.shipment_id, &label.label_id, &label.tracking);
    handler
        .execute(&record, &[&operation, ids.0, ids.1, ids.2, &at])
        .await
        .map(drop)
}

async fn fail(steps: &mut Steps<'_>, operation: &str, why: &str, at: &str) -> Result<(), Error> {
    steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            failed(handler, operation, why, at).await
        })
        .await
}

async fn failed(handler: &Handler<'_>, operation: &str, why: &str, at: &str) -> Result<(), Error> {
    let failed = handler.prepare(FAILED).await?;
    handler
        .execute(&failed, &[&operation, &why, &at])
        .await
        .map(drop)
}

async fn put_back(steps: &mut Steps<'_>, operation: &str, at: &str) -> Result<(), Error> {
    steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            puts_back(handler, operation, at).await
        })
        .await
}

async fn puts_back(handler: &Handler<'_>, operation: &str, at: &str) -> Result<(), Error> {
    let put_back = handler.prepare(PUT_BACK).await?;
    handler
        .execute(&put_back, &[&operation, &at])
        .await
        .map(drop)
}
