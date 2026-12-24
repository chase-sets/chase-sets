//! What Inventory's import batches no longer keep, as tasks of the worker's
//! `durable-jobs.retention` job: the incumbent `pruneImportBatchJobRetention`.
//! See the README for where they differ.

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// One scanned import row beside the outbox row that hands its draft listing to
/// Marketplace.
#[derive(Debug, Clone, Copy)]
pub struct Handoff<'a> {
    pub row_status: &'a str,
    pub has_listing: bool,
    /// Whether it was committed once the outbox was in use. None: it has no
    /// commit time.
    pub after_lineage: Option<bool>,
    pub outbox_state: Option<&'a str>,
    pub acknowledged: Option<bool>,
    pub claim_expired: Option<bool>,
}

impl Handoff<'_> {
    /// Whether a committed handoff is missing or contradictory, which keeps every
    /// commit job: `classifyDraftListingHandoff` calls it an orphan, ambiguous
    /// or uncommitted.
    pub fn holds_commit_jobs(&self) -> bool {
        let committed = self.row_status == "committed";
        let Some(state) = self.outbox_state else {
            return committed && self.has_listing && self.after_lineage != Some(false);
        };
        !committed
            || !self.has_listing
            || match state {
                "accepted" => self.acknowledged != Some(true),
                "failed" | "pending" => false,
                // The drain never reclaims a sending row without a lease end.
                "sending" => self.claim_expired.is_none(),
                _ => true,
            }
    }
}
