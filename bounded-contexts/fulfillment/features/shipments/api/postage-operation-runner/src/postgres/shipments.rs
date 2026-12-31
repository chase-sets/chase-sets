//! `fulfillment.postage-operation-reconciliation`: a shipment's own label purchases and
//! voids that their request left unfinished.
use super::{CLAIM, FULFILLMENT, REJECTED, release};
use crate::{
    PROVIDER,
    shipment::{Halt, Kind, Shipment, Sold},
};
use chase_sets_easypost::{
    Bought, EasyPost, Found, Label, Order, Refund, RefundStatus, Refusal, Unsold,
};
use chase_sets_fulfillment_order_source_runner::{
    payment_hold::HOLD, postgres::one_tenant, shipment::stream,
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Endpoint, Error, Handler,
        append::{Context, Decided, now},
        job::Schedule,
        steps::{Fault, Steps, Tally, run_steps_fenced},
        sweeps::Done,
    },
};
use serde_json::{Value, json};
use std::{
    num::NonZeroU32,
    time::{Duration, Instant},
};

/// The incumbent's page. What a pass does not reach is first at the next one.
const BATCH: i64 = 100;
/// No operation the carrier may be asked to sell or void for starts later in a pass than
/// this.
pub(crate) const STARTING: Duration = Duration::from_secs(3);
/// Nor does a look for the label of an unknown purchase start later than this, or a
/// request to take back a label nobody used or whose void is unknown.
pub(crate) const LOOKING: Duration = Duration::from_secs(10);
/// What a look found is stored no later than this. A pass that is later has a slow
/// database, and leaves it to the next one, which looks again.
pub(crate) const LOOKED: Duration = Duration::from_secs(45);
/// A pass starts to mark nothing as being asked for later than this, so that a slow
/// database spends its time before the carrier is asked and not after.
pub(crate) const ASKING: Duration = Duration::from_secs(5);
/// How long one attempt to store the carrier's answer may take: four round trips, each
/// for as long as a statement may run. One that also gives back a label without its
/// insurance has more of them. Cut off, it changes nothing, and a later look finds the
/// label again.
pub(crate) const STORING: Duration = Duration::from_secs(8);
/// How long an attempt that the database refused is left alone.
const AGAIN: Duration = Duration::from_millis(500);
/// What the pass's own limit has already run when its steps begin, and the network's
/// share. The last attempt to store an answer ends by itself and is not cut off.
const MARGIN: Duration = Duration::from_secs(2);
/// How long an operation is claimed for: longer than a purchase can take, since a label
/// bought under a lapsed claim is not recorded.
pub(crate) const CLAIM_SECONDS: i32 = 120;
/// Under whom the incumbent records what an operation did.
pub(crate) const ACTOR: &str = "usr_fulfillment_system";

/// Finishes shipments' postage operations. Public so the host's registry reads its
/// schedule.
pub struct PostageOperations;

impl PostageOperations {
    pub const SCHEDULE: Schedule = Schedule {
        name: "fulfillment.postage-operation-reconciliation",
        target: FULFILLMENT,
        statement_seconds: NonZeroU32::new(2).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(65),
    };
}

/// `listStalePostageOperationLocators`, but for the unknown purchases of another account,
/// which this one knows nothing of. The other unknown ones come last and in no order, so
/// that no one of them, whose carrier never answers, is always before the rest.
pub(crate) const STALE: &str =
    "SELECT operation.operation_id, operation.tenant_id, operation.subject_id, operation.status = 'ambiguous'
     FROM fulfillment_postage_label_operations AS operation
     WHERE (operation.status IN ('reserved', 'invoking', 'provider-succeeded')
         OR (operation.status = 'ambiguous'
             AND operation.operation_kind IN ('purchase-usps-label', 'void-label', 'orphan-label-void')
             AND (operation.operation_kind <> 'purchase-usps-label'
               OR (operation.provider_name = $2 AND operation.provider_mode = $3
                 AND operation.provider_idempotency_key <> ''))))
       AND operation.subject_kind = 'shipment'
       AND EXISTS (
    SELECT 1 FROM fulfillment_shipment_tenant_resolutions AS authority
    WHERE authority.shipment_id = operation.subject_id
      AND authority.status = 'resolved'
      AND authority.tenant_id = operation.tenant_id
      AND authority.seller_account_id = operation.seller_account_id
  )
       AND operation.updated_at <= now() - interval '5 minutes'
     ORDER BY operation.status = 'ambiguous', CASE WHEN operation.status = 'ambiguous' THEN random() END,
       operation.updated_at ASC, operation.operation_id ASC
     LIMIT $1";
/// `findPostageOperationByLocator`, whether a purchase whose outcome is unknown is past
/// `unknownPurchaseWaitMs`, and whether another account's void is past
/// `replacedAccountWaitMs`.
pub(crate) const FIND: &str = "SELECT operation_kind, seller_account_id, status, lifecycle_generation, provider_name,
       provider_mode, provider_idempotency_key, provider_label_id, request_json, provider_result_json,
       operation.updated_at <= now() - interval '30 minutes',
       operation.updated_at <= now() - interval '48 hours'
     FROM fulfillment_postage_label_operations AS operation
     WHERE operation.operation_id = $1
       AND operation.tenant_id = $2
       AND operation.subject_kind = 'shipment'
       AND operation.subject_id = $3
       AND EXISTS (
    SELECT 1 FROM fulfillment_shipment_tenant_resolutions AS authority
    WHERE authority.shipment_id = operation.subject_id
      AND authority.status = 'resolved'
      AND authority.tenant_id = operation.tenant_id
      AND authority.seller_account_id = operation.seller_account_id
  )";
/// `expireInvokingPostageOperation`, with the worker's time, as every other statement here
/// has it.
pub(crate) const EXPIRE: &str = "UPDATE fulfillment_postage_label_operations
     SET status = 'ambiguous', closed_reason = 'invocation-outcome-unknown',
         claim_token = NULL, claim_expires_at = NULL, updated_at = $3::text::timestamptz
     WHERE operation_id = $1 AND tenant_id = $2 AND status = 'invoking' AND claim_expires_at <= now()";
