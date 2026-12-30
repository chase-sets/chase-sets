use crate::{PROVIDER, Request};
use chase_sets_easypost::{EasyPost, Mode, RefundStatus};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Handler,
        append::{Context, Decided, now},
        job::Schedule,
        steps::{Fault, Steps, Tally, run_steps_fenced},
    },
};
use chase_sets_settlement_fulfillment_source_runner::{postgres::stopped, wallet};
use serde_json::{Value, json};
use std::{num::NonZeroU32, time::Duration};

pub(crate) mod purchases;
pub(crate) mod shipments;

pub use purchases::{LabelPurchases, run_label_purchases};
pub use shipments::{PostageOperations, run_postage_operations};

const FULFILLMENT: &str = "fulfillment";
const SETTLEMENT: &str = "settlement";
/// The context this job opens beyond its own, for the wallets.
pub const FURTHER: &[&str] = &[SETTLEMENT];

/// The incumbent's `voidSweepLimit`.
const BATCH: i64 = 100;
/// No item starts later in a pass than this, so one whose every request takes its
/// longest leaves the pass five seconds to record it. A pass cut off before that is
/// safe to repeat: the next reads the refund that stands.
pub(crate) const STARTING: Duration = Duration::from_secs(10);
/// How often a wallet is read again when something else moved it. The incumbent's
/// `WALLET_MAX_COMMIT_ATTEMPTS`.
pub(crate) const WALLET_TRIES: u32 = 5;

/// Follows channel label voids. Public so the host's registry reads its schedule.
pub struct LabelVoids;

impl LabelVoids {
    pub const SCHEDULE: Schedule = Schedule {
        name: "fulfillment.postage-label-void-reconciliation",
        target: FULFILLMENT,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

const RESERVED: &str = "reserved";
const SUCCEEDED: &str = "provider-succeeded";
const APPLIED: &str = "effect-applied";
const FAILED: &str = "failed-safe";
/// Why a void the carrier refused is closed.
pub(crate) const REJECTED: &str = "provider-refund-rejected";

/// `listOpenChannelLabelVoids`, of what this job reads.
pub(crate) const OPEN_VOIDS: &str = "SELECT operation_id, tenant_id, seller_account_id, subject_id, status, lifecycle_generation, request_json
      FROM fulfillment_postage_label_operations
      WHERE subject_kind = 'channel-fulfillment-record' AND operation_kind = 'void-label'
        AND provider_name = $1 AND provider_mode = $2
        AND ((status = 'reserved' AND updated_at < now() - interval '5 minutes')
          OR (status = 'provider-succeeded' AND updated_at < now() - interval '6 hours'))
      ORDER BY updated_at, operation_id LIMIT $3";
/// `claimReservedPostageOperation` and `claimPostageOperationForFinalization`, for as
/// many seconds as the last parameter says.
pub(crate) const CLAIM: &str = "UPDATE fulfillment_postage_label_operations
     SET claim_token = gen_random_uuid()::text,
         lifecycle_generation = lifecycle_generation + 1,
         claim_expires_at = $5::text::timestamptz + $6::integer * interval '1 second',
         updated_at = $5::text::timestamptz
     WHERE operation_id = $1 AND tenant_id = $2 AND lifecycle_generation = $3
       AND status = $4
       AND (claim_token IS NULL OR claim_expires_at <= $5::text::timestamptz)
     RETURNING claim_token";
/// How long a void is claimed for. The incumbent's `leaseMs`.
pub(crate) const CLAIM_SECONDS: i32 = 60;
/// `releasePostageOperationClaim`, with the worker's time, as every other statement here
/// has it.
pub(crate) const RELEASE: &str = "UPDATE fulfillment_postage_label_operations
     SET claim_token = NULL, claim_expires_at = NULL, updated_at = $5::text::timestamptz
     WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3 AND lifecycle_generation = $4";
/// `transitionPostageOperation` for a void the carrier answered.
pub(crate) const TRANSITION: &str = "UPDATE fulfillment_postage_label_operations
     SET status = $6,
         provider_invoked = true,
         provider_result_json = $7::text::jsonb,
         closed_reason = COALESCE($8, closed_reason),
         completed_at = COALESCE($9::text::timestamptz, completed_at),
         updated_at = $5::text::timestamptz
     WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3
       AND lifecycle_generation = $4 AND claim_expires_at > $5::text::timestamptz AND status = $10";
/// What `closeGivenUpLabel` closes with the void: the label's purchase and the holds of
/// the orders it was combined with.
pub(crate) const CLOSE_PURCHASE: &str = "UPDATE fulfillment_postage_label_operations
     SET status = 'failed-safe', closed_reason = 'label-voided',
         claim_token = NULL, claim_expires_at = NULL, lifecycle_generation = lifecycle_generation + 1,
         completed_at = COALESCE(completed_at, $6::text::timestamptz), updated_at = $6::text::timestamptz
     WHERE tenant_id = $1 AND seller_account_id = $2
       AND subject_kind = 'channel-fulfillment-record' AND operation_kind = 'purchase-usps-label'
       AND ((operation_id = $3 AND status = 'effect-applied')
         OR (subject_id = ANY($4::text[]) AND status IN ('reserved', 'effect-applied')
           AND request_json->>'batch' = $5 AND request_json->>'combinedInto' = $7))";

/// One leased pass of `fulfillment.postage-label-void-reconciliation`. The host names
/// the EasyPost account (`chase_sets_easypost::keep`) and Settlement's database before
/// the first.
///
/// Of the pass it returns, `due` counts the voids it read, `ran` those it was done with
/// for now and `acted` those it closed. `failed` names the operation of each other one.
pub async fn run_label_voids(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let easypost = chase_sets_easypost::kept().ok_or(Error::Session)?;
    let follow = async |steps: &mut Steps<'_>| {
        let mode = easypost.mode().as_str();
        let open = steps
            .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
                let open = handler.prepare(OPEN_VOIDS).await?;
                let rows = handler.query(&open, &[&PROVIDER, &mode, &BATCH]).await?;
                rows.iter()
                    .map(|row| {
                        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
                        Ok(Void {
                            operation: text(0)?,
                            tenant: text(1)?,
                            seller: text(2)?,
                            subject: text(3)?,
                            status: text(4)?,
                            generation: row.try_get(5).map_err(|_| Error::State)?,
                            request: row.try_get(6).map_err(|_| Error::State)?,
                        })
                    })
                    .collect::<Result<Vec<_>, Error>>()
            })
            .await?;
        let mut done = Tally::of(open.len());
        for void in open {
            if steps.elapsed() >= STARTING {
                break;
            }
            let operation = void.operation.clone();
            done.count(&operation, settle(steps, easypost, void).await)?;
        }
        Ok(done.into())
    };
    run_steps_fenced(
        &LabelVoids::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        follow,
    )
    .await
}

