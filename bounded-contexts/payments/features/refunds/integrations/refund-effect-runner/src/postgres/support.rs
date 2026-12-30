//! The refund a support request ends in: at once, once a return is released, or once a
//! remedy releases it.
use super::{
    Captured, Error, Group, Halt, captured_payment,
    delivery::{self, Placeholder, Target, Told},
    first, input, order_behind,
    reserve::{Ask, Outcome, reserve},
    run, stopped, with,
};
use crate::{
    Data, REMEDY_RELEASED, RESOLVED, RETURN_DECIDED, RETURN_DELIVERED, RETURN_DISPUTED,
    RETURN_RELEASED, Statement, Stop, amounts, cents, data, money, optional,
    release::{Held, Release},
    remedy_refund, remedy_run, support_effect, support_refund, text, written,
};
use chase_sets_projection_runner::{
    Fact,
    postgres::{
        Handler,
        append::{Context, now},
    },
};
use serde_json::Value;

/// `refundResolutionTypes`. The refund of a cancelled order is the other group's.
pub const REFUNDING: [&str; 3] = ["full-refund", "partial-refund", RETURN_FOR_REFUND];
/// The one that waits for its return.
const RETURN_FOR_REFUND: &str = "return-for-refund";

/// `insertSkippedSupportRefundEffect`.
const SKIP: &str = "INSERT INTO payments_support_refund_effects (
       support_request_id, refund_effect_id, order_id, payment_id, resolution_type, requested_amount,
       status, failure_message, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, NULL, 'skipped', $6, $7, $7)
     ON CONFLICT (support_request_id) DO UPDATE
     SET payment_id = EXCLUDED.payment_id,
         resolution_type = EXCLUDED.resolution_type,
         requested_amount = NULL,
         status = EXCLUDED.status,
         failure_message = EXCLUDED.failure_message,
         updated_at = EXCLUDED.updated_at
     WHERE payments_support_refund_effects.status = 'awaiting-source'";
/// `claimSupportRefundEffect`.
const CLAIM: &str = "INSERT INTO payments_support_refund_effects (
       support_request_id, refund_effect_id, order_id, payment_id, refund_id, resolution_type,
       requested_amount, status, failure_message, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'processing', NULL, $8, $8)
     ON CONFLICT (support_request_id) DO UPDATE
     SET payment_id = EXCLUDED.payment_id,
         refund_id = COALESCE(payments_support_refund_effects.refund_id, EXCLUDED.refund_id),
         resolution_type = EXCLUDED.resolution_type,
         requested_amount = EXCLUDED.requested_amount,
         status = EXCLUDED.status,
         failure_message = NULL,
         updated_at = EXCLUDED.updated_at
     WHERE payments_support_refund_effects.status IN ('failed', 'awaiting-source')
     RETURNING support_request_id, refund_id";
/// `insertPendingReturnRefundEffect`: the refund that waits, then the postage of a label
/// that is ready already.
const PENDING: &str = "INSERT INTO payments_support_refund_effects (
       support_request_id, refund_effect_id, order_id, payment_id, resolution_type, requested_amount,
       status, failure_message, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, 'return-for-refund', $5, 'awaiting-return', NULL, $6, $6)
     ON CONFLICT (support_request_id) DO UPDATE
     SET payment_id = EXCLUDED.payment_id,
         resolution_type = EXCLUDED.resolution_type,
         requested_amount = EXCLUDED.requested_amount,
         status = EXCLUDED.status,
         failure_message = NULL,
         updated_at = EXCLUDED.updated_at
     WHERE payments_support_refund_effects.status = 'awaiting-source'";
const POSTAGE: &str = "UPDATE payments_support_refund_effects effect
     SET return_shipping_deduction_amount = source.postage_amount,
         updated_at = GREATEST(effect.updated_at, source.updated_at)
     FROM payments_return_label_sources source
     WHERE effect.support_request_id = $1
       AND source.support_request_id = effect.support_request_id
       AND source.cost_payer = 'buyer'
       AND source.label_status = 'ready'";
