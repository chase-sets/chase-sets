//! Channels' `channels.ebay-listing-labels` as a leased scheduled job. It gives the
//! listings a seller confirmed the custom labels (SKUs) that tie them to inventory, once
//! each, and follows every label to its outcome. See the README for what differs from the
//! incumbent.
pub mod feed;
pub mod file;
pub mod labels;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
mod xml;

/// Why there is no list, or why nothing was sent, in the words a run keeps it by
/// (`LabelRunFailure`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    /// The seller's eBay access or setup has to be renewed first.
    Access,
    /// eBay's answer did not arrive or was incomplete.
    Incomplete,
    /// eBay answered in a way that is not known here.
    Unreadable,
    /// The seller's labels asked eBay for as much as a day allows.
    SellerDaily,
    /// All sellers together did.
    AppDaily,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Access => "access",
            Self::Incomplete => "incomplete",
            Self::Unreadable => "unreadable",
            Self::SellerDaily => "seller-daily",
            Self::AppDaily => "app-daily",
        }
    }
}
