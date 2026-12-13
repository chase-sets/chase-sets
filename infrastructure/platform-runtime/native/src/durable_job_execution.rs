use std::future::Future;

use crate::DurableJobProgressContext;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DurableJobClaim<'a> {
    pub job_id: &'a str,
    pub owner_id: &'a str,
    pub ttl_ms: u64,
}

pub trait DurableJobClaimStore<Progress, ResultValue> {
    type Error;

    /// Extend only the matching, running job's unexpired claim. Do not append a progress event.
    fn renew_claim(
        &mut self,
        claim: DurableJobClaim<'_>,
    ) -> impl Future<Output = Result<bool, Self::Error>>;

    /// Update and renew only the matching, running job's unexpired claim,
    /// and append its progress event in the same durable transaction.
    fn update_progress(
        &mut self,
        claim: DurableJobClaim<'_>,
        progress: &Progress,
        result: Option<Option<&ResultValue>>,
    ) -> impl Future<Output = Result<bool, Self::Error>>;
}

#[derive(Debug, Eq, PartialEq)]
pub enum DurableJobExecutionError<LeaseError, StoreError> {
    Lease(LeaseError),
    Cancelled,
    ClaimLost,
    Store(StoreError),
}

/// Binds the progress coordinator to the job identity captured at claim time.
/// The store's write fence must still reject expiry or takeover during a call.
pub struct DurableJobExecutionContext<'a, Store, CheckLease, IsCancelled> {
    claim: DurableJobClaim<'a>,
    store: &'a mut Store,
    check_lease: CheckLease,
    is_cancelled: IsCancelled,
}

impl<'a, Store, CheckLease, IsCancelled>
    DurableJobExecutionContext<'a, Store, CheckLease, IsCancelled>
{
    pub fn new(
        claim: DurableJobClaim<'a>,
        store: &'a mut Store,
        check_lease: CheckLease,
        is_cancelled: IsCancelled,
    ) -> Self {
        Self {
            claim,
            store,
            check_lease,
            is_cancelled,
        }
    }
}

impl<P, R, S, L, C, E> DurableJobProgressContext<P, R> for DurableJobExecutionContext<'_, S, L, C>
where
    S: DurableJobClaimStore<P, R>,
    L: FnMut() -> Result<(), E>,
    C: FnMut() -> bool,
{
    type Error = DurableJobExecutionError<E, S::Error>;

    fn check_cancelled(&mut self) -> Result<(), Self::Error> {
        (self.check_lease)().map_err(DurableJobExecutionError::Lease)?;
        if (self.is_cancelled)() {
            return Err(DurableJobExecutionError::Cancelled);
        }
        Ok(())
    }

    async fn renew(&mut self) -> Result<(), Self::Error> {
        self.check_cancelled()?;
        require_claim(self.store.renew_claim(self.claim).await)
    }

    async fn checkpoint_progress(
        &mut self,
        progress: &P,
        result: Option<Option<&R>>,
    ) -> Result<(), Self::Error> {
        self.check_cancelled()?;
        require_claim(
            self.store
                .update_progress(self.claim, progress, result)
                .await,
        )
    }
}

fn require_claim<L, S>(write: Result<bool, S>) -> Result<(), DurableJobExecutionError<L, S>> {
    match write {
        Ok(true) => Ok(()),
        Ok(false) => Err(DurableJobExecutionError::ClaimLost),
        Err(error) => Err(DurableJobExecutionError::Store(error)),
    }
}

#[cfg(test)]
#[path = "durable_job_execution_tests.rs"]
mod tests;