/// `claimReturnRefundRelease`.
const CLAIM_RETURN: &str = "UPDATE payments_support_refund_effects
     SET refund_id = COALESCE(refund_id, $2),
         status = 'processing',
         failure_message = NULL,
         updated_at = $3
     WHERE support_request_id = $1
       AND status IN ('return-received', 'return-condition-disputed')
     RETURNING refund_id";
/// `claimRemedyRefundRelease`.
const CLAIM_REMEDY: &str = "UPDATE payments_support_refund_effects
     SET refund_id = COALESCE(refund_id, $2),
         status = 'processing',
         failure_message = NULL,
         updated_at = $3
     WHERE support_request_id = $1
       AND payment_id IS NOT NULL
       AND status NOT IN ('processing', 'refund-requested', 'skipped', 'manual-review')
     RETURNING order_id, payment_id, refund_id";
/// `markRemedyRefundManualReview`.
const REVIEW: &str = "UPDATE payments_support_refund_effects
     SET status = 'manual-review',
         failure_message = $2,
         updated_at = $3
     WHERE support_request_id = $1
       AND status NOT IN ('refund-requested', 'processing')";
/// `recordPaymentReconciliationRun`, which `recordRemedyRefundNotMade` tells an operator with.
const NOT_MADE: &str = "INSERT INTO payments_reconciliation_runs (
       reconciliation_run_id,
       kind,
       checked_count,
       attention_count,
       status,
       summary,
       started_at,
       completed_at
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
     ON CONFLICT (reconciliation_run_id) DO NOTHING";
const FAILED: &str = "UPDATE payments_support_refund_effects
     SET status = 'failed',
         failure_message = $2,
         updated_at = $3
     WHERE support_request_id = $1";
const SKIPPED: &str = "UPDATE payments_support_refund_effects
     SET status = 'skipped',
         failure_message = $2,
         updated_at = $3
     WHERE support_request_id = $1";
/// What a reserved refund leaves its claimed effect as (`issueClaimedRefund`).
const NOT_REFUNDABLE: &str = "UPDATE payments_support_refund_effects
     SET status = 'skipped',
         failure_message = $2,
         updated_at = $3
     WHERE support_request_id = $1
       AND status = 'processing'";
const PARKED: &str = "UPDATE payments_support_refund_effects
     SET status = 'manual-review',
         payment_id = $2,
         refund_id = $3,
         requested_amount = $4,
         failure_message = $5,
         updated_at = $6
     WHERE support_request_id = $1
       AND status = 'processing'";
const RESERVED: &str = "UPDATE payments_support_refund_effects
     SET payment_id = $2,
         refund_id = $3,
         requested_amount = $4,
         updated_at = $5
     WHERE support_request_id = $1
       AND status = 'processing'";
const REQUESTED: &str = "UPDATE payments_support_refund_effects
     SET payment_id = $2,
         refund_id = $3,
         requested_amount = $4,
         status = 'refund-requested',
         failure_message = NULL,
         updated_at = $5
     WHERE support_request_id = $1";
const EFFECT: &str = "SELECT order_id, payment_id, status, refund_id
     FROM payments_support_refund_effects
     WHERE support_request_id = $1";
const RETURNING: &str = "SELECT requested_amount::text AS requested_amount,
            return_shipping_deduction_amount::text AS return_shipping_deduction_amount,
            resolution_type
     FROM payments_support_refund_effects
     WHERE support_request_id = $1
       AND status IN ('return-received', 'return-condition-disputed')";
const DELIVERED: &str = "UPDATE payments_support_refund_effects
     SET status = 'return-received',
         return_delivered_at = $2,
         refund_release_due_at = $3,
         updated_at = $2
     WHERE support_request_id = $1
       AND status = 'awaiting-return'";
const DISPUTED: &str = "UPDATE payments_support_refund_effects
     SET status = 'return-condition-disputed',
         return_condition_disputed_at = $2,
         updated_at = $2
     WHERE support_request_id = $1
       AND status = 'return-received'";
