//! Inventory's durable job lane for imports: each row of a seller's file read
//! again from its stored source, matched to the Catalog and kept with what the
//! seller has to correct, and each accepted row put into stock. See the README for
//! its limits and what it refuses.
pub mod adapters;
pub mod commit;
pub mod conflicts;
pub mod csv;
pub mod cutover;
pub mod gate;
pub mod input;
pub mod intake;
pub mod matching;
pub mod plan;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod selection;
pub mod slab;
pub mod snapshot;
pub mod statements;
#[cfg(test)]
mod tests;
pub mod validation;
