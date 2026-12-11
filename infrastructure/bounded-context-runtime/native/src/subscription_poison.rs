use std::future::Future;

use crate::{
    ApplicationEvent, ApplicationFailureKind, ApplicationLease, ApplySubscriptionEventError,
    RecordedApplicationFailure, SubscriptionApplicationTransaction, SubscriptionEvent,
    record_subscription_application_failure,
};

const UPSERT_POISON: &str = r#"INSERT INTO event_projection_poison_events (
       projection_key,
       event_id,
       projection_name,
       projection_kind,
       target_context_name,
       source_context_name,
       projection_revision,
       subscription_version,
       stream_id,
       stream_version,
       event_type,
       global_position,
       failure_kind,
       error_message,
       error_stack,
       state,
       retry_count,
       first_seen_at,
       last_seen_at,
       resolved_at
     ) VALUES (
       $1, $2, $3, 'subscription', $4, $5, NULL, $6, $7, $8::bigint, $9, $10::bigint,
       'poison', $11, $12, 'blocked', 0, now(), now(), NULL
     )
     ON CONFLICT (projection_key, event_id)
     DO UPDATE SET
       projection_name = EXCLUDED.projection_name,
       target_context_name = EXCLUDED.target_context_name,
       source_context_name = EXCLUDED.source_context_name,
       subscription_version = EXCLUDED.subscription_version,
       stream_id = EXCLUDED.stream_id,
       stream_version = EXCLUDED.stream_version,
       event_type = EXCLUDED.event_type,
       global_position = EXCLUDED.global_position,
       error_message = EXCLUDED.error_message,
       error_stack = EXCLUDED.error_stack,
       state = 'blocked',
       last_seen_at = EXCLUDED.last_seen_at,
       resolved_at = NULL"#;

const UPSERT_BLOCKED_STREAM: &str = r#"INSERT INTO event_projection_blocked_streams (
       projection_key,
       stream_id,
       first_blocked_global_position,
       first_blocked_stream_version,
       last_seen_global_position,
       deferred_event_count,
       state,
       updated_at
     ) VALUES ($1, $2, $3::bigint, $4::bigint, $3::bigint, 0, 'blocked', now())
     ON CONFLICT (projection_key, stream_id)
     DO UPDATE SET
       first_blocked_global_position = LEAST(
         event_projection_blocked_streams.first_blocked_global_position,
         EXCLUDED.first_blocked_global_position
       ),
       first_blocked_stream_version = LEAST(
         event_projection_blocked_streams.first_blocked_stream_version,
         EXCLUDED.first_blocked_stream_version
       ),
       last_seen_global_position = GREATEST(
         event_projection_blocked_streams.last_seen_global_position,
         EXCLUDED.last_seen_global_position
       ),
       state = 'blocked',
       updated_at = EXCLUDED.updated_at"#;

#[derive(Clone, Copy, Debug)]
pub struct SubscriptionPoison<'a> {
    pub projection_key: &'a str,
    pub projection_name: &'a str,
    pub target_context_name: &'a str,
    pub source_context_name: &'a str,
    pub subscription_version: i32,
    pub message: &'a str,
    pub stack: Option<&'a str>,
}

pub trait SubscriptionPoisonTarget<T>: SubscriptionApplicationTransaction<T> {
    fn upsert_poison_event(
        &mut self,
        statement: &'static str,
        poison: SubscriptionPoison<'_>,
        event: ApplicationEvent<'_>,
    ) -> impl Future<Output = Result<(), Self::Error>>;

    fn upsert_poison_blocked_stream(
        &mut self,
        statement: &'static str,
        key: &str,
        stream_id: &str,
        position: i64,
        version: i64,
    ) -> impl Future<Output = Result<(), Self::Error>>;
}

#[derive(Debug, Eq, PartialEq)]
pub enum QuarantinedSubscriptionEvent {
    AlreadyApplied,
    Quarantined,
}

#[derive(Debug, Eq, PartialEq)]
pub enum QuarantineSubscriptionEventError<E> {
    RecordFailure(ApplySubscriptionEventError<E>),
    LeaseLost,
    UpsertPoison(E),
    UpsertBlockedStream(E),
}

/// After rolling back a failed application, commit its fenced failure receipt
/// before making the two incumbent idempotent quarantine writes. They are
/// separate statements: a partial or unconfirmed write must not advance replay.
pub async fn quarantine_failed_subscription_event<
    T: SubscriptionEvent,
    D: SubscriptionPoisonTarget<T>,
>(
    db: &mut D,
    poison: SubscriptionPoison<'_>,
    event: &T,
    lease: ApplicationLease<'_>,
    mut lease_active: impl FnMut() -> bool,
) -> Result<QuarantinedSubscriptionEvent, QuarantineSubscriptionEventError<D::Error>> {
    use QuarantineSubscriptionEventError::{
        LeaseLost, RecordFailure, UpsertBlockedStream, UpsertPoison,
    };
    let receipt = record_subscription_application_failure(
        db,
        poison.projection_key,
        event,
        lease,
        ApplicationFailureKind::Poison,
        poison.message,
        &mut lease_active,
    )
    .await
    .map_err(RecordFailure)?;
    if !lease_active() {
        return Err(LeaseLost);
    }
    if receipt == RecordedApplicationFailure::AlreadyApplied {
        return Ok(QuarantinedSubscriptionEvent::AlreadyApplied);
    }
    let identity = event.application_identity();
    db.upsert_poison_event(UPSERT_POISON, poison, identity)
        .await
        .map_err(UpsertPoison)?;
    if !lease_active() {
        return Err(LeaseLost);
    }
    db.upsert_poison_blocked_stream(
        UPSERT_BLOCKED_STREAM,
        poison.projection_key,
        identity.stream_id,
        identity.global_position,
        identity.stream_version,
    )
    .await
    .map_err(UpsertBlockedStream)?;
    if !lease_active() {
        return Err(LeaseLost);
    }
    Ok(QuarantinedSubscriptionEvent::Quarantined)
}
