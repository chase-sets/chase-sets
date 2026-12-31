//! `fulfillment.channel-label-purchase-reconciliation`: channel order labels and return
//! labels whose purchase no request of the seller's finished. It asks the carrier only what
//! became of a shipment, and never buys.
use super::{
    CLAIM_SECONDS, FULFILLMENT, Void, WALLET_TRIES, release, settle,
    shipments::{EXPIRE, shift},
};
use crate::{
    PROVIDER,
    operation::{CLAIM, Move, UNINSURED},
    purchase::{Confirmation, Funds, Label, Package, Unread, requested_by, void_request},
    text,
};
use chase_sets_easypost::{EasyPost, Mode, RefundStatus, Sold};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Endpoint, Error, Handler,
        append::{Context, Decided, now},
        job::Schedule,
        steps::{Fault, Steps, Tally, run_steps_fenced},
        sweeps::{Done, Failed},
    },
};
use chase_sets_settlement_fulfillment_source_runner::{
    postgres::stopped,
    wallet::{self, Wallet},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    num::NonZeroU32,
    sync::atomic::{AtomicBool, Ordering::Relaxed},
    time::Duration,
};

/// The incumbent's `purchaseSweepLimit`, for each of the two kinds.
const BATCH: i64 = 50;
/// No purchase is started later in a pass than this, nor is a label given back asked about
/// at once. What is left is first at the next pass, or the void job's.
pub(crate) const STARTING: Duration = Duration::from_secs(10);

/// Finishes channel label purchases. Public so the host's registry reads its schedule.
pub struct LabelPurchases;

