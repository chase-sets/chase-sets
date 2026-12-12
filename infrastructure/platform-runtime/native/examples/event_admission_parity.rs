use std::io::{self, Read};
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use chase_sets_platform_runtime::{
    EventConsumerAdmission, EventConsumerRequirement, WorkerQuiesceRow,
    check_event_consumer_admission,
};
use serde_json::{Value, json};

fn cohort(source: &Value) -> Result<Option<WorkerQuiesceRow>, &'static str> {
    if source["readError"] == true {
        return Err("fixture control-plane read failed");
    }
    if source["missingRow"] == true {
        return Ok(None);
    }
    Ok(Some(WorkerQuiesceRow {
        snapshot_at_ms: source["snapshotMs"]
            .as_i64()
            .ok_or("expected snapshot time")?,
        quiesced_at_ms: source["quiescedMs"].as_i64(),
        workers: source["workers"].clone(),
        lease_owner_ids: source["leaseOwnerIds"].clone(),
    }))
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut raw = String::new();
    io::stdin().read_to_string(&mut raw)?;
    let input: Value = serde_json::from_str(&raw)?;
    let open = input["open"].as_bool().ok_or("expected switch state")?;
    let has_store = input["hasStore"]
        .as_bool()
        .ok_or("expected store availability")?;
    let requirement = EventConsumerRequirement {
        anchor: "legacy.event",
        required: &["new.event"],
    };
    let mut queries = Vec::new();
    let mut decisions = Vec::new();
    for observation in input["observations"]
        .as_array()
        .ok_or("expected observations")?
    {
        let load = has_store.then_some(async |statement, params| {
            queries.push(json!({ "statement": statement, "params": params }));
            cohort(observation)
        });
        let check = check_event_consumer_admission(open, &requirement, load);
        match pin!(check).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(Ok(EventConsumerAdmission::Admitted)) => {
                decisions.push(json!({ "admitted": true }))
            }
            Poll::Ready(Ok(EventConsumerAdmission::Refused(refusal))) => {
                let mut value = json!({ "admitted": false, "reason": refusal.reason() });
                if let Some(ids) = refusal.worker_ids() {
                    value["workerIds"] = json!(ids);
                }
                decisions.push(value);
            }
            Poll::Ready(Err(error)) => decisions.push(json!({ "error": error.to_string() })),
            Poll::Pending => return Err("fixture must be immediately ready".into()),
        }
    }
    println!("{}", json!({ "decisions": decisions, "queries": queries }));
    Ok(())
}
