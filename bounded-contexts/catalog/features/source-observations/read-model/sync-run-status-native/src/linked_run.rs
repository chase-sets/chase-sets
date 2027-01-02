//! Observe a previously attached Catalog run. Dispatch recovery by attempt
//! key is a different operation; this read does not confer that authority.

use std::future::Future;

use serde::Deserialize;

use crate::{
    ChildStatus, DurableStatus, IntegrationJob, LinkState, NOT_ASKED, OPERATOR_CANCELLED, Phase,
    RunStatus, child_status,
    failure_diagnostic::{FailureChild, FailureResult, PlannedUnit, terminal_failure_diagnostic},
    run_status, trimmed,
};

// Read one authorized parent and its stored links in the same statement.
// Settled reuse is proved by the link itself, even when the old job was pruned
// or belonged to another actor. Unsettled observations require the same context.
pub const LINKED_RUN_SQL: &str = include_str!("linked-run.sql");

/// IDs from the authenticated stored worker claim, not from the provider or a
/// caller-provided account hint.
pub struct RunOwner<'a> {
    tenant: &'a str,
    account: &'a str,
    user: &'a str,
}

impl<'a> RunOwner<'a> {
    pub fn from_admitted_context(tenant: &'a str, account: &'a str, user: &'a str) -> Self {
        Self {
            tenant,
            account,
            user,
        }
    }

    pub(crate) fn matches(&self, tenant: &str, account: &str, user: &str) -> bool {
        !self.tenant.is_empty()
            && !self.account.is_empty()
            && !self.user.is_empty()
            && (self.tenant, self.account, self.user) == (tenant, account, user)
    }

    pub(crate) fn keys(&self) -> [&'a str; 3] {
        [self.tenant, self.account, self.user]
    }
}

pub struct LinkedRunQuery<'a>([&'a str; 5]);

impl<'a> LinkedRunQuery<'a> {
    pub fn bindings(&self) -> [&'a str; 5] {
        self.0
    }
}

pub trait LinkedRunRead {
    type Error;

    /// Execute only LINKED_RUN_SQL on the admitted Catalog connection. The
    /// job and child arrays are one snapshot; do not fetch children separately.
    fn linked_run(
        &mut self,
        query: LinkedRunQuery<'_>,
    ) -> impl Future<Output = Result<Option<LinkedRunRow>, Self::Error>> + Send;
}

#[derive(Deserialize)]
pub struct LinkedRunRow {
    job_id: String,
    fanout: String,
    run_error: Option<String>,
    selected: Option<usize>,
    links: Option<Vec<LinkRow>>,
}

#[derive(Deserialize)]
struct LinkRow {
    link: String,
    provider: Option<String>,
    unit: Option<String>,
    link_error: Option<String>,
    job: Option<JobRow>,
}