impl LabelPurchases {
    pub const SCHEDULE: Schedule = Schedule {
        name: "fulfillment.channel-label-purchase-reconciliation",
        target: FULFILLMENT,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// `listUnfinishedChannelLabelPurchases`, of what this job reads.
pub(crate) const OPEN: &str =
    "SELECT operation_id, tenant_id, status, lifecycle_generation FROM fulfillment_postage_label_operations
      WHERE subject_kind = 'channel-fulfillment-record' AND operation_kind = 'purchase-usps-label'
        AND provider_name = $1 AND provider_mode = $2
        AND ((status IN ('provider-succeeded', 'ambiguous') AND updated_at < now() - interval '5 minutes'
              AND (created_at > now() - interval '1 day' OR updated_at < now() - interval '6 hours'))
          OR (status = 'invoking' AND claim_expires_at < now() - interval '5 minutes')
          OR (status = 'reserved' AND closed_reason IS NOT NULL AND updated_at < now() - interval '5 minutes')
          OR (status = 'reserved' AND closed_reason IS NULL AND request_json->>'another' IS NOT NULL
              AND created_at < now() - interval '15 minutes' AND updated_at < now() - interval '5 minutes'
              AND (claim_token IS NULL OR claim_expires_at <= now())))
      ORDER BY updated_at, operation_id LIMIT $3";
/// `listUnfinishedReturnLabelPurchases`, likewise.
pub(crate) const OPEN_RETURNS: &str =
    "SELECT operation_id, tenant_id, status, lifecycle_generation FROM fulfillment_postage_label_operations
      WHERE subject_kind = 'channel-fulfillment-record' AND operation_kind = 'purchase-return-label'
        AND provider_name = $1 AND provider_mode = $2
        AND ((status IN ('provider-succeeded', 'ambiguous') AND updated_at < now() - interval '5 minutes'
              AND (created_at > now() - interval '1 day' OR updated_at < now() - interval '6 hours'))
          OR (status = 'invoking' AND claim_expires_at < now() - interval '5 minutes')
          OR (status = 'reserved' AND updated_at < now() - interval '5 minutes'
              AND (closed_reason IS NOT NULL
                OR (created_at < now() - interval '15 minutes'
                  AND (claim_token IS NULL OR claim_expires_at <= now())))))
      ORDER BY updated_at, operation_id LIMIT $3";
/// A purchase this pass holds. The third parameter is the time. Its key names the batch and
/// the order it was confirmed with (`packageKeyDigest`).
pub(crate) const HELD: &str = r"SELECT operation_kind = 'purchase-return-label', seller_account_id, subject_id,
       closed_reason, provider_shipment_id, request_json, provider_result_json,
       created_at < $3::text::timestamptz - interval '15 minutes',
       created_at < $3::text::timestamptz - interval '1 day',
       COALESCE(key_digest = encode(sha256(convert_to(E'channel-postage-package/v1\n' || (request_json->>'batch')
         || E'\n' || subject_id, 'UTF8')), 'hex'), false)
     FROM fulfillment_postage_label_operations WHERE operation_id = $1 AND tenant_id = $2";
/// A batch's confirmation, and of each of its events whether nothing may start from it any
/// more (`quoteFreshMs`).
pub(crate) const CONFIRMATION: &str =
    "SELECT event_type, payload, tenant_id, performed_by_user_id, for_account_id,
       occurred_at < $2::text::timestamptz - interval '15 minutes'
     FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version";
/// `reserveChannelLabelVoid` for a purchase, which works out the names the incumbent computes
/// beforehand (`channelLabelVoidDigest`, `opaqueProviderKey`).
pub(crate) const VOID: &str = r"WITH digested AS (
       SELECT *, encode(sha256(convert_to(E'channel-postage-void/v1\n' || operation_id, 'UTF8')), 'hex') AS digest
       FROM fulfillment_postage_label_operations WHERE operation_id = $1 AND tenant_id = $2
     ), named AS (
       SELECT *, 'cs_ful_' || translate(rtrim(encode(sha256(convert_to(E'postage-provider/v1\n' || digest, 'UTF8')),
         'base64'), '='), '+/', '-_') AS provider_key FROM digested
     )
     INSERT INTO fulfillment_postage_label_operations (
       operation_key, operation_id, operation_kind, subject_kind, subject_id, tenant_id, seller_account_id,
       key_digest, request_hash, target_key, provider_name, provider_mode, idempotency_key,
       provider_idempotency_key, request_json, status, lifecycle_generation,
       provider_invoked, created_at, updated_at
     ) SELECT 'postage-operation/v1:' || tenant_id || ':' || seller_account_id || ':' || digest,
       'pop_' || gen_random_uuid()::text, 'void-label', subject_kind, subject_id, tenant_id, seller_account_id,
       digest, digest, 'void:' || operation_id, provider_name, provider_mode, provider_key, provider_key,
       $3::text::jsonb, 'reserved', 0, false, $4::text::timestamptz, $4::text::timestamptz
       FROM named WHERE EXISTS (
         SELECT 1 FROM fulfillment_channel_fulfillment_record_tenant_resolutions AS authority
         WHERE authority.channel_fulfillment_record_id = named.subject_id
           AND authority.status = 'resolved'
           AND authority.tenant_id = named.tenant_id
           AND authority.seller_account_id = named.seller_account_id)
     RETURNING operation_id";

/// `batchPrefix`
pub(crate) const CONFIRMATIONS: &str = "fulfillment.channel-postage-batch-";

const RESERVED: &str = "reserved";
const INVOKING: &str = "invoking";
const AMBIGUOUS: &str = "ambiguous";
const SUCCEEDED: &str = "provider-succeeded";
const APPLIED: &str = "effect-applied";
const FAILED: &str = "failed-safe";
/// Why a purchase closes without a charge.
pub(crate) const REFUNDED: &str = "label-refunded-at-provider";
pub(crate) const EXPIRED: &str = "review-expired";
/// Problems an operator is told of, in the incumbent's words.
pub(crate) const UNREADABLE: &str = "confirmation-unreadable";
pub(crate) const NO_LABEL: &str = "label-not-recorded";
pub(crate) const NOT_ASKABLE: &str = "carrier-not-askable";
pub(crate) const UNKNOWN: &str = "outcome-unknown";
pub(crate) const UNDECIDED: &str = "refund-undecided";
pub(crate) const UNHELD: &str = "charged-after-hold-ended";
pub(crate) const UNFINISHED: &str = "close-unfinished";
pub(crate) const GONE: &str = "label-refunded";

/// One leased pass of `fulfillment.channel-label-purchase-reconciliation`. The host names
/// the EasyPost account and Settlement's database before the first.
///
/// Of the pass it returns, `due` counts the purchases it read, `ran` those it was done with
/// for now and `acted` those it closed. `failed` names each other one, and each it was done
/// with that an operator should still know of. One whose label came without the insurance
/// asked for is named with its order, since the platform bears a refund the carrier refuses.
pub async fn run_label_purchases(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let easypost = chase_sets_easypost::kept().ok_or(Error::Session)?;
    let finish = async |steps: &mut Steps<'_>| {
        let mode = easypost.mode().as_str();
        let [labels, returns] = steps
            .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
                let labels = open(handler, OPEN, mode).await?;
                Ok([labels, open(handler, OPEN_RETURNS, mode).await?])
            })
            .await?;
        let mut done = Tally::of(labels.len() + returns.len());
        let mut told = Vec::new();
        let mut confirmations = HashMap::new();
        let open = carrier_last(alternately(labels, returns), |found| asks(&found.status));
        for found in open {
            if steps.elapsed() >= STARTING {
                break;
            }
            let operation = found.operation.clone();
            let came = follow(steps, easypost, found, &mut confirmations).await;
            if let Ok(Came {
                told: Some((item, code)),
                ..
            }) = &came
            {
                told.push(Failed {
                    item: item.clone(),
                    code: Some((*code).to_owned()),
                });
            }
            done.count(&operation, came.map(|came| came.closed))?;
        }
        let mut done = Done::from(done);
        // The host names no more than the first few.
        told.sort_by_key(|failed| failed.code.as_deref() != Some(UNINSURED));
        done.failed.splice(0..0, told);
        Ok(done)
    };
    let schedule = &LabelPurchases::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, finish).await
}

