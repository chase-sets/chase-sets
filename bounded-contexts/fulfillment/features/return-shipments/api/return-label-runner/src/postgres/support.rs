//! `fulfillment.support-return-labels`: the return labels that support cases ask for and
//! the voids of cancelled ones.
use super::{
    ACCOUNT_CHANGED, Bought, FULFILLMENT, PROVIDER_SUCCEEDED, Reserve, Sold, VOID_FAILED,
    VOID_REJECTED, begins_void, fail, failed, record, refused, stream, succeed, void_key,
};
use crate::{
    Event, PROVIDER, Return,
    support::{
        CANCELLED, CONFLICT, Case, Directive, ENDED, LEFT_OVER, PROVIDER_ERROR, REJECTED, Source,
        UNLINKED, UNSUPPORTED, marks, remedy_id, return_id,
    },
};
use chase_sets_easypost::{EasyPost, Error as Carrier, OTHER_MODE, Order, RefundStatus, Unsold};
use chase_sets_projection_runner::postgres::{
    Audit, Endpoint, Error, Handler,
    append::{Context, Decided, now},
    job::Schedule,
    steps::{Fault, Steps, Tally, run_steps_fenced},
    sweeps::Done,
};
use serde_json::Value;
use std::{
    num::NonZeroU32,
    time::{Duration, Instant},
};

/// The incumbent's `limit`.
const BATCH: usize = 10;
/// No work is claimed later in a pass than this.
pub(crate) const STARTING: Duration = Duration::from_secs(3);
/// The carrier is asked nothing later than this, so that what it answers is still
/// recorded before the pass ends.
pub(crate) const ASKING: Duration = Duration::from_secs(5);

/// Buys and voids the labels of support cases. Public so the host's registry reads its
/// schedule.
pub struct SupportLabels;

impl SupportLabels {
    pub const SCHEDULE: Schedule = Schedule {
        name: "fulfillment.support-return-labels",
        target: FULFILLMENT,
        statement_seconds: NonZeroU32::new(2).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(65),
    };
}

/// `claimSupportReturnLabelWork`, with the two deadlines that count from the resolution.
pub(crate) const CLAIM: &str = r#"WITH due AS (
       SELECT work.support_request_id, work.operation
       FROM fulfillment_support_return_label_work work
       WHERE work.due_at <= now()
         AND (work.operation = 'issue' OR NOT EXISTS (
           SELECT 1 FROM fulfillment_support_return_label_work issue
           WHERE issue.support_request_id = work.support_request_id
             AND issue.operation = 'issue'
             AND issue.due_at IS NOT NULL
         ))
       ORDER BY work.due_at, work.support_request_id, work.operation
       LIMIT 1
       FOR UPDATE OF work SKIP LOCKED
     )
     UPDATE fulfillment_support_return_label_work work
     SET attempts = work.attempts + 1, due_at = now() + interval '5 minutes'
     FROM due
     WHERE work.support_request_id = due.support_request_id AND work.operation = due.operation
     RETURNING work.support_request_id, work.operation, work.attempts, work.flow_type,
       to_char(work.resolved_at AT TIME ZONE 'UTC' + interval '14 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       to_char(work.resolved_at AT TIME ZONE 'UTC' + interval '30 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       work.context_json"#;
/// `finishSupportReturnLabelWork`
pub(crate) const FINISH: &str = "UPDATE fulfillment_support_return_label_work SET due_at = NULL
     WHERE support_request_id = $1 AND operation = $2 AND attempts = $3";
/// `postponeSupportReturnLabelWork`
pub(crate) const POSTPONE: &str =
    "UPDATE fulfillment_support_return_label_work SET due_at = now() + make_interval(mins => $4)
     WHERE support_request_id = $1 AND operation = $2 AND attempts = $3";
/// `loadSupportReturnLabelSource`, with the remedy that `loadReturnShipmentLinkageSource`
/// reads. The rest of what that reads, this statement has matched already.
pub(crate) const SOURCE: &str = "SELECT source.order_id,
            source.affected_order_line_ids,
            shipment.shipment_id,
            shipment.seller_account_id,
            shipment.shipping_destination_snapshot,
            shipment.shipping_origin_snapshot,
            shipment.shipping_plan_snapshot,
            remedy.support_request_id,
            remedy.return_directive
     FROM fulfillment_support_return_sources source
     JOIN fulfillment_shipment_pages shipment ON shipment.order_id = source.order_id
     LEFT JOIN fulfillment_support_return_remedy_sources remedy ON remedy.remedy_id = $2
     WHERE source.support_request_id = $1
       AND NOT EXISTS (
         SELECT 1
         FROM jsonb_array_elements_text(source.affected_order_line_ids) affected(line_id)
         WHERE NOT EXISTS (
           SELECT 1 FROM fulfillment_shipment_line_pages line
           WHERE line.shipment_id = shipment.shipment_id
             AND line.order_line_id = affected.line_id
         )
       )
     ORDER BY shipment.created_at ASC, shipment.shipment_id ASC
     LIMIT 1";
const STANDING: &str = "SELECT status, error_message
     FROM fulfillment_return_shipment_label_operations WHERE operation_key = $1";
/// `recordReturnShipmentLabelOperationUnanswered`
pub(crate) const UNANSWERED: &str = "UPDATE fulfillment_return_shipment_label_operations
     SET error_message = $2
     WHERE operation_key = $1
       AND status = 'pending'";

const NOT_PURCHASED: &str = "The return label could not be purchased.";
const UNASKABLE: &str = "The return's addresses or package cannot be sent to the carrier.";
const TOO_LATE: &str = "too-late-to-ask";

/// One leased pass of `fulfillment.support-return-labels`. It buys labels. The host names
/// the EasyPost account (`chase_sets_easypost::keep`) before the first.
///
/// Of the pass it returns, `due` counts the work it claimed, `ran` the work it was done
/// with or left to an earlier try, and `acted` the labels it bought or voided. `failed`
/// names each other one: some are refused for good and the rest are tried again.
pub async fn run_support_labels(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let easypost = chase_sets_easypost::kept().ok_or(Error::Session)?;
    let follow = async |steps: &mut Steps<'_>| {
        let mut came = Vec::new();
        while came.len() < BATCH && steps.elapsed() < STARTING {
            let Some(work) = steps.on(FULFILLMENT, claim).await? else {
                break;
            };
            let settled = match settle(steps, easypost, &work).await {
                Err(Fault::Ends(error)) => return Err(error),
                settled => settled,
            };
            came.push((format!("{}:{}", work.support, work.operation), settled));
        }
        let mut done = Tally::of(came.len());
        for (item, settled) in came {
            done.count(&item, settled)?;
        }
        Ok(done.into())
    };
    let schedule = &SupportLabels::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, follow).await
}