/// Support decided that a return is not refunded.
const DECLINED: &str = "UPDATE payments_support_refund_effects
     SET status = 'declined',
         failure_message = NULL,
         updated_at = $2
     WHERE support_request_id = $1
       AND status IN ('return-received', 'return-condition-disputed')";
/// It decided on a refund and named no amount for it.
const UNDECIDED: &str = "UPDATE payments_support_refund_effects
     SET status = 'manual-review',
         failure_message = $2,
         updated_at = $3
     WHERE support_request_id = $1
       AND status IN ('return-received', 'return-condition-disputed')";

/// `data.resolution`, and its type when that refunds the buyer.
fn resolution(data: &Data) -> Result<Option<(&Data, &str)>, Stop> {
    let resolution = data.get("resolution").and_then(Value::as_object);
    let resolution = resolution.ok_or(Stop::Data)?;
    let of = text(resolution, "resolutionType")?;
    Ok(REFUNDING.contains(&of).then_some((resolution, of)))
}

pub async fn apply(handler: &mut Handler<'_>, fact: &Fact) -> Result<(), Error> {
    let data = data(fact).map_err(stopped)?;
    let (key, placeholder) = match &*fact.kind {
        RESOLVED => {
            // A resolution that refunds nothing records no effect, so it is never kept.
            let Some((_, of)) = resolution(data).map_err(stopped)? else {
                return Ok(());
            };
            let own = |field| text(data, field).map_err(stopped);
            let placeholder = Placeholder {
                order: own("orderId")?,
                resolution: of,
            };
            (own("supportRequestId")?.to_owned(), Some(placeholder))
        }
        // A release that is not valid fails here, before it is decided or kept.
        REMEDY_RELEASED => (Release::read(data).map_err(stopped)?.request, None),
        // supportRequestIdOf throws where this is None.
        _ => {
            let request = data.get("supportRequestId").and_then(Value::as_str);
            (request.ok_or(Error::Handler)?.to_owned(), None)
        }
    };
    let target = Target {
        group: Group::Support,
        key: &key,
        placeholder,
    };
    delivery::deliver(handler, target, fact).await
}

pub async fn decide(handler: &mut Handler<'_>, told: &Told) -> Result<(), Halt> {
    let data = told.data.as_object().ok_or(Stop::Data)?;
    let context = &told.context;
    match &*told.kind {
        RESOLVED => resolved(handler, data, context).await,
        REMEDY_RELEASED => remedy(handler, &Release::read(data)?, context).await,
        RETURN_RELEASED => {
            let return_ = Returned {
                request: text(data, "supportRequestId")?,
                order: text(data, "orderId")?,
                at: text(data, "releasedAt")?,
                decided: None,
            };
            returned(handler, &return_, context).await
        }
        RETURN_DECIDED => decided(handler, data, context).await,
        RETURN_DELIVERED => {
            let own = |field| text(data, field);
            let request = own("supportRequestId")?;
            let values = [
                request,
                own("deliveredAt")?,
                own("returnRefundReleaseDueAt")?,
            ];
            run(handler, &with(DELIVERED, values)).await?;
            Ok(())
        }
        RETURN_DISPUTED => {
            let values = [text(data, "supportRequestId")?, text(data, "disputedAt")?];
            run(handler, &with(DISPUTED, values)).await?;
            Ok(())
        }
        _ => Err(Error::State.into()),
    }
}

/// `readOrderForSupportRefund`: the captured payment and what is left to refund of the order,
/// or None when no capture is recorded for it.
async fn order(handler: &Handler<'_>, order: &str) -> Result<Option<(Captured, i64)>, Halt> {
    let read = input(handler, order).await?;
    let buyer = read.as_ref().map(|read| &*read.buyer);
    let Some(captured) = captured_payment(handler, order, buyer).await? else {
        return Ok(None);
    };
    let read = read.ok_or_else(|| order_behind(order, "the creation"))?;
    let left = amounts::remaining(&captured.caps, &captured.refunded, order, read.total)?;
    Ok(Some((captured, left)))
}