/// One of each kind in turn, so that neither keeps the other waiting.
pub(crate) fn alternately<T>(first: Vec<T>, second: Vec<T>) -> Vec<T> {
    let mut all = Vec::with_capacity(first.len() + second.len());
    let (mut first, mut second) = (first.into_iter(), second.into_iter());
    loop {
        let (one, other) = (first.next(), second.next());
        if one.is_none() && other.is_none() {
            return all;
        }
        all.extend(one.into_iter().chain(other));
    }
}

/// The others first, so that a carrier that does not answer keeps none of them waiting.
pub(crate) fn carrier_last<T>(all: Vec<T>, asks: impl Fn(&T) -> bool) -> Vec<T> {
    let (asking, mut first): (Vec<T>, Vec<T>) = all.into_iter().partition(asks);
    first.extend(asking);
    first
}

/// Whether only the carrier knows what became of a purchase that stands so.
pub(crate) fn asks(status: &str) -> bool {
    matches!(status, INVOKING | AMBIGUOUS)
}

/// A purchase that is not finished.
struct Found {
    operation: String,
    tenant: String,
    status: String,
    generation: i32,
}

async fn open(handler: &Handler<'_>, sql: &'static str, mode: &str) -> Result<Vec<Found>, Error> {
    let open = handler.prepare(sql).await?;
    let rows = handler.query(&open, &[&PROVIDER, &mode, &BATCH]).await?;
    rows.iter()
        .map(|row| {
            let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
            Ok(Found {
                operation: text(0)?,
                tenant: text(1)?,
                status: text(2)?,
                generation: row.try_get(3).map_err(|_| Error::State)?,
            })
        })
        .collect()
}

/// A purchase nobody else may finish until its claim lapses, as it was once claimed.
struct Claim {
    of: Found,
    token: String,
    is_return: bool,
    seller: String,
    /// The package's first order.
    subject: String,
    /// Why it began to close.
    why: Option<String>,
    shipment: Option<String>,
    request: Value,
    label: Option<Value>,
    /// It was made too long ago to start.
    expired: bool,
    /// Nobody has known for a day what became of it.
    old: bool,
    /// With a test key nothing was ever held or charged, so the wallet is left alone
    /// (`createTestModeLabelFunding`).
    is_free: bool,
    /// Its key is that of its batch and its order.
    is_named: bool,
    /// A move found that this claim had lapsed, so there is nothing left to give up.
    has_lapsed: AtomicBool,
}

impl Claim {
    fn held(&self) -> (&str, &str, &str, i32) {
        let Found {
            operation,
            tenant,
            generation,
            ..
        } = &self.of;
        (operation, tenant, &self.token, *generation)
    }
}

