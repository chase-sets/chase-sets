//! One listing on eBay against what the next send would leave there
//! (`domain/outside-changes.ts`).
use chase_sets_channels_ebay_listing_check_runner::sha256;
use chase_sets_channels_outbound_operations_runner::{
    offer::{Offer, Price},
    stock::to_show,
};
use serde_json::{Value, json};

/// `EbayListingNow`.
pub struct Now {
    pub offer: Offer,
    /// eBay itself says this offer has no listing any more. False also when its answer says
    /// neither.
    pub ended: bool,
}

impl Now {
    /// `readEbayListingNow`'s reading of what eBay said.
    pub fn read(offer: &Value) -> Self {
        let status = &offer["listing"]["listingStatus"];
        Self {
            offer: Offer::read(offer),
            ended: offer["status"] == "UNPUBLISHED"
                || (offer["status"] == "PUBLISHED"
                    && (*status == "ENDED" || *status == "EBAY_ENDED")),
        }
    }
}

/// What Chase Sets wants on eBay. Without a price it only wants the listing off sale.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wanted {
    pub price: Option<Price>,
    pub quantity: i64,
    pub hash: String,
}

/// `ComparedEbayListing`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listing {
    pub external: String,
    pub variation: String,
    /// What Chase Sets last wanted has reached eBay.
    pub sent: bool,
    pub wanted: Option<Wanted>,
}

/// What eBay sold of it that Chase Sets' own count still includes, and whether eBay's count
/// can be trusted to say that nothing just sold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sales {
    pub unread: i64,
    pub known: bool,
}

/// Values as the seller sees them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Values {
    pub price: Price,
    pub quantity: i64,
}

impl Values {
    pub fn json(&self) -> Value {
        let Price { minor, currency } = &self.price;
        json!({ "price": { "amountMinor": minor, "currency": currency }, "quantity": self.quantity })
    }
}

/// `EbayListingVerdict`. The texts are digests of what was found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// eBay shows what Chase Sets would send.
    Same,
    /// Nothing can be said now.
    Unclear,
    Different {
        fingerprint: String,
        observed: Values,
        wanted: Values,
    },
    Ended(String),
    /// Up again under another number.
    Relisted(String),
}

/// `compareEbayListing`. `stock` is what can be sold now, when it is known.
pub fn compare(listing: &Listing, now: &Now, sales: Sales, stock: Option<i64>) -> Verdict {
    let seen = &now.offer;
    let wanted = listing.wanted.as_ref();
    if now.ended {
        // Off sale is what Chase Sets wanted, and it ends a listing itself when eBay does not
        // let it stay at zero.
        if wanted.is_some_and(|wanted| wanted.price.is_none()) {
            return Verdict::Same;
        }
        // The last one sold ends a listing too. Its order takes the stock out first.
        return if sales.unread > 0 {
            Verdict::Unclear
        } else {
            Verdict::Ended(digest(&json!(["ended"])))
        };
    }
    let Some(number) = seen
        .listing
        .as_deref()
        .filter(|_| seen.live && seen.managed_kind && !seen.on_hold)
    else {
        return Verdict::Unclear;
    };
    if number != listing.external {
        return Verdict::Relisted(digest(&json!(["relisted", number])));
    }
    let ours = (seen.sku.as_deref()).is_some_and(|sku| sha256(sku) == listing.variation);
    let (Some(wanted), Some(price), Some(available), Some(stock)) =
        (wanted, &seen.price, seen.available, stock)
    else {
        return Verdict::Unclear;
    };
    if !ours || !listing.sent {
        return Verdict::Unclear;
    }
    let expected = Values {
        price: wanted.price.as_ref().unwrap_or(price).clone(),
        quantity: match &wanted.price {
            None => 0,
            Some(_) => to_show(
                wanted.quantity.min(stock),
                Some(available),
                sales.unread,
                sales.known,
            ),
        },
    };
    let other_price = (*price != expected.price).then(|| json!([price.minor, price.currency]));
    let other_quantity = (available != expected.quantity).then_some(available);
    if other_price.is_none() && other_quantity.is_none() {
        return Verdict::Same;
    }
    Verdict::Different {
        // Only what differs, so a sale does not make an answered price change a new one.
        fingerprint: digest(&json!([other_price, other_quantity, wanted.hash])),
        observed: Values {
            price: price.clone(),
            quantity: available,
        },
        wanted: expected,
    }
}

/// `lookDigest`.
fn digest(value: &Value) -> String {
    sha256(&value.to_string())
}