/// Work this pass holds until its claim lapses.
struct Work {
    support: String,
    operation: String,
    /// Tells this claim from a later one.
    attempts: i32,
    flow: Option<String>,
    ship_by: Option<String>,
    return_by: Option<String>,
    context: Value,
}

async fn claim(handler: &mut Handler<'_>) -> Result<Option<Work>, Error> {
    let claim = handler.prepare(CLAIM).await?;
    let rows = handler.query(&claim, &[]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
    let maybe = |at: usize| row.try_get(at).map_err(|_| Error::State);
    Ok(Some(Work {
        support: text(0)?,
        operation: text(1)?,
        attempts: row.try_get(2).map_err(|_| Error::State)?,
        flow: maybe(3)?,
        ship_by: maybe(4)?,
        return_by: maybe(5)?,
        context: row.try_get(6).map_err(|_| Error::State)?,
    }))
}

/// How work ended that is not tried again by this claim.
enum End {
    /// Whether a label was bought or voided.
    Settled(bool),
    /// For good, for a reason that is short and safe to log.
    Refused(String),
}

/// What is left to do after the first transaction.
enum Next<T> {
    Ends(End),
    /// Another turn, for a reason like the others.
    Later(&'static str),
    Ask(T),
}

/// Takes one claim as far as it goes, and gives it another turn when it failed.
async fn settle(steps: &mut Steps<'_>, easypost: &EasyPost, work: &Work) -> Result<bool, Fault> {
    let came = match context(&work.context) {
        None => Err(Fault::Failed("context-unreadable".into())),
        Some(context) if work.operation == "void" => void(steps, easypost, work, &context).await,
        Some(context) => issue(steps, easypost, work, &context).await,
    };
    match came {
        Ok(End::Settled(acted)) => Ok(acted),
        Ok(End::Refused(code)) => Err(Fault::Failed(code)),
        Err(Fault::Ends(error)) => Err(Fault::Ends(error)),
        Err(Fault::Failed(code)) => {
            // The claim lapses by itself when this is not stored.
            match postpone(steps, work).await.map_err(Fault::from) {
                Err(Fault::Ends(error)) => Err(Fault::Ends(error)),
                _ => Err(Fault::Failed(code)),
            }
        }
    }
}

/// The `EventStoreContext` of the support fact the work was queued for.
pub(crate) fn context(stored: &Value) -> Option<Context> {
    let of = |at: &str| stored.pointer(at)?.as_str().map(str::to_owned);
    Some(Context {
        audit: Audit {
            performed_by_user_id: of("/audit/performedByUserId")?,
            for_account_id: of("/audit/forAccountId")?,
            tenant_id: of("/tenantId")?,
        },
        trace_id: of("/trace/traceId"),
        span_id: of("/trace/spanId"),
        parent_span_id: of("/trace/parentSpanId"),
        trace_state: of("/trace/traceState"),
    })
}

/// When the carrier can last be asked in this pass.
fn asked_by(steps: &Steps<'_>) -> Instant {
    Instant::now() + ASKING.saturating_sub(steps.elapsed())
}

/// Buys the label of a resolved case once (`issueForResolution`).
async fn issue(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    work: &Work,
    context: &Context,
) -> Result<End, Fault> {
    let case = Case {
        support: &work.support,
        flow: work.flow.as_deref(),
        ship_by: work.ship_by.as_deref(),
        return_by: work.return_by.as_deref(),
    };
    let asked_by = asked_by(steps);
    let next = steps
        .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
            request(handler, easypost, work, &case, context, asked_by).await
        })
        .await?;
    let (directive, order) = match next {
        Next::Ends(end) => return Ok(end),
        Next::Later(code) => return Err(Fault::Failed(code.into())),
        Next::Ask(ask) => ask,
    };
    let bought = easypost.purchase(&order).await;
    let at = now()?;
    let operation = purchase(&directive.return_id);
    let stream = stream(&directive.return_id);
    let label = match bought {
        Ok(label) => label,
        Err(error) => {
            // Any other error leaves the operation open, and the purchase
            // reconciliation finds out whether a label was bought.
            let Some((reason, detail)) = unsold(&error) else {
                let said = unanswered(error.error());
                let kept = steps.settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
                    let unanswered = handler.prepare(UNANSWERED).await?;
                    handler.execute(&unanswered, &[&operation, &said]).await
                });
                // The words are not needed to go on.
                return match kept.await.map_err(Fault::from) {
                    Err(Fault::Ends(error)) => Err(Fault::Ends(error)),
                    _ => Err(Fault::Failed(error.error().code())),
                };
            };
            let mode = easypost.mode().as_str();
            steps
                .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
                    let history = handler.target_stream(&stream).await?;
                    let state = Return::read(&history).map_err(refused)?;
                    failed(handler, &operation, &detail, &at).await?;
                    if state.requested() {
                        let event = directive.failed(reason, &detail, mode, &at);
                        append(handler, context, &stream, history.len(), event).await?;
                    }
                    finish(handler, work).await
                })
                .await?;
            return Ok(End::Refused(error.error().code()));
        }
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
    let names = directive.marks();
    let end = steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let history = handler.target_stream(&stream).await?;
            let state = Return::read(&history).map_err(refused)?;
            let ready = state.requested() || state.labelled();
            if state.requested() {
                let event = state.attach(&marks(&names), &sold, &at).map_err(refused)?;
                append(handler, context, &stream, history.len(), event).await?;
            }
            // A label the return cannot use stays with its purchase, and the purchase
            // reconciliation gives it back.
            if state.requested() || state.knows(&bought) {
                succeed(handler, &operation, &bought, &at).await?;
            } else {
                record(handler, PROVIDER_SUCCEEDED, &operation, &bought, &at).await?;
            }
            finish(handler, work).await?;
            Ok(if ready {
                End::Settled(true)
            } else {
                End::Refused(LEFT_OVER.into())
            })
        })
        .await?;
    Ok(end)
}

