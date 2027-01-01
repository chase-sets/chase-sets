//! Marketplace's listing commands as another context's job sends them: each does
//! its work once for its key, however often the job sends it. They are what
//! Pricing's recommendations and repricing rounds ask of a seller's listings. See the
//! README for how they behave. Marketplace's own job puts a seller's unlisted stock on
//! sale with them too.
// Only the PostgreSQL commands use some of this.
#![cfg_attr(not(feature = "native-postgres"), allow(dead_code))]
use sha2::{Digest, Sha256};

pub mod attempt;
pub mod batch;
pub mod create;
pub mod engine;
pub mod outside;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod price;
mod stock;
#[cfg(test)]
mod tests;

pub use attempt::Key;
pub use chase_sets_marketplace_inventory_draft_consumer_runner::draft::{
    Described, certificate, fits,
};
pub use stock::{Outcome, Stock, follows};

/// `listing.update-price`: what a listing is to cost. The amount has two decimals.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Price {
    pub listing: String,
    pub amount: String,
    pub currency: String,
}

/// `listing.create`: a native draft of an item, at an id of the job's own and
/// without purchase limits. The amount has two decimals.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Creation {
    pub listing: String,
    pub item: String,
    pub amount: String,
    pub currency: String,
    pub cap: i64,
}

/// The seller's own listing, as its events left it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Listed {
    pub version: i64,
    pub amount: Option<String>,
    pub currency: Option<String>,
    pub cap: i64,
    pub withdrawn: bool,
}

/// What came of sending a command.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Sent<T> {
    /// The sender had an answer of its own, once it saw the listing. Nothing was
    /// written.
    Judged(T),
    /// `seen` is the version the listing's stream had before, 0 where it had none
    /// or could not be read.
    Decided { seen: i64, decision: Decision },
}

impl<T> Sent<T> {
    const UNKNOWN: Self = Self::Decided {
        seen: 0,
        decision: Decision::Unknown,
    };
}

/// What became of a command.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    /// It is done, by this send or an earlier one. `no_op` where the listing was
    /// that way already, or there.
    Succeeded { version: i64, no_op: bool },
    /// Its key already stands for something else, or the listing is not as the
    /// repricing engine planned on.
    Conflict(String),
    /// Marketplace refuses it, in these words. Nothing was written, but that a
    /// refused publish records what the evidence policy asks.
    Refused(String),
    /// What Marketplace has does not say, or not yet, whether it can be done.
    /// Nothing was written, and a later send may be decided.
    Unknown,
}

impl Decision {
    fn refused(words: &str) -> Self {
        Self::Refused(words.into())
    }
}

/// The hexadecimal SHA-256 of a text.
fn hash(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}
