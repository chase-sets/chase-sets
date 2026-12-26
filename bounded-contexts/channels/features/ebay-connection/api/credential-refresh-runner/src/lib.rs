//! Channels' `channels.ebay-credential-refresh` as a leased scheduled job. It has eBay
//! refresh each seller's access token before it ends, stores what eBay answers and
//! tells the Connection's health how that went. See the README for what differs from
//! the incumbent, and for what is left wherever a pass can end.
pub mod maintenance;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
