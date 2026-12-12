use chase_sets_bounded_context_runtime::{
    ApplicationEvent, ApplicationOperation, ApplicationReply, BlockedStreamRow,
    CheckpointOperation, CheckpointRecoveryRow, SubscriptionApplicationTransaction,
    SubscriptionHandlerProgress, SubscriptionPageTarget, SubscriptionPoison,
    SubscriptionPoisonTarget, SubscriptionStreamTarget,
};
use chase_sets_identity_founders_cohort_worker::{FounderClaimTarget, OwnedFounderCohortEvent};

use crate::{FOUNDER_CONTEXT, FOUNDER_PROJECTION, FounderReplayGeneration, FounderReplayTarget};

const LOCK_FOUNDER_GENERATION: &str = include_str!("lock_founder_generation.sql");

#[derive(Debug, Eq, PartialEq)]
pub enum FounderReplayTargetError<E> {
    Target(E),
    GenerationChanged,
    LeaseLost,
    Rollback { original: Box<Self>, failure: E },
}

impl<E> From<E> for FounderReplayTargetError<E> {
    fn from(value: E) -> Self {
        Self::Target(value)
    }
}

pub(super) struct GenerationFencedTarget<'a, D, F> {
    target: &'a mut D,
    generation: FounderReplayGeneration,
    active: &'a F,
}

impl<'a, D: FounderReplayTarget, F: Fn() -> bool> GenerationFencedTarget<'a, D, F> {
    pub(super) fn new(
        target: &'a mut D,
        generation: FounderReplayGeneration,
        active: &'a F,
    ) -> Self {
        Self {
            target,
            generation,
            active,
        }
    }

    fn require_active(&self) -> Result<(), FounderReplayTargetError<D::Error>> {
        if (self.active)() {
            Ok(())
        } else {
            Err(FounderReplayTargetError::LeaseLost)
        }
    }

    async fn lock_generation(&mut self) -> Result<(), FounderReplayTargetError<D::Error>> {
        self.require_active()?;
        // Keep the row locks until commit. The incumbent updates the generation
        // when rebuilding. An unlocked second read could race the first write.
        let current = self
            .target
            .read_founder_generation(
                LOCK_FOUNDER_GENERATION,
                [FOUNDER_CONTEXT, FOUNDER_PROJECTION],
            )
            .await?;
        self.require_active()?;
        if current.as_ref() != Some(&self.generation) {
            return Err(FounderReplayTargetError::GenerationChanged);
        }
        Ok(())
    }

    // Deferred stream and poison writes are otherwise independent statements.
    // Give each its own generation-locked transaction without combining them
    // with the incumbent's separately committed failure receipt.
    async fn write_short(
        &mut self,
        write: impl AsyncFnOnce(&mut D) -> Result<(), D::Error>,
    ) -> Result<(), FounderReplayTargetError<D::Error>> {
        self.require_active()?;
        let result = async {
            self.target.begin().await?;
            self.lock_generation().await?;
            write(self.target).await?;
            self.require_active()?;
            self.target.commit().await?;
            Ok(())
        }
        .await;
        match result {
            Ok(()) => Ok(()),
            Err(original) => match self.target.rollback().await {
                Ok(()) => Err(original),
                Err(failure) => Err(FounderReplayTargetError::Rollback {
                    original: Box::new(original),
                    failure,
                }),
            },
        }
    }
}

impl<D: FounderReplayTarget, F: Fn() -> bool> FounderClaimTarget
    for GenerationFencedTarget<'_, D, F>
{
    async fn read_checkpoint_recovery(
        &mut self,
        sql: &'static str,
        key: &str,
    ) -> Result<Option<CheckpointRecoveryRow>, Self::Error> {
        Ok(self.target.read_checkpoint_recovery(sql, key).await?)
    }
}

impl<D: FounderReplayTarget, F: Fn() -> bool>
    SubscriptionApplicationTransaction<OwnedFounderCohortEvent>
    for GenerationFencedTarget<'_, D, F>
{
    type Error = FounderReplayTargetError<D::Error>;

    async fn begin(&mut self) -> Result<(), Self::Error> {
        self.target.begin().await?;
        self.lock_generation().await
    }

    async fn ledger(
        &mut self,
        op: ApplicationOperation<'_>,
    ) -> Result<ApplicationReply, Self::Error> {
        Ok(self.target.ledger(op).await?)
    }

    async fn apply(
        &mut self,
        event: &OwnedFounderCohortEvent,
    ) -> Result<SubscriptionHandlerProgress, Self::Error> {
        Ok(self.target.apply(event).await?)
    }

    async fn commit(&mut self) -> Result<(), Self::Error> {
        Ok(self.target.commit().await?)
    }

    async fn rollback(&mut self) -> Result<(), Self::Error> {
        Ok(self.target.rollback().await?)
    }
}

impl<D: FounderReplayTarget, F: Fn() -> bool> SubscriptionPageTarget<OwnedFounderCohortEvent>
    for GenerationFencedTarget<'_, D, F>
{
    async fn write_checkpoint(&mut self, op: CheckpointOperation<'_>) -> Result<u64, Self::Error> {
        let rows = self.target.write_checkpoint(op).await?;
        if matches!(op, CheckpointOperation::Begin) {
            self.lock_generation().await?;
        }
        Ok(rows)
    }

    async fn read_application_age_ms(
        &mut self,
        sql: &'static str,
        key: &str,
        event_id: &str,
    ) -> Result<Option<f64>, Self::Error> {
        Ok(self
            .target
            .read_application_age_ms(sql, key, event_id)
            .await?)
    }
}

impl<D: FounderReplayTarget, F: Fn() -> bool> SubscriptionStreamTarget<OwnedFounderCohortEvent>
    for GenerationFencedTarget<'_, D, F>
{
    async fn read_blocked_stream(
        &mut self,
        sql: &'static str,
        key: &str,
        stream_id: &str,
    ) -> Result<Option<BlockedStreamRow>, Self::Error> {
        Ok(self.target.read_blocked_stream(sql, key, stream_id).await?)
    }

    async fn record_deferred(
        &mut self,
        sql: &'static str,
        key: &str,
        stream_id: &str,
        position: i64,
        version: i64,
    ) -> Result<(), Self::Error> {
        self.write_short(async |target| {
            target
                .record_deferred(sql, key, stream_id, position, version)
                .await
        })
        .await
    }
}

impl<D: FounderReplayTarget, F: Fn() -> bool> SubscriptionPoisonTarget<OwnedFounderCohortEvent>
    for GenerationFencedTarget<'_, D, F>
{
    async fn upsert_poison_event(
        &mut self,
        sql: &'static str,
        poison: SubscriptionPoison<'_>,
        event: ApplicationEvent<'_>,
    ) -> Result<(), Self::Error> {
        self.write_short(async |target| target.upsert_poison_event(sql, poison, event).await)
            .await
    }

    async fn upsert_poison_blocked_stream(
        &mut self,
        sql: &'static str,
        key: &str,
        stream_id: &str,
        position: i64,
        version: i64,
    ) -> Result<(), Self::Error> {
        self.write_short(async |target| {
            target
                .upsert_poison_blocked_stream(sql, key, stream_id, position, version)
                .await
        })
        .await
    }
}
