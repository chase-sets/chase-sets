//! Channels' `channels.ebay-seller-setup-reconciliation` as a leased scheduled job. Once
//! a day it compares what each seller chose at eBay, three business policies and the
//! locations stock ships from, with what eBay has of them now, and records what stops new
//! listings. See the README for what differs from the incumbent.
pub mod check;
pub mod material;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod problems;
#[cfg(test)]
mod tests;
