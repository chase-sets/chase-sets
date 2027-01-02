//! Inventory's `inventory.channel-sku-rematch` job: works out again which Product
//! a reopened TCGplayer SKU is, from the facts already read for it.
pub mod editions;
pub mod links;
pub mod resolution;
pub mod selection;
pub mod vocabulary;

#[cfg(feature = "native-postgres")]
pub mod postgres;

#[cfg(test)]
mod tests;