/// `transitionPostageOperation`
pub(crate) const MOVE: &str = "UPDATE fulfillment_postage_label_operations
     SET status = $6,
         provider_invoked = COALESCE($7, provider_invoked),
         provider_shipment_id = COALESCE($8, provider_shipment_id),
         provider_label_id = COALESCE($9, provider_label_id),
         tracking_identifier = COALESCE($10, tracking_identifier),
         provider_result_json = COALESCE($11::text::jsonb, provider_result_json),
         closed_reason = COALESCE($12, closed_reason),
         completed_at = COALESCE($13::text::timestamptz, completed_at),
         updated_at = $5::text::timestamptz
     WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3
       AND lifecycle_generation = $4 AND claim_expires_at > $5::text::timestamptz AND status = $14";
/// `voidUnusedPurchasedLabel`, which works out the names the incumbent computes beforehand
/// (`opaqueProviderKey` is the last).
pub(crate) const VOID_UNUSED: &str = r"WITH closed AS (
       UPDATE fulfillment_postage_label_operations
       SET status = 'failed-safe', closed_reason = $11, completed_at = $5::text::timestamptz, updated_at = $5::text::timestamptz
       WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3
         AND lifecycle_generation = $4 AND claim_expires_at > $5::text::timestamptz
         AND operation_kind = 'purchase-usps-label' AND status = $10
       RETURNING subject_kind, subject_id, tenant_id, seller_account_id, provider_name, provider_mode
     ), digested AS (
       SELECT *, encode(sha256(convert_to(E'unused-label-void/v1\n' || provider_name || E'\n' || provider_mode
         || E'\n' || $6::text, 'UTF8')), 'hex') AS digest FROM closed
     ), named AS (
       SELECT *, 'cs_ful_' || translate(rtrim(encode(sha256(convert_to(E'postage-provider/v1\n' || digest, 'UTF8')),
         'base64'), '='), '+/', '-_') AS provider_key FROM digested
     )
     INSERT INTO fulfillment_postage_label_operations (
       operation_key, operation_id, operation_kind, subject_kind, subject_id, tenant_id, seller_account_id,
       key_digest, request_hash, target_key, provider_name, provider_mode, idempotency_key,
       provider_idempotency_key, provider_shipment_id, provider_label_id, tracking_identifier,
       request_json, status, lifecycle_generation, provider_invoked, created_at, updated_at
     ) SELECT 'postage-operation/v1:' || tenant_id || ':' || seller_account_id || ':' || digest,
       'pop_' || gen_random_uuid()::text, 'orphan-label-void', subject_kind, subject_id, tenant_id, seller_account_id,
       digest, digest, 'void:' || $6::text, provider_name, provider_mode, provider_key, provider_key,
       $6::text, $7::text, $8::text, $9::text::jsonb, 'reserved', 0, false, $5::text::timestamptz, $5::text::timestamptz
       FROM named
     ON CONFLICT DO NOTHING
     RETURNING operation_id";
/// `quarantineShipmentTenantBinding`
pub(crate) const QUARANTINE: &str = "UPDATE fulfillment_shipment_tenant_resolutions
     SET status = 'quarantined', tenant_id = NULL, seller_account_id = NULL,
         reason_code = $3, resolved_at = now()
     WHERE shipment_id = $1 AND tenant_id = $2 AND status = 'resolved'";

const RESERVED: &str = "reserved";
const INVOKING: &str = "invoking";
const AMBIGUOUS: &str = "ambiguous";
const SUCCEEDED: &str = "provider-succeeded";
const APPLIED: &str = "effect-applied";
const FAILED: &str = "failed-safe";
/// Why nobody has an operation's answer.
pub(crate) const UNKNOWN: &str = "invocation-outcome-unknown";
/// Why a shipment's tenant binding is set aside.
pub(crate) const MISMATCH: &str = "postage-operation-authority-mismatch";
/// Why a reservation is closed before it reaches the carrier.
pub(crate) const ACCOUNT_CHANGED: &str = "postage-account-changed";
pub(crate) const NOT_TAKEN: &str = "shipment-refuses-postage-operation";
pub(crate) const PAYMENT_DISPUTED: &str = "payment-disputed";
/// Why the void of an unused label is closed when its shipment has the label after all.
pub(crate) const IN_USE: &str = "label-in-use";
/// Why a purchase is closed whose label is given back: the shipment no longer takes one, or
/// the carrier sold it without the insurance asked for.
pub(crate) const NOT_NEEDED: &str = "label-voided";
pub(crate) const UNINSURED: &str = "label-uninsured";
/// What the shipment is told of the second.
pub(crate) const UNINSURED_CODE: &str = "postage_label_uninsured";
pub(crate) const UNINSURED_WORDS: &str = "The carrier sold this label without the insurance this shipment needs, so we didn't use it and will ask for a refund. You weren't charged for it. You can buy a new label. If this happens again, contact support.";
/// Why a purchase that bought nothing is closed: it failed before the label was asked for,
/// or the carrier holds no label for it.
pub(crate) const BEFORE_BUYING: &str = "refused-before-buying";
pub(crate) const NOT_PURCHASED: &str = "provider-not-purchased";
/// What the shipment is told of the second.
pub(crate) const NOT_PURCHASED_CODE: &str = "postage_not_purchased";
pub(crate) const NOT_PURCHASED_WORDS: &str =
    "The carrier sold no label for this purchase. You can try again.";