async fn resolved(handler: &mut Handler<'_>, data: &Data, context: &Context) -> Result<(), Halt> {
    let Some((resolution, of)) = resolution(data)? else {
        return Ok(());
    };
    let (request, id) = (text(data, "supportRequestId")?, text(data, "orderId")?);
    let at = text(resolution, "resolvedAt")?;
    let effect = support_effect(request);
    let skip = |payment: Option<&str>, words: &str| Statement {
        sql: SKIP,
        values: vec![
            Some(request.to_owned()),
            Some(effect.clone()),
            Some(id.to_owned()),
            payment.map(str::to_owned),
            Some(of.to_owned()),
            Some(words.to_owned()),
            Some(at.to_owned()),
        ],
    };
    let Some((captured, left)) = order(handler, id).await? else {
        let words = "Captured payment was not found for support refund.";
        run(handler, &skip(None, words)).await?;
        return Ok(());
    };
    let payment = &*captured.payment;
    let named = optional(resolution, "refundAmount")?;
    let named = named.map(|named| cents(named).ok_or(Stop::Poison));
    let Some(amount) = asked(of, named.transpose()?, left) else {
        let words = "Support resolution did not include a refundable amount.";
        run(handler, &skip(Some(payment), words)).await?;
        return Ok(());
    };
    if amount <= 0 {
        let words = "Order has no remaining refundable amount.";
        run(handler, &skip(Some(payment), words)).await?;
        return Ok(());
    }
    let written = money(amount)?;
    if of == RETURN_FOR_REFUND {
        // Nothing is refunded yet: the return's release does that.
        let values = [request, &effect, id, payment, &written, at];
        run(handler, &with(PENDING, values)).await?;
        run(handler, &with(POSTAGE, [request])).await?;
        return Ok(());
    }
    let refund = support_refund(request)?;
    let values = [request, &effect, id, payment, &refund, of, &written, at];
    let claimed = first(handler, &with(CLAIM, values)).await?;
    let Some(claimed) = claimed.filter(|row| !row["refund_id"].is_null()) else {
        return Ok(());
    };
    let reason = format!("Support {request}: {}", text(resolution, "summary")?);
    let ask = Ask {
        refund: text(&claimed, "refund_id")?,
        payment,
        order: id,
        cents: amount,
        reason: &reason,
        release: None,
        capped: true,
    };
    issue(handler, request, &ask, context).await
}

/// What a decision of the type `of` refunds when it says `named` and `left` is left of the
/// order, or None when it asks for nothing. What is left can be more than the order's total,
/// because it includes the order's part of the checkout fee.
fn asked(of: &str, named: Option<i64>, left: i64) -> Option<i64> {
    match named {
        None => (of != "partial-refund").then_some(left),
        Some(named) => (named > 0).then_some(named.min(left)),
    }
}

/// `recordRemedyRefundNotMade`: a support request gets one refund, and a remedy has its own
/// amount and its own split, so it is never taken for another refund. An operator is told
/// once, whatever reason a later delivery would give.
async fn not_made(
    handler: &Handler<'_>,
    release: &Release,
    held: Held<'_>,
    why: &str,
) -> Result<(), Halt> {
    let reason = format!("The remedy's refund was not made, because {why}");
    let summary = release.not_made(held, &reason)?.to_string();
    let values = [
        &*remedy_run(&release.remedy),
        "support-remedy-refund-not-made",
        "1",
        "1",
        "attention-required",
        &summary,
        &release.at,
        &release.at,
    ];
    run(handler, &with(NOT_MADE, values)).await?;
    Ok(())
}

