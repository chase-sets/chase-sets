//! How many lanes the TypeScript worker runs for the jobs that promote cards, and how many records
//! they may have claimed at a time. The native worker runs two of these lanes, so it has to know when
//! it is told to run more.

use crate::env::Env;

const LANES: [&str; 3] = [
    "SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT",
    "SOURCE_OBSERVATION_BULK_JOB_WORKFLOW_MAX_ACTIVE_CLAIMS",
    "SOURCE_OBSERVATION_BULK_JOB_MAX_ACTIVE_CLAIMS_PER_JOB",
];

/// Each under the name of its variable.
pub(crate) fn read(env: &Env<'_>) -> Vec<(&'static str, f64)> {
    LANES.map(|name| (name, env.positive(name, 1.0))).into()
}
