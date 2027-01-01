//! What asking Stripe again finds of a refund that was paid out (`checkReturnedMoney` of `wallet-funding/api/runtime.ts`).
use crate::{
    Funding, Refused,
    refund::{COMMITTED, conflict, looked_up},
    text,
};
use chase_sets_stripe::refunds::{Held, Refund, Status};

#[cfg(test)]
mod tests;

/// Stripe's words for a refund that was made and has not failed. Any other word settles nothing.
const STANDING: [&str; 3] = ["succeeded", "pending", "requires_action"];

/// How a refund that was paid out stands now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Again {
    /// As it is on record.
    Paid,
    /// Its money came back.
    Ended,
    /// Stripe's refund is not the one on record, for this reason. That is kept for a person and moves nothing.
    Contrary(&'static str),
}

impl Funding {
    /// The refunds that were paid out, and that Settlement took off the balance.
    pub fn paid_out(&self) -> Result<Vec<String>, Refused> {
        let mut paid = Vec::new();
        for id in self.refunds() {
            if text(&self.operation(id)?, "status") == Some(COMMITTED) {
                paid.push(id.clone());
            }
        }
        Ok(paid)
    }

    /// The name Stripe has to be asked by for the refund `id`. None for one that needs no asking: it stands in
    /// Stripe's `list` as it is on record, or nobody knows its name.
    pub fn in_doubt(&self, id: &str, list: &[Held]) -> Result<Option<String>, Refused> {
        let operation = self.operation(id)?;
        let Some(reference) = text(&operation, "processorRefundReference") else {
            return Ok(None);
        };
        let cents = self.money(id)?.cents;
        let currency = text(&operation, "currencyCode");
        let stands = list.iter().any(|held| {
            held.reference == reference
                && STANDING.contains(&&*held.status)
                && held.amount == cents
                && held.currency.as_deref() == currency
        });
        Ok((!stands).then(|| reference.to_owned()))
    }

    /// Records what Stripe says of the refund `id` that was paid out, unless it says what is known. None when it does
    /// not say how it stands.
    pub fn asked_again(
        &mut self,
        id: &str,
        refund: &Refund,
        at: &str,
    ) -> Result<Option<Again>, Refused> {
        if refund.status == Status::Unknown {
            return Ok(None);
        }
        let observation = looked_up(id, refund, at);
        let contrary = conflict(&self.operation(id)?, &observation)?;
        let ended = matches!(refund.status, Status::Failed | Status::Cancelled);
        if contrary.is_some() || ended {
            self.observe_refund(observation)?;
        }
        Ok(Some(match contrary {
            Some(reason) => Again::Contrary(reason),
            None if ended => Again::Ended,
            None => Again::Paid,
        }))
    }
}
