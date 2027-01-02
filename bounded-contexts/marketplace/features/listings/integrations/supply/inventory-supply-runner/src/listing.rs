//! The streams a reconciliation reads: the item's capacity registry, its
//! listings and their sellers' availability.
use crate::{Stop, truthy};
use chase_sets_marketplace_listing_moderation_runner as moderation;
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

pub const STREAM: &str = "marketplace.listing-";
pub const PAUSED: &str = "marketplace.listing.paused";
pub const PUBLISHED: &str = "marketplace.listing.published";
pub const REFRESHED: &str = "marketplace.listing.evidence-requirements-refreshed";
pub const REGISTERED: &str = "marketplace.inventory-listings.registered";
pub const COMMITTED: &str = "marketplace.inventory-listing-capacity.committed";

/// The reason of every pause a reconciliation decides, and of none a seller does.
pub const CAPACITY: &str = "inventory-capacity";

/// The reason of a listing whose orders used up the quantity its seller typed. Its cap
/// keeps the last number, which is nothing for sale.
pub const SOLD: &str = "quantity-sold";

/// The reason of a listing that is off sale here for want of photos alone. Its seller's
/// channels still offer it.
pub const PHOTOS: &str = "photos-missing";

/// The reason of a pause its seller asked for.
pub const SELLER: &str = "seller";

/// The hash of the evidence requirements a listing has on record.
pub fn required(history: &[Fact]) -> Option<&str> {
    let records =
        |event: &&Fact| ["marketplace.listing.created", REFRESHED].contains(&event.kind.as_str());
    let recorded = history.iter().rfind(records)?;
    recorded.payload["evidenceRequirements"]["requirementHash"].as_str()
}

/// What a stored value is refused as when no command writes it.
fn stalled<T>(value: Option<T>) -> Result<T, Stop> {
    value.ok_or(Stop::Stall)
}

/// `inventoryListingCapacityStreamId`, for an id its `trim` leaves as it is.
pub fn capacity_stream(item: &str) -> Result<String, Stop> {
    stalled(
        (js::trim(item) == item).then(|| format!("marketplace.inventory-listing-capacity-{item}")),
    )
}

/// `evolveInventoryListingCapacity` over the registry's stream: the listings
/// ever registered for the item, in the order the incumbent sorts them.
pub fn registry(history: &[Fact], item: &str) -> Result<Vec<String>, Stop> {
    let mut ids = Vec::new();
    for event in history {
        let data = &event.payload;
        stalled((data["inventoryItemId"] == item).then_some(()))?;
        let listed = match event.kind.as_str() {
            REGISTERED => stalled(data["listingIds"].as_array())?.as_slice(),
            COMMITTED => std::slice::from_ref(&data["listingId"]),
            _ => return Err(Stop::Stall),
        };
        for id in listed {
            ids.push(stalled(id.as_str())?.to_owned());
        }
    }
    listings(ids)
}

/// Listing ids as `normalizeListingIds` leaves them. One it would change is
/// refused: no listing has it.
pub fn listings(mut ids: Vec<String>) -> Result<Vec<String>, Stop> {
    let plain = |id: &String| !id.is_empty() && js::trim(id) == id;
    stalled(ids.iter().all(plain).then_some(()))?;
    js::sort(&mut ids);
    ids.dedup();
    Ok(ids)
}

/// `activeListingsFit`: every cap offered is in stock, or one listing sells
/// what is left.
pub fn fit(caps: &[i64], supply: i64) -> bool {
    caps.iter().sum::<i64>() <= supply || (caps.len() == 1 && supply > 0)
}

/// Whether the seller's listings are away: `evolveSellerListingAvailability`,
/// for the listings side alone.
pub fn away(history: &[Fact]) -> Result<bool, Stop> {
    let mut away = false;
    for event in history {
        if !event.payload.is_object() {
            return Err(Stop::Poison);
        }
        let kind = event
            .kind
            .strip_prefix("marketplace.seller-listing-availability.");
        match kind.ok_or(Stop::Poison)? {
            "disabled" => away = true,
            "enabled" => away = false,
            "offers-disabled"
            | "offers-enabled"
            | "away-window-scheduled"
            | "away-window-cancelled"
            | "commitment-checked" => {}
            _ => return Err(Stop::Poison),
        }
    }
    Ok(away)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Draft,
    Active,
    Paused,
    Withdrawn,
}

