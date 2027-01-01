//! How many lanes the TypeScript worker runs for each kind of durable job. The native worker runs the
//! first of each and no other, so it has to know when it is told to run more.

use crate::env::Env;

const LANES: [&str; 10] = [
    "CHANNELS_OUTBOUND_OPERATION_LANE_COUNT",
    "SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT",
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