/// How far a purchase came that is done with for now.
struct Came {
    /// It is closed, with or without a charge.
    closed: bool,
    /// What an operator should know of it, and under which name.
    told: Option<(String, &'static str)>,
}

impl Came {
    const WAITS: Self = Self {
        closed: false,
        told: None,
    };

    fn telling(self, claim: &Claim, problem: Option<&'static str>) -> Self {
        Self {
            told: problem.map(|code| (claim.of.operation.clone(), code)),
            ..self
        }
    }
}

/// Who pays for a purchase, and for what.
struct Confirmed {
    package: Package,
    tenant: String,
    user: String,
    expired: bool,
}

/// A batch's confirmation and who made it.
struct Whole {
    of: Confirmation,
    tenant: String,
    user: String,
    seller: String,
    expired: bool,
}

type Confirmations = HashMap<String, Result<Whole, Unread>>;

/// Takes one purchase as far as it goes without buying (`followPurchase`).
async fn follow(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    found: Found,
    confirmations: &mut Confirmations,
) -> Result<Came, Fault> {
    // A request of the seller's holds it now, or finished it since it was listed.
    let is_free = easypost.mode() == Mode::Test;
    let Some(claim) = take(steps, found, is_free).await? else {
        return Ok(Came::WAITS);
    };
    let came = finish(steps, easypost, &claim, confirmations).await;
    // Claiming it moved it to the back of the list, so one that cannot be finished never
    // keeps the job from the purchases after it.
    if let Ok(Came { closed: false, .. }) | Err(Fault::Failed(_)) = &came
        && !claim.has_lapsed.load(Relaxed)
    {
        release(steps, claim.held(), &now()?).await?;
    }
    came
}

async fn take(steps: &mut Steps<'_>, found: Found, is_free: bool) -> Result<Option<Claim>, Fault> {
    let at = now()?;
    let taken = steps
        .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let (operation, tenant) = (&found.operation, &found.tenant);
            let mut status = found.status.as_str();
            if status == INVOKING {
                // Its request stopped answering long ago.
                let expire = handler.prepare(EXPIRE).await?;
                let lapsed = handler.execute(&expire, &[operation, tenant, &at]).await?;
                if lapsed == 0 {
                    return Ok(None);
                }
                status = AMBIGUOUS;
            }
            let claim = handler.prepare(CLAIM).await?;
            let rows = handler
                .query(
                    &claim,
                    &[
                        operation,
                        tenant,
                        &found.generation,
                        &status,
                        &at,
                        &CLAIM_SECONDS,
                    ],
                )
                .await?;
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            let token: String = row.try_get(0).map_err(|_| Error::State)?;
            let held = handler.prepare(HELD).await?;
            let rows = handler.query(&held, &[operation, tenant, &at]).await?;
            let row = rows.first().ok_or(Error::State)?;
            let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
            let own = |at: usize| row.try_get(at).map_err(|_| Error::State);
            let is = |at: usize| row.try_get(at).map_err(|_| Error::State);
            Ok(Some(Claim {
                of: Found {
                    operation: operation.clone(),
                    tenant: tenant.clone(),
                    status: status.to_owned(),
                    generation: found.generation + 1,
                },
                token,
                is_return: is(0)?,
                seller: text(1)?,
                subject: text(2)?,
                why: own(3)?,
                shipment: own(4)?,
                request: row
                    .try_get::<_, Option<Value>>(5)
                    .map_err(|_| Error::State)?
                    .unwrap_or_default(),
                label: row.try_get(6).map_err(|_| Error::State)?,
                expired: is(7)?,
                old: is(8)?,
                is_free,
                is_named: is(9)?,
                has_lapsed: AtomicBool::new(false),
            }))
        })
        .await?;
    Ok(taken)
}

