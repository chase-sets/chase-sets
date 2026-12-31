//! Channels' `channels.ebay-listing-photos` as a leased scheduled job. It brings the photos of a
//! seller's own eBay listings into the draft listings of the same cards. See the README for what
//! differs from the incumbent.
pub mod listed;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
