//! `fulfillment.postage-operation-reconciliation`: a shipment's own label purchases and
//! voids that their request left unfinished.
use super::{CLAIM, FULFILLMENT};
use crate::{
    PROVIDER,
    shipment::{Halt, Kind, Shipment},
};
use chase_sets_easypost::{EasyPost, Label, Order, Refusal, Unsold};
use chase_sets_fulfillment_order_source_runner::{postgres::one_tenant, shipment::stream};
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
/// Nor does a look for the label of an unknown purchase start later than this.
pub(crate) const LOOKING: Duration = Duration::from_secs(10);
/// What a look found is stored no later than this. A pass that is later has a slow
/// database, and leaves it to the next one, which looks again.
pub(crate) const LOOKED: Duration = Duration::from_secs(45);
/// A pass starts to mark nothing as being asked for later than this, so that a slow
/// database spends its time before the carrier is asked and not after.
pub(crate) const ASKING: Duration = Duration::from_secs(5);
/// How long one attempt to store the carrier's answer may take: four round trips, each
/// for as long as a statement may run.
pub(crate) const STORING: Duration = Duration::from_secs(8);
/// How long an attempt that the database refused is left alone.
const AGAIN: Duration = Duration::from_millis(500);
/// What the pass's own limit has already run when its steps begin, and the network's
/// share. The last attempt to store an answer ends by itself and is not cut off.
const MARGIN: Duration = Duration::from_secs(2);
/// How long an operation is claimed for. The incumbent's minute is only a little more
/// than a purchase may take, and a label bought under a lapsed claim is not recorded.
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
         OR (operation.status = 'ambiguous' AND operation.operation_kind = 'purchase-usps-label'
       AND operation.provider_name = $2 AND operation.provider_mode = $3
       AND operation.provider_idempotency_key <> ''))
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
/// `findPostageOperationByLocator`, and whether a purchase whose outcome is unknown is past
/// `unknownPurchaseWaitMs`.
pub(crate) const FIND: &str = "SELECT operation_kind, seller_account_id, status, lifecycle_generation, provider_name,
       provider_mode, provider_idempotency_key, provider_label_id, request_json, provider_result_json,
       operation.updated_at <= now() - interval '30 minutes'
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
/// `expireInvokingPostageOperation`
pub(crate) const EXPIRE: &str = "UPDATE fulfillment_postage_label_operations
     SET status = 'ambiguous', closed_reason = 'invocation-outcome-unknown',
         claim_token = NULL, claim_expires_at = NULL, updated_at = now()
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
/// among them every one it left for an operator.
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
            done.count(&locator.operation, settled)?;
        }
        Ok(done.into())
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
}

