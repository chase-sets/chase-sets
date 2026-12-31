//! Pricing's durable job lane for dry runs: what a repricing policy that is not saved
//! would do to each listing it covers, and what that would do for the seller. See the
//! README for how it behaves.
// Some compilers count the layout of a pass's nested futures past the default limit of 128.
#![recursion_limit = "256"]

pub mod health;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod trace;
