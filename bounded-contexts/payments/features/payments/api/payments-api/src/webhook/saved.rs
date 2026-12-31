//! The payment methods Stripe tells of: one that was saved, or that its customer has no more.

use super::{DONE, IGNORED, Told, Trouble, Work, context};
use crate::keeping::{self, Note, Saving};
use chase_sets_event_store::{Type, column, create_id};
use chase_sets_stripe::methods::Method;

const SETUP: &str = "\
SELECT account_id, provider_customer_reference, agent_grant_id, consent_id, consent_text
FROM payments_saved_checkout_setup_sessions
WHERE processor_setup_reference = $1";

const KNOWN: &str = "\
SELECT instrument_id, account_id
FROM payments_saved_checkout_instruments
WHERE provider = 'stripe'
  AND provider_reference = $1";

impl Work<'_> {
    /// The end of a setup, and the account it was for.
    async fn set_up(&mut self) -> Result<[Option<String>; 5], Trouble> {
        let event = &self.delivery.event;
        let rows = self
            .db
            .query(SETUP, &[(&event.reference, Type::TEXT)])
            .await?;
        let row = rows.first().ok_or(Trouble::Early(
            "Payment webhook setup session was not found.",
        ))?;
        let mut setup = [const { None }; 5];
        for (at, field) in setup.iter_mut().enumerate() {
            *field = column(row, at)?;
        }
        let account = setup[0].as_deref().unwrap_or_default();
        keeping::lock_account(self.db, account).await?;
        keeping::set_up(self.db, &event.reference, &event.status, &self.delivery.at).await?;
        Ok(setup)
    }

    pub(super) async fn setup_failed(&mut self) -> Result<Told, Trouble> {
        self.set_up().await?;
        Ok(DONE)
    }

    pub(super) async fn method_saved(&mut self) -> Result<Told, Trouble> {
        let [account, customer, grant, consent, consent_text] = self.set_up().await?;
        if let Some(method) = &self.delivery.event.method {
            let account = account.unwrap_or_default();
            let saving = Saving {
                account: &account,
                customer: customer.as_deref().unwrap_or_default(),
                grant: grant.as_deref(),
                consent: consent.as_deref(),
                consent_text: consent_text.as_deref(),
                action: "setup-webhook-saved",
            };
            (_, self.effect) = keeping::save(self.db, method, saving).await?;
            self.publish(&account).await?;
        }
        Ok(DONE)
    }

    pub(super) async fn method_detached(&mut self) -> Result<Told, Trouble> {
        let reference = &self.delivery.event.reference;
        let rows = self.db.query(KNOWN, &[(reference, Type::TEXT)]).await?;
        let Some(row) = rows.first() else {
            return Ok(IGNORED);
        };
        let (method, account): (String, String) = (column(row, 0)?, column(row, 1)?);
        keeping::lock_account(self.db, &account).await?;
        let at = &self.delivery.at;
        keeping::remove(self.db, &account, &method, at).await?;
        let note = Note {
            id: create_id("audit"),
            method: &method,
            account: &account,
            action: "provider-detached",
            reason: Some(&self.delivery.id),
            at,
        };
        keeping::note(self.db, note).await?;
        self.publish(&account).await?;
        Ok(DONE)
    }

    /// Saves a method under the lock of the account. What it asks of Stripe for a grant that was revoked is left to the
    /// reconciliation of payments.
    pub(super) async fn save(
        &mut self,
        method: &Method,
        saving: Saving<'_>,
    ) -> Result<(), Trouble> {
        keeping::save(self.db, method, saving).await?;
        Ok(())
    }

    /// Tells others what the account can pay with now.
    pub(super) async fn publish(&mut self, account: &str) -> Result<(), Trouble> {
        Ok(keeping::publish(self.db, &context(), account).await?)
    }
}
