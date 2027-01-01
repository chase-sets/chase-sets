use chase_sets_event_store::DbError;
use std::{borrow::Cow, fmt};

/// What took more than 5 seconds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    Connection,
    Query,
    /// The COMMIT. All of the transaction may be stored, also a moment later.
    Commit,
}

/// Why a step was not done. Shown, all but the last are the message of the TypeScript.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Failure {
    /// Whether the step had an effect is unknown.
    TimedOut(Step),
    /// A closure that somebody else has finished, or that was never begun.
    NotClosing,
    /// Any other `ConfigurationEpochError`.
    Epoch(Cow<'static, str>),
    /// A write that meets a reservation which is not settled. [`crate::OwnerWrite::finish`] settles it.
    Unsettled,
    /// `concurrency_conflict`
    Conflict(&'static str),
    Db(DbError),
}

/// Another driver of the same closure was faster.
pub(crate) const STALE: &str = "stale closure driver";

impl Failure {
    pub(crate) const fn epoch(message: &'static str) -> Self {
        Self::Epoch(Cow::Borrowed(message))
    }

    /// `isPgRetryableTransientError`, for what the database or the way to it failed at. It does not
    /// cover [`Failure::TimedOut`], which the TypeScript tells apart as well.
    pub fn is_transient(&self) -> bool {
        match self {
            Self::Db(DbError::Unavailable | DbError::Lost) => true,
            Self::Db(DbError::Refused(code)) => {
                ["40001", "40P01", "55P03", "57014"].contains(&code.as_str())
            }
            _ => false,
        }
    }

    /// Whether trying again fails the same way until somebody repairs a route, an identity or a
    /// journal: a `ConfigurationEpochError` that is no `isConfigurationEpochWait`.
    pub(crate) fn is_fault(&self) -> bool {
        matches!(self, Self::Epoch(message) if message != STALE)
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let step = match self {
            Self::TimedOut(Step::Connection) => "connection",
            Self::TimedOut(Step::Query | Step::Commit) => "query",
            Self::NotClosing => return f.write_str("Configuration epoch: not CLOSING"),
            Self::Epoch(message) => return write!(f, "Configuration epoch: {message}"),
            Self::Unsettled => {
                return f.write_str("Owner predicate settlement required before write.");
            }
            Self::Conflict(message) => return f.write_str(message),
            Self::Db(error) => return error.fmt(f),
        };
        write!(
            f,
            "Configuration epoch: participation {step} timed out; closure remains pending"
        )
    }
}

impl std::error::Error for Failure {}

impl From<DbError> for Failure {
    fn from(error: DbError) -> Self {
        Self::Db(error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failure_says_what_the_typescript_says() {
        for (failure, text) in [
            (
                Failure::TimedOut(Step::Connection),
                "Configuration epoch: participation connection timed out; closure remains pending",
            ),
            (
                Failure::TimedOut(Step::Query),
                "Configuration epoch: participation query timed out; closure remains pending",
            ),
            (
                Failure::TimedOut(Step::Commit),
                "Configuration epoch: participation query timed out; closure remains pending",
            ),
            (Failure::NotClosing, "Configuration epoch: not CLOSING"),
            (
                Failure::epoch("corrupt journal tail"),
                "Configuration epoch: corrupt journal tail",
            ),
        ] {
            assert_eq!(failure.to_string(), text);
            assert!(!failure.is_transient());
        }
    }

    #[test]
    fn only_a_fault_is_there_until_it_is_repaired() {
        assert!(Failure::epoch("corrupt journal tail").is_fault());
        for failure in [
            Failure::TimedOut(Step::Query),
            Failure::NotClosing,
            Failure::epoch(STALE),
            Failure::Db(DbError::Lost),
        ] {
            assert!(!failure.is_fault(), "{failure}");
        }
        for code in ["40001", "40P01", "55P03", "57014"] {
            assert!(Failure::Db(DbError::Refused(code.into())).is_transient());
        }
        assert!(!Failure::Db(DbError::Refused("23505".into())).is_transient());
    }
}