/// Records the return a case asks for, and reserves the purchase of its label unless an
/// earlier try did (`ensureRequested` and the first half of `issueReturnLabel`).
async fn request<'a>(
    handler: &mut Handler<'_>,
    easypost: &EasyPost,
    work: &Work,
    case: &'a Case<'a>,
    context: &Context,
    asked_by: Instant,
) -> Result<Next<(Directive<'a>, Order)>, Error> {
    let Some(source) = source(handler, case).await? else {
        return Ok(Next::Later("source-missing"));
    };
    let directive = match Directive::of(case, source) {
        Ok(directive) => directive,
        Err(unready) => return Ok(Next::Later(unready.0)),
    };
    let stream = stream(&directive.return_id);
    let history = handler.target_stream(&stream).await?;
    let mut state = Return::read(&history).map_err(refused)?;
    let mut length = history.len();
    let linked = if state.known() {
        directive.is_of(&state).map_err(refused)?
    } else {
        directive.authorized()
    };
    if !linked {
        return refuse(handler, work, UNLINKED).await;
    }
    let at = now()?;
    if !state.known() {
        let Ok(event) = directive.request(&at) else {
            return refuse(handler, work, CONFLICT).await;
        };
        state = Return::started(&event).map_err(refused)?;
        append(handler, context, &stream, length, event).await?;
        length += 1;
    }
    if state.labelled() {
        finish(handler, work).await?;
        return Ok(Next::Ends(End::Settled(false)));
    }
    if !state.requested() {
        return refuse(handler, work, ENDED).await;
    }
    // The return stands. Nothing is reserved that this pass would not ask for.
    if Instant::now() > asked_by {
        return Ok(Next::Later(TOO_LATE));
    }
    let operation = purchase(&directive.return_id);
    let mode = easypost.mode().as_str();
    let reserve = Reserve {
        operation: &operation,
        kind: "purchase-label",
        return_id: &directive.return_id,
        remedy: &directive.remedy,
        provider: PROVIDER,
        mode,
        request: directive.reservation(),
    };
    if !reserve.pending(handler, &at).await? {
        let (status, message) = standing(handler, &operation).await?;
        return match status.as_str() {
            "succeeded" => {
                finish(handler, work).await?;
                Ok(Next::Ends(End::Settled(false)))
            }
            "failed" => {
                // The purchase reconciliation fails a purchase without telling the return.
                if !state.failed() {
                    let detail = message.as_deref().unwrap_or(NOT_PURCHASED);
                    let event = directive.failed(PROVIDER_ERROR, detail, mode, &at);
                    append(handler, context, &stream, length, event).await?;
                }
                refuse(handler, work, "not-purchased").await
            }
            // An earlier try may have bought it. The claim lapses and the work is taken up
            // again, until the purchase reconciliation has attached that label or failed
            // the purchase.
            _ => Ok(Next::Ends(End::Settled(false))),
        };
    }
    let Some(order) = Order::read(&operation, &directive.order(&state)) else {
        failed(handler, &operation, UNASKABLE, &at).await?;
        let event = directive.failed(REJECTED, UNASKABLE, mode, &at);
        append(handler, context, &stream, length, event).await?;
        return refuse(handler, work, REJECTED).await;
    };
    Ok(Next::Ask((directive, order)))
}