/// The parts of `MarketplaceListingState` a reconciliation reads.
#[derive(Clone, Debug, PartialEq)]
pub struct Listing {
    pub id: String,
    pub account: String,
    pub native: bool,
    pub status: Status,
    /// `quantityCap`, a positive whole number.
    pub cap: i64,
    pub item: String,
    pub catalog_item: Option<String>,
    pub product: Option<String>,
    options: Value,
    price: Value,
    currency: Value,
    measured: bool,
    graded: Graded,
    reason: Option<Value>,
    /// `pauseReasonBeforeSold`: what keeps it off sale once it offers units again.
    before_sold: Option<Value>,
    block: Option<Value>,
}

/// `gradedCard`, whose three readers disagree about one that is missing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Graded {
    No,
    /// A creation stored without the member: `undefined` is not null, so the
    /// policy reads a graded item, but it needs no certificate.
    Missing,
    Card {
        certified: bool,
    },
}

/// `state.gradedCard?.certificationNumber`, for its truth alone.
fn certified(card: &Value) -> bool {
    card.get("certificationNumber").is_some_and(truthy)
}

impl Listing {
    /// `evolveMarketplaceListing` over the stream of the listing `id`, which the
    /// moderation runner folds first with every check it throws on. `None` for a
    /// listing that was never created, which the incumbent passes over.
    pub fn fold(history: &[Fact], id: &str, item: &str) -> Result<Option<Self>, Stop> {
        Self::fold_each(history, id, item, |_, _| ())
    }

    /// The same, which tells `each` what every event since the creation left.
    pub fn fold_each(
        history: &[Fact],
        id: &str,
        item: &str,
        mut each: impl FnMut(&Fact, &Self),
    ) -> Result<Option<Self>, Stop> {
        let checked = moderation::fold(history).map_err(|stop| match stop {
            moderation::Stop::Poison => Stop::Poison,
            moderation::Stop::Data | moderation::Stop::Time => Stop::Stall,
        })?;
        if !checked.created {
            return Ok(None);
        }
        let mut listing: Option<Self> = None;
        for event in history {
            let data = &event.payload;
            let kind = event.kind.strip_prefix("marketplace.listing.");
            let kind = stalled(kind)?;
            if kind == "created" {
                each(event, listing.insert(Self::created(data)?));
                continue;
            }
            // An event before the creation is folded into the state the
            // creation then replaces.
            let Some(listing) = listing.as_mut() else {
                continue;
            };
            match kind {
                "price-updated" => {
                    listing.price = data["priceAmount"].clone();
                    listing.currency = data["priceCurrencyCode"].clone();
                }
                "certification-number-set" => {
                    if let Graded::Card { certified: number } = &mut listing.graded {
                        *number = certified(data);
                    }
                }
                "quantity-cap-updated" => listing.cap = cap(data)?,
                "channel-activated" => listing.status = Status::Active,
                "published" => listing.settle(Status::Active),
                "withdrawn" => listing.settle(Status::Withdrawn),
                "auto-unlisted" | "operator-unlisted" => listing.settle(Status::Paused),
                "paused" => {
                    listing.settle(Status::Paused);
                    let member = |key: &str| data.get(key).filter(|v| !v.is_null()).cloned();
                    // One without a reason is its seller's.
                    listing.reason = Some(member("reason").unwrap_or_else(|| SELLER.into()));
                    listing.before_sold = member("reasonBeforeSold");
                    if listing.capacity_paused() {
                        listing.block = member("inventoryCapacityRecoveryBlock");
                    }
                }
                _ => {}
            }
            each(event, listing);
        }
        let listing = stalled(listing)?;
        // Otherwise the incumbent writes to a stream other than the one it read.
        let same = listing.id == id && listing.item == item;
        stalled((same && js::trim(id) == id).then_some(Some(listing)))
    }