/// A remedy's release. Its refund's id comes from the remedy, so a release delivered again
/// finds the same refund.
async fn remedy(
    handler: &mut Handler<'_>,
    release: &Release,
    context: &Context,
) -> Result<(), Halt> {
    const UNPAID: &str = "no captured payment is recorded for it.";
    const ENDED: &str = "its support request's refund had already ended.";
    let request = &*release.request;
    let refund = remedy_refund(&release.remedy)?;
    let effect = first(handler, &with(EFFECT, [request])).await?;
    let effect = effect.unwrap_or_default();
    let held = Held {
        order: optional(&effect, "order_id")?,
        refund: optional(&effect, "refund_id")?,
        status: optional(&effect, "status")?,
    };
    let paid = optional(&effect, "payment_id")?.is_some_and(|payment| !payment.is_empty());
    let Some(id) = held.order.filter(|_| paid) else {
        return not_made(handler, release, held, UNPAID).await;
    };
    let made = held.refund.filter(|made| !made.is_empty());
    let under_way = matches!(held.status, Some("refund-requested" | "processing"));
    if made.map_or(under_way, |made| made != refund) {
        // Another refund took the only one that the request gets, whatever became of it.
        let why = if under_way {
            "its support request already has another refund."
        } else {
            ENDED
        };
        return not_made(handler, release, held, why).await;
    }
    if made.is_some() && held.status != Some("failed") {
        // Its own refund: told again, or in front of an operator already.
        return Ok(());
    }
    let ended = |sql, words: &str| with(sql, [request, words, &release.at]);
    let Some((_, left)) = order(handler, id).await? else {
        let words = "Captured payment was not found when the remedy refund released.";
        run(handler, &ended(FAILED, words)).await?;
        return not_made(handler, release, held, UNPAID).await;
    };
    if left <= 0 {
        let words = "Order had no remaining refundable amount when the remedy refund released.";
        run(handler, &ended(SKIPPED, words)).await?;
        let why = "its order has nothing left to refund.";
        return not_made(handler, release, held, why).await;
    }
    if release.cents > left {
        // Payments cannot split a smaller refund between the seller and the platform.
        let words = "Authorized remedy amount exceeds the order's remaining refundable balance.";
        run(handler, &ended(REVIEW, words)).await?;
        let why = "it is more than its order has left to refund.";
        return not_made(handler, release, held, why).await;
    }
    let claimed = with(CLAIM_REMEDY, [request, &refund, &release.at]);
    let Some(claimed) = first(handler, &claimed).await? else {
        return not_made(handler, release, held, ENDED).await;
    };
    let reason = format!("Support {request}: platform-coverage remedy refund released.");
    let ask = Ask {
        refund: text(&claimed, "refund_id")?,
        payment: text(&claimed, "payment_id")?,
        order: text(&claimed, "order_id")?,
        cents: release.cents,
        reason: &reason,
        release: Some(release),
        capped: false,
    };
    issue(handler, request, &ask, context).await
}

/// What support's decision on a return means for its refund.
#[derive(Debug, PartialEq, Eq)]
enum Decision {
    /// All of it: the release recorded with the decision refunds it.
    Released,
    /// Nothing.
    Declined,
    /// This many cents, which is what the buyer receives.
    Part(i64),
    /// No amount that can be refunded. A guess could refund too much, so an operator decides.
    Unclear,
}

impl Decision {
    fn read(data: &Data) -> Result<Self, Stop> {
        Ok(match text(data, "outcome")? {
            "full" => Self::Released,
            "none" => Self::Declined,
            "part" => {
                let named = cents(&written(data.get("refundAmount"))?);
                let named = named.filter(|cents| *cents > 0);
                named.map_or(Self::Unclear, Self::Part)
            }
            _ => Self::Unclear,
        })
    }
}

/// Support's decision on a return whose condition the seller disputed.
async fn decided(handler: &mut Handler<'_>, data: &Data, context: &Context) -> Result<(), Halt> {
    // supportReturnDecisionOf throws where one of the four is not text.
    let own = |field| text(data, field).map_err(|_| Stop::Poison);
    let (request, order) = (own("supportRequestId")?, own("orderId")?);
    own("outcome")?;
    let at = own("decidedAt")?;
    match Decision::read(data)? {
        Decision::Released => Ok(()),
        Decision::Declined => {
            run(handler, &with(DECLINED, [request, at])).await?;
            Ok(())
        }
        Decision::Unclear => {
            let words = "Support's decision on the return names no amount that can be refunded.";
            run(handler, &with(UNDECIDED, [request, words, at])).await?;
            Ok(())
        }
        Decision::Part(cents) => {
            let return_ = Returned {
                request,
                order,
                at,
                decided: Some(cents),
            };
            returned(handler, &return_, context).await
        }
    }
}

