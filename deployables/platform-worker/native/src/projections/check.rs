//! What keeps the worker of an environment from running without Node. It reads the worker's own
//! variables and changes nothing. It names variables and parts that it knows, and never repeats what
//! a variable holds: a key may have been put into the wrong one.
use crate::{
    config::Config,
    jobs::{self, JOBS},
    reach::Database,
    shared::{GROUPS, MULTI_GROUPS},
    worker::{Refused, Worker},
};
use chase_sets_projection_schedule::{Cause, postgres::Address};
use chase_sets_worker_settings::{Profile, Settings};
use std::{collections::BTreeSet, path::Path, time::Duration};
use tokio::time::timeout;

/// A session opens within 5 s; the answer comes at once.
const LIMIT: Duration = Duration::from_secs(6);

type Runs = fn(&Settings) -> bool;

/// The jobs that only the TypeScript worker has, and whether these settings let it run them.
const UNPORTED: [(&str, Runs); 2] = [
    (
        "job:catalog.source-observation-integration-jobs.lane-1",
        |_| true,
    ),
    ("channels.listing-recheck", |settings| {
        settings.rechecks_channel_listings
    }),
];

/// What else a worker with groups runs, and only in TypeScript: two runners of the projections' own
/// tables, and what an alert on refunds that wait reads.
const UNPORTED_CARE: [&str; 3] = [
    "projection-ledger-compaction",
    "projection-generation-retention",
    "waiting-refunds",
];

/// The durable work whose number of lanes each variable says.
const LANES: [(&str, &str); 10] = [
    (
        "CHANNELS_OUTBOUND_OPERATION_LANE_COUNT",
        "channels.outbound-operations",
    ),
    (
        "SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT",
        "catalog.source-observation-bulk-jobs",
    ),
    (
        "CATALOG_AUTHORING_BULK_JOB_LANE_COUNT",
        "catalog.authoring-bulk-jobs",
    ),
    (
        "SOURCE_OBSERVATION_INTEGRATION_JOB_LANE_COUNT",
        "catalog.source-observation-integration-jobs",
    ),
    (
        "INVENTORY_IMPORT_BATCH_JOB_LANE_COUNT",
        "inventory.import-batch-jobs",
    ),
    (
        "PRICING_RECOMMENDATION_JOB_LANE_COUNT",
        "pricing.recommendation-jobs",
    ),
    (
        "PRICING_REPRICING_EVALUATION_JOB_LANE_COUNT",
        "pricing.repricing-evaluation-jobs",
    ),
    (
        "PRICING_REPRICING_DRY_RUN_JOB_LANE_COUNT",
        "pricing.repricing-dry-run-jobs",
    ),
    (
        "PRICING_BULK_REPRICE_JOB_LANE_COUNT",
        "pricing.bulk-reprice-jobs",
    ),
    (
        "SETTLEMENT_PAYOUT_RECONCILIATION_JOB_LANE_COUNT",
        "settlement.payout-reconciliation-jobs",
    ),
];

/// One line for each thing that is in the way, and none when nothing is.
pub async fn check(env: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    let settings = match Settings::read(env) {
        Ok(settings) => settings,
        Err(refusal) => return vec![format!("settings: {refusal}")],
    };
    let worker = Worker {
        settings: &settings,
        env,
        owner: "check",
        sockets: "/run",
        has_file: &|path| Path::new(path).is_file(),
    };
    let mut found = held(&worker);
    match worker.start() {
        // It was read from the same variables a moment ago.
        Ok(start) => match Config::load(|name| start.given.get(name).cloned()) {
            Some(config) => {
                let control = [("control", config.endpoints().control)];
                let databases = control.into_iter().chain(config.databases());
                found.extend(unreached("database", databases).await);
                let control = config.schedule_control().map(|pool| ("control", pool));
                let pools = config.schedule_contexts();
                if pools.is_none() {
                    found.push(of("pools", "not-asked"));
                }
                let pools = pools.into_iter().flatten();
                found.extend(unreached("pool", control.into_iter().chain(pools)).await);
            }
            None => found.push(of("host", "configuration")),
        },
        Err(refused) => {
            found.extend(refused);
            found.push(of("databases", "not-asked"));
        }
    }
    found.sort();
    found.dedup();
    let lines = found.iter();
    lines
        .map(|Refused { part, reason }| format!("{part}: {reason}"))
        .collect()
}

