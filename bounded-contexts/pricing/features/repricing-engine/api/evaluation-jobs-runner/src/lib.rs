//! Pricing's durable job lane for repricing rounds: what one signal about a product
//! makes of the listings its sellers' policies price. See the README for how it
//! behaves.
// Some compilers count the layout of a pass's nested futures past the default limit of 128.
#![recursion_limit = "256"]

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod round;
#[cfg(test)]
mod tests;
