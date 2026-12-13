use std::cell::Cell;
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use serde_json::Value;

use super::*;

struct FixtureContext<'a> {
    clock: &'a Cell<f64>,
    step: &'a Value,
    calls: Vec<&'static str>,
}

impl FixtureContext<'_> {
    fn record(&mut self, call: &'static str) -> Result<(), &'static str> {
        self.calls.push(call);
        if call != "cancel" {
            self.clock
                .set(self.clock.get() + self.step["elapsed"].as_f64().unwrap_or(0.0));
        }
        if self.step["failure"].as_str() == Some(call) {
            Err(call)
        } else {
            Ok(())
        }
    }
}

impl DurableJobProgressContext<Value, u64> for FixtureContext<'_> {
    type Error = &'static str;

    fn check_cancelled(&mut self) -> Result<(), Self::Error> {
        self.record("cancel")
    }

    async fn renew(&mut self) -> Result<(), Self::Error> {
        self.record("renew")
    }

    async fn checkpoint_progress(
        &mut self,
        progress: &Value,
        result: Option<Option<&u64>>,
    ) -> Result<(), Self::Error> {
        assert_eq!(progress, self.step);
        assert_eq!(
            result.map(|value| value.copied()),
            self.step.get("result").map(Value::as_u64)
        );
        self.record("checkpoint")
    }
}

fn ready<T>(operation: impl Future<Output = T>) -> T {
    match pin!(operation).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("fixture operation must not block"),
    }
}

#[test]
fn matches_the_incumbent_checkpoint_and_renewal_sequence() {
    let fixture: Value =
        serde_json::from_str(include_str!("../durable-job-progress.fixture.json")).unwrap();
    let options = &fixture["options"];
    let mut checkpoint = DurableJobProgressCheckpoint::new(DurableJobProgressOptions {
        min_checkpoint_interval_ms: options["minIntervalMs"].as_f64().unwrap(),
        min_completed_delta: options["minCompletedDelta"].as_f64().unwrap(),
        min_renew_interval_ms: options["minRenewIntervalMs"].as_f64().unwrap(),
    });

    for (index, step) in fixture["cases"].as_array().unwrap().iter().enumerate() {
        let clock = Cell::new(step["now"].as_f64().unwrap());
        let mut context = FixtureContext {
            clock: &clock,
            step,
            calls: Vec::new(),
        };
        let result = step.get("result").map(Value::as_u64);
        let result = result.as_ref().map(Option::as_ref);
        let completed = step["completed"].as_f64();
        let observed = if step["flush"].as_bool() == Some(true) {
            ready(checkpoint.flush(&mut context, step, result, completed, || clock.get()))
        } else {
            ready(checkpoint.checkpoint(
                &mut context,
                step,
                result,
                completed,
                step["terminal"].as_bool().unwrap_or(false),
                || clock.get(),
            ))
        };
        assert_eq!(observed.err(), step["failure"].as_str(), "step {index}");
        let calls: Vec<_> = step["calls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|call| call.as_str().unwrap())
            .collect();
        assert_eq!(context.calls, calls, "step {index}");
    }
}