#[derive(Deserialize)]
struct JobRow {
    status: String,
    phase: String,
    asked_unit: Option<String>,
    extension_scope: bool,
    lease_expired: bool,
    failed_outcomes: bool,
    operator_cancelled: bool,
    job_error: Option<String>,
    result_failed: Option<u64>,
    failed_reasons: Option<Vec<String>>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct LinkedRun {
    pub run_id: String,
    pub status: RunStatus,
    /// Classified here in Source Observations; stored error text never crosses the worker port.
    pub support_diagnostic: Option<String>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum LinkedRunError<E> {
    InvalidRequest,
    Storage(E),
    InvalidSnapshot,
}

pub async fn observe_linked_run<T: LinkedRunRead>(
    store: &mut T,
    run_id: &str,
    owner: RunOwner<'_>,
) -> Result<Option<LinkedRun>, LinkedRunError<T::Error>> {
    let keys = [
        run_id,
        owner.tenant,
        owner.account,
        owner.user,
        OPERATOR_CANCELLED,
    ];
    if keys[..4].iter().any(|key| key.is_empty()) {
        return Err(LinkedRunError::InvalidRequest);
    }
    let Some(row) = store
        .linked_run(LinkedRunQuery(keys))
        .await
        .map_err(LinkedRunError::Storage)?
    else {
        return Ok(None);
    };
    if row.job_id != run_id {
        return Err(LinkedRunError::InvalidSnapshot);
    }
    row.observe()
        .map(Some)
        .ok_or(LinkedRunError::InvalidSnapshot)
}

impl LinkedRunRow {
    fn observe(self) -> Option<LinkedRun> {
        let fanout = durable(self.fanout.as_str())?;
        let selected = self.selected?;
        let links = self.links.as_ref()?;
        if links.len() > selected {
            return None;
        }
        let children = links
            .iter()
            .map(LinkRow::status)
            .collect::<Option<Vec<_>>>()?;
        let status = run_status(&children, selected, fanout);
        let support_diagnostic = match status {
            RunStatus::Failed | RunStatus::Partial | RunStatus::Cancelled => {
                let reasons: Vec<Vec<&str>> = links.iter().map(LinkRow::failed_reasons).collect();
                let failures: Vec<_> = links
                    .iter()
                    .zip(children)
                    .zip(&reasons)
                    .map(|((link, status), reasons)| link.failure_child(status, reasons))
                    .collect();
                terminal_failure_diagnostic(status, self.run_error.as_deref(), &failures)
            }
            _ => None,
        };
        Some(LinkedRun {
            run_id: self.job_id,
            status,
            support_diagnostic,
        })
    }
}

impl LinkRow {
    /// Whether the job is this unit's own. A run of an earlier release may name one job for two units.
    fn is_asked(&self) -> bool {
        self.job
            .as_ref()
            .and_then(|job| job.asked_unit.as_deref())
            .map(trimmed)
            .filter(|asked| !asked.is_empty())
            .is_none_or(|asked| self.unit.as_deref() == Some(asked))
    }

    fn failed_reasons(&self) -> Vec<&str> {
        self.job
            .as_ref()
            .and_then(|job| job.failed_reasons.as_deref())
            .unwrap_or_default()
            .iter()
            .map(String::as_str)
            .collect()
    }

    fn failure_child<'a>(
        &'a self,
        status: ChildStatus,
        reasons: &'a [&'a str],
    ) -> FailureChild<'a> {
        let job = self.job.as_ref().filter(|_| self.is_asked());
        FailureChild {
            status,
            planned_unit: self
                .provider
                .as_deref()
                .zip(self.unit.as_deref())
                .and_then(|(provider, unit)| PlannedUnit::from_plan(provider, unit)),
            link_error: match self.is_asked() {
                true => self.link_error.as_deref(),
                false => Some(NOT_ASKED),
            },
            job_error: job.and_then(|job| job.job_error.as_deref()),
            result: job
                .and_then(|job| job.result_failed)
                .map(|failed| FailureResult {
                    failed,
                    failed_reasons: reasons,
                }),
        }
    }

    fn status(&self) -> Option<ChildStatus> {
        let link = match self.link.as_str() {
            "attached-to-child-payload" => LinkState::Attached,
            "reused-active-child-job" => LinkState::ReusedActive,
            "reused-settled-child-job" => LinkState::ReusedSettled,
            "child-enqueue-failed" => LinkState::EnqueueFailed,
            _ => return None,
        };
        let job = match &self.job {
            Some(job) if matches!(link, LinkState::Attached | LinkState::ReusedActive) => {
                Some(job.facts()?)
            }
            Some(_) => return None,
            None => None,
        };
        Some(match self.is_asked() {
            true => child_status(link, job),
            false => ChildStatus::Failed,
        })
    }
}

impl JobRow {
    fn facts(&self) -> Option<IntegrationJob<'static>> {
        Some(IntegrationJob {
            status: durable(self.status.as_str())?,
            phase: match self.phase.as_str() {
                "queued" => Phase::Queued,
                "processing" => Phase::Processing,
                "waiting-for-extension" => Phase::WaitingForExtension,
                "completed" => Phase::Completed,
                "failed" => Phase::Failed,
                _ => return None,
            },
            extension_scope: self.extension_scope,
            lease_expired: self.lease_expired,
            failed_outcomes: u64::from(self.failed_outcomes),
            error_message: self.operator_cancelled.then_some(OPERATOR_CANCELLED),
        })
    }
}

fn durable(status: &str) -> Option<DurableStatus> {
    match status {
        "queued" => Some(DurableStatus::Queued),
        "running" => Some(DurableStatus::Running),
        "completed" => Some(DurableStatus::Completed),
        "failed" => Some(DurableStatus::Failed),
        _ => None,
    }
}
