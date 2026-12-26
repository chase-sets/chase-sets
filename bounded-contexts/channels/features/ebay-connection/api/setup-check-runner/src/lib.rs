//! Channels' `channels.ebay-seller-setup-reconciliation` as a leased scheduled job. Once
//! a day it compares what a seller chose at eBay, three business policies and the
//! locations stock ships from, with what eBay says of them now, and records whether the
//! setup still stands. See the README for what differs from the incumbent.
pub mod check;
pub mod material;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
