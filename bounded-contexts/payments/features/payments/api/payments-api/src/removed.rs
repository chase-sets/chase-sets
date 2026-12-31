//! `POST /payment-methods/:instrumentId/remove`: takes a saved method from the account.
//! `removeSavedCheckoutInstrument` of `runtime.ts`.
//!
//! Stripe is asked once for each attempt, and only by the request that began it: the request has no key that Stripe
//! would know it by. When that request does not come to its end, the same one again is told that nobody knows, until
//! the method is seen as removed here. The method and what is told of it are stored apart, so a request that finds the
//! method removed tells it again.

use crate::{
    Row,
    attempts::Change,
    changes::{Admitted, Asked, Changer, Stop, grant, told, unconfirmed},
    keeping::{self, Note},
    methods,
};
use chase_sets_api_mounts::{Acting, Answer, Call, Failed};
use chase_sets_event_store::{Pool, now, room::changes_only_databases};
use chase_sets_projection_runner::js;
use chase_sets_stripe::Stripe;

pub async fn remove(
    db: &Pool,
    stripe: &Stripe,
    call: Call,
    acting: Option<&Acting>,
) -> Result<Answer, Failed> {
    // Stripe is asked once the attempt is stored, and nobody else answers after that.
    changes_only_databases();
    let changer = Changer::of(db, &call)?;
    let body = match changer.read(call.body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let asked = Asked::new(call.params.get("instrumentId"), &body, grant(acting));
    Ok(told(match asked {
        Ok(asked) => changer.remove(stripe, asked).await,
        Err(stop) => Err(stop),
    }))
}

impl Changer<'_> {
    /// The method as it is once it is removed. None where the account has no such method.
    async fn remove(&self, stripe: &Stripe, asked: Asked<'_>) -> Result<Option<Row>, Stop> {
        let Asked { method, id, grant } = asked;
        let attempt = self.attempt(grant, Change::Remove { method }, id);
        let mut session = self.db.session().await?;
        let admitted = self.admitted(&mut session, &attempt, method, |_| true);
        let (row, is_new) = match admitted.await? {
            Admitted::Told(row) => return Ok(row),
            Admitted::Begun { row, is_new } => (row, is_new),
        };
        if row["readiness"] == "removed" {
            self.publish(&mut session).await?;
            self.end(&mut session, &attempt, method, false).await?;
            return Ok(Some(row));
        }
        if !is_new {
            return Err(unconfirmed("the provider may have been asked before"));
        }
        // Nobody waits for a connection meanwhile.
        drop(session);
        let reference = row["provider_reference"].as_str().map(js::trim);
        if let Some(reference) = reference.filter(|reference| !reference.is_empty()) {
            stripe.detach(reference, None).await?;
        }
        let mut session = self.db.session().await?;
        let account = self.account();
        session.begin().await?;
        keeping::lock_account(&mut session, account).await?;
        let at = now();
        keeping::remove(&mut session, account, method, &at).await?;
        let note = Note {
            id: attempt.audit.clone(),
            method,
            account,
            action: "removed",
            reason: None,
            at: &at,
        };
        keeping::note(&mut session, note).await?;
        session.commit().await?;
        self.publish(&mut session).await?;
        self.end(&mut session, &attempt, method, true).await?;
        Ok(methods::one(&mut session, account, method).await?)
    }
}
