//! What the internal routes tell.

use crate::{Board, Unverified, Worker};
use chase_sets_platform_runtime::{WakeTimestampSource, attribute_projection_hot_lag};
use chase_sets_projection_runner::postgres::append::now;
use chase_sets_projection_schedule::{Cause, Failure};
use serde_json::{Map, Value, json};

fn degraded(name: &str, message: &str) -> Value {
    json!({
        "status": "degraded",
        "checks": [{ "name": name, "status": "degraded", "message": message }],
    })
}

/// `/health/ready` while the process stops.
pub(crate) fn draining() -> Value {
    degraded("process.draining", "Process is draining for shutdown.")
}

/// Why the worker is not ready, as far as its own databases go. One that never reached a database
/// stalls a rollout: an outage ends, and a wrong database, role or credential does not.
pub(crate) fn unready(unverified: Option<Unverified>) -> Option<Value> {
    const NAME: &str = "native-host.databases";
    let Some(Unverified {
        contexts,
        misconfigured,
    }) = unverified
    else {
        return Some(degraded(
            NAME,
            "The native host's schedule has not started.",
        ));
    };
    if contexts.is_empty() {
        return None;
    }
    let told = if misconfigured.is_empty() {
        format!("The native host has not reached: {}.", contexts.join(", "))
    } else {
        let names = misconfigured.join(", ");
        format!("The native host refuses the database, role or credential of: {names}.")
    };
    Some(degraded(NAME, &told))
}

/// `/internal/workers/status`
pub(crate) async fn told(worker: &impl Worker, board: &impl Board) -> Result<Value, Failure> {
    let mut told = Map::from_iter([("status".to_owned(), Value::from("ok"))]);
    let held = board.status().await?;
    told.extend(worker.status());
    told.extend(held);
    Ok(told.into())
}

/// `/internal/workers/hot-lag-evidence`
pub(crate) async fn hot_lag(worker: &impl Worker, board: &impl Board) -> Result<Value, Failure> {
    let at = now().map_err(|_| Failure::from(Cause::Refused))?;
    let status = told(worker, board).await?;
    let snapshots = board.snapshots().await?;
    // What it told holds its dates as text.
    let source = WakeTimestampSource::SerializedSnapshot;
    Ok(attribute_projection_hot_lag(
        &at,
        &status,
        &snapshots,
        &[],
        source,
    ))
}
