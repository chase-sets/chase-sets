//! Marketplace's side of an Inventory import's draft listing: one message in,
//! one draft and one receipt out, however often the message comes. It is
//! `createInventoryDraftListingConsumer`'s `accept`. See the README for what
//! differs.
pub use chase_sets_inventory_draft_listing_message as message;
pub use message::{Authority, Message};

pub mod address;
pub mod draft;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod receipt;
pub mod supply;
#[cfg(test)]
mod tests;

/// Why a message is not accepted, as the incumbent's delivery records it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    /// The message, or what is already stored for it, can never be accepted.
    Conflict,
    /// Marketplace refuses to list the item as it is now.
    Rejected,
    /// Marketplace has no shipping measure of the product yet.
    Unmeasured,
    /// The receipts' schema is not installed.
    NotReady,
    /// Anything else, which a later delivery may not meet.
    Failed,
}

impl Refused {
    pub fn code(self) -> &'static str {
        match self {
            Self::Conflict => "inventory-draft-conflict:unexpected-failure",
            Self::Rejected => "inventory-draft-unavailable:listing-rejected",
            Self::Unmeasured => "inventory-draft-unavailable:shipping-measure-pending",
            Self::NotReady => "inventory-draft-unavailable:receipt-ledger-not-ready",
            Self::Failed => "inventory-draft-unavailable:unexpected-failure",
        }
    }

    /// Whether delivering the message again is of no use.
    pub fn permanent(self) -> bool {
        self == Self::Conflict
    }
}
