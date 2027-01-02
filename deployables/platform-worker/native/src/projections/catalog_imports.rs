//! Catalog's import lane, `catalog.source-observation-integration-jobs`, joined with what it sees to
//! before its jobs: the scopes of the batches that ask for imports, and the requests for the operator's
//! browser extension. Both crates are Catalog's, and the batches' builds on the lane's, so neither can
//! name the other.
use crate::jobs;
pub use chase_sets_catalog_bulk_review_jobs_runner::postgres::FURTHER;
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres::pictures::Studio, promotion::rollout::ENVIRONMENT,
};
use chase_sets_catalog_integration_jobs_runner::postgres as lane;
pub use chase_sets_catalog_integration_jobs_runner::postgres::{Imports, may_ask_scrydex};
use chase_sets_catalog_scope_sync_batch_runner::postgres as batches;
use chase_sets_projection_runner::postgres::{Endpoint, Error, sweeps::Done};
use std::sync::Arc;

/// What the lane and the batches are set up with.
pub struct Settings {
    lane: lane::Settings,
    batches: batches::Settings,
}

/// Each setting of an operator that they go by, by its own name.
pub fn settings() -> impl Iterator<Item = &'static str> {
    lane::settings()
}

impl Settings {
    /// Reads them as the worker gives them, the deployment's name from `IMPORTS_FOR` and the account at
    /// Scrydex from `SCRYDEX`.
    pub fn read(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let environment = get(jobs::IMPORTS_FOR).filter(|name| !name.trim().is_empty())?;
        let [key, team] = jobs::SCRYDEX.map(&get);
        let (key, team) = (key?, team?);
        let has_account = !key.trim().is_empty();
        if has_account == team.trim().is_empty() || has_account && !may_ask_scrydex(&environment) {
            return None;
        }
        let variable = |name: &str| match name {
            ENVIRONMENT => Some(environment.clone()),
            "SCRYDEX_API_KEY" => Some(key.clone()),
            "SCRYDEX_TEAM_ID" => Some(team.clone()),
            name => get(name),
        };
        Some(Self {
            lane: lane::Settings::read(variable, None).ok()?,
            batches: batches::Settings::read(variable).ok()?,
        })
    }

    pub fn with_pictures(mut self, studio: Arc<Studio>) -> Self {
        self.lane = self.lane.with_pictures(studio);
        self
    }
}

/// Names them once, before the first pass. False if they were named already.
pub fn keep(settings: Settings) -> bool {
    lane::set_up(settings.lane) && batches::set_up(settings.batches)
}

pub async fn run_imports(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let before: lane::Before = |steps, owner| Box::pin(batches::see_to(steps, owner));
    lane::run_imports(before, interval_ms, target, control, owner).await
}