    fn created(data: &Value) -> Result<Self, Stop> {
        let text = |key: &str| data[key].as_str().map(str::to_owned);
        let graded = match data.get("gradedCard") {
            None => Graded::Missing,
            Some(Value::Null) => Graded::No,
            Some(card @ Value::Object(_)) => Graded::Card {
                certified: certified(card),
            },
            Some(_) => return Err(Stop::Stall),
        };
        Ok(Self {
            id: stalled(text("listingId"))?,
            account: stalled(text("accountId").filter(|account| !account.is_empty()))?,
            // A creation that names a scope is the whole channel-only one.
            native: data.get("publicationScope").is_none(),
            status: Status::Draft,
            cap: cap(data)?,
            item: stalled(text("inventoryItemId"))?,
            catalog_item: text("catalogItemId"),
            product: text("productId"),
            options: data["selectedOptions"].clone(),
            price: data["priceAmount"].clone(),
            currency: data["priceCurrencyCode"].clone(),
            measured: data.get("productMeasureSnapshot").is_some_and(truthy),
            graded,
            reason: None,
            before_sold: None,
            block: None,
        })
    }

    /// A status with no pause of its own.
    fn settle(&mut self, status: Status) {
        self.status = status;
        self.reason = None;
        self.before_sold = None;
        self.block = None;
    }

    /// `pauseReason`: none for a listing that is not paused.
    pub fn reason(&self) -> Option<&str> {
        self.reason.as_ref().and_then(Value::as_str)
    }

    /// Whether it is paused, and for this reason.
    pub fn paused_for(&self, reason: &str) -> bool {
        self.reason() == Some(reason)
    }

    /// `isListingOffered`: to buyers here or, while it waits for photos, on its
    /// seller's channels alone.
    pub fn offered(&self) -> bool {
        self.status == Status::Active || self.paused_for(PHOTOS)
    }

    /// `isListingQuantitySold`.
    pub fn sold_out(&self) -> bool {
        self.paused_for(SOLD)
    }

    /// `pauseReasonBeforeSold`: what keeps a sold-out listing off sale once it offers units again.
    pub fn reason_before_sold(&self) -> Option<&str> {
        self.before_sold.as_ref().and_then(Value::as_str)
    }

    /// Whether this reason keeps a sold-out listing off sale once it offers units again.
    pub fn waits_for(&self, reason: &str) -> bool {
        self.reason_before_sold() == Some(reason)
    }

    fn capacity_paused(&self) -> bool {
        self.paused_for(CAPACITY)
    }

    /// Whether this is a listing a shortage paused, which more stock can bring
    /// back.
    pub fn recovers(&self) -> bool {
        self.native && self.status == Status::Paused && self.capacity_paused()
    }

    /// `PauseListing` for a listing that waits, with what it waits for: nothing
    /// where it already says so.
    pub fn blocked(&self, block: &str) -> Option<Value> {
        let standing = self.block.as_ref().and_then(Value::as_str) == Some(block);
        (!standing).then(|| json!({ "reason": CAPACITY, "inventoryCapacityRecoveryBlock": block }))
    }

    /// The price to publish at, or why there is none.
    pub fn price(&self) -> Result<Option<&str>, Stop> {
        if !truthy(&self.price) || !truthy(&self.currency) {
            return Ok(None);
        }
        stalled(self.price.as_str()).map(Some)
    }

    /// `priceAmount`, whatever its currency.
    pub fn amount(&self) -> Result<Option<&str>, Stop> {
        match &self.price {
            Value::Null => Ok(None),
            price => stalled(price.as_str()).map(Some),
        }
    }

    pub fn measured(&self) -> bool {
        self.measured
    }

    /// `listing.gradedCard !== null`.
    pub fn graded(&self) -> bool {
        self.graded != Graded::No
    }

    /// `assertListingCertificationNumberForPublication`.
    pub fn certified(&self) -> bool {
        self.graded != Graded::Card { certified: false }
    }

    /// Each selected Dimension and Option, or `None` for a listing created
    /// before listings recorded them as `selectedOptions`.
    pub fn options(&self) -> Result<Option<Vec<(&str, &str)>>, Stop> {
        if self.options.is_null() {
            return Ok(None);
        }
        let options = stalled(self.options.as_array())?.iter();
        let options: Result<_, _> = options.map(|option| stalled(selected(option))).collect();
        options.map(Some)
    }
}

fn selected(option: &Value) -> Option<(&str, &str)> {
    Some((
        option["dimensionId"].as_str()?,
        option["optionId"].as_str()?,
    ))
}

/// `quantityCap`: a positive whole number, as every command that writes one
/// checks.
fn cap(data: &Value) -> Result<i64, Stop> {
    let cap = data["quantityCap"].as_f64();
    let whole = |n: &f64| n.fract() == 0.0 && (1.0..=f64::from(i32::MAX)).contains(n);
    stalled(cap.filter(whole).map(|n| n as i64))
}
