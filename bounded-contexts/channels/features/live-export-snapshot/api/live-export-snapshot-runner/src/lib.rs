//! `channels-live-export-snapshots` as a leased job. Every minute it keeps the
//! Live exports that sellers' connectors sent, has each listing manage the
//! TCGplayer listing its seller already had, lets a listing that stopped on an
//! unknown result go on from what the newest export shows, and puts back on sale
//! what a finished manual sync still holds. It works on what the connector
//! already sent and asks TCGplayer nothing. See the README for where it differs
//! from the incumbent.
pub mod checkpoint;
pub mod links;
pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod shown;
pub mod snapshot;
#[cfg(test)]
mod tests;