/// One leased pass of `fulfillment.postage-operation-reconciliation`. It buys labels.
/// The host names the EasyPost account (`chase_sets_easypost::keep`) before the first.
///
/// Of the pass it returns, `due` counts the operations it read, `ran` those it was done
/// with for now and `acted` those it applied or closed. `failed` names each other one,
/// among them every one it left for an operator. It names first each purchase it closed
/// because its label came without the insurance asked for, with the shipment, since the
/// platform bears a refund the carrier refuses.
pub async fn run_postage_operations(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let easypost = chase_sets_easypost::kept().ok_or(Error::Session)?;
    let follow = async |steps: &mut Steps<'_>| {
        let stale = steps
            .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
                let stale = handler.prepare(STALE).await?;
                let mode = easypost.mode().as_str();
                let rows = handler.query(&stale, &[&BATCH, &PROVIDER, &mode]).await?;
                rows.iter()
                    .map(|row| {
                        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
                        Ok(Locator {
                            operation: text(0)?,
                            tenant: text(1)?,
                            shipment: text(2)?,
                            unknown: row.try_get(3).map_err(|_| Error::State)?,
                        })
                    })
                    .collect::<Result<Vec<_>, Error>>()
            })
            .await?;
        let mut done = Tally::of(stale.len());
        for locator in stale {
            let last = if locator.unknown { LOOKING } else { STARTING };
            if steps.elapsed() >= last {
                continue;
            }
            let settled = settle(steps, easypost, &locator).await;
            let Locator {
                operation,
                shipment,
                ..
            } = &locator;
            match &settled {
                Err(Fault::Failed(code)) if code == UNINSURED => {
                    done.count(&format!("{shipment}.{operation}"), settled)?;
                }
                _ => done.count(operation, settled)?,
            }
        }
        let mut done = Done::from(done);
        // The host names no more than the first few.
        done.failed
            .sort_by_key(|failed| failed.code.as_deref() != Some(UNINSURED));
        Ok(done)
    };
    let schedule = &PostageOperations::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, follow).await
}

struct Locator {
    operation: String,
    tenant: String,
    shipment: String,
    /// Whether nobody knows what became of it.
    unknown: bool,
}

/// An operation as it was read, and once claimed as this pass holds it.
struct Operation {
    kind: String,
    seller: String,
    status: String,
    generation: i32,
    account: (String, String),
    key: Option<String>,
    label: Option<String>,
    request: Value,
    answer: Option<Value>,
    /// Untouched for so long that no answer is still on its way.
    overdue: bool,
    /// Untouched for so long that its account, when another is asked now, is not coming
    /// back.
    forsaken: bool,
}

impl Operation {
    /// Whether it was reserved with the account that is asked now.
    fn is_of(&self, easypost: &EasyPost) -> bool {
        let (name, mode) = &self.account;
        name == PROVIDER && mode == easypost.mode().as_str()
    }
}

/// An operation nobody else may move until its claim lapses.
struct Claim<'a> {
    of: &'a Locator,
    kind: Kind,
    operation: Operation,
    token: String,
}

impl Claim<'_> {
    /// Its answer is stored, and is what the shipment records.
    fn answered(&mut self, answer: Answer) {
        let [_, label, _] = answer.ids;
        self.operation.label = Some(label);
        self.operation.answer = Some(answer.result);
    }
}

/// What is left to do for an operation after one transaction.
enum Next<'a> {
    /// Nothing: another request has it, or it has moved on.
    Nothing,
    /// It is applied or closed.
    Done,
    /// It waits for an operator or its next turn, for a reason that is safe to log.
    Left(&'static str),
    /// The carrier is to be asked, once.
    Ask(Claim<'a>),
    /// The carrier is to be asked whether it sold a label. That buys nothing.
    Look(Operation),
    /// Its stored answer is to be recorded on the shipment.
    Record(Claim<'a>),
    /// The purchase is closed, and the void of its label is to be asked for.
    Unused(Locator),
    /// The same, for a label without the insurance asked for.
    Uninsured(Locator),
}

/// Takes one operation as far as it goes (`reconcilePostageOperationLocator`). True when
/// that applied or closed it.
async fn settle(steps: &mut Steps<'_>, easypost: &EasyPost, of: &Locator) -> Result<bool, Fault> {
    let (void, uninsured) = match advance(steps, easypost, of).await? {
        Next::Unused(void) => (void, false),
        Next::Uninsured(void) => (void, true),
        next => return next.left(),
    };
    // One there is no time for is reserved, and a later pass comes to it.
    let asked = if steps.elapsed() < LOOKING {
        let asked = advance(steps, easypost, &void).await;
        asked.and_then(Next::left)
    } else {
        Ok(true)
    };
    match asked {
        Err(Fault::Ends(error)) => Err(Fault::Ends(error)),
        // It has one name to give, and a void that failed is named by the next pass.
        _ if uninsured => Err(Fault::Failed(UNINSURED.into())),
        asked => asked.map(|_| true),
    }
}

async fn advance<'a>(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    of: &'a Locator,
) -> Result<Next<'a>, Fault> {
    let at = now()?;
    let asked_by = Instant::now() + ASKING.saturating_sub(steps.elapsed());
    let taken = steps.on(FULFILLMENT, async |handler: &mut Handler<'_>| {
        take(handler, easypost, of, &at, asked_by).await
    });
    let mut next = match taken.await {
        // Rolled back, so nothing is asked and its next turn comes.
        Err(Error::Unsettled) => return Err(Fault::Failed("too-late-to-ask".into())),
        taken => taken?,
    };
    next = match next {
        Next::Ask(claim) => ask(steps, easypost, claim).await?,
        Next::Look(operation) => look(steps, easypost, of, operation).await?,
        next => next,
    };
    if let Next::Record(claim) = next {
        let at = now()?;
        let recorded = steps.settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            record(handler, &claim, &at).await
        });
        next = recorded.await?;
    }
    Ok(next)
}

impl Next<'_> {
    /// Whether an operation that went as far as it goes is applied or closed.
    fn left(self) -> Result<bool, Fault> {
        match self {
            Self::Done => Ok(true),
            Self::Left(code) => Err(Fault::Failed(code.into())),
            _ => Ok(false),
        }
    }
}