/// Asks for the money back on a cancelled case's label (`voidForCancellation`).
async fn void(
    steps: &mut Steps<'_>,
    easypost: &EasyPost,
    work: &Work,
    context: &Context,
) -> Result<End, Fault> {
    let id = return_id(&work.support).map_err(|unready| Fault::Failed(unready.0.into()))?;
    let stream = stream(&id);
    let operation = void_key(&id);
    let asked_by = asked_by(steps);
    let next = steps
        .on(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let history = handler.target_stream(&stream).await?;
            let state = Return::read(&history).map_err(refused)?;
            let Some(label) = state.bought() else {
                finish(handler, work).await?;
                return Ok(Next::Ends(End::Settled(false)));
            };
            if Instant::now() > asked_by {
                return Ok(Next::Later(TOO_LATE));
            }
            // Another account may be back by the next turn.
            let asks = begins_void(handler, easypost, &state, &id, &label, &now()?).await?;
            Ok(if asks {
                Next::Ask(label)
            } else {
                Next::Later(ACCOUNT_CHANGED)
            })
        })
        .await?;
    let label = match next {
        Next::Ends(end) => return Ok(end),
        Next::Later(code) => return Err(Fault::Failed(code.into())),
        Next::Ask(label) => label,
    };
    let refund = easypost.refund(&label.shipment_id).await;
    let at = now()?;
    let refund = match refund {
        Ok(refund) => refund,
        Err(error) => {
            fail(steps, &operation, VOID_FAILED, &at).await?;
            return Err(Fault::Failed(error.code()));
        }
    };
    let end = steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            // The label still stands: it was used, so its parcel may be on the way.
            if refund.status == RefundStatus::Rejected {
                failed(handler, &operation, VOID_REJECTED, &at).await?;
                finish(handler, work).await?;
                return Ok(End::Refused("refund-refused".into()));
            }
            let history = handler.target_stream(&stream).await?;
            let state = Return::read(&history).map_err(refused)?;
            let voided = state.void(
                &operation,
                CANCELLED,
                refund.status.as_str(),
                refund.reference.as_deref(),
                &at,
            );
            if let Some(event) = voided.map_err(refused)? {
                append(handler, context, &stream, history.len(), event).await?;
            }
            succeed(handler, &operation, &label, &at).await?;
            finish(handler, work).await?;
            Ok(End::Settled(true))
        })
        .await?;
    Ok(end)
}

