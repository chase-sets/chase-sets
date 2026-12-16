use std::future::Future;

use crate::{
    ApplicationLease, AppliedSubscriptionEvent, ApplySubscriptionEventError,
    SubscriptionApplicationTransaction, SubscriptionEvent, apply_subscription_event,
};

pub(crate) const SELECT_BLOCKED: &str = r#"SELECT
    projection_key,
    stream_id,
    first_blocked_global_position,
    first_blocked_stream_version,
    last_seen_global_position,
    deferred_event_count,
    state
FROM event_projection_blocked_streams
WHERE projection_key = $1
  AND stream_id = $2
  AND state IN ('blocked', 'retrying')"#;

pub(crate) const DEFER: &str = r#"INSERT INTO event_projection_blocked_streams (
    projection_key,
    stream_id,
    first_blocked_global_position,
    first_blocked_stream_version,
    last_seen_global_position,
    deferred_event_count,
    state,
    updated_at
) VALUES ($1, $2, $3::bigint, $4::bigint, $3::bigint, 1, 'blocked', now())
ON CONFLICT (projection_key, stream_id)
DO UPDATE SET
    last_seen_global_position = GREATEST(
        event_projection_blocked_streams.last_seen_global_position,
        EXCLUDED.last_seen_global_position
    ),
    deferred_event_count = event_projection_blocked_streams.deferred_event_count + 1,
    state = 'blocked',
    updated_at = EXCLUDED.updated_at"#;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum SubscriptionErrorPolicy {
    #[default]
    StrictPerStream,
    GlobalStrict,
}

#[derive(Debug)]
pub struct BlockedStreamRow {
    pub projection_key: String,
    pub stream_id: String,
    pub first_blocked_global_position: i64,
    pub first_blocked_stream_version: i64,
    pub last_seen_global_position: i64,
    pub deferred_event_count: i64,
    pub state: String,
}

impl BlockedStreamRow {
    pub(crate) fn valid_for(&self, key: &str, stream_id: &str) -> bool {
        const JS_MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
        self.projection_key == key
            && self.stream_id == stream_id
            && self.first_blocked_global_position >= 0
            && self.last_seen_global_position >= 0
            && (1..=JS_MAX_SAFE_INTEGER).contains(&self.first_blocked_stream_version)
            && (0..=JS_MAX_SAFE_INTEGER).contains(&self.deferred_event_count)
            && matches!(self.state.as_str(), "blocked" | "retrying")
    }
}

pub trait SubscriptionStreamTarget<T>: SubscriptionApplicationTransaction<T> {
    fn read_blocked_stream(
        &mut self,
        statement: &'static str,
        key: &str,
        stream_id: &str,
    ) -> impl Future<Output = Result<Option<BlockedStreamRow>, Self::Error>>;

    fn record_deferred(
        &mut self,
        statement: &'static str,
        key: &str,
        stream_id: &str,
        position: i64,
        version: i64,
    ) -> impl Future<Output = Result<(), Self::Error>>;
}

#[derive(Debug, Eq, PartialEq)]
pub enum MatchedSubscriptionEvent {
    Deferred,
    Application(AppliedSubscriptionEvent),
}

#[derive(Debug, Eq, PartialEq)]
pub enum MatchedSubscriptionEventError<E> {
    InvalidEvent,
    InvalidBlockedStream,
    LeaseLost,
    ReadBlockedStream(E),
    RecordDeferred(E),
    Application(ApplySubscriptionEventError<E>),
}

/// Route one event already matched to this subscription and its handler.
/// Do not report a deferral before the target acknowledges it.
pub async fn apply_matched_subscription_event<
    T: SubscriptionEvent,
    D: SubscriptionStreamTarget<T>,
