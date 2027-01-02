//! How many lanes the TypeScript worker runs for each kind of durable job. The native worker runs the
//! first of each, and a second of those that promote sets, so it has to know when it is told to run
//! more. The lanes that promote sets also share how many records they may have claimed at a time.

use crate::env::Env;

const LANES: [&str; 12] = [
    "CHANNELS_OUTBOUND_OPERATION_LANE_COUNT",
    "SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT",
    "SOURCE_OBSERVATION_BULK_JOB_WORKFLOW_MAX_ACTIVE_CLAIMS",
    "SOURCE_OBSERVATION_BULK_JOB_MAX_ACTIVE_CLAIMS_PER_JOB",
    "CATALOG_AUTHORING_BULK_JOB_LANE_COUNT",
    "SOURCE_OBSERVATION_INTEGRATION_JOB_LANE_COUNT",
    "INVENTORY_IMPORT_BATCH_JOB_LANE_COUNT",
    "PRICING_RECOMMENDATION_JOB_LANE_COUNT",
    "PRICING_REPRICING_EVALUATION_JOB_LANE_COUNT",
    "PRICING_REPRICING_DRY_RUN_JOB_LANE_COUNT",
    "PRICING_BULK_REPRICE_JOB_LANE_COUNT",
    "SETTLEMENT_PAYOUT_RECONCILIATION_JOB_LANE_COUNT",
];

/// Each under the name of its variable.
pub(crate) fn read(env: &Env<'_>) -> Vec<(&'static str, f64)> {
    LANES.map(|name| (name, env.positive(name, 1.0))).into()
}
