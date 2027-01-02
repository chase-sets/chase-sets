//! Catalog's `catalog.provider-scope-refresh` as a leased scheduled job. It asks each
//! provider whose turn it is which series and sets it lists, keeps what they answered
//! and proposes which scope record each of them stands for. The README says how.
// Only the PostgreSQL pass uses most of this.
#![cfg_attr(not(feature = "native-postgres"), allow(dead_code))]
use serde_json::Value;

pub mod cadence;
#[cfg(feature = "native-postgres")]
pub mod http;
mod mapping;
mod matching;
mod observation;
mod options;
#[cfg(feature = "native-postgres")]
pub mod postgres;
mod profile;
mod proposal;
mod rollout;
pub mod scope;
mod sources;
#[cfg(test)]
mod tests;
pub mod text;

pub use observation::ProviderScope;
pub use options::Mapping;
pub use profile::{Output, Tcgdex, domain as unit_domain};

/// Stored facts are not what the incumbent writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused;

/// An event a command decided: its type and payload.
pub type Event = (&'static str, Value);
