//! Channels' `channels.ebay-account-deletion-receipt-expiry` as a leased
//! scheduled job. It deletes every eBay account deletion receipt past its 30
//! days. See the README for what differs from the incumbent.
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(all(test, feature = "native-postgres"))]
mod tests;