>(
    db: &mut D,
    key: &str,
    event: &T,
    policy: SubscriptionErrorPolicy,
    lease: ApplicationLease<'_>,
    mut lease_active: impl FnMut() -> bool,
) -> Result<MatchedSubscriptionEvent, MatchedSubscriptionEventError<D::Error>> {
    use MatchedSubscriptionEventError::{
        Application, InvalidBlockedStream, InvalidEvent, LeaseLost, ReadBlockedStream,
        RecordDeferred,
    };
    let identity = event.application_identity();
    if !identity.valid_for_lease(key, lease) {
        return Err(InvalidEvent);
    }
    if !lease_active() {
        return Err(LeaseLost);
    }
    if policy == SubscriptionErrorPolicy::StrictPerStream {
        let blocked = db
            .read_blocked_stream(SELECT_BLOCKED, key, identity.stream_id)
            .await
            .map_err(ReadBlockedStream)?;
        if !lease_active() {
            return Err(LeaseLost);
        }
        if let Some(row) = blocked {
            if !row.valid_for(key, identity.stream_id) {
                return Err(InvalidBlockedStream);
            }
            db.record_deferred(
                DEFER,
                key,
                identity.stream_id,
                identity.global_position,
                identity.stream_version,
            )
            .await
            .map_err(RecordDeferred)?;
            if !lease_active() {
                return Err(LeaseLost);
            }
            return Ok(MatchedSubscriptionEvent::Deferred);
        }
    }
    apply_subscription_event(db, key, event, lease, lease_active)
        .await
        .map(MatchedSubscriptionEvent::Application)
        .map_err(Application)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ApplicationEvent, ApplicationOperation, ApplicationReply, SubscriptionHandlerProgress,
    };
    use std::cell::Cell;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    const KEY: &str = "items:catalog:v3";
    const STREAM: &str = "catalog.items-1";
    const POSITION: i64 = 9_007_199_254_740_995;

    struct Event;
    impl SubscriptionEvent for Event {
        fn application_identity(&self) -> ApplicationEvent<'_> {
            ApplicationEvent {
                id: "evt",
                stream_id: STREAM,
                stream_version: 4,
                global_position: POSITION,
                event_type: "Changed",
            }
        }
    }

    #[derive(Default)]
    struct Target<'a> {
        blocked: Option<BlockedStreamRow>,
        failure: Option<&'static str>,
        lose_at: Option<(&'static str, &'a Cell<bool>)>,
        trace: Vec<&'static str>,
    }

    impl Target<'_> {
        fn trace(&mut self, step: &'static str) -> Result<(), &'static str> {
            self.trace.push(step);
            if let Some((at, active)) = self.lose_at {
                if step == at {
                    active.set(false);
                }
            }
            if self.failure == Some(step) {
                Err(step)
            } else {
                Ok(())
            }
        }
    }

    impl SubscriptionApplicationTransaction<Event> for Target<'_> {
        type Error = &'static str;
        async fn begin(&mut self) -> Result<(), Self::Error> {
            self.trace("begin")
        }
        async fn commit(&mut self) -> Result<(), Self::Error> {
            self.trace("commit")
        }
        async fn rollback(&mut self) -> Result<(), Self::Error> {
            self.trace("rollback")
        }
        async fn ledger(
            &mut self,
            op: ApplicationOperation<'_>,
        ) -> Result<ApplicationReply, Self::Error> {
            match op {
                ApplicationOperation::Insert { .. } => {
                    self.trace("claim-conflict")?;
                    Ok(ApplicationReply::Status(None))
                }
                ApplicationOperation::Lock { .. } => {
                    self.trace("lock-applied")?;
                    Ok(ApplicationReply::Status(Some("applied".into())))
                }
                _ => panic!("an applied event must not be written again"),
            }
        }
        async fn apply(&mut self, _: &Event) -> Result<SubscriptionHandlerProgress, Self::Error> {
            panic!("none of these cases may call a handler")
        }
    }

    impl SubscriptionStreamTarget<Event> for Target<'_> {
        async fn read_blocked_stream(
            &mut self,
            statement: &'static str,
            key: &str,
            stream_id: &str,
        ) -> Result<Option<BlockedStreamRow>, Self::Error> {
            assert_eq!(statement, SELECT_BLOCKED);
            assert_eq!((key, stream_id), (KEY, STREAM));
            self.trace("read")?;
            Ok(self.blocked.take())
        }

        async fn record_deferred(
            &mut self,
            statement: &'static str,
            key: &str,
            stream_id: &str,
            position: i64,
            version: i64,
        ) -> Result<(), Self::Error> {
            assert_eq!(statement, DEFER);
            assert_eq!(
                (key, stream_id, position, version),
                (KEY, STREAM, POSITION, 4)
            );
            self.trace("defer")
        }
    }

    fn blocked(state: &str) -> BlockedStreamRow {
        BlockedStreamRow {
            projection_key: KEY.into(),
            stream_id: STREAM.into(),
            first_blocked_global_position: POSITION - 1,
            first_blocked_stream_version: 3,
            last_seen_global_position: POSITION - 1,
            deferred_event_count: 0,
            state: state.into(),
        }
    }

    fn run(
        target: &mut Target<'_>,
        policy: SubscriptionErrorPolicy,
    ) -> Result<MatchedSubscriptionEvent, MatchedSubscriptionEventError<&'static str>> {
        let active = target.lose_at.map(|(_, active)| active);
        let future = apply_matched_subscription_event(
            target,
            KEY,
            &Event,
            policy,
            ApplicationLease {
                owner_id: "worker",
                fencing_token: 7,
            },
            || active.is_none_or(Cell::get),
        );
        let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("recording executor yielded");
        };
        result
    }

    #[test]
    fn strict_stream_defers_before_ledger_and_global_strict_skips_stream_lookup() {
        for state in ["blocked", "retrying"] {
            let mut target = Target {
                blocked: Some(blocked(state)),
                ..Default::default()
            };
            assert_eq!(
                run(&mut target, SubscriptionErrorPolicy::StrictPerStream),
                Ok(MatchedSubscriptionEvent::Deferred)
            );
            assert_eq!(target.trace, ["read", "defer"]);
        }
        let mut target = Target::default();
        let already_applied = Ok(MatchedSubscriptionEvent::Application(
            AppliedSubscriptionEvent::AlreadyApplied,
        ));
        assert_eq!(
            run(&mut target, SubscriptionErrorPolicy::StrictPerStream),
            already_applied
        );
        assert_eq!(
            target.trace,
            ["read", "begin", "claim-conflict", "lock-applied", "commit"]
        );
        let mut target = Target {
            blocked: Some(blocked("blocked")),
            ..Default::default()
        };
        assert_eq!(
            run(&mut target, SubscriptionErrorPolicy::GlobalStrict),
            already_applied
        );
        assert_eq!(
            target.trace,
            ["begin", "claim-conflict", "lock-applied", "commit"]
        );
    }

    #[test]
    fn no_successful_deferral_on_invalid_row_io_failure_or_lease_loss() {
        let mut malformed = blocked("retrying");
        malformed.stream_id = "another".into();
        let mut target = Target {
            blocked: Some(malformed),
            ..Default::default()
        };
        assert_eq!(
            run(&mut target, SubscriptionErrorPolicy::StrictPerStream),
            Err(MatchedSubscriptionEventError::InvalidBlockedStream)
        );
        assert_eq!(target.trace, ["read"]);
        let mut target = Target {
            blocked: Some(blocked("blocked")),
            failure: Some("defer"),
            ..Default::default()
        };
        assert_eq!(
            run(&mut target, SubscriptionErrorPolicy::StrictPerStream),
            Err(MatchedSubscriptionEventError::RecordDeferred("defer"))
        );
        assert_eq!(target.trace, ["read", "defer"]);
        for (at, expected) in [("read", &["read"][..]), ("defer", &["read", "defer"][..])] {
            let active = Cell::new(true);
            let mut target = Target {
                blocked: Some(blocked("blocked")),
                lose_at: Some((at, &active)),
                ..Default::default()
            };
            assert_eq!(
                run(&mut target, SubscriptionErrorPolicy::StrictPerStream),
                Err(MatchedSubscriptionEventError::LeaseLost)
            );
            assert_eq!(target.trace, expected);
        }
    }
}
