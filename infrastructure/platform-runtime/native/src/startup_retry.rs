#[derive(Clone, Copy, Debug)]
pub struct StartupRetry {
    budget_ms: u64,
    delay_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::future::poll_fn;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    #[test]
    fn waits_for_the_retry_sleep_before_starting_the_next_operation() {
        let now = Cell::new(0);
        let attempts = Cell::new(0);
        let sleep_elapsed = Cell::new(false);
        let failure = String::from("first attempt");
        let mut run = pin!(StartupRetry::new(500, 1_000).run(
            "bootstrap",
            async || {
                attempts.set(attempts.get() + 1);
                if attempts.get() == 1 {
                    Err(&failure)
                } else {
                    Ok("ready")
                }
            },
            || now.get(),
            async |delay| {
                assert_eq!(delay, 500);
                poll_fn(|_| {
                    if sleep_elapsed.get() {
                        now.set(delay);
                        Poll::Ready(())
                    } else {
                        Poll::Pending
                    }
                })
                .await;
            },
            |event| {
                assert_eq!(event.attempt, 1);
                assert_eq!(event.next_delay_ms, Some(500));
                assert!(std::ptr::eq(*event.error, &failure));
            },
        ));
        let mut cx = Context::from_waker(Waker::noop());
        assert!(run.as_mut().poll(&mut cx).is_pending());
        assert_eq!(attempts.get(), 1);
        sleep_elapsed.set(true);
        assert_eq!(run.as_mut().poll(&mut cx), Poll::Ready(Ok("ready")));
        assert_eq!(attempts.get(), 2);
    }
}

impl Default for StartupRetry {
    fn default() -> Self {
        Self::new(60_000, 1_000)
    }
}

#[derive(Debug)]
pub struct StartupRetryFailure<'a, E> {
    pub operation_name: &'a str,
    pub attempt: u64,
    pub budget_ms: u64,
    pub elapsed_ms: u64,
    /// None means this failure exhausted the retry budget.
    pub next_delay_ms: Option<u64>,
    pub error: &'a E,
}

impl StartupRetry {
    /// Accepts milliseconds already normalized by the caller's configuration.
    pub const fn new(budget_ms: u64, delay_ms: u64) -> Self {
        Self {
            budget_ms,
            delay_ms,
        }
    }

    /// The deadline is checked after an operation fails. An in-flight operation
    /// may succeed after the deadline, including the attempt after a clipped sleep.
    pub async fn run<T, E>(
        self,
        operation_name: &str,
        mut run: impl AsyncFnMut() -> Result<T, E>,
        mut now_ms: impl FnMut() -> u64,
        mut sleep_ms: impl AsyncFnMut(u64),
        mut observe: impl FnMut(StartupRetryFailure<'_, E>),
    ) -> Result<T, E> {
        let started_ms = now_ms();
        let mut attempt = 0_u64;
        loop {
            attempt = attempt.saturating_add(1);
            let error = match run().await {
                Ok(value) => return Ok(value),
                Err(error) => error,
            };
            let elapsed_ms = now_ms().saturating_sub(started_ms);
            let remaining_ms = self.budget_ms.saturating_sub(elapsed_ms);
            let next_delay_ms = (remaining_ms > 0).then_some(self.delay_ms.min(remaining_ms));
            observe(StartupRetryFailure {
                operation_name,
                attempt,
                budget_ms: self.budget_ms,
                elapsed_ms,
                next_delay_ms,
                error: &error,
            });
            match next_delay_ms {
                Some(delay) => sleep_ms(delay).await,
                None => return Err(error),
            }
        }
    }
}
