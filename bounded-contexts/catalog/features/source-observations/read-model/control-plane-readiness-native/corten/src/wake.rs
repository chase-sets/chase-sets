use std::time::Duration;

use chase_sets_platform_runtime::durable_job_waiter::{
    DurableJobListener, DurableJobWaitOutcome, DurableJobWaiter,
};

use crate::{ReplayCancellation, ReplayUnavailable};

const CHANNEL: &str = "catalog_source_observation_durable_job_events";

/// Catalog-owned channel selection for the integration-job replay. The host
/// supplies and settles the admitted dedicated listener; this never opens one.
#[derive(Clone)]
pub struct IntegrationJobWake(DurableJobWaiter);

impl IntegrationJobWake {
    pub fn new() -> (Self, DurableJobListener) {
        let (waiter, listener) =
            DurableJobWaiter::new(CHANNEL).expect("fixed Catalog durable job channel");
        (Self(waiter), listener)
    }

    pub async fn wait_for_job(
        &self,
        job_id: &str,
        poll: Duration,
        cancelled: &ReplayCancellation,
    ) -> Result<(), ReplayUnavailable> {
        match self
            .0
            .wait(job_id, tokio::time::sleep(poll), cancelled.closed())
            .await
        {
            DurableJobWaitOutcome::Notified | DurableJobWaitOutcome::TimedOut => Ok(()),
            DurableJobWaitOutcome::Aborted => Err(ReplayUnavailable),
        }
    }

    pub fn stop(&self) {
        self.0.stop();
    }
}
