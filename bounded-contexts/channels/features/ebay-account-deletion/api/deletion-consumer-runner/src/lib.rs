//! Channels' `channels.ebay-account-deletion-consumer` as a leased scheduled job.
//! For each notice that an eBay account is deleted it asks eBay to revoke the
//! seller's grant, disconnects the seller's Connections and forgets who the seller
//! was. See the README for what differs from the incumbent.
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(all(test, feature = "native-postgres"))]
mod tests;
