//! How a lane counts the rows of its job.
use chase_sets_google_merchant::Mode;
use serde_json::{Value, json};

/// The message of a job that has more rows to do.
pub(crate) const PROCESSED: &str = "Processed Google Shopping feed row.";

/// What became of a row in a sync.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    Submitted,
    Skipped,
    Deleted,
    Failed,
    Excluded,
}

/// `GoogleShoppingFullSyncJobProgress`, but for its phase and message.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Progress {
    pub completed: u64,
    pub total: u64,
    /// The row it did last, or the listing if that has no row.
    pub current: Option<String>,
    submitted: u64,
    skipped: u64,
    deleted: u64,
    failed: u64,
    excluded: u64,
}

impl Progress {
    pub fn of(total: u64) -> Self {
        Self {
            total,
            ..Self::default()
        }
    }

    pub fn read(saved: &Value) -> Self {
        let count = |name| count(saved, name);
        Self {
            completed: count("completed"),
            total: count("total"),
            current: saved["currentRowId"].as_str().map(str::to_owned),
            submitted: count("submitted"),
            skipped: count("skipped"),
            deleted: count("deleted"),
            failed: count("failed"),
            excluded: count("excluded"),
        }
    }

    pub fn json(&self, phase: &str, message: &str) -> Value {
        json!({
            "phase": phase,
            "completed": self.completed,
            "total": self.total,
            "currentRowId": self.current,
            "submitted": self.submitted,
            "skipped": self.skipped,
            "deleted": self.deleted,
            "failed": self.failed,
            "excluded": self.excluded,
            "message": message,
        })
    }

    /// `addGoogleShoppingSyncOutcome`.
    pub fn add(&mut self, row: &str, outcome: Outcome) {
        self.completed += 1;
        self.current = Some(row.to_owned());
        *match outcome {
            Outcome::Submitted => &mut self.submitted,
            Outcome::Skipped => &mut self.skipped,
            Outcome::Deleted => &mut self.deleted,
            Outcome::Failed => &mut self.failed,
            Outcome::Excluded => &mut self.excluded,
        } += 1;
    }

    /// `toGoogleShoppingSyncResult`.
    pub fn result(&self, mode: Mode) -> Value {
        json!({
            "mode": mode.name(),
            "submitted": self.submitted,
            "skipped": self.skipped,
            "deleted": self.deleted,
            "failed": self.failed,
            "excluded": self.excluded,
            "total": self.total,
        })
    }
}

/// `GoogleShoppingDiagnosticStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Status {
    Approved,
    ApprovedWithIssues,
    Disapproved,
    Pending,
    Unknown,
}

impl Status {
    pub fn name(self) -> &'static str {
        match self {
            Self::Approved => "approved",
            Self::ApprovedWithIssues => "approved_with_issues",
            Self::Disapproved => "disapproved",
            Self::Pending => "pending",
            Self::Unknown => "unknown",
        }
    }
}

/// What became of a row Google was asked about (`GoogleShoppingDiagnosticsRowOutcome`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Check {
    Skipped,
    Failed,
    Checked {
        status: Status,
        unknown: u64,
        resolved: u64,
    },
}

impl Check {
    /// How the job's progress counts it.
    pub fn outcome(self) -> Outcome {
        match self {
            Self::Failed => Outcome::Failed,
            Self::Checked {
                status: Status::Disapproved,
                ..
            } => Outcome::Excluded,
            _ => Outcome::Submitted,
        }
    }
}

/// `GoogleShoppingDiagnosticsRefreshResult`, but for its mode.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Checks {
    checked: u64,
    approved: u64,
    disapproved: u64,
    pending: u64,
    approved_with_issues: u64,
    failed: u64,
    unknown_issue_codes: u64,
    resolved_issues: u64,
    total: u64,
}

impl Checks {
    pub fn of(total: u64) -> Self {
        Self {
            total,
            ..Self::default()
        }
    }

    pub fn read(saved: &Value) -> Self {
        let count = |name| count(saved, name);
        Self {
            checked: count("checked"),
            approved: count("approved"),
            disapproved: count("disapproved"),
            pending: count("pending"),
            approved_with_issues: count("approvedWithIssues"),
            failed: count("failed"),
            unknown_issue_codes: count("unknownIssueCodes"),
            resolved_issues: count("resolvedIssues"),
            total: count("total"),
        }
    }

    pub fn json(&self, mode: Mode) -> Value {
        json!({
            "mode": mode.name(),
            "checked": self.checked,
            "approved": self.approved,
            "disapproved": self.disapproved,
            "pending": self.pending,
            "approvedWithIssues": self.approved_with_issues,
            "failed": self.failed,
            "unknownIssueCodes": self.unknown_issue_codes,
            "resolvedIssues": self.resolved_issues,
            "total": self.total,
        })
    }

    /// `addGoogleShoppingDiagnosticsOutcome`.
    pub fn add(&mut self, check: Check) {
        match check {
            Check::Skipped => {}
            Check::Failed => self.failed += 1,
            Check::Checked {
                status,
                unknown,
                resolved,
            } => {
                self.checked += 1;
                self.unknown_issue_codes += unknown;
                self.resolved_issues += resolved;
                match status {
                    Status::Approved => self.approved += 1,
                    Status::ApprovedWithIssues => self.approved_with_issues += 1,
                    Status::Disapproved => self.disapproved += 1,
                    Status::Pending => self.pending += 1,
                    Status::Unknown => {}
                }
            }
        }
    }
}

fn count(saved: &Value, name: &str) -> u64 {
    saved.get(name).and_then(Value::as_u64).unwrap_or_default()
}
