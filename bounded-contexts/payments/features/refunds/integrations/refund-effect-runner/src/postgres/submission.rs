//! Lets a refund that a pass reserved reach Stripe soon. The incumbent asks at once, after
//! its commit. Here `payments.reconciliation` does, so a pass that reserved any makes that
//! job due.
use super::{Endpoint, Error};
use chase_sets_projection_runner::postgres::job;
use std::{cell::Cell, time::Duration};

const RECONCILIATION: &str = "payments.reconciliation";
/// Many refunds in a row start it no more often than this.
const APART: Duration = Duration::from_secs(30);

tokio::task_local! {
    /// Whether the pass this task runs reserved a refund.
    static RESERVED: Cell<bool>;
}

/// Says that this pass reserved a refund that waits to be submitted. One whose transaction
/// then fails only starts the job for nothing.
pub fn reserved() {
    let _ = RESERVED.try_with(|reserved| reserved.set(true));
}

/// Runs a pass, also one that fails after an earlier refund was stored, and then makes the
/// job due if it reserved any. When that fails, the job comes at its next interval.
pub async fn soon_after<T>(
    pass: impl Future<Output = Result<T, Error>>,
    control: Endpoint<'_>,
) -> Result<T, Error> {
    let pass = async {
        let ended = pass.await;
        (ended, RESERVED.with(Cell::get))
    };
    let (ended, reserved) = RESERVED.scope(Cell::new(false), pass).await;
    if reserved {
        let _ = job::bring_forward(control, RECONCILIATION, APART).await;
    }
    ended
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_job_is_the_one_that_submits_refunds() {
        let jobs = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");
        assert!(jobs.contains(&format!("\"{RECONCILIATION}\"")));
    }
}
