//! Inventory's import lane, `inventory.import-batch-jobs`, joined with the part of it
//! that is another context's: Marketplace accepts each draft listing an import made
//! (bounded-contexts/inventory/support/runtime-support/worker-jobs.ts).
//! native-jobs.test.ts holds the contexts to those the worker binds.
use chase_sets_inventory_import_batch_jobs_runner::postgres::{self as lane, Claimed, Refusal};
use chase_sets_marketplace_inventory_draft_consumer_runner::{
    Authority,
    postgres::{self as marketplace, accept},
};
use chase_sets_projection_runner::postgres::{
    Endpoint, Error, job::Schedule, steps::Steps, sweeps::Done,
};
use serde_json::Value;

pub struct ImportBatches;

impl ImportBatches {
    pub const SCHEDULE: Schedule = lane::SCHEDULE;
}

/// The contexts it opens beyond Inventory and the control plane: the one that keeps the
/// drafts, and says how a request that reserved stock ended, and the two that know the
/// seller of a draft.
pub const FURTHER: &[&str] = &[
    marketplace::TARGET,
    marketplace::READS[0],
    marketplace::READS[1],
];

/// Hands Marketplace a draft listing for whoever asked for the import.
async fn hand(steps: &mut Steps<'_>, claimed: &Claimed) -> Result<Result<Value, Refusal>, Error> {
    let authority = Authority {
        tenant_id: claimed.tenant_id.clone(),
        account_id: claimed.account_id.clone(),
        performed_by_user_id: claimed.performed_by_user_id.clone(),
    };
    let recorded = claimed.recorded.as_ref();
    let accepted = accept(steps, &claimed.message, &authority, recorded).await?;
    Ok(accepted.map_err(|refused| Refusal {
        code: refused.code(),
        permanent: refused.permanent(),
    }))
}

pub async fn run_import_batches(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    lane::run_import_batches(hand, interval_ms, target, control, owner).await
}
