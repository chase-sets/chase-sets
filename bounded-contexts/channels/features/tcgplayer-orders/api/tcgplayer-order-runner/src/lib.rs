//! `channels-tcgplayer-orders` as a leased job. Every minute it publishes the
//! withdrawals that disconnected sellers left, then records in Inventory the
//! sales among the orders each seller's connector read from TCGplayer. It works
//! on what the connector already sent and asks TCGplayer nothing. See the README
//! for where it differs from the incumbent.
pub mod absorption;
pub mod history;
pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod record;
pub mod sale;
#[cfg(test)]
mod tests;