/// Reads an operation and its shipment, and claims what can go on. A reservation
/// that is not reached by `asked_by` stays as it was (`Error::Unsettled`).
async fn take<'a>(
    handler: &mut Handler<'_>,
    easypost: &EasyPost,
    of: &'a Locator,
    at: &str,
    asked_by: Instant,
) -> Result<Next<'a>, Error> {
    let Some(operation) = find(handler, of).await? else {
        return Ok(Next::Nothing);
    };
    let Loaded { shipment, .. } = match load(handler, of, &operation).await? {
        Ok(loaded) => loaded,
        Err(halt) => return stop(handler, of, halt, "shipment-unreadable").await,
    };
    if operation.status == INVOKING {
        let expire = handler.prepare(EXPIRE).await?;
        let expired = handler
            .execute(&expire, &[&of.operation, &of.tenant, &at])
            .await?;
        return Ok(match expired {
            0 => Next::Nothing,
            _ => Next::Left(UNKNOWN),
        });
    }
    let kind = Kind::named(&operation.kind);
    let reserved = operation.status == RESERVED;
    let unknown = operation.status == AMBIGUOUS;
    if kind == Some(Kind::Unused) && (reserved || unknown) {
        return take_unused(handler, easypost, of, &shipment, operation, at).await;
    }
    if unknown {
        let named = operation.key.as_deref().is_some_and(|key| !key.is_empty());
        return match kind {
            Some(Kind::Void) => take_unknown(handler, easypost, of, &shipment, operation, at).await,
            Some(Kind::Purchase) if named && operation.is_of(easypost) => Ok(Next::Look(operation)),
            _ => Ok(Next::Nothing),
        };
    }
    if !reserved && operation.status != SUCCEEDED {
        return Ok(Next::Nothing);
    }
    let Some(kind) = kind else {
        return Ok(Next::Left("operation-unknown"));
    };
    let mut refusal = None;
    if reserved {
        if !operation.is_of(easypost) {
            refusal = Some(ACCOUNT_CHANGED);
        } else {
            let label = operation.label.as_deref();
            match shipment.takes(kind, &operation.request, label) {
                // A void is not held: the seller may give a label back while the bank decides.
                Ok(()) if kind == Kind::Purchase && is_disputed(handler, &shipment).await? => {
                    refusal = Some(PAYMENT_DISPUTED);
                }
                Ok(()) => {}
                Err(Halt::Refused) => refusal = Some(NOT_TAKEN),
                Err(Halt::Poisoned) => return stop(handler, of, Halt::Poisoned, MISMATCH).await,
            }
        }
    }
    let Some(claim) = hold(handler, of, kind, operation, at).await? else {
        return Ok(Next::Nothing);
    };
    if !reserved {
        return Ok(Next::Record(claim));
    }
    let to = match refusal {
        Some(why) => Move {
            why: Some(why),
            completed: Some(at),
            ..Move::to(FAILED)
        },
        None if Instant::now() > asked_by => return Err(Error::Unsettled),
        None => Move {
            invoked: Some(true),
            ..Move::to(INVOKING)
        },
    };
    Ok(
        match (go(handler, &claim, RESERVED, to, at).await?, refusal) {
            (false, _) => Next::Nothing,
            (true, Some(_)) => Next::Done,
            (true, None) => Next::Ask(claim),
        },
    )
}

/// Whether a dispute of its payment holds the shipment's order. A held order gets no label.
async fn is_disputed(handler: &Handler<'_>, shipment: &Shipment) -> Result<bool, Error> {
    let Some(order) = shipment.order() else {
        return Ok(false);
    };
    let asked = handler.prepare(HOLD).await?;
    let rows = handler.query(&asked, &[&order]).await?;
    let [row] = &rows[..] else {
        return Err(Error::State);
    };
    let hold: Option<&str> = row.try_get(0).map_err(|_| Error::State)?;
    Ok(hold.is_some())
}

/// Claims the void of a label its shipment never used, unless nobody is to ask for it
/// (the first half of `settleUnusedLabelVoid`). An unknown one is asked for like any
/// other, since the carrier says how a refund stands before it is asked for one.
async fn take_unused<'a>(
    handler: &Handler<'_>,
    easypost: &EasyPost,
    of: &'a Locator,
    shipment: &Shipment,
    operation: Operation,
    at: &str,
) -> Result<Next<'a>, Error> {
    let own = operation.is_of(easypost);
    // A claim would start the wait for its account again.
    if !own && !operation.forsaken {
        return Ok(Next::Nothing);
    }
    let Some(known) = Sold::read(&operation.request).map(|sold| shipment.knows(&sold)) else {
        return Ok(Next::Left("request-unreadable"));
    };
    let Some(claim) = hold(handler, of, Kind::Unused, operation, at).await? else {
        return Ok(Next::Nothing);
    };
    match (known, own) {
        (true, _) => close_unasked(handler, &claim, IN_USE, at).await,
        (false, false) => close_unasked(handler, &claim, ACCOUNT_CHANGED, at).await,
        (false, true) => Ok(Next::Ask(claim)),
    }
}

/// Claims a void of a shipment's own label whose answer never came, unless nobody is to
/// ask for it (the first half of `settleUnknownVoid`). A shipment that left with the label
/// since keeps it. One that says already how the refund ended has the carrier asked all the
/// same, so that the void ends with an answer. For another account's void nobody is asked.
async fn take_unknown<'a>(
    handler: &Handler<'_>,
    easypost: &EasyPost,
    of: &'a Locator,
    shipment: &Shipment,
    operation: Operation,
    at: &str,
) -> Result<Next<'a>, Error> {
    let own = operation.is_of(easypost);
    // A claim would start the wait for its account again.
    if !own && !operation.forsaken {
        return Ok(Next::Nothing);
    }
    let taken = if !own || shipment.refund_decided() {
        Ok(())
    } else {
        shipment.takes(Kind::Void, &operation.request, operation.label.as_deref())
    };
    if own && taken.is_ok() && voided(&operation.request).is_none() {
        return Ok(Next::Left("request-unreadable"));
    }
    let Some(claim) = hold(handler, of, Kind::Void, operation, at).await? else {
        return Ok(Next::Nothing);
    };
    match taken {
        _ if !own => close_unasked(handler, &claim, ACCOUNT_CHANGED, at).await,
        Ok(()) => Ok(Next::Ask(claim)),
        Err(Halt::Refused) => close_unasked(handler, &claim, NOT_TAKEN, at).await,
        Err(Halt::Poisoned) => stop(handler, of, Halt::Poisoned, MISMATCH).await,
    }
}

