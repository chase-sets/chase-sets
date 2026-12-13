use std::fmt;

use crate::{StartupRetry, StartupRetryFailure};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RunnerGroupCapacity<'a> {
    pub name: &'a str,
    pub runner_count: u32,
    pub max_concurrent_runners: u32,
    pub reserved_runner_slots: u32,
    pub reserved_runner_count: u32,
    pub shared_runner_count: u32,
}

#[derive(Debug, Eq, PartialEq)]
pub struct RunnerCapacity<'a> {
    pub database_pool_max: u32,
    pub configured_runner_concurrency: u64,
    pub reserved_runner_slots: u64,
    pub over_pool_capacity: bool,
    pub groups: &'a [RunnerGroupCapacity<'a>],
}

impl<'a> RunnerCapacity<'a> {
    fn summarize(database_pool_max: u32, groups: &'a [RunnerGroupCapacity<'a>]) -> Self {
        let configured_runner_concurrency = groups
            .iter()
            .map(|group| u64::from(group.max_concurrent_runners))
            .sum();
        let reserved_runner_slots = groups
            .iter()
            .map(|group| u64::from(group.reserved_runner_slots))
            .sum();
        Self {
            database_pool_max,
            configured_runner_concurrency,
            reserved_runner_slots,
            over_pool_capacity: configured_runner_concurrency > u64::from(database_pool_max),
            groups,
        }
    }

    fn validate(&self, worker: &str, allow_over_pool_capacity: bool) -> Result<(), String> {
        if self.over_pool_capacity && !allow_over_pool_capacity {
            return Err(format!(
                "{worker} runner concurrency ({}) exceeds DATABASE_POOL_MAX ({}). Lower WORKER_*_MAX_CONCURRENT_RUNNERS or set ALLOW_WORKER_OVER_POOL_CAPACITY=true for local testing only.",
                self.configured_runner_concurrency, self.database_pool_max
            ));
        }
        for (index, group) in self.groups.iter().enumerate() {
            let name = group.name;
            if self.groups[..index].iter().any(|other| other.name == name) {
                return Err(format!("{worker} has duplicate runner group '{name}'."));
            }
            let label = || format!("{worker} runner group '{name}'");
            let slots = group.reserved_runner_slots;
            let runners = group.reserved_runner_count;
            if slots > 0 && runners == 0 {
                return Err(format!(
                    "{} reserves {slots} slot(s) but has no reserved-capacity runners.",
                    label()
                ));
            }
            if runners > 0 && slots == 0 {
                return Err(format!(
                    "{} has {runners} reserved-capacity runner(s) but reserves no slots.",
                    label()
                ));
            }
            if slots > runners {
                return Err(format!(
                    "{} reserves {slots} slot(s) for {runners} reserved-capacity runner(s).",
                    label()
                ));
            }
            let required = u64::from(slots) + u64::from(group.shared_runner_count > 0);
            if required > u64::from(group.max_concurrent_runners) {
                return Err(format!(
                    "{} must allow {required} concurrent runner(s) to keep {slots} reserved slot(s) isolated from shared work.",
                    label()
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum WorkerStartupError<E> {
    Capacity(String),
    Heartbeat(E),
}

impl<E: fmt::Display> fmt::Display for WorkerStartupError<E> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Capacity(message) => f.write_str(message),
            Self::Heartbeat(error) => error.fmt(f),
        }
    }
}

pub struct WorkerStartup<'a> {
    pub name: &'a str,
    pub database_pool_max: u32,
    pub groups: &'a [RunnerGroupCapacity<'a>],
    pub allow_over_pool_capacity: bool,
    pub retry: StartupRetry,
}

impl<'a> WorkerStartup<'a> {
    /// Admit the runner loops, then persist their first heartbeat before starting
    /// them. The root owns the real heartbeat, periodic timer and loop handles.
    pub async fn start<E>(
        self,
        heartbeat: impl AsyncFnMut(&RunnerCapacity<'a>) -> Result<(), E>,
        start_runner_loops: impl FnOnce(&RunnerCapacity<'a>),
        now_ms: impl FnMut() -> u64,
        sleep_ms: impl AsyncFnMut(u64),
        observe: impl FnMut(StartupRetryFailure<'_, E>),
    ) -> Result<RunnerCapacity<'a>, WorkerStartupError<E>> {
        let capacity = self.admit(heartbeat, now_ms, sleep_ms, observe).await?;
        start_runner_loops(&capacity);
        Ok(capacity)
    }

    /// Obtain the checked startup receipt before handing a runner to its driver.
    pub async fn admit<E>(
        self,
        mut heartbeat: impl AsyncFnMut(&RunnerCapacity<'a>) -> Result<(), E>,
        now_ms: impl FnMut() -> u64,
        sleep_ms: impl AsyncFnMut(u64),
        observe: impl FnMut(StartupRetryFailure<'_, E>),
    ) -> Result<RunnerCapacity<'a>, WorkerStartupError<E>> {
        let capacity = RunnerCapacity::summarize(self.database_pool_max, self.groups);
        capacity
            .validate(self.name, self.allow_over_pool_capacity)
            .map_err(WorkerStartupError::Capacity)?;
        self.retry
            .run(
                "record initial worker heartbeat",
                async || heartbeat(&capacity).await,
                now_ms,
                sleep_ms,
                observe,
            )
            .await
            .map_err(WorkerStartupError::Heartbeat)?;
        Ok(capacity)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::future::poll_fn;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    #[test]
    fn does_not_start_while_the_initial_heartbeat_is_pending() {
        let heartbeat_committed = Cell::new(false);
        let started = Cell::new(false);
        let config = WorkerStartup {
            name: "Platform worker",
            database_pool_max: 1,
            groups: &[RunnerGroupCapacity {
                name: "jobs",
                runner_count: 1,
                max_concurrent_runners: 1,
                reserved_runner_slots: 0,
                reserved_runner_count: 0,
                shared_runner_count: 1,
            }],
            allow_over_pool_capacity: false,
            retry: StartupRetry::default(),
        };
        let mut run = pin!(config.start(
            async |_| {
                poll_fn(|_| {
                    if heartbeat_committed.get() {
                        Poll::Ready(Ok::<(), ()>(()))
                    } else {
                        Poll::Pending
                    }
                })
                .await
            },
            |_| started.set(true),
            || 0,
            async |_| panic!("a pending heartbeat must not be retried"),
            |_| panic!("a pending heartbeat is not a failure"),
        ));

        let mut cx = Context::from_waker(Waker::noop());
        assert!(run.as_mut().poll(&mut cx).is_pending());
        assert!(!started.get());
        heartbeat_committed.set(true);
        assert!(matches!(run.as_mut().poll(&mut cx), Poll::Ready(Ok(_))));
        assert!(started.get());
    }
}
