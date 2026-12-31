//! The declined payments of the same orders are ended at Stripe before another one is started, for their pages may still
//! be open and could take the money after the next payment did: `closeDeclinedPayments` and
//! `applyProviderPaymentResult` of `runtime.ts`.

use super::{Halt, Starter, asked::Asked, held::Held, unknown};
use crate::{
    NAME, keeping, payments,
    webhook::{facts, hold_again, let_go},
};
use chase_sets_api_mounts::rows::{Bind, all};
use chase_sets_event_store::now;
use chase_sets_payments_payment_outcome_runner::{Payment, Status};
use chase_sets_stripe::payments::{Closure, Outcome};

/// `listPaymentIdsForOrderDeadline`, with the ones that have ended.
pub(super) const OF_ORDER: &str = "\
SELECT payment_id
FROM payments_payment_creation_reservations
WHERE status IN ('active', 'failed') AND buyer_account_id = $2 AND order_ids ? $1
UNION
SELECT payment.payment_id
FROM payments_payment_orders AS link
JOIN payments_payment_pages AS payment ON payment.payment_id = link.payment_id
WHERE link.order_id = $1 AND payment.buyer_account_id = $2";

impl Starter<'_> {
    /// The payments there are or were for an order.
    pub(super) async fn of_order(&self, order: &str) -> Result<Vec<String>, Halt> {
        let of = [Bind::Text(order), Bind::Text(self.account())];
        let rows = all(self.db, OF_ORDER, &of).await?;
        let ids = rows.iter().map(|row| crate::text(row, "payment_id"));
        Ok(ids
            .map(|id| id.map(str::to_owned))
            .collect::<Result<_, _>>()?)
    }

    /// Refuses while Stripe cannot say that one of them is over.
    pub(super) async fn close_declined(&self, asked: &Asked) -> Result<(), Halt> {
        let mut ids: Vec<String> = Vec::new();
        for order in &asked.orders {
            for id in self.of_order(order).await? {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
        for id in ids {
            let history = facts(payments::history(self.db, &id).await?);
            let payment = Payment::read(&history);
            let payment = payment.map_err(|reason| Halt::Failed(reason.words.into()))?;
            let Some(payment) = payment.filter(|payment| self.is_declined(payment)) else {
                continue;
            };
            if !self.is_over(&payment).await? {
                return Err(unknown(asked.token.is_some()));
            }
        }
        Ok(())
    }

    /// Whether its buyer ever had a page to pay it on.
    fn is_declined(&self, payment: &Payment) -> bool {
        payment.buyer() == self.account()
            && payment.status == Status::Failed
            && !payment.rejected()
            && !payment.by_credit()
            && payment.reference().is_some()
    }

    /// Ends one at Stripe and records what became of it.
    async fn is_over(&self, payment: &Payment) -> Result<bool, Halt> {
        let reference = payment.reference().unwrap_or_default();
        let Some(Closure {
            closed,
            payment: seen,
            ..
        }) = self.closed(reference).await?
        else {
            return Ok(false);
        };
        let is_it = seen.outcome != Outcome::Unknown
            && payment.same_kind(&seen)
            && payment.mismatch(&seen).is_none();
        if !is_it {
            return Ok(false);
        }
        if payment.nothing_left(&seen) {
            return Ok(true);
        }
        if !closed && seen.outcome != Outcome::Captured {
            return Ok(false);
        }
        self.take_in(payment.id(), &seen).await
    }

    /// `closePayment`. While a proof of Stripe's test mode is under way nothing is ended that is no part of it, which is
    /// the TypeScript API's to say.
    async fn closed(&self, reference: &str) -> Result<Option<Closure>, Halt> {
        let Ok(Some(first)) = self.stripe.closure(reference).await else {
            return Ok(None);
        };
        if !first.closable {
            return Ok(Some(first));
        }
        if self.is_left().await {
            return Err(Halt::Left);
        }
        // Whatever comes of this, Stripe says next whether it is closed.
        if let Err(error) = self.stripe.close(&first).await {
            tracing::warn!(?error, "A declined payment could not be closed at Stripe.");
        }
        Ok(self.stripe.closure(reference).await.unwrap_or_default())
    }

    /// False when what Stripe says cannot be recorded as this payment's.
    async fn take_in(
        &self,
        id: &str,
        seen: &chase_sets_stripe::payments::Payment,
    ) -> Result<bool, Halt> {
        let at = now();
        let mut db = self.db.session().await?;
        db.begin().await?;
        keeping::lock(&mut db, &format!("payment:{id}")).await?;
        let Some(mut held) = Held::read(&mut db, id).await? else {
            return Ok(false);
        };
        let payment = &held.payment;
        if payment.nothing_left(seen) {
            return Ok(true);
        }
        if payment.mismatch(seen).is_some() || payment.capture_mismatch(seen).is_some() {
            return Ok(false);
        }
        if seen.outcome != Outcome::Pending {
            keeping::lock_account(&mut db, self.account()).await?;
        }
        if seen.outcome == Outcome::Captured && payment.status == Status::Failed {
            let has_them = hold_again(&mut db, payment, &at).await;
            if !has_them.map_err(|trouble| Halt::Failed(format!("{trouble:?}")))? {
                return Ok(false);
            }
        }
        match held.payment.record(seen, &at) {
            Ok(None) => {}
            Ok(Some(_)) => return Ok(false),
            Err(reason) => return Err(Halt::Failed(reason.words.into())),
        }
        let stored = held.store(&mut db, &self.context).await?;
        let_go(&mut db, &held.payment, seen.outcome, &at).await?;
        db.commit().await?;
        self.commits.record(NAME, &stored);
        Ok(true)
    }
}
