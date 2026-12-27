use std::future::Future;

#[derive(Clone, Copy)]
pub struct DurableJobProgressOptions {
    pub min_checkpoint_interval_ms: f64,
    pub min_completed_delta: f64,
    pub min_renew_interval_ms: f64,
}

impl Default for DurableJobProgressOptions {
    fn default() -> Self {
        Self {
            min_checkpoint_interval_ms: 1_000.0,
            min_completed_delta: 25.0,
            min_renew_interval_ms: 5_000.0,
        }
    }
}

/// Supplied by the claimed job. A durable checkpoint must check and renew
/// that claim in the same write, and a renewal must refuse a lost claim.
pub trait DurableJobProgressContext<Progress, ResultValue> {
    type Error;

    fn check_cancelled(&mut self) -> Result<(), Self::Error>;

    fn renew(&mut self) -> impl Future<Output = Result<(), Self::Error>>;

    fn checkpoint_progress(
        &mut self,
        progress: &Progress,
        result: Option<Option<&ResultValue>>,
    ) -> impl Future<Output = Result<(), Self::Error>>;
}

/// A serial checkpoint coordinator for one claimed job. The injected clock
/// returns wall-clock milliseconds; only acknowledged operations advance the
/// saved checkpoint and renewal times.
pub struct DurableJobProgressCheckpoint {
    options: DurableJobProgressOptions,
    last_checkpoint_ms: f64,
    last_completed: Option<f64>,
    last_renewed_ms: f64,
}

impl DurableJobProgressCheckpoint {
    pub fn new(options: DurableJobProgressOptions) -> Self {
        Self {
            options: DurableJobProgressOptions {
                min_checkpoint_interval_ms: floor_at(options.min_checkpoint_interval_ms, 0.0),
                min_completed_delta: floor_at(options.min_completed_delta, 1.0),
                min_renew_interval_ms: floor_at(options.min_renew_interval_ms, 0.0),
            },
            last_checkpoint_ms: 0.0,
            last_completed: None,
            last_renewed_ms: 0.0,
        }
    }

    pub async fn checkpoint<P, R, C: DurableJobProgressContext<P, R>>(
        &mut self,
        context: &mut C,
        progress: &P,
        result: Option<Option<&R>>,
        completed: Option<f64>,
        terminal: bool,
        now_ms: impl Fn() -> f64,
    ) -> Result<(), C::Error> {
        if terminal || self.due(completed, now_ms()) {
            return self
                .flush(context, progress, result, completed, now_ms)
                .await;
        }

        context.check_cancelled()?;
        let now = now_ms();
        if self.last_renewed_ms == 0.0
            || now - self.last_renewed_ms >= self.options.min_renew_interval_ms
        {
            context.renew().await?;
            self.last_renewed_ms = now_ms();
        }
        Ok(())
    }

    /// `None` omits the result; `Some(None)` forwards an explicit null.
    pub async fn flush<P, R, C: DurableJobProgressContext<P, R>>(
        &mut self,
        context: &mut C,
        progress: &P,
        result: Option<Option<&R>>,
        completed: Option<f64>,
        now_ms: impl Fn() -> f64,
    ) -> Result<(), C::Error> {
        context.checkpoint_progress(progress, result).await?;
        self.record(completed, now_ms());
        Ok(())
    }

    /// Whether progress is saved now: the first time, once enough more is
    /// completed and once the interval has passed. For a caller that saves it in
    /// a transaction of its own work, and then calls `record`.
    pub fn due(&self, completed: Option<f64>, now_ms: f64) -> bool {
        self.last_checkpoint_ms == 0.0
            || completed.is_some_and(|count| {
                count.is_finite()
                    && count - self.last_completed.unwrap_or(0.0)
                        >= self.options.min_completed_delta
            })
            || now_ms - self.last_checkpoint_ms >= self.options.min_checkpoint_interval_ms
    }

    /// Progress was saved, and the claim renewed with it.
    pub fn record(&mut self, completed: Option<f64>, now_ms: f64) {
        self.last_checkpoint_ms = now_ms;
        self.last_renewed_ms = now_ms;
        if let Some(count) = completed.filter(|count| count.is_finite()) {
            self.last_completed = Some(count);
        }
    }
}

fn floor_at(value: f64, lower: f64) -> f64 {
    let value = value.floor();
    if value < lower { lower } else { value }
}

#[cfg(test)]
#[path = "durable_job_progress_tests.rs"]
mod tests;
