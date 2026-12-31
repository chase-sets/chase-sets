//! Channels' `channels.ebay-listing-comparison` as a leased scheduled job. It compares the
//! eBay listings Chase Sets manages with what the seller has here, keeps what someone
//! changed on eBay itself for the seller to answer, and records a listing that ended. It
//! only reads eBay. See the README for what differs from the incumbent.
pub mod compare;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