/// Closes a claimed void that the carrier is not asked for (`closeUnasked`).
async fn close_unasked<'a>(
    handler: &Handler<'_>,
    claim: &Claim<'_>,
    why: &str,
    at: &str,
) -> Result<Next<'a>, Error> {
    let to = Move {
        why: Some(why),
        completed: Some(at),
        ..Move::to(FAILED)
    };
    let closed = go(handler, claim, &claim.operation.status, to, at).await?;
    Ok(if closed { Next::Done } else { Next::Nothing })
}

/// Claims an operation as it was read. None when another request has it, or moved it.
async fn hold<'a>(
    handler: &Handler<'_>,
    of: &'a Locator,
    kind: Kind,
    mut operation: Operation,
    at: &str,
) -> Result<Option<Claim<'a>>, Error> {
    let claim = handler.prepare(CLAIM).await?;
    let (generation, status) = (&operation.generation, &operation.status);
    let rows = handler
        .query(
            &claim,
            &[
                &of.operation,
                &of.tenant,
                generation,
                status,
                &at,
                &CLAIM_SECONDS,
            ],
        )
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let token = row.try_get(0).map_err(|_| Error::State)?;
    operation.generation += 1;
    Ok(Some(Claim {
        of,
        kind,
        operation,
        token,
    }))
}

/// Asks the carrier, once, and stores what it answered before anything else is done with
/// it. A purchase that is certain to have bought nothing is closed, and so is one whose
/// label has not the insurance asked for. After any other error a label may have been
/// bought or voided all the same, so the operation is never asked for like this again.
async fn ask<'a>(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    mut claim: Claim<'a>,
) -> Result<Next<'a>, Fault> {
    let answer = match claim.kind {
        Kind::Purchase => purchase(easypost, &claim.operation).await,
        Kind::Void if claim.operation.status == AMBIGUOUS => {
            return ask_again(steps, easypost, claim).await;
        }
        Kind::Void => void(easypost, &claim.operation).await,
        Kind::Unused => return give_back(steps, easypost, claim).await,
    };
    let at = now()?;
    let answer = match answer {
        Ok(answer) => answer.at(claim.kind, &at),
        Err(Lost::Unbought(closed)) => {
            let closing = async |handler: &mut Handler<'_>| {
                close(handler, &claim, INVOKING, &closed, &at).await
            };
            return Ok(persist(steps, closing).await?);
        }
        Err(Lost::Uninsured(bought)) => {
            let giving = async |handler: &mut Handler<'_>| {
                give_up(handler, &claim, INVOKING, &bought, &at).await
            };
            return match persist(steps, giving).await? {
                Next::Nothing => Err(Fault::Failed("answer-unrecorded".into())),
                next => Ok(next),
            };
        }
        Err(Lost::Unknown(code)) => {
            let to = Move {
                invoked: Some(true),
                why: Some(UNKNOWN),
                ..Move::to(AMBIGUOUS)
            };
            let storing =
                async |handler: &mut Handler<'_>| go(handler, &claim, INVOKING, to, &at).await;
            persist(steps, storing).await?;
            return Err(Fault::Failed(code));
        }
    };
    let storing =
        async |handler: &mut Handler<'_>| keep(handler, &claim, INVOKING, &answer, &at).await;
    if !persist(steps, storing).await? {
        return Err(Fault::Failed("answer-unrecorded".into()));
    }
    claim.answered(answer);
    Ok(Next::Record(claim))
}

/// How the refund of a claimed void's label stands. The carrier is asked for it only when
/// it says that nobody has yet. Without an answer the void stays as it was for a later
/// pass, which asks for nothing twice.
async fn refunded(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    claim: &Claim<'_>,
    shipment: &str,
) -> Result<Refund, Fault> {
    let error = match easypost.refund(shipment).await {
        Ok(refund) => return Ok(refund),
        Err(error) => error,
    };
    let Claim {
        of,
        token,
        operation,
        ..
    } = claim;
    let held = (&*of.operation, &*of.tenant, &**token, operation.generation);
    release(steps, held, &now()?).await?;
    Err(Fault::Failed(error.code()))
}

/// Finds out what became of a seller's void whose answer never came, and stores that as
/// its answer (the second half of `settleUnknownVoid`).
async fn ask_again<'a>(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    mut claim: Claim<'a>,
) -> Result<Next<'a>, Fault> {
    let ids = voided(&claim.operation.request)
        .ok_or_else(|| Fault::Failed("request-unreadable".into()))?;
    let refund = refunded(steps, easypost, &claim, &ids[0]).await?;
    let at = now()?;
    let (name, mode) = &claim.operation.account;
    let result = json!({
        "providerName": name,
        "providerMode": mode,
        "refundReference": refund.reference,
        "refundStatus": refund.status.as_str(),
    });
    let answer = Answer { ids, result }.at(Kind::Void, &at);
    let storing =
        async |handler: &mut Handler<'_>| keep(handler, &claim, AMBIGUOUS, &answer, &at).await;
    // Another request, or the carrier's own message, settled it meanwhile.
    if !persist(steps, storing).await? {
        return Ok(Next::Nothing);
    }
    claim.answered(answer);
    Ok(Next::Record(claim))
}

