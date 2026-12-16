//! The incumbent's handlers (market-support `projection.ts`), one member per
//! subscription, on the group's handler transactions.
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, GroupApplied, MemberPass};

mod bind;
mod checkout;
mod identity;
mod inventory;
mod market;
mod marketplace;
mod ordering;

pub use checkout::Checkout;
pub use identity::Identity;
pub use inventory::Inventory;
pub use marketplace::Marketplace;
pub use ordering::Ordering;
