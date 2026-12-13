use std::{
    future::{Future, poll_fn},
    num::NonZeroU64,
    pin::pin,
    task::Poll,
};

use serde_json::{Map, Value};

pub(crate) const CONSUMED_EVENT_TYPES: &str = "consumedEventTypes";

const WORKER_HEARTBEAT: &str = concat!(
    "INSERT INTO platform_worker_heartbeats ( worker_id, worker_kind, metadata, started_at, heartbeat_at ) ",
    "VALUES ($1, $2, $3::jsonb, now(), now()) ",
    "ON CONFLICT (worker_id) DO UPDATE SET worker_kind = EXCLUDED.worker_kind, ",
    "metadata = EXCLUDED.metadata, heartbeat_at = EXCLUDED.heartbeat_at"
);

pub struct SubscriptionEventTypes<'a> {
    pub event_types: Option<&'a [&'a str]>,
    pub handler_keys: &'a [&'a str],
}

/// An explicit (even empty) filter takes precedence over the handler keys.
pub fn consumed_event_types<'a>(runners: &[SubscriptionEventTypes<'a>]) -> Vec<&'a str> {
    let mut types: Vec<_> = runners
        .iter()
        .flat_map(|runner| runner.event_types.unwrap_or(runner.handler_keys))
        .copied()
        .collect();
    // Match the incumbent JavaScript string order, including non-ASCII input.
    types.sort_unstable_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    types.dedup();
    types
}

pub struct WorkerHeartbeat<'a> {
    worker_id: &'a str,
    worker_kind: &'a str,
    metadata: Map<String, Value>,
}

impl<'a> WorkerHeartbeat<'a> {
    pub fn new(worker_id: &'a str, worker_kind: &'a str, metadata: Map<String, Value>) -> Self {
        Self {
            worker_id,
            worker_kind,
            metadata,
        }
    }

    /// Report only the filters of the registered subscription runners. Once
    /// present, an empty list is distinct from absent metadata from old workers.
    pub fn report_subscriptions(mut self, runners: &[SubscriptionEventTypes<'_>]) -> Self {
        self.metadata.insert(
            CONSUMED_EVENT_TYPES.into(),
            Value::from(consumed_event_types(runners)),
        );
        self
    }

    /// Execute on the caller's reviewed control-plane authority. The SQL keeps
    /// the server's original started_at when an existing worker renews.
    pub async fn record<E>(
        &self,
        run: impl AsyncFnOnce(&'static str, [&str; 3]) -> Result<(), E>,
    ) -> Result<(), E> {
        let metadata = serde_json::to_string(&self.metadata).expect("JSON value serializes");
        run(
            WORKER_HEARTBEAT,
            [self.worker_id, self.worker_kind, &metadata],
        )
        .await
    }

    /// Refresh the existing receipt. Only one write may be in flight; a slow
    /// write cannot queue more writes. A submitted write is drained on stop,
    /// so the host must give the bound writer a real operation deadline.
    pub async fn maintain<E, Timer: Future<Output = ()>>(
        &self,
        interval_ms: NonZeroU64,
        monotonic_ms: impl Fn() -> u64,
        wait_ms: impl Fn(u64) -> Timer,
        shutdown: impl Future<Output = ()>,
        mut write: impl AsyncFnMut(&'static str, [&str; 3]) -> Result<(), E>,
        mut on_error: impl FnMut(E),
    ) {
        let mut shutdown = pin!(shutdown);
        let mut next_due = monotonic_ms().saturating_add(interval_ms.get());
        loop {
            if poll_fn(|cx| Poll::Ready(shutdown.as_mut().poll(cx).is_ready())).await {
                return;
            }
            let mut timer = pin!(wait_ms(next_due.saturating_sub(monotonic_ms())));
            let refresh = poll_fn(|cx| {
                if shutdown.as_mut().poll(cx).is_ready() {
                    Poll::Ready(false)
                } else {
                    timer.as_mut().poll(cx).map(|()| true)
                }
            })
            .await;
            if !refresh {
                return;
            }
            next_due = monotonic_ms().saturating_add(interval_ms.get());
            if let Err(error) = self.record(&mut write).await {
                on_error(error);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{StartupRetry, WorkerStartup};
    use std::cell::Cell;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    #[test]
    fn reports_only_registered_filters_and_uses_javascript_string_order() {
        let runners = [
            SubscriptionEventTypes {
                event_types: Some(&[]),
                handler_keys: &["opted-out"],
            },
            SubscriptionEventTypes {
                event_types: Some(&["z", "z"]),
                handler_keys: &["shadowed"],
            },
            SubscriptionEventTypes {
                event_types: None,
                handler_keys: &["z", "a", "\u{10000}", "\u{e000}"],
            },
        ];
        assert_eq!(
            consumed_event_types(&runners),
            ["a", "z", "\u{10000}", "\u{e000}"]
        );
    }

    #[test]
    fn runner_start_waits_for_the_fixed_heartbeat_write_to_succeed() {
        let heartbeat = WorkerHeartbeat::new("worker-1", "platform-worker", Map::new())
            .report_subscriptions(&[SubscriptionEventTypes {
                event_types: Some(&["ported.event"]),
                handler_keys: &["not-consumed"],
            }]);
        let attempts = Cell::new(0);
        let started = Cell::new(false);
        let now = Cell::new(0);
        let startup = WorkerStartup {
            name: "Platform worker",
            database_pool_max: 1,
            groups: &[],
            allow_over_pool_capacity: false,
            retry: StartupRetry::new(5, 5),
        }
        .start(
            async |_| {
                heartbeat
                    .record(async |statement, bindings| {
                        assert_eq!(statement, WORKER_HEARTBEAT);
                        assert_eq!(
                            bindings,
                            [
                                "worker-1",
                                "platform-worker",
                                r#"{"consumedEventTypes":["ported.event"]}"#
                            ]
                        );
                        assert!(!started.get());
                        attempts.set(attempts.get() + 1);
                        if attempts.get() == 1 {
                            Err("transient")
                        } else {
                            Ok(())
                        }
                    })
                    .await
            },
            |_| {
                assert_eq!(attempts.get(), 2);
                started.set(true);
            },
            || now.get(),
            async |delay| now.set(now.get() + delay),
            |event| assert_eq!(*event.error, "transient"),
        );
        assert!(matches!(
            pin!(startup).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(Ok(_))
        ));
        assert!(started.get());
    }
}