async fn finish(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    claim: &Claim,
    confirmations: &mut Confirmations,
) -> Result<Came, Fault> {
    let left = |problem: &str| Fault::Failed(problem.into());
    let payer = confirmed(steps, claim, confirmations).await?;
    if claim.of.status == RESERVED {
        let expired = payer.expired.then_some(EXPIRED);
        return match claim.why.as_deref().or(expired) {
            Some(why) => close_unbought(steps, claim, &payer, RESERVED, why).await,
            // The seller can still buy it, or drop it.
            None => Ok(Came::WAITS),
        };
    }
    if claim.of.status == SUCCEEDED {
        let label = claim.label.as_ref().and_then(Label::read);
        let label = label.ok_or_else(|| left(NO_LABEL))?;
        return charge(steps, claim, &payer, &label).await;
    }
    let Some(shipment) = claim.shipment.as_deref().filter(|id| !id.is_empty()) else {
        return Err(left(NOT_ASKABLE));
    };
    let insurance = claim.request.get("insuranceAmount").and_then(Value::as_str);
    let sold = easypost.sold(shipment, insurance).await;
    let Some(sold) = sold.map_err(|error| Fault::Failed(error.code()))? else {
        // A slow purchase may still finish.
        return Ok(Came::WAITS.telling(claim, claim.old.then_some(UNKNOWN)));
    };
    if sold.shipment_id != shipment {
        return Err(left("shipment-mismatch"));
    }
    match sold.refund {
        // Its postage went back, so nobody pays for it.
        Some(RefundStatus::Refunded) => {
            close_unbought(steps, claim, &payer, AMBIGUOUS, REFUNDED).await
        }
        _ if !sold.insured => give_back(steps, easypost, claim, &payer, &sold).await,
        // A charge now would be for a label that may yet be refunded.
        Some(RefundStatus::Submitted) => {
            Ok(Came::WAITS.telling(claim, claim.old.then_some(UNDECIDED)))
        }
        _ => bought(steps, claim, &payer, &sold).await,
    }
}

/// A purchase's package as its seller confirmed it, and who confirmed it
/// (`confirmedPurchase`).
async fn confirmed(
    steps: &mut Steps<'_>,
    claim: &Claim,
    confirmations: &mut Confirmations,
) -> Result<Confirmed, Fault> {
    let unreadable = || Fault::Failed(UNREADABLE.into());
    if claim.is_return {
        let package = Package::of_return(&claim.request, &claim.of.tenant);
        let package = package.ok_or_else(unreadable)?;
        let (tenant, user) = requested_by(&claim.request).ok_or_else(unreadable)?;
        return Ok(Confirmed {
            package,
            tenant,
            user,
            expired: claim.expired,
        });
    }
    let batch = text(&claim.request, "batch").ok_or_else(unreadable)?;
    if !confirmations.contains_key(&batch) {
        let read = steps
            .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
                confirmation(handler, &batch).await
            })
            .await?;
        confirmations.insert(batch.clone(), read);
    }
    let whole = match &confirmations[&batch] {
        Ok(whole) if whole.seller == claim.seller => whole,
        Err(Unread::Incomplete) => return Err(Fault::Failed("confirmation-incomplete".into())),
        _ => return Err(unreadable()),
    };
    let own =
        |package: &&Package| package.record == claim.subject && package.tenant == claim.of.tenant;
    let package = whole.of.packages.iter().find(own);
    let package = package
        .filter(|_| claim.is_named && whole.of.batch == batch)
        .ok_or_else(unreadable)?;
    Ok(Confirmed {
        package: package.clone(),
        tenant: whole.tenant.clone(),
        user: whole.user.clone(),
        expired: whole.of.is_another && whole.expired,
    })
}

/// `readConfirmation`
async fn confirmation(handler: &Handler<'_>, batch: &str) -> Result<Result<Whole, Unread>, Error> {
    let statement = handler.prepare(CONFIRMATION).await?;
    let stream = format!("{CONFIRMATIONS}{batch}");
    let rows = handler.query(&statement, &[&stream, &now()?]).await?;
    let events = rows
        .iter()
        .map(|row| {
            let kind = row.try_get(0).map_err(|_| Error::State)?;
            Ok((kind, row.try_get(1).map_err(|_| Error::State)?))
        })
        .collect::<Result<Vec<(String, Value)>, Error>>()?;
    let (first, of) = match Confirmation::read(&events) {
        Ok(read) => read,
        Err(unread) => return Ok(Err(unread)),
    };
    let text = |at: usize| rows[first].try_get(at).map_err(|_| Error::State);
    Ok(Ok(Whole {
        of,
        tenant: text(2)?,
        user: text(3)?,
        seller: text(4)?,
        expired: rows[first].try_get(5).map_err(|_| Error::State)?,
    }))
}