/// A void that is not settled.
struct Void {
    operation: String,
    tenant: String,
    seller: String,
    /// The first order in the label's package.
    subject: String,
    status: String,
    generation: i32,
    request: Value,
}

/// A void nobody else may settle until its claim lapses.
struct Claim {
    void: Void,
    token: String,
}

/// How far a claimed void came.
enum Came {
    /// It is closed.
    Closed,
    /// The carrier has yet to decide, so it is looked at again later.
    Waits,
    /// Its claim lapsed before the answer was recorded. The next try reads the same one.
    Lapsed,
}

/// Takes one void as far as the carrier's answer allows (`settleVoid`). True when that
/// closed it.
async fn settle(steps: &mut Steps<'_>, easypost: &EasyPost, void: Void) -> Result<bool, Fault> {
    let at = now()?;
    let token = steps
        .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let claim = handler.prepare(CLAIM).await?;
            let of: (&str, &str, &str) = (&void.operation, &void.tenant, &void.status);
            let rows = handler
                .query(
                    &claim,
                    &[&of.0, &of.1, &void.generation, &of.2, &at, &CLAIM_SECONDS],
                )
                .await?;
            rows.first()
                .map(|row| row.try_get::<_, String>(0).map_err(|_| Error::State))
                .transpose()
        })
        .await?;
    // Someone else follows it: the seller asked again, or it is settled.
    let Some(token) = token else {
        return Ok(false);
    };
    let void = Void {
        generation: void.generation + 1,
        ..void
    };
    let claim = Claim { void, token };
    let came = follow(steps, easypost, &claim).await;
    if matches!(came, Ok(Came::Waits) | Err(Fault::Failed(_))) {
        let Claim { void, token } = &claim;
        let held = (&*void.operation, &*void.tenant, &**token, void.generation);
        release(steps, held, &now()?).await?;
    }
    Ok(matches!(came?, Came::Closed))
}

