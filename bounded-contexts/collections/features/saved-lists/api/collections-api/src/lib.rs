//! The Saved List routes of the platform API, for its native host. README.md lists them and the
//! database access they need.

/// A column's time as `toISOString` writes it.
macro_rules! iso {
    ($column:literal) => {
        concat!(
            "to_char(",
            $column,
            " AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

mod analytics;
mod catalog;
mod commands;
mod discovery;
#[cfg(test)]
mod incumbent_tests;
mod intents;
mod list;
mod product;
mod reads;
mod recovery;
mod routes;
mod valuation;

pub use routes::CONTEXT;

use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{DbError, StoreError};
use sha2::{Digest, Sha256};

/// The context, as events, databases and counters name it.
const NAME: &str = "collections";

/// Why a request was not carried out: a refusal its caller is told, or a failure that is only
/// logged.
#[derive(Debug)]
enum Stop<R> {
    Refused(R),
    Failed(Failed),
}

impl<R> Stop<R> {
    fn map<S>(self, told: impl FnOnce(R) -> S) -> Stop<S> {
        match self {
            Self::Refused(refused) => Stop::Refused(told(refused)),
            Self::Failed(failed) => Stop::Failed(failed),
        }
    }
}

impl<R> From<Failed> for Stop<R> {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl<R> From<StoreError> for Stop<R> {
    fn from(error: StoreError) -> Self {
        Self::Failed(error.into())
    }
}

impl<R> From<DbError> for Stop<R> {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

fn digest(scheme: &str, text: &str) -> String {
    let hash = Sha256::digest(text.as_bytes());
    let hex: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{scheme}{hex}")
}