/// Closes a purchase that nobody pays for, returning its money first (`closeUnbought`). The
/// reason is recorded before that, so from then on any request only finishes closing it.
async fn close_unbought(
    steps: &mut Steps<'_>,
    claim: &Claim,
    payer: &Confirmed,
    from: &str,
    why: &str,
) -> Result<Came, Fault> {
    let unfinished = || Fault::Failed(UNFINISHED.into());
    let closing = Move {
        // A label the carrier sold was asked for, whatever becomes of it.
        invoked: (why != UNINSURED).then_some(false),
        why: Some(why),
        ..Move::to(RESERVED)
    };
    if !step(steps, claim, from, closing).await? {
        return Err(unfinished());
    }
    match pay(steps, claim, payer, None).await {
        Err(Fault::Failed(_)) => return Err(unfinished()),
        paid => paid?,
    };
    let at = now()?;
    let closed = Move {
        why: Some(why),
        completed: Some(&at),
        ..Move::to(FAILED)
    };
    if !step(steps, claim, RESERVED, closed).await? {
        return Err(unfinished());
    }
    let came = Came {
        closed: true,
        told: None,
    };
    Ok(came.telling(claim, (why == REFUNDED).then_some(GONE)))
}

/// Records the label a shipment has as this purchase's and charges it (`recordBought`).
async fn bought(
    steps: &mut Steps<'_>,
    claim: &Claim,
    payer: &Confirmed,
    sold: &Sold,
) -> Result<Came, Fault> {
    let label = json!({
        "providerName": PROVIDER,
        "providerMode": sold.mode.as_str(),
        "providerShipmentId": sold.shipment_id,
        "providerLabelId": sold.label_id,
        "carrierName": sold.carrier,
        "serviceLevel": sold.service,
        "labelDocumentUrl": sold.document_url,
        "trackingIdentifier": sold.tracking,
        "publicTrackingUrl": sold.tracking_url,
        "postageAmountCents": sold.amount_cents,
        "postageCurrency": sold.currency,
        "purchasedAt": now()?,
    });
    let result = js::stringify(&label);
    let tracking = sold.tracking.as_deref().filter(|_| payer.package.is_parcel);
    let recorded = Move {
        invoked: Some(true),
        ids: [Some(&sold.shipment_id), Some(&sold.label_id), tracking],
        result: Some(&result),
        ..Move::to(SUCCEEDED)
    };
    if !step(steps, claim, AMBIGUOUS, recorded).await? {
        return Ok(Came::WAITS);
    }
    let label = Label::read(&label).ok_or(Error::State)?;
    charge(steps, claim, payer, &label).await
}

/// Charges a bought label and closes its purchase (`finalize`).
async fn charge(
    steps: &mut Steps<'_>,
    claim: &Claim,
    payer: &Confirmed,
    label: &Label,
) -> Result<Came, Fault> {
    let unheld = pay(steps, claim, payer, Some(label)).await?;
    let applied = Move {
        completed: Some(&label.at),
        ..Move::to(APPLIED)
    };
    let closed = step(steps, claim, SUCCEEDED, applied).await?;
    let came = Came { closed, told: None };
    Ok(came.telling(claim, unheld.then_some(UNHELD)))
}

