//! What waits for an operator. The queue is put together with the Catalog's other routes. Here is what it
//! has to be told: how the providers' units stand, and which of the caller's imports go on.

use crate::{
    overview::words,
    routes::{Asking, now},
};
use catalog_control_plane_readiness::{
    Readiness,
    activity::{Activity, project},
};
use chase_sets_api_mounts::{Answer, Caller, Failed, Query, rows::unread};
use chase_sets_catalog_api::requests::{
    Observed, Window, active_imports, attention_queue, unknown_kind,
};
use serde_json::{Value, json};

pub async fn told(asking: &Asking, caller: &Caller, query: &Query) -> Result<Answer, Failed> {
    let Some(window) = Window::of(query) else {
        return Ok(unknown_kind());
    };
    let mut readiness = asking.readiness().await?;
    let mut active = active_imports(&asking.catalog, caller).await?;
    let Some(jobs) = summed_up(&readiness, active["items"].take(), &now()?) else {
        // An import is stored in a shape of its own, which only the TypeScript tells as it is.
        return Ok(Answer::relayed());
    };
    let Value::Array(units) = readiness["units"].take() else {
        return Err(unread());
    };
    let observed = Observed {
        units,
        jobs,
        has_all_jobs: active["completeness"] == "complete",
    };
    attention_queue(&asking.catalog, &observed, &window)
        .await
        .map(Answer::ok)
}

/// `buildCatalogIntegrationUnitActivity`: the imports of every unit. One that belongs to no unit is not
/// among them.
fn summed_up(readiness: &Value, mut jobs: Value, now: &str) -> Option<Vec<Value>> {
    // Nothing is told of what came of them, which is what takes the most to read.
    for job in jobs.as_array_mut()? {
        job["result"] = Value::Null;
    }
    let readiness: Readiness = serde_json::from_value(readiness.clone()).ok()?;
    let activity = json!({
        "activeJobs": { "items": [], "completeness": "complete" },
        "recentJobs": jobs,
        "jobSummaryTemplate": words().job_summary,
    });
    let activity: Activity = serde_json::from_value(activity).ok()?;
    let projected = project(&readiness, now, &activity).ok()?;
    let mut projected = serde_json::to_value(projected).ok()?;
    let units = projected["unitActivity"]["units"].as_array_mut()?;
    let jobs = units
        .iter_mut()
        .filter_map(|unit| match unit["recentJobs"].take() {
            Value::Array(jobs) => Some(jobs),
            _ => None,
        });
    Some(jobs.flatten().collect())
}
