//! The durable jobs that ended more than a week ago, deleted from every context
//! that keeps any, with what Inventory's imports leave behind: the worker's
//! `durable-jobs.retention` runner (src/scheduled-runners.ts).
//! native-durable-job-retention.test.ts holds the contexts, tables, window and
//! limit to the incumbent's.
use chase_sets_inventory_import_retention_runner::postgres as inventory_imports;
use chase_sets_projection_runner::{
    postgres::{
        Endpoint, Error,
        job::Schedule,
        sweeps::Done,
        tasks::{Task, prune_terminal_jobs, run_tasks_fenced},
    },
    prune_terminal_jobs_sql,
};
use std::{num::NonZeroU32, time::Duration};

pub struct DurableJobs;

impl DurableJobs {
    /// Its target is one of the contexts it works on; `FURTHER` are the others.
    pub const SCHEDULE: Schedule = Schedule {
        name: "durable-jobs.retention",
        target: "catalog",
        statement_seconds: NonZeroU32::new(10).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(10).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };
}

/// The contexts it opens beyond its target and the control plane.
pub const FURTHER: &[&str] = &["discovery", "inventory", "pricing", "settlement"];

/// Prunes one context's table of jobs. No kind of job in it is exempt.
macro_rules! terminal_jobs {
    ($context:literal, $name:literal, $table:literal) => {
        Task {
            context: $context,
            name: $name,
            run: |handler| {
                Box::pin(prune_terminal_jobs(
                    handler,
                    prune_terminal_jobs_sql!($table),
                    &[],
                ))
            },
        }
    };
}

const CATALOG: [Task; 3] = [
    terminal_jobs!("catalog", "authoring-jobs", "catalog_authoring_bulk_jobs"),
    terminal_jobs!(
        "catalog",
        "observation-review-jobs",
        "catalog_source_observation_bulk_review_jobs"
    ),
    terminal_jobs!(
        "catalog",
        "observation-integration-jobs",
        "catalog_source_observation_integration_durable_jobs"
    ),
];
const PRICING: [Task; 1] = [terminal_jobs!(
    "pricing",
    "recommendation-jobs",
    "pricing_recommendation_jobs"
)];
const SETTLEMENT: [Task; 1] = [terminal_jobs!(
    "settlement",
    "payout-reconciliation-jobs",
    "settlement_payout_reconciliation_jobs"
)];
const DISCOVERY: [Task; 1] = [terminal_jobs!(
    "discovery",
    "google-shopping-sync-jobs",
    "discovery_google_shopping_sync_jobs"
)];

/// Every task, one context's together.
pub fn tasks() -> Vec<Task> {
    [
        &CATALOG[..],
        &inventory_imports::TASKS,
        &PRICING,
        &SETTLEMENT,
        &DISCOVERY,
    ]
    .concat()
}

pub async fn run_durable_jobs(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let schedule = DurableJobs::SCHEDULE;
    run_tasks_fenced(&schedule, &tasks(), interval_ms, target, control, owner).await
}
