//! When a native host passes, recovers or leaves alone the projection groups it schedules
//! itself, and what it publishes of them. The decisions are those of the TypeScript
//! dispatch pump (`infrastructure/platform-runtime/worker.ts`) and its dispatchers.
pub mod admission;
pub mod decide;
pub mod operations;
pub mod pace;
pub mod places;
pub mod postgres;
pub mod recent;
pub mod recovery;
pub mod schedule;
pub mod status;
pub mod wire;

/// What stopped a turn of a group, in fixed words a log may carry: the cause and code of
/// the TypeScript dispatcher's `PassFailure`. Never an error's own text, which can quote
/// stored values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub cause: Cause,
    /// A SQLSTATE.
    pub code: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cause {
    Deadline,
    /// The runner stopped the pass when its time was over, and holds nothing of it.
    Overrun,
    /// An event waits for another projection to apply it first. In a group of independent
    /// sources the others had nothing left.
    Waiting,
    /// A check did not hold, or the runner reported a failed pass.
    Refused,
    /// The runner gave no valid answer.
    Host,
    NotRun,
    Connect,
    Database,
}

impl Cause {
    pub fn word(self) -> &'static str {
        match self {
            Cause::Deadline => "deadline",
            Cause::Overrun => "overrun",
            Cause::Waiting => "waiting",
            Cause::Refused => "refused",
            Cause::Host => "host",
            Cause::NotRun => "not-run",
            Cause::Connect => "connect",
            Cause::Database => "database",
        }
    }
}

impl From<Cause> for Failure {
    fn from(cause: Cause) -> Self {
        Self { cause, code: None }
    }
}