/// Asks the carrier to take back a label nobody used, and records what it said (the
/// second half of `settleUnusedLabelVoid`).
async fn give_back<'a>(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    claim: Claim<'a>,
) -> Result<Next<'a>, Fault> {
    let operation = &claim.operation;
    let label =
        Sold::read(&operation.request).ok_or_else(|| Fault::Failed("request-unreadable".into()))?;
    let refund = refunded(steps, easypost, &claim, label.shipment).await?;
    let at = now()?;
    let refused = refund.status == RefundStatus::Rejected;
    let result = js::stringify(&json!({
        "refundStatus": refund.status.as_str(),
        "refundReference": refund.reference,
        "voidedAt": at,
    }));
    let to = Move {
        invoked: Some(true),
        result: Some(&result),
        why: refused.then_some(REJECTED),
        completed: Some(&at),
        ..Move::to(if refused { FAILED } else { APPLIED })
    };
    let storing =
        async |handler: &mut Handler<'_>| go(handler, &claim, &operation.status, to, &at).await;
    Ok(if persist(steps, storing).await? {
        Next::Done
    } else {
        Next::Nothing
    })
}

/// Finds out what became of a purchase whose answer never came, by the label the carrier
/// sold under its key (`settleUnknownPurchase`). It buys nothing. A label is stored as the
/// answer, or given back at once when it has not the insurance asked for. None closes the
/// purchase once it is overdue.
async fn look<'a>(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    of: &'a Locator,
    operation: Operation,
) -> Result<Next<'a>, Fault> {
    let key = operation.key.as_deref().unwrap_or_default();
    let insurance = operation.request.get("insuranceAmount");
    let found = easypost
        .recovered(key, insurance.and_then(Value::as_str))
        .await
        .map_err(|e| Fault::Failed(e.code()))?;
    if (found == Found::Nothing && !operation.overdue) || steps.elapsed() > LOOKED {
        return Ok(Next::Nothing);
    }
    let at = now()?;
    let settled = steps.on(FULFILLMENT, async |handler: &mut Handler<'_>| {
        let held = hold(handler, of, Kind::Purchase, operation, &at).await?;
        let Some(mut claim) = held else {
            return Ok(Next::Nothing);
        };
        let label = match found {
            Found::Label(label) => label,
            Found::Uninsured(bought) => {
                return give_up(handler, &claim, AMBIGUOUS, &bought, &at).await;
            }
            Found::Nothing => {
                let closed = Closed {
                    reason: NOT_PURCHASED,
                    code: NOT_PURCHASED_CODE,
                    message: NOT_PURCHASED_WORDS.into(),
                };
                return close(handler, &claim, AMBIGUOUS, &closed, &at).await;
            }
        };
        let answer = sold(label).at(Kind::Purchase, &at);
        if !keep(handler, &claim, AMBIGUOUS, &answer, &at).await? {
            return Ok(Next::Nothing);
        }
        claim.answered(answer);
        Ok(Next::Record(claim))
    });
    Ok(settled.await?)
}

/// Stores what came of asking the carrier, which nobody can ask again. An attempt that
/// the database refused, for a lock held too long as much as anything, changed nothing
/// and is repeated for as long as the pass has time for one. One whose end is not
/// confirmed ends the pass.
async fn persist<T>(
    steps: &mut Steps<'_>,
    write: impl AsyncFn(&mut Handler<'_>) -> Result<T, Error>,
) -> Result<T, Error> {
    let last = PostageOperations::SCHEDULE.pass_timeout - STORING - AGAIN - MARGIN;
    loop {
        let stored = steps.settle(FULFILLMENT, &write).await;
        if !matches!(stored, Err(Error::Database)) || steps.elapsed() > last {
            return stored;
        }
        tokio::time::sleep(AGAIN).await;
    }
}

/// Stores the carrier's answer with its operation. False when the claim lapsed.
async fn keep(
    handler: &Handler<'_>,
    claim: &Claim<'_>,
    from: &str,
    answer: &Answer,
    at: &str,
) -> Result<bool, Error> {
    let text = js::stringify(&answer.result);
    let to = Move {
        invoked: Some(true),
        ids: answer.ids.each_ref().map(|id| Some(id.as_str())),
        result: Some(&text),
        ..Move::to(SUCCEEDED)
    };
    go(handler, claim, from, to, at).await
}

/// Closes a purchase that is certain to have bought nothing, so that the shipment can have
/// another, and leaves the reason on the shipment (`closeUnboughtPurchase`).
async fn close<'a>(
    handler: &mut Handler<'_>,
    claim: &Claim<'a>,
    from: &str,
    closed: &Closed,
    at: &str,
) -> Result<Next<'a>, Error> {
    let to = Move {
        invoked: Some(false),
        why: Some(closed.reason),
        completed: Some(at),
        ..Move::to(FAILED)
    };
    // First, so nothing is recorded under a claim that lapsed.
    if !go(handler, claim, from, to, at).await? {
        return Ok(Next::Nothing);
    }
    let said = [closed.code, &closed.message];
    explain(handler, claim, said, at, Next::Done).await
}

/// Ends a purchase whose label came without the insurance asked for, so that the shipment
/// can have another (`giveBackUninsuredLabel`, but for asking for the void). Nobody uses
/// the label: the statement that closes the purchase reserves its void, and the reason is
/// left on the shipment with it. Nothing when the claim lapsed.
async fn give_up<'a>(
    handler: &mut Handler<'_>,
    claim: &Claim<'a>,
    from: &str,
    bought: &Bought,
    at: &str,
) -> Result<Next<'a>, Error> {
    let sold = Sold {
        shipment: &bought.shipment_id,
        label: &bought.label_id,
        tracking: bought.tracking.as_deref(),
    };
    let Some(void) = void_unused(handler, claim, [from, UNINSURED], sold, at).await? else {
        return Ok(Next::Nothing);
    };
    let said = [UNINSURED_CODE, UNINSURED_WORDS];
    explain(handler, claim, said, at, Next::Uninsured(void)).await
}

/// Leaves on the shipment why a closed purchase gave it no label, as a code and in words
/// for the seller, and goes on to `next`. A shipment that no longer waits for a label has
/// no use for that.
async fn explain<'a>(
    handler: &mut Handler<'_>,
    claim: &Claim<'a>,
    [code, message]: [&str; 2],
    at: &str,
    next: Next<'a>,
) -> Result<Next<'a>, Error> {
    let Claim { of, operation, .. } = claim;
    let loaded = match load(handler, of, operation).await? {
        Ok(loaded) => loaded,
        Err(halt) => return stop(handler, of, halt, "shipment-unreadable").await,
    };
    let (name, mode) = &operation.account;
    let failed = loaded
        .shipment
        .purchase_failed([name, mode], code, message, at);
    if let Ok((kind, payload)) = failed {
        let context = context(of, operation);
        let events = [Decided { kind, payload }];
        handler
            .append(&context, &stream(&of.shipment), loaded.version, &events)
            .await?;
    }
    Ok(next)
}