/// The key of a return's one purchase, for the carrier too.
fn purchase(return_id: &str) -> String {
    format!("return-shipment:{return_id}:purchase-label")
}

/// Why the carrier will sell no label, for the return and for its operation. None once the
/// label itself was asked for, whatever the answer, and when the carrier gave no answer.
pub(crate) fn unsold(error: &Unsold) -> Option<(&'static str, String)> {
    let Unsold::Nothing(refusal) = error else {
        return None;
    };
    match refusal.error {
        Carrier::NoRate => Some((
            UNSUPPORTED,
            "USPS does not offer this service for the return's package.".into(),
        )),
        Carrier::OtherMode => Some((REJECTED, OTHER_MODE.into())),
        // 408 says only that the request took too long.
        Carrier::Refused(status @ 400..=499) if status != 408 => Some((
            PROVIDER_ERROR,
            format!("EasyPost refused the return label (status {status})."),
        )),
        Carrier::Refused(_) | Carrier::Unreachable | Carrier::Unreadable => None,
    }
}

/// What the purchase's own record keeps while its label is looked for
/// (`storablePurchaseFailure`), without the carrier's code, which is not read.
pub(crate) fn unanswered(error: Carrier) -> String {
    match error {
        Carrier::Refused(status) => {
            format!("The postage provider answered HTTP {status}, and no label was found.")
        }
        _ => "The postage provider's answer was lost, and no label was found.".into(),
    }
}

async fn source(handler: &Handler<'_>, case: &Case<'_>) -> Result<Option<Source>, Error> {
    let Ok(remedy) = remedy_id(case.support) else {
        return Ok(None);
    };
    let source = handler.prepare(SOURCE).await?;
    let rows = handler.query(&source, &[&case.support, &remedy]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let text = |at: usize| row.try_get::<_, String>(at).map_err(|_| Error::State);
    let maybe = |at: usize| {
        row.try_get::<_, Option<String>>(at)
            .map_err(|_| Error::State)
    };
    let json = |at: usize| row.try_get::<_, Value>(at).map_err(|_| Error::State);
    Ok(Some(Source {
        order: text(0)?,
        lines: json(1)?,
        shipment: text(2)?,
        seller: text(3)?,
        destination: json(4)?,
        origin: json(5)?,
        plan: row.try_get(6).map_err(|_| Error::State)?,
        remedy: maybe(7)?.zip(maybe(8)?),
    }))
}

async fn standing(
    handler: &Handler<'_>,
    operation: &str,
) -> Result<(String, Option<String>), Error> {
    let standing = handler.prepare(STANDING).await?;
    let rows = handler.query(&standing, &[&operation]).await?;
    let row = rows.first().ok_or(Error::State)?;
    let status = row.try_get(0).map_err(|_| Error::State)?;
    Ok((status, row.try_get(1).map_err(|_| Error::State)?))
}

/// One event on a stream of `length` events, for whoever the support fact names.
async fn append(
    handler: &mut Handler<'_>,
    context: &Context,
    stream: &str,
    length: usize,
    (kind, payload): Event,
) -> Result<(), Error> {
    let loaded = i64::try_from(length).map_err(|_| Error::State)?;
    let events = [Decided { kind, payload }];
    handler.append(context, stream, loaded, &events).await
}

async fn refuse<T>(handler: &Handler<'_>, work: &Work, code: &str) -> Result<Next<T>, Error> {
    finish(handler, work).await?;
    Ok(Next::Ends(End::Refused(code.into())))
}

async fn finish(handler: &Handler<'_>, work: &Work) -> Result<(), Error> {
    let finish = handler.prepare(FINISH).await?;
    handler
        .execute(&finish, &[&work.support, &work.operation, &work.attempts])
        .await
        .map(drop)
}

/// The minutes until another turn: 1, 2, 4 and so on up to 60.
pub(crate) fn wait(attempts: i32) -> i32 {
    2_i32.pow((attempts - 1).clamp(0, 6) as u32).min(60)
}

async fn postpone(steps: &mut Steps<'_>, work: &Work) -> Result<(), Error> {
    steps
        .settle(FULFILLMENT, async |handler: &mut Handler<'_>| {
            let postpone = handler.prepare(POSTPONE).await?;
            let mins = wait(work.attempts);
            handler
                .execute(
                    &postpone,
                    &[&work.support, &work.operation, &work.attempts, &mins],
                )
                .await
                .map(drop)
        })
        .await
}
