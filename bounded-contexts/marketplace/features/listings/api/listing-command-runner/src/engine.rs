//! What Pricing's repricing engine asks of a listing: a price its round planned, a
//! pause while the listing's policy waits for input, and the end of that pause.
use crate::{
    Decision, Price,
    price::{self, cents},
};
use chase_sets_marketplace_inventory_supply_runner::listing::{Listing, SOLD, Status};
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};

/// The reason of the pauses the engine decides, and of no others.
pub const MISSING: &str = "policy-input-missing";

pub(crate) const MOVED: &str = "The Listing changed after the caller decided.";
pub(crate) const INACTIVE: &str = "Only active listings can be paused.";
/// `assertListingQuantityLeft`.
pub const SOLD_OUT: &str = "Every unit offered here has sold. Set a new quantity.";
pub const UNCERTIFIED: &str = "Add a certification number before publishing this Listing.";
pub const UNPRICED: &str =
    "Listing price is incomplete. Supply an amount and currency before publication.";
pub const UNMEASURED: &str = "Listings require a resolved shipping measure before publication.";

/// How the round found a listing when it planned a command for it. A listing that is
/// so no longer conflicts with the command (`writableListingVersion`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Planned {
    pub status: String,
    pub reason: Option<String>,
}

impl Planned {
    pub(crate) fn stands(&self, listing: &Listing) -> bool {
        let status = match listing.status {
            Status::Draft => "draft",
            Status::Active => "active",
            Status::Paused => "paused",
            Status::Withdrawn => "withdrawn",
        };
        self.status == status && self.reason.as_deref() == listing.reason()
    }
}

/// A price the round planned for a listing that had the amount `from`, in the same
/// currency. The amounts have two decimals.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reprice {
    pub price: Price,
    pub from: String,
    pub planned: Planned,
    pub least: Least,
}

/// `minimumChange`: a change that is not greater is not made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Least {
    Amount(String),
    /// Of the price the listing has, in hundredths of a percent.
    Share(i64),
}

/// What became of a price, and what a publish after it has to know.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Repriced {
    pub decision: Decision,
    /// The version the publish has to find. `None` where the listing had changed
    /// already, though not so that it needed the price.
    pub standing: Option<i64>,
}

impl From<Decision> for Repriced {
    fn from(decision: Decision) -> Self {
        let standing = match decision {
            Decision::Succeeded { version, .. } => Some(version),
            _ => None,
        };
        Self { decision, standing }
    }
}

/// The payload of the event `asked` makes of the listing with this `history`, or
/// `None` where it changes too little, and whether the listing is still as it was
/// planned. That matters to a change alone: one the incumbent does not write is not
/// held against the version it was sent with. `quoted` is as `price::decide` has it.
pub fn reprice(
    history: &[Fact],
    seller: &str,
    asked: &Reprice,
    quoted: Result<(), Decision>,
) -> Result<(Option<Value>, bool), Decision> {
    let payload = price::decide(history, seller, &asked.price, quoted)?;
    let owned = price::owned(history, &asked.price.listing, seller)?;
    let (stored, listing) = owned.ok_or_else(|| Decision::refused(price::NOT_FOUND))?;
    let current = cents(stored.amount)?;
    let from = cents(&json!(asked.from))?;
    let stands = asked.planned.stands(&listing)
        && *stored.currency == *asked.price.currency
        && current == from;
    let Some(mut payload) = payload else {
        return Ok((None, stands));
    };
    if *stored.currency == payload["priceCurrencyCode"] {
        let next = cents(&payload["priceAmount"])?;
        let least = match &asked.least {
            Least::Amount(amount) => cents(&json!(amount))?.count(),
            Least::Share(share) => (current.count() * i128::from(*share) + 5_000) / 10_000,
        };
        if (current.count() - next.count()).abs() <= least {
            return Ok((None, stands));
        }
    }
    if !stands {
        return Err(Decision::Conflict(MOVED.into()));
    }
    payload["changeSource"] = "repricing-engine".into();
    Ok((Some(payload), true))
}

/// The payload of the pause of a listing for this reason, which is neither `CAPACITY` nor
/// `SOLD`, or `None` for one that has it. One that is sold out stays so, and keeps the
/// reason for when it offers units again.
pub fn pause(listing: &Listing, reason: &str) -> Result<Option<Value>, Decision> {
    if listing.sold_out() {
        let kept = json!({ "reason": SOLD, "reasonBeforeSold": reason });
        return Ok((!listing.waits_for(reason)).then_some(kept));
    }
    if listing.paused_for(reason) {
        return Ok(None);
    }
    if !matches!(listing.status, Status::Active | Status::Paused) {
        return Err(Decision::refused(INACTIVE));
    }
    Ok(Some(json!({ "reason": reason })))
}

/// Whether a listing is for sale here at all, and has units to offer. This is asked before
/// anything of its item is.
pub(crate) fn offers(listing: &Listing) -> Result<(), Decision> {
    if !listing.native {
        return Err(Decision::refused(price::CHANNEL_ONLY));
    }
    if listing.sold_out() {
        return Err(Decision::refused(SOLD_OUT));
    }
    Ok(())
}

/// The price a listing goes on sale at, or what it lacks of its own for that.
pub fn offered(listing: &Listing) -> Result<&str, Decision> {
    offers(listing)?;
    if !listing.certified() {
        return Err(Decision::refused(UNCERTIFIED));
    }
    let price = listing.price().map_err(|_| Decision::Unknown)?;
    let price = price.ok_or_else(|| Decision::refused(UNPRICED))?;
    if !listing.measured() {
        return Err(Decision::refused(UNMEASURED));
    }
    Ok(price)
}