/// Why a purchase that bought nothing is closed.
struct Closed {
    reason: &'static str,
    /// For the shipment.
    code: &'static str,
    message: String,
}

/// Why there is no answer to store.
enum Lost {
    /// The purchase failed before a label was asked for.
    Unbought(Closed),
    /// The label has not the insurance asked for.
    Uninsured(Bought),
    /// A label may have been bought or voided all the same.
    Unknown(String),
}

impl From<Refusal> for Lost {
    fn from(refusal: Refusal) -> Self {
        Self::Unbought(Closed {
            reason: BEFORE_BUYING,
            code: refusal.name,
            message: refusal.message,
        })
    }
}

/// What the carrier answered, as the incumbent stores it.
struct Answer {
    /// Its shipment, label and tracking number.
    ids: [String; 3],
    result: Value,
}

impl Answer {
    /// The answer with the time it came.
    fn at(mut self, kind: Kind, at: &str) -> Self {
        let when = match kind {
            Kind::Purchase => "purchasedAt",
            Kind::Void | Kind::Unused => "voidedAt",
        };
        self.result[when] = at.into();
        self
    }
}

async fn purchase(easypost: &EasyPost, operation: &Operation) -> Result<Answer, Lost> {
    let key = operation.key.as_deref().unwrap_or_default();
    let Some(order) = Order::read(key, &operation.request) else {
        return Err(Refusal::unread().into());
    };
    match easypost.purchase(&order).await {
        Ok(label) => Ok(sold(label)),
        Err(Unsold::Nothing(refusal)) => Err(refusal.into()),
        Err(Unsold::Uninsured(bought)) => Err(Lost::Uninsured(bought)),
        Err(Unsold::Unknown(error)) => Err(Lost::Unknown(error.code())),
    }
}

fn sold(label: Label) -> Answer {
    let result = json!({
        "providerName": PROVIDER,
        "providerMode": label.mode.as_str(),
        "providerShipmentId": label.shipment_id,
        "providerLabelId": label.label_id,
        "providerRateId": label.rate_id,
        "carrierName": label.carrier,
        "serviceLevel": label.service,
        "labelReference": label.label_id,
        "labelDocumentUrl": label.document_url,
        "trackingIdentifier": label.tracking,
        "publicTrackingUrl": label.tracking_url,
        "postageAmountCents": label.amount_cents,
        "postageCurrency": label.currency,
    });
    let ids = [label.shipment_id, label.label_id, label.tracking];
    Answer { ids, result }
}

/// The shipment, label and tracking number a seller's void names.
fn voided(request: &Value) -> Option<[String; 3]> {
    let named = |field: &str| request.get(field)?.as_str().map(str::to_owned);
    Some([
        named("providerShipmentId")?,
        named("providerLabelId")?,
        named("trackingIdentifier")?,
    ])
}

async fn void(easypost: &EasyPost, operation: &Operation) -> Result<Answer, Lost> {
    let ids =
        voided(&operation.request).ok_or_else(|| Lost::Unknown("request-unreadable".into()))?;
    let voided = easypost.void(&ids[0]).await;
    let voided = voided.map_err(|e| Lost::Unknown(e.code()))?;
    let result = json!({
        "providerName": PROVIDER,
        "providerMode": voided.mode.as_str(),
        "refundReference": voided.reference,
        "refundStatus": voided.status,
    });
    Ok(Answer { ids, result })
}

/// Records a stored answer on the shipment and applies the operation with it
/// (`finalizeAuthoritativePostageOperation`), or does neither. A label the shipment has
/// no use for is not recorded: its purchase is closed and its void reserved.
async fn record<'a>(
    handler: &mut Handler<'_>,
    claim: &Claim<'a>,
    at: &str,
) -> Result<Next<'a>, Error> {
    let Claim { of, operation, .. } = claim;
    let loaded = match load(handler, of, operation).await? {
        Ok(loaded) => loaded,
        Err(halt) => return stop(handler, of, halt, "shipment-unreadable").await,
    };
    let answer = operation.answer.as_ref().filter(|of| of.is_object());
    let Some(answer) = answer else {
        return stop(handler, of, Halt::Poisoned, MISMATCH).await;
    };
    let (shipment, request) = (&loaded.shipment, &operation.request);
    let decided = match claim.kind {
        Kind::Purchase => match shipment.attach(request, answer) {
            Ok(None) => {
                let sold = Sold::read(answer).ok_or(Error::State)?;
                let void = void_unused(handler, claim, [SUCCEEDED, NOT_NEEDED], sold, at).await?;
                return Ok(void.map_or(Next::Nothing, Next::Unused));
            }
            Ok(Some((events, bought))) => Ok((events, Some(bought))),
            Err(halt) => Err(halt),
        },
        // One an older worker had voided the general way.
        Kind::Unused => Ok((Vec::new(), Some(at.to_owned()))),
        Kind::Void => {
            let voided = answer.get("voidedAt").and_then(Value::as_str);
            shipment
                .void(request, operation.label.as_deref(), answer)
                .map(|events| (events, voided.map(str::to_owned)))
        }
    };
    let (events, completed) = match decided {
        Ok(decided) => decided,
        Err(halt) => return stop(handler, of, halt, "shipment-refused").await,
    };
    let to = Move {
        completed: completed.as_deref(),
        ..Move::to(APPLIED)
    };
    // First, so nothing is recorded under a claim that lapsed.
    if !go(handler, claim, SUCCEEDED, to, at).await? {
        return Ok(Next::Nothing);
    }
    let events: Vec<Decided> = events
        .into_iter()
        .map(|(kind, payload)| Decided { kind, payload })
        .collect();
    let context = context(of, operation);
    handler
        .append(&context, &stream(&of.shipment), loaded.version, &events)
        .await?;
    Ok(Next::Done)
}

