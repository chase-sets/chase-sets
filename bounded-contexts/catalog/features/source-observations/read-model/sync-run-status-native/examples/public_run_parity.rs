//! Provider-free probe; its caller supplies only synthetic durable rows.
use std::{collections::BTreeMap, io};

use catalog_source_observation_run_status::{
    linked_run::RunOwner,
    public_run::{ChildSnapshot, project_public_run},
};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct Case {
    run_id: String,
    tenant: String,
    account: String,
    user: String,
    parent: Option<Value>,
    child: Option<InputChild>,
}

#[derive(Deserialize)]
struct InputChild {
    id: String,
    record: Value,
    lease_expired: bool,
}

fn main() -> Result<(), &'static str> {
    let case: Case =
        serde_json::from_reader(io::stdin().lock()).map_err(|_| "invalid fixture input")?;
    let owner = RunOwner::from_admitted_context(&case.tenant, &case.account, &case.user);
    let children = case
        .child
        .map(|child| {
            (
                child.id,
                ChildSnapshot {
                    record: child.record,
                    lease_expired: child.lease_expired,
                },
            )
        })
        .into_iter()
        .collect::<BTreeMap<_, _>>();
    let snapshot = project_public_run(&case.run_id, owner, case.parent.as_ref(), &children)
        .map_err(|_| "invalid snapshot")?;
    serde_json::to_writer(io::stdout().lock(), &snapshot).map_err(|_| "cannot write fixture output")
}