async fn follow(steps: &mut Steps<'_>, easypost: &EasyPost, claim: &Claim) -> Result<Came, Fault> {
    let void = &claim.void;
    let request =
        Request::read(&void.request).ok_or_else(|| Fault::Failed("request-unreadable".into()))?;
    let refund = easypost.refund(&request.shipment).await;
    let refund = refund.map_err(|error| Fault::Failed(error.code()))?;
    let at = now()?;
    let answer = js::stringify(&json!({
        "status": refund.status.as_str(),
        "refundReference": refund.reference,
    }));
    let refused = refund.status == RefundStatus::Rejected;
    let real = easypost.mode() == Mode::Production;
    // The carrier's first answer gives the label up, whatever becomes of its money. A
    // real one it refuses stays usable, unless the seller agreed to lose its postage.
    let gives_up = void.status == RESERVED && (!refused || !real || request.without_refund);
    if refused || gives_up {
        let recorded = steps
            .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
                let to = if refused {
                    (FAILED, Some(REJECTED), Some(at.as_str()))
                } else {
                    (SUCCEEDED, None, None)
                };
                let moved = transition(handler, claim, &void.status, to, &answer, &at).await?;
                if moved && gives_up {
                    let combined = request.records.get(1..).unwrap_or_default();
                    let close = handler.prepare(CLOSE_PURCHASE).await?;
                    handler
                        .execute(
                            &close,
                            &[
                                &void.tenant,
                                &void.seller,
                                &request.purchase,
                                &combined,
                                &request.batch,
                                &at,
                                &void.subject,
                            ],
                        )
                        .await?;
                }
                Ok(moved)
            })
            .await?;
        if !recorded {
            return Ok(Came::Lapsed);
        }
        if refused {
            return Ok(Came::Closed);
        }
    }
    // A test label cost nothing.
    if real {
        if refund.status != RefundStatus::Refunded {
            return Ok(Came::Waits);
        }
        credit(steps, &void.seller, &request, &at).await?;
    }
    let closed = steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let to = (APPLIED, None, Some(at.as_str()));
            transition(handler, claim, SUCCEEDED, to, &answer, &at).await
        })
        .await?;
    Ok(if closed { Came::Closed } else { Came::Lapsed })
}

/// Gives the postage back to the wallet that paid it. An entry has the purchase's name,
/// so doing this again records nothing.
async fn credit(
    steps: &mut Steps<'_>,
    seller: &str,
    request: &Request,
    at: &str,
) -> Result<(), Fault> {
    let stream = wallet::stream(seller);
    let context = Context {
        audit: Audit {
            performed_by_user_id: request.user.clone(),
            for_account_id: seller.to_owned(),
            tenant_id: request.tenant.clone(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    };
    let mut tries = 1;
    loop {
        let credited = steps
            .settle(SETTLEMENT, async |handler: &mut Handler<'_>| {
                let history = handler.target_stream(&stream).await?;
                let events: Vec<Decided> = request
                    .give_back(&history, at)
                    .map_err(stopped)?
                    .into_iter()
                    .map(|(kind, payload)| Decided { kind, payload })
                    .collect();
                let loaded = i64::try_from(history.len()).map_err(|_| Error::State)?;
                handler.append(&context, &stream, loaded, &events).await
            })
            .await;
        match credited {
            // Something else moved the wallet, or its commit is not confirmed.
            Err(Error::Database) if tries < WALLET_TRIES => tries += 1,
            Err(Error::Handler | Error::State) => {
                return Err(Fault::Failed("wallet-refused".into()));
            }
            Err(_) => return Err(Fault::Failed("wallet-unavailable".into())),
            Ok(()) => return Ok(()),
        }
    }
}

/// Moves a claimed void from `from` to a status, with why it is closed and when. False
/// when the claim lapsed.
async fn transition(
    handler: &Handler<'_>,
    claim: &Claim,
    from: &str,
    (to, why, completed): (&str, Option<&str>, Option<&str>),
    answer: &str,
    at: &str,
) -> Result<bool, Error> {
    let transition = handler.prepare(TRANSITION).await?;
    let Claim { void, token } = claim;
    let moved = handler
        .execute(
            &transition,
            &[
                &void.operation,
                &void.tenant,
                token,
                &void.generation,
                &at,
                &to,
                &answer,
                &why,
                &completed,
                &from,
            ],
        )
        .await?;
    Ok(moved == 1)
}

/// Gives up the claim on an operation: its ID, its tenant, the claim's token and its
/// generation. One that stays claimed lapses by itself, so only what ends the pass is an
/// error.
async fn release(
    steps: &mut Steps<'_>,
    (operation, tenant, token, generation): (&str, &str, &str, i32),
    at: &str,
) -> Result<(), Fault> {
    let released = steps.settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
        let release = handler.prepare(RELEASE).await?;
        handler
            .execute(&release, &[&operation, &tenant, &token, &generation, &at])
            .await
            .map(drop)
    });
    match released.await.map_err(Fault::from) {
        Err(Fault::Ends(error)) => Err(Fault::Ends(error)),
        Ok(()) | Err(Fault::Failed(_)) => Ok(()),
    }
}