/// Closes a purchase whose label nobody is to use, by the status it is in and why, and
/// reserves the one void that label can have. None when the claim lapsed, or that void was
/// there before.
async fn void_unused(
    handler: &Handler<'_>,
    claim: &Claim<'_>,
    [from, why]: [&str; 2],
    sold: Sold<'_>,
    at: &str,
) -> Result<Option<Locator>, Error> {
    let Claim { of, operation, .. } = claim;
    let request = js::stringify(&json!({
        "purchaseOperationId": of.operation,
        "providerShipmentId": sold.shipment,
        "providerLabelId": sold.label,
        "trackingIdentifier": sold.tracking,
    }));
    let reserve = handler.prepare(VOID_UNUSED).await?;
    let rows = handler
        .query(
            &reserve,
            &[
                &of.operation,
                &of.tenant,
                &claim.token,
                &operation.generation,
                &at,
                &sold.shipment,
                &sold.label,
                &sold.tracking,
                &request,
                &from,
                &why,
            ],
        )
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(Locator {
        operation: row.try_get(0).map_err(|_| Error::State)?,
        tenant: of.tenant.clone(),
        shipment: of.shipment.clone(),
        unknown: false,
    }))
}

fn context(of: &Locator, operation: &Operation) -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: ACTOR.into(),
            for_account_id: operation.seller.clone(),
            tenant_id: of.tenant.clone(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

async fn find(handler: &Handler<'_>, of: &Locator) -> Result<Option<Operation>, Error> {
    let find = handler.prepare(FIND).await?;
    let rows = handler
        .query(&find, &[&of.operation, &of.tenant, &of.shipment])
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
    let maybe = |at: usize| row.try_get(at).map_err(|_| Error::State);
    Ok(Some(Operation {
        kind: text(0)?,
        seller: text(1)?,
        status: text(2)?,
        generation: row.try_get(3).map_err(|_| Error::State)?,
        account: (text(4)?, text(5)?),
        key: maybe(6)?,
        label: maybe(7)?,
        request: row.try_get(8).map_err(|_| Error::State)?,
        answer: row.try_get(9).map_err(|_| Error::State)?,
        overdue: row.try_get(10).map_err(|_| Error::State)?,
        forsaken: row.try_get(11).map_err(|_| Error::State)?,
    }))
}

struct Loaded {
    shipment: Shipment,
    version: i64,
}

/// The operation's shipment, whose whole history has the operation's tenant and whose
/// seller is the operation's.
async fn load(
    handler: &Handler<'_>,
    of: &Locator,
    operation: &Operation,
) -> Result<Result<Loaded, Halt>, Error> {
    let stream = stream(&of.shipment);
    let history = handler.target_stream(&stream).await?;
    let shipment = match Shipment::fold(&history) {
        Ok(shipment) => shipment,
        Err(halt) => return Ok(Err(halt)),
    };
    let Some(last) = history.last() else {
        return Ok(Err(Halt::Poisoned));
    };
    match one_tenant(handler, &context(of, operation), &stream, &history).await {
        Err(Error::Handler) => return Ok(Err(Halt::Poisoned)),
        other => other?,
    }
    if !shipment.sold_by(&operation.seller) {
        return Ok(Err(Halt::Poisoned));
    }
    let version = last.version;
    Ok(Ok(Loaded { shipment, version }))
}

/// Ends an operation's turn. Records that contradict each other also set the shipment's
/// tenant binding aside, which keeps every later pass away from it.
async fn stop<'a>(
    handler: &Handler<'_>,
    of: &Locator,
    halt: Halt,
    refused: &'static str,
) -> Result<Next<'a>, Error> {
    if halt == Halt::Refused {
        return Ok(Next::Left(refused));
    }
    let quarantine = handler.prepare(QUARANTINE).await?;
    handler
        .execute(&quarantine, &[&of.shipment, &of.tenant, &MISMATCH])
        .await?;
    Ok(Next::Left(MISMATCH))
}

/// Where a claimed operation goes, and what is stored with it. None keeps what is there.
#[derive(Clone, Copy)]
pub(super) struct Move<'a> {
    pub to: &'static str,
    pub invoked: Option<bool>,
    /// Its shipment, label and tracking number.
    pub ids: [Option<&'a str>; 3],
    pub result: Option<&'a str>,
    pub why: Option<&'a str>,
    pub completed: Option<&'a str>,
}

impl Move<'_> {
    pub fn to(to: &'static str) -> Self {
        Self {
            to,
            invoked: None,
            ids: [None; 3],
            result: None,
            why: None,
            completed: None,
        }
    }
}

/// False when the claim lapsed.
async fn go(
    handler: &Handler<'_>,
    claim: &Claim<'_>,
    from: &str,
    to: Move<'_>,
    at: &str,
) -> Result<bool, Error> {
    let Claim {
        of,
        operation,
        token,
        ..
    } = claim;
    let held = (&*of.operation, &*of.tenant, &**token, operation.generation);
    shift(handler, held, from, to, at).await
}

/// Moves an operation by its ID, its tenant, its claim's token and its generation. False
/// when the claim lapsed.
pub(super) async fn shift(
    handler: &Handler<'_>,
    (operation, tenant, token, generation): (&str, &str, &str, i32),
    from: &str,
    to: Move<'_>,
    at: &str,
) -> Result<bool, Error> {
    let statement = handler.prepare(MOVE).await?;
    let [shipment, label, tracking] = to.ids;
    let moved = handler
        .execute(
            &statement,
            &[
                &operation,
                &tenant,
                &token,
                &generation,
                &at,
                &to.to,
                &to.invoked,
                &shipment,
                &label,
                &tracking,
                &to.result,
                &to.why,
                &to.completed,
                &from,
            ],
        )
        .await?;
    Ok(moved == 1)
}
