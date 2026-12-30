//! One attempt to make an eBay listing show what the seller wants
//! (`createEbayPublicationRuntime`'s `updatePriceQuantity` and `delistListing`).
//!
//! Every attempt reads the listing before it changes it and sends only what differs,
//! so an attempt that did not clearly finish can be repeated.
use crate::live_export::sha256;
use crate::offer::{Change, Offer, Price, Refusal};
use std::future::Future;

/// How often one attempt sets a quantity while the listing keeps selling.
pub const ROUNDS: usize = 3;

/// Why an attempt ended without the change being known to be made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    Refused(Refusal),
    /// It took longer than its budget lets one take (`provider-attempt-timeout`), so
    /// nothing says how it ended.
    Overran,
}

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

/// `ManagedEbayListing`: a listing here and the one on eBay it manages.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Managed {
    pub connection: String,
    pub account: String,
    pub listing: String,
    pub external_listing: String,
    pub external_offer: String,
    /// The SHA-256 of the SKU that eBay's offer has.
    pub variation: String,
}

/// Whether anything of the item behind a listing is left to sell anywhere
/// (`readEbayListingStock`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Left {
    Gone,
    InStock,
    /// The facts it is read from are missing, for example during a rebuild.
    Unknown,
}

/// What an attempt asks of eBay and of the seller's stock, for one listing.
pub trait Shop {
    fn read(&self) -> impl Future<Output = Result<Offer, Stop>>;
    fn change(&self, sku: &str, change: &Change) -> impl Future<Output = Result<(), Stop>>;
    fn end(&self) -> impl Future<Output = Result<(), Stop>>;
    fn left(&self) -> impl Future<Output = Result<Left, Stop>>;
    /// `quantityFor`: stock that can be offered on eBay without selling a unit twice.
    fn quantity(&self, offer: &Offer, wanted: i64) -> impl Future<Output = Result<i64, Stop>>;
}

/// `updatePriceQuantity`.
pub async fn update(
    shop: &impl Shop,
    listing: &Managed,
    price: &Price,
    wanted: i64,
) -> Result<(), Stop> {
    let mut seen = shop.read().await?;
    for _ in 0..ROUNDS {
        let offer = seen;
        if !offer.live {
            return Err(Refusal::NotFound.into());
        }
        let sku = same(listing, &offer)?;
        let quantity = shop.quantity(&offer, wanted).await?;
        let same_price = offer.price.as_ref() == Some(price);
        let same_quantity = offer.available == Some(quantity);
        if same_price && same_quantity {
            return Ok(());
        }
        let change = Change {
            quantity: (!same_quantity).then_some(quantity),
            price: (!same_price).then(|| price.clone()),
        };
        shop.change(sku, &change).await?;
        if same_quantity {
            return Ok(());
        }
        // A unit sold between the reading and the change was just offered again.
        seen = shop.read().await?;
        if seen.sold == offer.sold {
            return Ok(());
        }
    }
    Err(Refusal::Unavailable.into())
}

/// `delistListing`.
pub async fn delist(shop: &impl Shop, listing: &Managed) -> Result<(), Stop> {
    let offer = match shop.read().await {
        Err(Stop::Refused(Refusal::NotFound)) => return Ok(()),
        read => read?,
    };
    if !offer.live {
        return Ok(());
    }
    let sku = same(listing, &offer)?;
    if offer.available == Some(0) {
        return Ok(());
    }
    // At zero the listing keeps its number, watchers and reviews until stock returns.
    let nothing = Change {
        quantity: Some(0),
        price: None,
    };
    let changed = shop.change(sku, &nothing).await;
    if changed != Err(Refusal::Validation.into()) {
        return changed;
    }
    // Ending it costs the seller its number, watchers and history, so only a listing with
    // nothing left to sell is ended.
    match shop.left().await? {
        Left::Gone => match shop.end().await {
            Err(Stop::Refused(Refusal::NotFound)) => Ok(()),
            ended => ended,
        },
        Left::InStock => changed,
        // Tried again soon, because it may be gone.
        Left::Unknown => Err(Refusal::Unavailable.into()),
    }
}

/// `assertSameListing`: the SKU of an offer that is the one the seller manages here.
fn same<'a>(listing: &Managed, offer: &'a Offer) -> Result<&'a str, Stop> {
    let sku = offer.sku.as_deref().filter(|sku| {
        offer.listing.as_ref() == Some(&listing.external_listing)
            && sha256(sku) == listing.variation
            && offer.managed_kind
            && !offer.on_hold
    });
    sku.ok_or(Refusal::Conflict.into())
}
