//! The incumbent's handlers (market-support `projection.ts`), one member per
//! subscription, on the group's handler transactions.
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, GroupApplied, MemberPass};

mod bind;
mod identity;
mod market;
mod ordering;

pub use identity::Identity;
pub use ordering::Ordering;
