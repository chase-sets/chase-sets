//! Channels' `channels-ebay-orders` as a leased scheduled job. Every minute it tells
//! eBay about packages the seller shipped, sends on what eBay's own sales had stopped,
//! and reads each seller's eBay orders so that Inventory hears of every sale. See the
//! README for what differs from the incumbent.
pub mod money;
pub mod orders;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod provider;
pub mod refunds;
pub mod shipped;
pub mod shipping;
#[cfg(test)]
mod tests;
pub mod totals;
