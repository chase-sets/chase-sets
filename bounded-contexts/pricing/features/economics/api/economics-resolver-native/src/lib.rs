//! Pricing Economics on the marketplace, for one stock item of a seller: what a
//! sale costs, what the stock cost, how long the seller's money is tied up and
//! the daily return a price has to beat. A port of `createEconomicsRuntime` for
//! the `native-marketplace` scope, down to its revisions.

mod cost;
mod cycle;
mod evidence;
mod fact;
mod instant;
mod moment;
mod overhead;
mod overrides;
mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
mod resolution;
mod terms;

#[cfg(test)]
mod tests;

use std::{error::Error, fmt};

pub use evidence::{Evidence, Request};
pub use resolution::Resolution;

/// There are no Economics to serve. The TypeScript throws here, or
/// `postgres::resolve` cannot tell yet what the account is charged. The code
/// names what was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Refused(pub &'static str);

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Economics refused: {}", self.0)
    }
}

impl Error for Refused {}

type Result<T> = std::result::Result<T, Refused>;

/// `Date.parse` of a text that `requireRfc3339Instant` takes, or None for any other.
pub fn instant_ms(text: &str) -> Option<i64> {
    instant::Instant::parse(text).map(|at| at.ms())
}
