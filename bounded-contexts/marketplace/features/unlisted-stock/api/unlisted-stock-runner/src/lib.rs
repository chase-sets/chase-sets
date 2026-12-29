//! Marketplace's `marketplace.unlisted-stock-work`: works out what a seller's stock that
//! nobody has listed would be listed at and, once the seller has confirmed it, puts it on
//! sale. See the README.
use chase_sets_marketplace_listing_command_runner::{Key, Outcome, attempt::listing_id};
use chase_sets_pricing_repricing_round_inputs::{
    Product,
    opening::{Opening, Stock},
};
use serde_json::{Value, json};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// `MAX_ATTEMPTS`: how often an item is tried that nothing is said against.
pub const ATTEMPTS: i32 = 5;

/// `itemAttemptKey`: one for an item and a pricing, so another try finds the listing the
/// first one made.
pub fn key(pricing: &str, item: &str) -> Key {
    Key::hashed(&["unlisted-stock", pricing, item])
}

/// `MarketplaceUnlistedStockItem`: an item with units left that no listing offers.
#[derive(Clone, Debug)]
pub struct Unlisted {
    pub item: String,
    pub product: Product,
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub summary: Option<String>,
    pub graded: bool,
    pub measured: bool,
    pub quantity: i64,
}

impl Unlisted {
    /// The item as Pricing is asked about it, under the listing it would become.
    pub fn stock(&self, seller: &str, pricing: &str) -> Stock {
        Stock {
            listing_id: listing_id(seller, &key(pricing, &self.item)),
            inventory_item_id: self.item.clone(),
            product: self.product.clone(),
            grading: Some(if self.graded { "graded" } else { "raw" }.into()),
            quantity: self.quantity,
        }
    }

    /// The item's row of the review, at what Pricing opens it at.
    pub fn row(&self, opening: &Opening) -> Value {
        let (amount, currency, basis, unpriced) = match opening {
            Opening::Priced {
                amount,
                currency_code,
                basis,
            } => (Some(amount), Some(currency_code), Some(basis), None),
            Opening::Unpriced {
                currency_code,
                reason,
            } => (None, currency_code.as_ref(), None, Some(*reason)),
        };
        let reason = match self.measured {
            true => unpriced,
            false => Some("shipping-measure-missing"),
        };
        json!({
            "inventory_item_id": self.item,
            "item_title": self.title,
            "item_subtitle": self.subtitle,
            "product_summary": self.summary,
            "quantity": self.quantity,
            "price_amount": amount,
            "price_currency_code": currency,
            "price_basis": basis,
            "blocked": !self.measured,
            "reason": reason,
        })
    }
}

/// What a review records of an item that was tried.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tried {
    /// `None` for one that has to be tried again.
    pub outcome: Option<&'static str>,
    pub reason: Option<&'static str>,
    pub attempts: i32,
}

/// What is recorded of an item that was tried `attempts` times before this.
pub fn tried(came: &Outcome, attempts: i32) -> Tried {
    let (outcome, reason, attempts) = match came {
        Outcome::Done => (Some("listed"), None, attempts),
        Outcome::Refused(code) => (Some("not-listed"), Some(*code), attempts),
        Outcome::Failed(_) if attempts + 1 < ATTEMPTS => (None, None, attempts + 1),
        Outcome::Failed(_) => (Some("not-listed"), Some("unexpected-error"), attempts + 1),
    };
    Tried {
        outcome,
        reason,
        attempts,
    }
}
