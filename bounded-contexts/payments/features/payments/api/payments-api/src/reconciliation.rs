//! `payments.reconciliation` as the worker's host runs it. The pass itself is the payment outcome runner's. Before it, the
//! disputes whose report never arrived are taken in the way their delivery is, which is this crate's.

use crate::{NAME, webhook::Ear};
use chase_sets_api_mounts::{Commits, Limit};
use chase_sets_event_store::{Limits, Pool};
use chase_sets_payments_payment_outcome_runner::postgres::{
    Done, First, run_payment_reconciliation_after,
};
pub use chase_sets_payments_payment_outcome_runner::postgres::{
    Endpoint, Error, FURTHER, JobPass, PaymentReconciliation,
};
use chase_sets_projection_runner::postgres::append::{clock, wakes};
use chase_sets_stripe::Stripe;
use std::time::Duration;

/// One connection, which is closed before the pass opens the one to Settlement.
const LIMITS: Limits = Limits {
    connections: 1,
    idle: Duration::from_secs(30),
    wait: Duration::from_secs(5),
    idle_transaction: Some(Duration::from_secs(8)),
};

/// How often a card may be declined says nothing here: only disputes are looked up.
const DECLINES: Limit = Limit {
    max: 0,
    window_ms: 0,
    disabled: true,
};

/// One leased pass of the job: `run_payment_reconciliation_after`, with the disputes whose report never arrived first.
pub async fn run_payment_reconciliation(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let url = target.url;
    let first =
        async |stripe: &Stripe, goes_on: &dyn Fn() -> bool| look_up(url, stripe, goes_on).await;
    run_payment_reconciliation_after(interval_ms, target, control, owner, first).await
}

async fn look_up(url: &str, stripe: &Stripe, goes_on: &dyn Fn() -> bool) -> Result<First, Error> {
    let mut db = Pool::new(url, LIMITS);
    if wakes(NAME) {
        db = db.waking(NAME);
    }
    let ear = Ear {
        db: &db,
        settlement: None,
        stripe,
        declines: DECLINES,
        commits: &Commits::default(),
    };
    let found = ear.look_up_disputes(clock()?, goes_on).await;
    let Some(found) = found.map_err(|_| Error::Database)? else {
        return Ok(First::default());
    };
    let recorded = found.recorded.len() as u64;
    let mut first = First {
        due: 0,
        ran: recorded,
        acted: recorded,
        left: Vec::new(),
    };
    for id in found.waiting {
        first.left.push((id, "dispute-of-unknown-payment".into()));
    }
    for (id, reason) in found.attention {
        let reason = reason.split(':').next().unwrap_or_default().to_owned();
        first
            .left
            .push((id.unwrap_or_else(|| "disputes".into()), reason));
    }
    // What was due is never less than what ran and what is left. A lookup that failed or was cut short is left as well.
    let told = first.ran + first.left.len() as u64;
    first.due = told.max(found.missed as u64);
    Ok(first)
}
