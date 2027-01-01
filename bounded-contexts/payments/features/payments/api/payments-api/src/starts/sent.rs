//! Has Stripe make a payment that is on record, once, and records what came of it: `runRequest` of
//! `creation-recovery.ts` with what it calls. Every step holds the payment's lock and the claim that was stored with the
//! payment, so nobody else does the same meanwhile. No connection waits for Stripe.
//!
//! An answer that says nothing certain leaves the payment as it is. `payments.payment-reconciliation` takes it over once
//! the claim has run out.

use super::{
    Halt, REJECTED, Starter,
    held::Held,
    made::{Names, New, now_ms},
    refused_as, unknown,
};
use crate::{
    NAME, keeping,
    webhook::{keep_name, let_go},
};
use chase_sets_event_store::{Param, Session, Type, column, now};
use chase_sets_payments_payment_outcome_runner::{
    Branch, RESENDING_MS, Status,
    creation::{BLOCK, FINISH, HOLD, LET_GO, USABLE},
};
use chase_sets_stripe::{
    creation::{Created, Declined, Request},
    payments::{Kind, Outcome, Payment as Seen},
};

/// `markInlinePaymentDispatched`
const SEND: &str = "\
UPDATE payments_provider_operations SET inline_dispatched_at = clock_timestamp()
WHERE operation_key = $1 AND status = 'pending' AND inline_dispatched_at IS NULL";

/// What a payment is made with.
pub(super) enum Way {
    /// A request that may be sent again, and its digest.
    Again(Request, String),
    /// A new card.
    Card(String),
    /// What an agent was given to pay with.
    Granted(Request),
}

/// How it is known that there is no payment.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Proof<'a> {
    /// The card was declined, and this is what Stripe kept of it.
    Declined(&'a str),
    /// The new card was never sent.
    NeverSent,
    /// Stripe refused the request as invalid. It is the only one that was sent, for this request still holds the claim.
    Invalid,
}

/// What came of sending it.
enum Reply {
    Made(Box<Seen>),
    Declined(Declined),
    NotTaken {
        invalid: bool,
    },
    /// Nothing was sent, or nobody knows what became of it.
    Unknown,
}

/// The creation of one payment, by the request that recorded it.
pub(super) struct Work<'a> {
    pub starter: &'a Starter<'a>,
    pub new: &'a New<'a>,
    pub names: &'a Names,
    /// Whose claim it is.
    pub owner: String,
}

/// The payment while this request holds it.
struct Claimed {
    held: Held,
    is_blocked: bool,
    /// Until when it is this request's, in milliseconds.
    until: i64,
    /// Whether the new card was marked as sent, which happens before it is.
    is_sent: bool,
}

impl Claimed {
    fn is_pending(&self) -> bool {
        self.held.payment.status == Status::ProviderPending
    }

    fn is_inline(&self) -> bool {
        self.held.payment.branch == Some(Branch::Inline)
    }

    fn is_proved_by(&self, proof: Proof<'_>) -> bool {
        match proof {
            Proof::NeverSent => self.is_inline() && !self.is_sent,
            Proof::Invalid => {
                let payment = &self.held.payment;
                payment.reference().is_none()
                    && match payment.branch {
                        Some(Branch::Inline) => self.is_sent,
                        branch => branch.is_some_and(Branch::repeatable),
                    }
            }
            Proof::Declined(_) => self.held.payment.branch.is_some_and(Branch::repeatable),
        }
    }
}

/// What Stripe said of a declined card, as the payment it kept (`declinedCreation`).
fn kept(declined: Declined, payment: &str) -> Seen {
    Seen {
        kind: Kind::Intent,
        reference: declined.reference,
        outcome: Outcome::Failed,
        status: "requires_payment_method".into(),
        payment_id: Some(payment.to_owned()),
        amount: None,
        currency: None,
        failure_code: declined.code,
        failure_message: Some(declined.message),
        redirect_url: None,
        client_secret: None,
        declined: true,
        liability: None,
        returned: None,
    }
}