/// Takes one operation as far as it goes (`reconcilePostageOperationLocator`). True when
/// that applied or closed it.
async fn settle(steps: &mut Steps<'_>, easypost: &EasyPost, of: &Locator) -> Result<bool, Fault> {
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
    match next {
        Next::Done => Ok(true),
        Next::Left(code) => Err(Fault::Failed(code.into())),
        Next::Nothing | Next::Ask(_) | Next::Look(_) | Next::Record(_) => Ok(false),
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
            .execute(&expire, &[&of.operation, &of.tenant])
            .await?;
        return Ok(match expired {
            0 => Next::Nothing,
            _ => Next::Left(UNKNOWN),
        });
    }
    if operation.status == AMBIGUOUS {
        let named = operation.key.as_deref().is_some_and(|key| !key.is_empty());
        let bought = Kind::named(&operation.kind) == Some(Kind::Purchase);
        return Ok(if named && bought && operation.is_of(easypost) {
            Next::Look(operation)
        } else {
            Next::Nothing
        });
    }
    let reserved = operation.status == RESERVED;
    if !reserved && operation.status != SUCCEEDED {
        return Ok(Next::Nothing);
    }
    let Some(kind) = Kind::named(&operation.kind) else {
        return Ok(Next::Left("operation-unknown"));
    };
    let mut refusal = None;
    if reserved {
        if !operation.is_of(easypost) {
            refusal = Some(ACCOUNT_CHANGED);
        } else {
            let label = operation.label.as_deref();
            match shipment.takes(kind, &operation.request, label) {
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
/// it. A purchase that is certain to have bought nothing is closed. After any other error a
/// label may have been bought or voided all the same, so the operation is never asked for
/// again.
async fn ask<'a>(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    mut claim: Claim<'a>,
) -> Result<Next<'a>, Fault> {
    let answer = match claim.kind {
        Kind::Purchase => purchase(easypost, &claim.operation).await,
        Kind::Void => void(easypost, &claim.operation).await,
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

/// Finds out what became of a purchase whose answer never came, by the label the carrier
/// sold under its key (`settleUnknownPurchase`). It buys nothing. A label is stored as the
/// answer, and none closes the purchase once it is overdue.
async fn look<'a>(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    of: &'a Locator,
    operation: Operation,
) -> Result<Next<'a>, Fault> {
    let key = operation.key.as_deref().unwrap_or_default();
    let insurance = operation.request.get("insuranceAmount");
    let label = easypost
        .recovered(key, insurance.and_then(Value::as_str))
        .await
        .map_err(|e| Fault::Failed(e.code()))?;
    if (label.is_none() && !operation.overdue) || steps.elapsed() > LOOKED {
        return Ok(Next::Nothing);
    }
    let at = now()?;
    let settled = steps.on(FULFILLMENT, async |handler: &mut Handler<'_>| {
        let held = hold(handler, of, Kind::Purchase, operation, &at).await?;
        let Some(mut claim) = held else {
            return Ok(Next::Nothing);
        };
        let Some(label) = label else {
            let closed = Closed {
                reason: NOT_PURCHASED,
                code: NOT_PURCHASED_CODE,
                message: NOT_PURCHASED_WORDS.into(),
            };
            return close(handler, &claim, AMBIGUOUS, &closed, &at).await;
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
        ids: Some(&answer.ids),
        result: Some(&text),
        ..Move::to(SUCCEEDED)
    };
    go(handler, claim, from, to, at).await
}

/// Closes a purchase that is certain to have bought nothing, so that the shipment can have
/// another, and leaves the reason on the shipment (`closeUnboughtPurchase`). One that no
/// longer waits for a label has no use for it.
async fn close<'a>(
    handler: &mut Handler<'_>,
    claim: &Claim<'a>,
    from: &str,
    closed: &Closed,
    at: &str,
) -> Result<Next<'a>, Error> {
    let Claim { of, operation, .. } = claim;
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
    let loaded = match load(handler, of, operation).await? {
        Ok(loaded) => loaded,
        Err(halt) => return stop(handler, of, halt, "shipment-unreadable").await,
    };
    let (name, mode) = &operation.account;
    let failed = loaded
        .shipment
        .purchase_failed([name, mode], closed.code, &closed.message, at);
    if let Ok((kind, payload)) = failed {
        let context = context(of, operation);
        let events = [Decided { kind, payload }];
        handler
            .append(&context, &stream(&of.shipment), loaded.version, &events)
            .await?;
    }
    Ok(Next::Done)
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
            Kind::Void => "voidedAt",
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

async fn void(easypost: &EasyPost, operation: &Operation) -> Result<Answer, Lost> {
    let asked = |field: &str| {
        let text = operation.request.get(field).and_then(Value::as_str);
        text.map(str::to_owned)
            .ok_or_else(|| Lost::Unknown("request-unreadable".into()))
    };
    let ids = [
        asked("providerShipmentId")?,
        asked("providerLabelId")?,
        asked("trackingIdentifier")?,
    ];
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
/// (`finalizeAuthoritativePostageOperation`), or does neither.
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
        Kind::Purchase => shipment
            .attach(request, answer)
            .map(|(events, bought)| (events, Some(bought))),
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
struct Move<'a> {
    to: &'static str,
    invoked: Option<bool>,
    ids: Option<&'a [String; 3]>,
    result: Option<&'a str>,
    why: Option<&'a str>,
    completed: Option<&'a str>,
}

impl Move<'_> {
    fn to(to: &'static str) -> Self {
        Self {
            to,
            invoked: None,
            ids: None,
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
    let statement = handler.prepare(MOVE).await?;
    let id = |index: usize| to.ids.map(|ids| ids[index].as_str());
    let moved = handler
        .execute(
            &statement,
            &[
                &claim.of.operation,
                &claim.of.tenant,
                &claim.token,
                &claim.operation.generation,
                &at,
                &to.to,
                &to.invoked,
                &id(0),
                &id(1),
                &id(2),
                &to.result,
                &to.why,
                &to.completed,
                &from,
            ],
        )
        .await?;
    Ok(moved == 1)
}
