//! What puts an item on sale that no listing offers (`createListingForUnlistedStock`
//! and the publish after it), and what its job records of the item.
use crate::{Decision, create, engine, outside, price};
use chase_sets_projection_runner::Fact;

/// An item to list at a price, all of it that is in stock. The amount has two
/// decimals.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stock {
    pub item: String,
    pub amount: String,
    pub currency: String,
}

/// What became of a step.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// It is done, by this send or an earlier one.
    Done,
    /// Marketplace turned the item down, with the code of its reason.
    Refused(&'static str),
    /// This says nothing of the item, which has to be tried again. The code is short
    /// and safe to log.
    Failed(&'static str),
}

pub(crate) const INCOMPLETE: &str = "Listing evidence is incomplete.";
pub(crate) const FULL: &str =
    "Active listing quantity caps cannot exceed current sellable inventory.";

/// Any listing of the item but a withdrawn one, on sale or not.
pub(crate) const LISTED: Outcome = Outcome::Refused("already-listed");
pub(crate) const EMPTY: Outcome = Outcome::Refused("out-of-stock");
/// The attempt's own id has a listing that the attempt did not make.
pub(crate) const TAKEN: Outcome = Outcome::Failed("attempt-conflict");

/// `followsStock`: whether a listing offers all there is of its item, until its seller
/// caps it.
pub fn follows(history: &[Fact]) -> bool {
    let says = |event: &Fact| event.payload["followsStock"].as_bool();
    let sets = [create::CREATED, price::CAPPED];
    let mut events = history.iter().rev();
    let last = events.find_map(|event| sets.contains(&&*event.kind).then(|| says(event))?);
    last.unwrap_or(false)
}

/// `refusalReason`: the code of a `MarketplaceListingDomainError`, or that photos are
/// missing. What a precondition of the runtime or the seller's fee terms refuse is no
/// refusal of the item.
impl From<Decision> for Outcome {
    fn from(decision: Decision) -> Self {
        let words = match decision {
            Decision::Succeeded { .. } => return Self::Done,
            Decision::Conflict(_) => return TAKEN,
            Decision::Unknown => return Self::Failed("undecided"),
            Decision::Refused(words) => words,
        };
        match words.as_str() {
            price::TERMS | price::BELOW_FEE => Self::Failed("sales-fee"),
            engine::UNPRICED | engine::UNMEASURED => Self::Failed("precondition"),
            price::NOT_FOUND => Self::Refused("listing-not-found"),
            create::NO_ITEM => Self::Refused("inventory-item-not-found"),
            create::UNMEASURED => Self::Refused("shipping-measure-missing"),
            engine::SOLD_OUT => Self::Refused("quantity-sold"),
            outside::ELSEWHERE => Self::Refused("listed-elsewhere"),
            engine::UNCERTIFIED => Self::Refused("certification-number-required"),
            create::CONTROL | create::UNNUMBERED => Self::Refused("certification-number-invalid"),
            other if other.contains(create::DIGITS) => {
                Self::Refused("certification-number-invalid")
            }
            INCOMPLETE => Self::Refused("photos-required"),
            FULL => Self::Refused("quantity-exceeds-stock"),
            _ => Self::Refused("command-rejected"),
        }
    }
}
