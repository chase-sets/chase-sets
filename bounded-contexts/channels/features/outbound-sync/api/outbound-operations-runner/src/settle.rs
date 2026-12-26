//! What one inline attempt's answer writes: `settleInlineOperationBatch`,
//! `terminalize` and `recordRateResult`.
//!
//! The incumbent settles a batch's attempts in one transaction, and a batch
//! whose attempts all succeeded and were all recorded on their links in one
//! statement, or settles each alone when that fails. All of these write the
//! same rows, and the provider's divisor after the same successes
//! (`budget::after_successes`). This port settles each attempt in a
//! transaction of its own as its answer comes.
use crate::budget::{self, Budget, Disposition};

/// What the channel said, as `invokeInlineOperation` returns it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Answer {
    Succeeded,
    /// A refusal with its code, which may be one no provider should give.
    Rejected(String),
    /// Nothing that says whether the change was made.
    Unknown,
}

/// The operation's end.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Terminal {
    pub succeeded: bool,
    pub reason: Option<String>,
    pub rejection: Option<String>,
}

/// What the provider's rate state learns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rate {
    Limited,
    Succeeded,
    Unchanged,
}

/// The writes, in order: a retry, or the outcome recorded on the listing's
/// link and then the end; then the rate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// Pending again: `sql::RETRY` with the code, due this much later.
    Retry { code: String, delay_ms: i64 },
    /// The outcome goes to the link, then `sql::TERMINALIZE`.
    End(Terminal),
}

impl Plan {
    /// The code of a refusal that ends at once where a newer change to the same listing
    /// waits: one that would be tried again, or whose attempts are used up.
    pub fn replaceable(&self) -> Option<&str> {
        match self {
            Self::Retry { code, .. } => Some(code),
            Self::End(end) if end.reason.as_deref() == Some(EXHAUSTED) => end.rejection.as_deref(),
            Self::End(_) => None,
        }
    }
}

const EXHAUSTED: &str = "attempts-exhausted";

/// `attempts` is the locked row's count.
pub fn plan(answer: &Answer, attempts: i64, budget: &Budget) -> (Plan, Rate) {
    let rate = match answer {
        Answer::Rejected(code) if code == "rate-limited" => Rate::Limited,
        Answer::Succeeded => Rate::Succeeded,
        _ => Rate::Unchanged,
    };
    let end = |succeeded, reason: Option<&str>, rejection: Option<&str>| {
        Plan::End(Terminal {
            succeeded,
            reason: reason.map(str::to_owned),
            rejection: rejection.map(str::to_owned),
        })
    };
    let plan = match answer {
        Answer::Succeeded => end(true, None, None),
        Answer::Unknown => end(false, Some("outcome-unknown"), None),
        Answer::Rejected(code) => match budget::disposition(code, attempts, budget) {
            Disposition::Retry { delay_ms } => Plan::Retry {
                code: code.clone(),
                delay_ms,
            },
            Disposition::Terminal(EXHAUSTED) => end(false, Some(EXHAUSTED), Some(code)),
            // Every other refusal ends with its own code, as an unknown one does.
            Disposition::Terminal(_) | Disposition::Indeterminate => {
                end(false, Some(code), Some(code))
            }
        },
    };
    (plan, rate)
}

/// How the link took the outcome: `"applied"` or `"link-write-refused"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Link {
    Applied,
    Refused,
}

impl Link {
    pub fn state(self) -> &'static str {
        match self {
            Self::Applied => "applied",
            Self::Refused => "link-write-refused",
        }
    }
}

impl Terminal {
    /// The reason the listing's lane stops with, if it stops: every failure,
    /// and a success its link refused.
    pub fn blocks(&self, link: Link) -> Option<String> {
        let stops = !self.succeeded || link == Link::Refused;
        stops.then(|| {
            self.reason
                .clone()
                .unwrap_or_else(|| link.state().to_owned())
        })
    }
}
