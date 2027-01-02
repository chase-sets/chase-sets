//! Catalog's durable job lane for provider imports: each set or card that an operator asked a
//! provider for becomes Source Observations. See the README for what differs from the incumbent.
mod address;
pub mod candidates;
pub mod job;
pub mod json;
mod lorcana;
pub mod lorcanajson;
pub mod lorcast;
pub mod mapping;
pub mod mtgjson;
pub mod normalize;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod profile;
pub mod record;
pub mod run;
pub mod scrydex;
pub mod scryfall;
pub mod sync;
pub mod target;
pub mod tcgdex;
#[cfg(test)]
mod tests;
pub mod ygojson;
pub mod ygoprodeck;