/// Gives back a label that came without the insurance asked for (`giveBackUninsured`). Its
/// void is recorded with the reason the purchase closes for, before the hold goes back, so
/// wherever this stops the two jobs finish both.
async fn give_back(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    claim: &Claim,
    payer: &Confirmed,
    sold: &Sold,
) -> Result<Came, Fault> {
    let at = now()?;
    let Found {
        operation, tenant, ..
    } = &claim.of;
    let batch = claim.request.get("batch").and_then(Value::as_str);
    let request = void_request(
        batch,
        operation,
        &sold.shipment_id,
        &payer.package,
        (&payer.tenant, &payer.user),
    );
    let asked = js::stringify(&request);
    let voided = steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let given_up = Move {
                invoked: Some(true),
                ids: [None, Some(&sold.label_id), None],
                why: Some(UNINSURED),
                ..Move::to(RESERVED)
            };
            if !shift(handler, claim.held(), AMBIGUOUS, given_up, &at).await? {
                return Ok(None);
            }
            // It has none yet: a void needs a label that was bought, or this.
            let void = handler.prepare(VOID).await?;
            let rows = handler
                .query(&void, &[operation, tenant, &asked, &at])
                .await?;
            let row = rows.first().ok_or(Error::Handler)?;
            Ok(Some(row.try_get::<_, String>(0).map_err(|_| Error::State)?))
        })
        .await?;
    let Some(void) = voided else {
        claim.has_lapsed.store(true, Relaxed);
        return Err(Fault::Failed(UNFINISHED.into()));
    };
    let closed = close_unbought(steps, claim, payer, RESERVED, UNINSURED).await;
    if matches!(closed, Err(Fault::Ends(_))) {
        return closed;
    }
    // While the carrier cannot be asked the void stays open, and its own job asks.
    if steps.elapsed() < STARTING {
        let void = Void {
            operation: void,
            tenant: tenant.clone(),
            seller: claim.seller.clone(),
            subject: claim.subject.clone(),
            status: RESERVED.into(),
            generation: 0,
            request,
        };
        if let Err(Fault::Ends(error)) = settle(steps, easypost, void).await {
            return Err(Fault::Ends(error));
        }
    }
    Ok(Came {
        closed: closed.is_ok(),
        told: Some((format!("{}.{operation}", claim.subject), UNINSURED)),
    })
}

/// Moves a claimed purchase in a transaction of its own. False when the claim lapsed.
async fn step(
    steps: &mut Steps<'_>,
    claim: &Claim,
    from: &str,
    to: Move<'_>,
) -> Result<bool, Fault> {
    let at = now()?;
    let moved = steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            shift(handler, claim.held(), from, to, &at).await
        })
        .await?;
    if !moved {
        claim.has_lapsed.store(true, Relaxed);
    }
    Ok(moved)
}

/// Charges a purchase's hold for its label, or returns it for none. An entry has the
/// purchase's name, so doing this again records nothing. True when a charge found no hold
/// left to end.
async fn pay(
    steps: &mut Steps<'_>,
    claim: &Claim,
    payer: &Confirmed,
    label: Option<&Label>,
) -> Result<bool, Fault> {
    if claim.is_free {
        return Ok(false);
    }
    let stream = wallet::stream(&claim.seller);
    let context = Context {
        audit: Audit {
            performed_by_user_id: payer.user.clone(),
            for_account_id: claim.seller.clone(),
            tenant_id: payer.tenant.clone(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    };
    let funds = Funds {
        seller: &claim.seller,
        operation: &claim.of.operation,
        package: &payer.package,
    };
    let mut tries = 1;
    loop {
        let at = now()?;
        let paid = steps
            .settle(super::SETTLEMENT, async |handler: &mut Handler<'_>| {
                let history = handler.target_stream(&stream).await?;
                let wallet = Wallet::fold(&history).map_err(stopped)?;
                let (events, unheld) = match label {
                    Some(label) => funds.settle(&wallet, label, &at),
                    None => funds.release(&wallet, &at).map(|events| (events, false)),
                }
                .map_err(stopped)?;
                let events: Vec<Decided> = events
                    .into_iter()
                    .map(|(kind, payload)| Decided { kind, payload })
                    .collect();
                let loaded = i64::try_from(history.len()).map_err(|_| Error::State)?;
                handler.append(&context, &stream, loaded, &events).await?;
                Ok(unheld)
            })
            .await;
        match paid {
            // Something else moved the wallet, or its commit is not confirmed.
            Err(Error::Database) if tries < WALLET_TRIES => tries += 1,
            Err(Error::Handler | Error::State) => {
                return Err(Fault::Failed("wallet-refused".into()));
            }
            Err(error @ (Error::Lease | Error::Drain)) => return Err(Fault::Ends(error)),
            Err(_) => return Err(Fault::Failed("wallet-unavailable".into())),
            Ok(unheld) => return Ok(unheld),
        }
    }
}
