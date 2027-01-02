//! What a repricing round is planned from, as Pricing's tables hold it: the
//! assigned listings of each product of a page, their market with the private
//! curves of their sellers, and the Economics and shipping baskets of those whose
//! rule prices by them. A port of `loadRepricingRoundInputsPage`, for saved policies
//! and for one that is not saved, and of what stock would be listed at (`opening-prices.ts`).

use serde::{Deserialize, Serialize};

pub mod curves;
pub mod opening;
pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(feature = "native-postgres")]
pub mod private_curve;
pub mod shipping;

#[cfg(test)]
mod tests;

/// What a round prices the listings of.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Product {
    pub catalog_item_id: String,
    pub product_id: String,
}
