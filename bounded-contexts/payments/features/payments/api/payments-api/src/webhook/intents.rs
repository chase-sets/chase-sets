//! Whose a payment intent is that a delivery names alone: `lookUpNamedIntent` of `webhook-intent-lookup.ts`. Stripe is
//! asked before anything is locked and while no connection is held. The payment is read again under its lock, and an
//! answer counts there only for what it was asked about.

use super::{Delivery, Ear, FUNDED, Trouble, course, is_named_by_intent, is_of_a_funding};
use chase_sets_event_store::{Type, column};
use chase_sets_stripe::{events::Happened, payments::Kind};

/// `findPaymentIdByProcessorReference`
pub(super) const FIND: &str = "\
SELECT payment_id FROM payments_payment_pages
WHERE processor_name = 'stripe'
  AND processor_payment_reference = $1";

/// `listRecordedProviderEvents` of one.
const RECEIVED: &str =
    "SELECT 1 FROM payments_provider_webhook_events WHERE provider_event_id = $1";

/// `NamedIntent`
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Named {
    /// The payment the intent itself names. None when Stripe was not asked.
    pub payment: Option<String>,
    /// The Checkout Session of the payment, and the intent it names. None when Stripe was not asked.
    pub session: Option<(String, Option<String>)>,
}

/// Whether it is a name that Stripe gives, as `retrieveCheckoutSessionPaymentIntentReference` has it.
fn is_name(name: &str, kind: &str) -> bool {
    let is_sign = |sign: u8| sign.is_ascii_alphanumeric() || sign == b'_';
    name.strip_prefix(kind)
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(is_sign))
}

impl Ear<'_> {
    pub(super) async fn named(&self, delivery: &Delivery) -> Result<Named, Trouble> {
        let event = &delivery.event;
        let is_refund = event.happened == Happened::Refunded;
        // A refund that did not go through is found by its own name.
        let is_undone = is_refund && event.status != "succeeded";
        if !is_named_by_intent(event.happened) || event.kind != Kind::Intent || is_undone {
            return Ok(Named::default());
        }
        let mut db = self.db.session().await?;
        // One that comes again changes nothing, so it needs no answer either.
        let received = db.query(RECEIVED, &[(&delivery.id, Type::TEXT)]).await?;
        if !received.is_empty() {
            return Ok(Named::default());
        }
        let is_dispute = event.happened == Happened::Disputed;
        let mut payment = event.payment.clone().filter(|id| !id.is_empty());
        if payment.is_none() {
            if is_dispute && is_of_a_funding(&mut db, &event.reference).await? {
                return Ok(Named::default());
            }
            let rows = db.query(FIND, &[(&event.reference, Type::TEXT)]).await?;
            payment = rows.first().map(|row| column(row, 0)).transpose()?;
        }
        let mut named = None;
        // A dispute does not name our payment, and its intent may not be on record. Stripe has our name with the intent.
        // A refund of ours always has it.
        if payment.is_none() && !is_refund {
            drop(db);
            let intent = self.stripe.standing(&event.reference).await?;
            let intent = intent.filter(|intent| intent.reference == event.reference);
            named = intent.and_then(|intent| intent.payment_id);
            if !is_dispute && named.as_ref().is_some_and(|id| id.starts_with(FUNDED)) {
                return Err(Trouble::Left);
            }
            payment.clone_from(&named);
            db = self.db.session().await?;
        }
        let is_own = |id: &String| !id.is_empty() && !id.starts_with(FUNDED);
        let Some(id) = payment.filter(is_own) else {
            return Ok(Named {
                payment: named,
                session: None,
            });
        };
        let held = course::held(&mut db, &id).await?;
        drop(db);
        let session = held.and_then(|held| {
            let is_session = held.payment.kind() == Some(Kind::Session.as_str());
            let session = held.payment.reference().filter(|_| is_session)?;
            (!session.is_empty()).then(|| session.to_owned())
        });
        let session = match session {
            Some(session) => {
                let intent = if is_name(&session, "cs_") {
                    let intent = self.stripe.intent_of(&session).await?;
                    intent.filter(|intent| is_name(intent, "pi_"))
                } else {
                    None
                };
                Some((session, intent))
            }
            None => None,
        };
        Ok(Named {
            payment: named,
            session,
        })
    }
}