impl Work<'_> {
    /// Refuses unless Stripe made a payment or kept a declined one that its buyer can go on with.
    pub async fn run(&self, way: &Way) -> Result<(), Halt> {
        match self.settled(way).await {
            Ok(Some(true)) => Ok(()),
            Ok(Some(false)) => Err(refused_as(REJECTED)),
            Ok(None) => Err(self.unknown()),
            // The answer, or whether it was recorded, was lost. That permits neither a new payment nor to give the
            // orders back.
            Err(halt) => {
                tracing::error!(why = ?halt, payment_id = %self.new.id, "What became of a new payment was not recorded.");
                Err(self.unknown())
            }
        }
    }

    fn unknown(&self) -> Halt {
        unknown(self.new.is_new_card())
    }

    /// Whether there is a payment. None when nobody knows.
    async fn settled(&self, way: &Way) -> Result<Option<bool>, Halt> {
        let seen = match self.reply(way).await? {
            Reply::Made(seen) => *seen,
            Reply::Declined(declined) => {
                if self.reject(Proof::Declined(&declined.reference)).await? {
                    self.settle().await?;
                    return Ok(Some(false));
                }
                kept(declined, &self.new.id)
            }
            reply => {
                let mut proof = Proof::NeverSent;
                if let Reply::NotTaken { invalid } = reply {
                    self.block().await?;
                    if invalid {
                        proof = Proof::Invalid;
                    }
                }
                if self.reject(proof).await? {
                    self.settle().await?;
                    return Ok(Some(false));
                }
                return Ok(None);
            }
        };
        if !self.attach(&seen).await? {
            return Ok(None);
        }
        self.settle().await?;
        Ok(Some(true))
    }

    /// Sends it, if this request still may.
    async fn reply(&self, way: &Way) -> Result<Reply, Halt> {
        let (stripe, key) = (self.starter.stripe, self.new.key());
        let card;
        let (request, digest) = match way {
            Way::Again(request, digest) => (request, Some(&**digest)),
            Way::Granted(request) => (request, None),
            Way::Card(token) => {
                // The card is asked for before the claim says that it was sent, so its buyer can pay again when Stripe
                // does not tell of it.
                let saves = self
                    .new
                    .request(self.names, |payment| payment.consent.is_some());
                let Some(known) = stripe.card(token, saves).await else {
                    return Ok(Reply::Unknown);
                };
                let written = |payment: &chase_sets_stripe::creation::NewPayment<'_>| {
                    payment.with_card(token, known)
                };
                let Some(request) = self.new.request(self.names, written) else {
                    return Ok(Reply::Unknown);
                };
                card = request;
                (&card, None)
            }
        };
        let Some(until) = self.permit(digest).await? else {
            return Ok(Reply::Unknown);
        };
        if now_ms() >= until {
            return Ok(Reply::Unknown);
        }
        let told = match way {
            Way::Granted(_) => {
                let made = stripe.create_for_agent(request, &key).await;
                made.map(|made| Created::Made(Box::new(made)))
            }
            Way::Card(_) => stripe.create_with_card(request, &key).await,
            Way::Again(..) => stripe.create(request, &key).await,
        };
        Ok(match told {
            Ok(Created::Made(made)) => Reply::Made(made),
            Ok(Created::Declined(declined)) => Reply::Declined(declined),
            Ok(Created::NotTaken { invalid }) => Reply::NotTaken { invalid },
            Err(error) => {
                tracing::warn!(?error, payment_id = %self.new.id, "Stripe did not say what became of a new payment.");
                Reply::Unknown
            }
        })
    }

    /// The payment, with its lock. None when the claim has run out, or somebody has ended the work on it.
    async fn hold(&self, db: &mut Session) -> Result<Option<Claimed>, Halt> {
        let (id, operation) = (&self.new.id, self.new.operation());
        keeping::lock(db, &format!("payment:{id}")).await?;
        let of: [Param<'_>; 3] = [
            (&operation, Type::TEXT),
            (id, Type::TEXT),
            (&self.owner, Type::TEXT),
        ];
        let rows = db.query(HOLD, &of).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let (provider, kind, key): (&str, &str, &str) =
            (column(row, 0)?, column(row, 1)?, column(row, 2)?);
        let held = Held::read(db, id).await?;
        let held = held.filter(|held| held.payment.created_by(&operation, provider, kind, key));
        let Some(held) = held else {
            return Ok(None);
        };
        Ok(Some(Claimed {
            held,
            is_blocked: column::<Option<i64>>(row, 3)?.is_some(),
            until: column(row, 4)?,
            is_sent: column(row, 5)?,
        }))
    }

    /// Until when it may be sent, in milliseconds, and then a new card counts as sent (`dispatch`). None when it may
    /// not.
    async fn permit(&self, digest: Option<&str>) -> Result<Option<i64>, Halt> {
        let mut db = self.starter.db.session().await?;
        db.begin().await?;
        let Some(claimed) = self.hold(&mut db).await? else {
            return Ok(None);
        };
        if !claimed.is_pending() || claimed.is_blocked || claimed.is_inline() && claimed.is_sent {
            return Ok(None);
        }
        let payment = &claimed.held.payment;
        let until = match digest {
            Some(digest) => payment.repeatable_until(digest),
            None => payment.asked_ms().map(|asked| asked + RESENDING_MS),
        };
        if let Some(saved) = payment.instrument() {
            let of: [Param<'_>; 4] = [
                (&payment.buyer(), Type::TEXT),
                (&saved.id, Type::TEXT),
                (&saved.consent, Type::TEXT),
                (&saved.grant, Type::TEXT),
            ];
            let usable = db.query(USABLE, &of).await?;
            let is_usable: Option<bool> = usable.first().map(|row| column(row, 0)).transpose()?;
            if is_usable != Some(true) {
                return Ok(None);
            }
        }
        let until = until.map(|until| until.min(claimed.until));
        let Some(until) = until.filter(|until| now_ms() < *until) else {
            return Ok(None);
        };
        if claimed.is_inline() {
            let marked = db
                .execute(SEND, &[(&self.new.operation(), Type::TEXT)])
                .await?;
            if marked != 1 {
                return Ok(None);
            }
        }
        db.commit().await?;
        Ok(Some(until))
    }

    /// Records what Stripe made of it (`attachPaymentCreation`). False when it is not this payment, or this request may
    /// no longer say so.
    async fn attach(&self, seen: &Seen) -> Result<bool, Halt> {
        let at = now();
        let mut db = self.starter.db.session().await?;
        db.begin().await?;
        let Some(mut claimed) = self.hold(&mut db).await? else {
            return Ok(false);
        };
        let is_pending = claimed.is_pending();
        let payment = &mut claimed.held.payment;
        if payment.branch == Some(Branch::Inline) && !claimed.is_sent || !payment.made(seen) {
            return Ok(false);
        }
        if !is_pending {
            // Stripe's own report was here first.
            return Ok(payment.is_attached() && payment.reference() == Some(&*seen.reference));
        }
        if payment.other_money(seen) {
            // It stays open, and the reconciliation asks again and then tells an operator.
            return Ok(false);
        }
        payment
            .attach(seen, &at)
            .map_err(|reason| Halt::Failed(reason.words.into()))?;
        let stored = claimed.held.store(&mut db, &self.starter.context).await?;
        let payment = &claimed.held.payment;
        let_go(&mut db, payment, seen.outcome, &at).await?;
        keep_name(&mut db, payment, &seen.reference).await?;
        db.commit().await?;
        self.starter.commits.record(NAME, &stored);
        Ok(true)
    }

    /// Records that there is no payment and gives its orders back. False when `proof` does not show that.
    async fn reject(&self, proof: Proof<'_>) -> Result<bool, Halt> {
        let at = now();
        let mut db = self.starter.db.session().await?;
        db.begin().await?;
        let Some(mut claimed) = self.hold(&mut db).await? else {
            return Ok(false);
        };
        if !claimed.is_pending() || !claimed.is_proved_by(proof) {
            return Ok(false);
        }
        let payment = &mut claimed.held.payment;
        let rejected = match proof {
            Proof::Declined(reference) => payment.reject(Some(reference), &at),
            Proof::NeverSent => payment.reject(None, &at),
            Proof::Invalid => payment.reject_invalid(&at),
        };
        rejected.map_err(|reason| Halt::Failed(reason.words.into()))?;
        let stored = claimed.held.store(&mut db, &self.starter.context).await?;
        let_go(&mut db, &claimed.held.payment, Outcome::Failed, &at).await?;
        db.commit().await?;
        self.starter.commits.record(NAME, &stored);
        Ok(true)
    }

    /// `blockReplay`: Stripe did not take this request, and nobody sends it again.
    async fn block(&self) -> Result<(), Halt> {
        let mut db = self.starter.db.session().await?;
        db.begin().await?;
        keeping::lock(&mut db, &format!("payment:{}", self.new.id)).await?;
        let of: [Param<'_>; 3] = [
            (&self.new.operation(), Type::TEXT),
            (&self.new.id, Type::TEXT),
            (&self.new.key(), Type::TEXT),
        ];
        db.execute(BLOCK, &of).await?;
        Ok(db.commit().await?)
    }

    /// Ends the work on a payment that is known to be there or not (`settleWallet`). None is paid from a balance here,
    /// so Settlement has no part in it.
    async fn settle(&self) -> Result<(), Halt> {
        let mut db = self.starter.db.session().await?;
        db.begin().await?;
        let Some(claimed) = self.hold(&mut db).await? else {
            return Ok(());
        };
        if claimed.is_pending() {
            return Ok(());
        }
        let payment = &claimed.held.payment;
        let outcome = if payment.rejected() {
            "failed"
        } else {
            "succeeded"
        };
        let operation = self.new.operation();
        let of: [Param<'_>; 3] = [
            (&operation, Type::TEXT),
            (&outcome, Type::TEXT),
            (&payment.reference(), Type::TEXT),
        ];
        db.query(FINISH, &of).await?;
        db.execute(LET_GO, &[(&operation, Type::TEXT)]).await?;
        Ok(db.commit().await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_declined_card_is_a_payment_that_failed() {
        let declined = Declined {
            reference: "pi_1".into(),
            code: Some("card_declined".into()),
            message: "Your card was declined.".into(),
        };
        let seen = kept(declined, "pay_1");
        assert_eq!((seen.kind, seen.outcome), (Kind::Intent, Outcome::Failed));
        assert_eq!(seen.payment_id.as_deref(), Some("pay_1"));
        assert_eq!(seen.failure_code.as_deref(), Some("card_declined"));
        assert_eq!(seen.status, "requires_payment_method");
    }
}