/// A return that came back and is refunded now.
struct Returned<'a> {
    request: &'a str,
    order: &'a str,
    at: &'a str,
    /// The cents support decided the buyer receives, or None for all the return is worth.
    decided: Option<i64>,
}

/// What a return refunds: the promised amount, held again to what is `left` of the order, less
/// the `postage` the buyer pays. The postage is not taken off a `decided` amount again, which
/// is only held to the same limit.
fn worth(promised: i64, left: i64, postage: i64, decided: Option<i64>) -> i64 {
    let most = promised.min(left) - postage;
    decided.map_or(most, |decided| decided.min(most))
}

/// `refundReturn`, once.
async fn returned(
    handler: &mut Handler<'_>,
    of: &Returned<'_>,
    context: &Context,
) -> Result<(), Halt> {
    let &Returned {
        request,
        order: id,
        at,
        decided,
    } = of;
    let Some(pending) = first(handler, &with(RETURNING, [request])).await? else {
        return Ok(());
    };
    let Some(promised) = optional(&pending, "requested_amount")? else {
        return Ok(());
    };
    let read = |amount| cents(amount).ok_or(Stop::Poison);
    let promised = read(promised)?;
    let postage = read(text(&pending, "return_shipping_deduction_amount")?)?;
    let Some((captured, left)) = order(handler, id).await? else {
        let words = "Captured payment was not found when the return refund released.";
        run(handler, &with(FAILED, [request, words, at])).await?;
        return Ok(());
    };
    let amount = worth(promised, left, postage, decided);
    if amount <= 0 {
        let words = "Order had no remaining refundable amount when the return refund released.";
        run(handler, &with(SKIPPED, [request, words, at])).await?;
        return Ok(());
    }
    let refund = support_refund(request)?;
    let claimed = first(handler, &with(CLAIM_RETURN, [request, &refund, at])).await?;
    let Some(claimed) = claimed else {
        return Ok(());
    };
    let reason = match decided {
        None => format!("Support {request}: return refund released after inspection window."),
        Some(_) => {
            format!("Support {request}: part of the return refund, as support decided.")
        }
    };
    let ask = Ask {
        refund: text(&claimed, "refund_id")?,
        payment: &captured.payment,
        order: id,
        cents: amount,
        reason: &reason,
        release: None,
        capped: true,
    };
    issue(handler, request, &ask, context).await
}

