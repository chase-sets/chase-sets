//! Operator status for a Catalog sync run and its linked integration jobs.
//! The fanout parent's durable status describes fanout, not provider completion.
//! This reducer does not fetch jobs, authorize a read, or dispatch providers.

pub mod linked_run;
pub mod public_run;

const OPERATOR_CANCELLED: &str = "Operator cancelled provider import job.";
/// Of a unit that a run has linked to the job of another one.
const NOT_ASKED: &str = "This unit was not asked for. Sync it again.";

/// What JavaScript's `trim` leaves.
fn trimmed(text: &str) -> &str {
    text.trim_matches(|ch: char| {
        matches!(ch, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
            | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DurableStatus {
    Queued,
    Running,
    Completed,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Phase {
    Queued,
    Processing,
    WaitingForExtension,
    Completed,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LinkState {
    Attached,
    ReusedActive,
    ReusedSettled,
    EnqueueFailed,
}

pub struct IntegrationJob<'a> {
    pub status: DurableStatus,
    pub phase: Phase,
    pub extension_scope: bool,
    /// True for absent/invalid expiry or expiry at or before the read clock.
    pub lease_expired: bool,
    pub failed_outcomes: u64,
    pub error_message: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChildStatus {
    Queued,
    Running,
    Stale,
    Retried,
    ReusedActive,
    Completed,
    Partial,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RunStatus {
    Queued,
    Running,
    Completed,
    Partial,
    Failed,
    Cancelled,
}

pub fn child_status(link: LinkState, job: Option<IntegrationJob<'_>>) -> ChildStatus {
    if link == LinkState::ReusedSettled {
        return ChildStatus::Completed;
    }
    let Some(job) = job else {
        return if link == LinkState::EnqueueFailed {
            ChildStatus::Failed
        } else {
            ChildStatus::Queued
        };
    };
    if link == LinkState::ReusedActive && job.status == DurableStatus::Queued {
        return ChildStatus::ReusedActive;
    }
    let completed = || {
        if job.failed_outcomes > 0 {
            ChildStatus::Partial
        } else {
            ChildStatus::Completed
        }
    };
    match (job.status, job.phase) {
        (DurableStatus::Failed, _) if job.error_message == Some(OPERATOR_CANCELLED) => {
            ChildStatus::Cancelled
        }
        (DurableStatus::Completed, _) => completed(),
        (DurableStatus::Failed, _) => ChildStatus::Failed,
        (_, Phase::Completed) => completed(),
        (_, Phase::Failed) => ChildStatus::Failed,
        (DurableStatus::Running, Phase::WaitingForExtension) if job.extension_scope => {
            ChildStatus::Running
        }
        (DurableStatus::Queued, Phase::Queued) => ChildStatus::Queued,
        _ if job.lease_expired => ChildStatus::Stale,
        _ => ChildStatus::Running,
    }
}

pub fn run_status(
    children: &[ChildStatus],
    selected_units: usize,
    fanout: DurableStatus,
) -> RunStatus {
    if children.is_empty() {
        return if fanout == DurableStatus::Failed {
            RunStatus::Failed
        } else {
            RunStatus::Queued
        };
    }
    let (mut active, mut running, mut completed, mut partial, mut failed, mut cancelled) =
        (false, false, false, false, false, false);
    for child in children {
        match child {
            ChildStatus::Queued | ChildStatus::ReusedActive => active = true,
            ChildStatus::Running | ChildStatus::Stale | ChildStatus::Retried => {
                active = true;
                running = true;
            }
            ChildStatus::Completed => completed = true,
            ChildStatus::Partial => partial = true,
            ChildStatus::Failed => failed = true,
            ChildStatus::Cancelled => cancelled = true,
        }
    }
    if active {
        if completed || partial || running {
            RunStatus::Running
        } else {
            RunStatus::Queued
        }
    } else if cancelled && !completed && !partial {
        RunStatus::Cancelled
    } else if failed || partial || cancelled || children.len() < selected_units {
        if completed || partial {
            RunStatus::Partial
        } else {
            RunStatus::Failed
        }
    } else {
        RunStatus::Completed
    }
}

pub mod failure_diagnostic;
pub mod import_credits;
