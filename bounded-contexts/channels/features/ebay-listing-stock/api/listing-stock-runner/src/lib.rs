//! Channels' `channels.ebay-listing-stock` as a leased scheduled job. It reads the listings a
//! seller has on eBay and lists the graded cards among them that can become inventory. It adds
//! none: the seller confirms each in the API. See the README for what differs from the
//! incumbent.
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod stock;
#[cfg(test)]
mod tests;