fn of(part: impl Into<String>, reason: &'static str) -> Refused {
    let part = part.into();
    Refused { part, reason }
}

/// What would run in Node with these settings, and what of them only Node heeds.
fn held(worker: &Worker<'_>) -> Vec<Refused> {
    let settings = worker.settings;
    if settings.profile == Profile::Landing {
        return Vec::new();
    }
    let groups = GROUPS.iter().map(|group| group.name);
    let groups = groups.chain(MULTI_GROUPS.iter().map(|group| group.name));
    let mut held: Vec<_> = groups
        .filter(|name| !settings.groups.iter().any(|listed| listed == name))
        .map(|name| of(name, "not-listed"))
        .collect();
    for job in composed(worker) {
        let reason = match JOBS.iter().any(|native| native.name() == job) {
            true if settings.jobs.contains(&job) => continue,
            true => "not-listed",
            false if UNPORTED.iter().any(|(name, _)| *name == job) => "typescript-only",
            false => "further-lane",
        };
        held.push(of(job, reason));
    }
    held.extend(UNPORTED_CARE.map(|name| of(name, "typescript-only")));
    let ignored = projections().filter(|name| settings.wakes_ignored_for.contains(name));
    held.extend(ignored.map(|projection| of(projection, "ignored-wakes")));
    held
}

/// Every projection of the worker, as `<target context>:<projection>`.
fn projections() -> impl Iterator<Item = String> {
    let own = [
        &chase_sets_discovery_category_runner::REPLAY,
        &chase_sets_discovery_search_runner::REPLAY,
        &chase_sets_discovery_saved_list_picker_runner::REPLAY,
    ];
    let members = MULTI_GROUPS.iter().flat_map(|group| group.members);
    own.into_iter()
        .chain(GROUPS.iter().map(|group| group.replay))
        .chain(members.map(|member| member.replay))
        .map(|replay| format!("{}:{}", replay.target, replay.projection))
}

/// The jobs the TypeScript worker runs with these settings, by the names of their native runners. Of the
/// lanes beyond the first it names the second.
fn composed(worker: &Worker<'_>) -> BTreeSet<String> {
    let settings = worker.settings;
    // The platform API has a timer for these, and no worker in TypeScript does.
    let is_alone = |name: &str| name.ends_with(jobs::ALONE);
    let native = JOBS.iter().map(|job| job.name());
    let native = native.filter(|name| !is_alone(name) && worker.composes(name));
    let unported = UNPORTED.iter().filter(|(_, runs)| runs(settings));
    let mut composed: BTreeSet<String> = native
        .chain(unported.map(|(name, _)| *name))
        .map(str::to_owned)
        .collect();
    for (variable, work) in LANES {
        let count = settings.lanes.iter().find(|(name, _)| *name == variable);
        if count.is_some_and(|(_, count)| *count >= 2.0)
            && composed.contains(&format!("job:{work}.lane-1"))
        {
            composed.insert(format!("job:{work}.lane-2"));
        }
    }
    composed
}

/// The databases, or the pools of them, that do not answer as their bindings say, asked one after
/// another.
async fn unreached(
    what: &str,
    databases: impl Iterator<Item = (&'static str, impl Database)>,
) -> Vec<Refused> {
    let mut unreached = Vec::new();
    for (context, database) in databases {
        let answers = timeout(LIMIT, database.answers()).await;
        if let Err(cause) = answers.unwrap_or(Err(Cause::Deadline)) {
            unreached.push(of(format!("{what} {context}"), cause.word()));
        }
    }
    unreached
}

#[cfg(all(test, unix))]
#[path = "check_tests.rs"]
mod tests;
