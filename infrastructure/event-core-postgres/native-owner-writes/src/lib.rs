//! What a write in one context's database owes to those who decided on the state it changes: the
//! epochs of a configuration (`configuration-epoch.ts`), the keys a write closes first
//! (`owner-predicate-enrollment.ts`) and the reservations that are settled before it
//! (`owner-stream-reservation.ts`). README.md says what is here and what is not.

mod epochs;
mod failure;
#[cfg(test)]
mod incumbent_tests;
mod journal;
mod streams;
pub mod transaction;
mod writes;

pub use chase_sets_projection_runner::postgres::predicate::named as predicate;
pub use epochs::{
    Closure, Created, Creation, Epochs, FromJournal, Route, Status, identify, identity, lock,
    resident,
};
pub use failure::{Failure, Step};
pub use journal::Consumer;
pub use streams::{close, drive, open};
pub use writes::{Finished, OwnerWrite, Write};
