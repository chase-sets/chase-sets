//! Channels' `channels.ebay-listing-checks` as a leased scheduled job. It compares what one
//! seller has on eBay with their stock here, when the seller asked for it, or takes the
//! listings a seller wants on eBay a step further. See the README for what differs from the
//! incumbent.
pub mod census;
pub mod condition;
pub mod described;
pub mod draft;
pub mod judge;
pub mod matching;
pub mod moves;
pub mod offers;
pub mod origins;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod stated;
#[cfg(test)]
mod tests;

use sha2::{Digest, Sha256};

/// Why a check stopped, in the words it is kept by (`EbaySetupError`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// eBay did not say, or not all of it. Asking again may help.
    Incomplete,
    InventoryChanging,
    CheckTimeout,
    InvalidSelection,
    GenerationConflict,
    CredentialNotCurrent,
    /// Listings may have moved, and nobody knows which.
    AdoptionUncertain,
}

impl Refusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Incomplete => "incomplete",
            Self::InventoryChanging => "inventory-changing",
            Self::CheckTimeout => "check-timeout",
            Self::InvalidSelection => "invalid-selection",
            Self::GenerationConflict => "generation-conflict",
            Self::CredentialNotCurrent => "credential-not-current",
            Self::AdoptionUncertain => "adoption-uncertain",
        }
    }
}

/// Where a check keeps how far it got.
pub trait Keep {
    /// Keeps it, or says why the check may not go on.
    fn save(&mut self, so_far: &offers::Checkpoint) -> impl Future<Output = Result<(), Refusal>>;

    /// Takes one call of those the check reserved. False when none is left.
    fn spend(&mut self) -> impl Future<Output = Result<bool, Refusal>>;

    /// Sees each page of listings as eBay answered it, before anything else is made of it.
    fn page(&mut self, _body: &serde_json::Value) {}
}

/// SHA-256 as the incumbent writes it.
pub fn sha256(text: &str) -> String {
    let hash = Sha256::digest(text.as_bytes());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The SKU of a listing Chase Sets makes. eBay allows letters and digits only (`ebaySku`).
pub fn sku(item: &str) -> String {
    item.chars().filter(char::is_ascii_alphanumeric).collect()
}
