//! Scope Sync Batches: which of a batch's scopes may start, and how the batch ends.
pub mod batch;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod spend;
#[cfg(test)]
mod tests;
