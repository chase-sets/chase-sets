//! Channels' `channels.ebay-card-origins` as a leased scheduled job. A card that was added from an
//! eBay listing may have sold there. The job takes its listings off sale here, and puts them back
//! once the card may be sold again. See the README for what differs from the incumbent.
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