/// `issueClaimedRefund`.
async fn issue(
    handler: &mut Handler<'_>,
    request: &str,
    ask: &Ask<'_>,
    context: &Context,
) -> Result<(), Halt> {
    let outcome = reserve(handler, context, ask).await?;
    let now = now()?;
    let (payment, refund) = (ask.payment, ask.refund);
    let recorded = match &outcome {
        Outcome::NotRefundable(words) => with(NOT_REFUNDABLE, [request, words, &now]),
        Outcome::Parked(amount, words) => {
            let amount = money(*amount)?;
            with(PARKED, [request, payment, refund, &amount, words, &now])
        }
        // It stays in progress until Stripe has it, so a redelivery never reserves again.
        Outcome::Reserved(amount) => {
            with(RESERVED, [request, payment, refund, &money(*amount)?, &now])
        }
        Outcome::Requested(amount) => with(
            REQUESTED,
            [request, payment, refund, &money(*amount)?, &now],
        ),
    };
    run(handler, &recorded).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_statements_are_the_incumbent_s() {
        let source = include_str!("../../../support/support-refund-effect-projection.ts");
        let source = crate::tests::flat(source);
        for sql in [
            SKIP,
            CLAIM,
            PENDING,
            POSTAGE,
            CLAIM_RETURN,
            CLAIM_REMEDY,
            REVIEW,
            FAILED,
            SKIPPED,
            NOT_REFUNDABLE,
            PARKED,
            RESERVED,
            REQUESTED,
            EFFECT,
            RETURNING,
            DELIVERED,
            DISPUTED,
            DECLINED,
            UNDECIDED,
        ] {
            assert!(source.contains(&crate::tests::flat(sql)), "{sql}");
        }
        let source = include_str!("../../../../../payments/read-model/queries.ts");
        let source = crate::tests::flat(source);
        assert!(source.contains(&crate::tests::flat(NOT_MADE)));
    }

    #[test]
    fn a_decision_refunds_what_it_says_or_all_that_is_left() {
        // The order came to 57.20, and 1.50 of the checkout fee was paid with it.
        for (of, named, left, refunds) in [
            ("full-refund", Some(5870), 5870, Some(5870)),
            ("full-refund", None, 5870, Some(5870)),
            ("return-for-refund", None, 5870, Some(5870)),
            ("full-refund", Some(4800), 5870, Some(4800)),
            ("full-refund", Some(6000), 5870, Some(5870)),
            ("partial-refund", Some(1000), 5870, Some(1000)),
            ("partial-refund", Some(1000), 870, Some(870)),
            ("full-refund", Some(1000), 0, Some(0)),
            ("full-refund", None, 0, Some(0)),
            ("partial-refund", None, 5870, None),
            ("partial-refund", Some(0), 5870, None),
            ("full-refund", Some(0), 5870, None),
        ] {
            assert_eq!(asked(of, named, left), refunds, "{of} {named:?} {left}");
        }
    }

    #[test]
    fn a_decision_on_a_return_names_what_the_buyer_receives() {
        for (outcome, amount, means) in [
            ("full", json!(null), Decision::Released),
            ("full", json!("7.50"), Decision::Released),
            ("none", json!(null), Decision::Declined),
            ("none", json!("7.50"), Decision::Declined),
            ("part", json!("7.50"), Decision::Part(750)),
            ("part", json!(" 7.5 "), Decision::Part(750)),
            ("part", json!(7.5), Decision::Part(750)),
            ("part", json!(null), Decision::Unclear),
            ("part", json!("0.00"), Decision::Unclear),
            ("part", json!("-7.50"), Decision::Unclear),
            ("part", json!("seven"), Decision::Unclear),
            ("something-newer", json!("7.50"), Decision::Unclear),
        ] {
            let data = json!({ "outcome": outcome, "refundAmount": amount });
            let read = Decision::read(data.as_object().unwrap());
            assert_eq!(read, Ok(means), "{outcome} {amount}");
        }
        let silent = json!({ "outcome": "part" });
        let read = Decision::read(silent.as_object().unwrap());
        assert_eq!(read, Ok(Decision::Unclear));
        let list = json!({ "outcome": "part", "refundAmount": ["7.50"] });
        let read = Decision::read(list.as_object().unwrap());
        assert_eq!(read, Err(Stop::Coercion));
    }

    #[test]
    fn a_decided_amount_is_held_to_what_a_full_refund_would_pay() {
        for (promised, left, postage, decided, refunds) in [
            (1000, 1000, 350, None, 650),
            (1000, 500, 350, None, 150),
            (1000, 1000, 350, Some(400), 400),
            (1000, 1000, 350, Some(650), 650),
            (1000, 1000, 350, Some(900), 650),
            (1000, 500, 350, Some(400), 150),
            (1000, 0, 0, Some(400), 0),
            (1000, 1000, 1200, Some(400), -200),
        ] {
            assert_eq!(worth(promised, left, postage, decided), refunds);
        }
    }

    #[test]
    fn a_cancelled_order_is_not_refunded_here() {
        let of = |kind: &str| json!({"resolution": {"resolutionType": kind}});
        for (kind, refunds) in [
            ("full-refund", true),
            ("partial-refund", true),
            ("return-for-refund", true),
            ("cancel-order", false),
            ("no-action", false),
        ] {
            let data = of(kind);
            let read = resolution(data.as_object().unwrap()).unwrap();
            assert_eq!(read.is_some(), refunds, "{kind}");
        }
    }
}
