//! A payment that is being changed, by its own events.

use super::Halt;
use crate::{payments::MOST_EVENTS, webhook::facts};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Session, Stored, append, read_stream,
};
use chase_sets_payments_payment_outcome_runner::Payment;
use serde_json::Value;

pub(super) struct Held {
    pub payment: Payment,
    version: i64,
}

fn stream(id: &str) -> String {
    format!("payments.payment-{id}")
}

impl Held {
    /// None for one that nothing is on record of. Whoever asks holds the payment's lock.
    pub async fn read(db: &mut Session, id: &str) -> Result<Option<Self>, Halt> {
        let history = read_stream(db, &stream(id), MOST_EVENTS).await?;
        let version = history.last().map_or(0, |event| event.version);
        let payment = Payment::read(&facts(history));
        let payment = payment.map_err(|reason| Halt::Failed(reason.words.into()))?;
        Ok(payment.map(|payment| Self { payment, version }))
    }

    /// Stores what was decided of it.
    pub async fn store(
        &mut self,
        db: &mut Session,
        context: &Context,
    ) -> Result<Vec<Stored>, Halt> {
        let decided: Vec<_> = self.payment.decided.drain(..).collect();
        if decided.is_empty() {
            return Ok(Vec::new());
        }
        let stored = add(db, self.payment.id(), self.version, context, decided).await?;
        self.version += stored.len() as i64;
        Ok(stored)
    }
}

/// Adds events to a payment that has `version` of them.
pub(super) async fn add(
    db: &mut Session,
    id: &str,
    version: i64,
    context: &Context,
    events: Vec<(&'static str, Value)>,
) -> Result<Vec<Stored>, Halt> {
    let events: Vec<_> = events
        .into_iter()
        .map(|(kind, payload)| NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        })
        .collect();
    let new = Append {
        stream: &stream(id),
        expected: Expected::Version(version),
        context,
        events: &events,
    };
    Ok(append(db, new).await?)
}
