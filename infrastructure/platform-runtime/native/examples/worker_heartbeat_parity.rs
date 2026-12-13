use std::io::{self, Read};
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use chase_sets_platform_runtime::{SubscriptionEventTypes, WorkerHeartbeat};
use serde_json::{Value, json};

fn event_names(input: &Value) -> Result<Vec<&str>, &str> {
    input
        .as_array()
        .ok_or("expected event array")?
        .iter()
        .map(|value| value.as_str().ok_or("expected event name"))
        .collect()
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let input: Value = serde_json::from_str(&input)?;
    let worker_id = input["workerId"].as_str().ok_or("missing worker id")?;
    let worker_kind = input["workerKind"].as_str().ok_or("missing worker kind")?;
    let metadata = match input.get("metadata") {
        Some(value) => value.as_object().ok_or("expected object metadata")?.clone(),
        None => Default::default(),
    };
    let mut heartbeat = WorkerHeartbeat::new(worker_id, worker_kind, metadata);
    if let Some(runners) = input.get("runners") {
        let filters = runners
            .as_array()
            .ok_or("expected runners")?
            .iter()
            .map(|runner| {
                Ok::<_, &str>((
                    runner.get("eventTypes").map(event_names).transpose()?,
                    event_names(&runner["handlerKeys"])?,
                ))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let subscriptions: Vec<_> = filters
            .iter()
            .map(|(events, handlers)| SubscriptionEventTypes {
                event_types: events.as_deref(),
                handler_keys: handlers,
            })
            .collect();
        heartbeat = heartbeat.report_subscriptions(&subscriptions);
    }
    let record = heartbeat.record(async |statement, params| {
        println!("{}", json!({ "statement": statement, "params": params }));
        if input["refuse"].as_bool() == Some(true) {
            Err("synthetic heartbeat failure")
        } else {
            Ok(())
        }
    });
    match pin!(record).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(Ok(())) => println!("{}", json!({ "outcome": "stored" })),
        Poll::Ready(Err(error)) => println!("{}", json!({ "outcome": error })),
        Poll::Pending => return Err("fixture must be immediately ready".into()),
    }
    Ok(())
}
