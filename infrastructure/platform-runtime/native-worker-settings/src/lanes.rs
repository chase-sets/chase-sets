//! How many lanes the TypeScript worker runs for the jobs that promote cards. The native worker runs the
//! first and no other, so it has to know when it is told to run more.

use crate::env::Env;

const LANES: [&str; 1] = ["SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT"];

/// Each under the name of its variable.
pub(crate) fn read(env: &Env<'_>) -> Vec<(&'static str, f64)> {
    LANES.map(|name| (name, env.positive(name, 1.0))).into()
}
