//! Prices a seller uploaded as a list, one job for each upload. See the README for how
//! its lane behaves.

// Some compilers count the layout of a pass's nested futures past the default limit of 128.
#![recursion_limit = "256"]

pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod skus;
pub mod wave;

#[cfg(test)]
mod tests;
