//! `SellListingQuantity` and `ReturnListingQuantity`: what an order takes from
//! the quantity a seller typed, and what comes back when it is cancelled. A
//! channel's sale stands where an order does.
use crate::Stop;
use chase_sets_marketplace_inventory_supply_runner::{
    listing::{self, CAPACITY, Listing, PAUSED, PHOTOS, SOLD, Status},
    truthy,
};
use chase_sets_marketplace_listing_stock_runner::{
    follower::Follower,
    terms::{Cents, requote},
};
use chase_sets_projection_runner::{
    Fact,
    time::{self, Parsed},
};
use serde_json::{Value, json};

const CREATED: &str = "marketplace.listing.created";
pub const UPDATED: &str = "marketplace.listing.quantity-cap-updated";

/// An event a listing's stream is given next.
pub type Event = (&'static str, Value);

/// A listing as its stream leaves it.
pub struct Offer {
    pub listing: Listing,
    pub terms: Follower,
    pub history: Vec<Fact>,
}

impl Offer {
    /// The listing `id`. `None` for one that was never created.
    pub fn fold(history: Vec<Fact>, id: &str) -> Result<Option<Self>, Stop> {
        let Some(terms) = Follower::fold(&history)? else {
            return Ok(None);
        };
        // The incumbent refuses a listing without its item.
        let item = terms.item().ok_or(Stop::Poison)?;
        let listing = Listing::fold(&history, id, item)?;
        Ok(listing.map(|listing| Self {
            listing,
            terms,
            history,
        }))
    }

    /// The same once `events` are stored.
    pub fn after(&self, events: &[Event]) -> Result<Self, Stop> {
        let mut history = self.history.clone();
        for (kind, payload) in events {
            let last = history.last().ok_or(Stop::Stall)?.clone();
            history.push(Fact {
                version: last.version + 1,
                kind: (*kind).into(),
                payload: payload.clone(),
                ..last
            });
        }
        Self::fold(history, &self.listing.id)?.ok_or(Stop::Stall)
    }

    pub fn version(&self) -> i64 {
        self.history.last().map_or(0, |event| event.version)
    }

    /// `readListingQuantityUses`: the last `change` this order made to the quantity.
    fn used(&self, order: &str, change: &str) -> Option<&Value> {
        let uses = self
            .history
            .iter()
            .map(|event| &event.payload["quantityUse"]);
        uses.rev()
            .find(|used| used["orderId"] == order && used["change"] == change)
    }

    /// Whether the seller set the quantity after `sold`, the time of a channel's
    /// sale: the units it took are not part of it. Neither a sale nor what comes
    /// back sets it.
    pub fn set_since(&self, sold: &str) -> Result<bool, Stop> {
        let set = self.history.iter().rfind(|event| sets(event));
        let Some(set) = set.filter(|_| !sold.is_empty()) else {
            return Ok(false);
        };
        match (time::parse(sold), time::parse(&set.recorded_at)) {
            (Parsed::Ms(sold), Parsed::Ms(set)) => Ok(sold < set),
            // Compared with NaN, nothing is earlier.
            (Parsed::NaN, Parsed::Ms(_)) => Ok(false),
            _ => Err(Stop::Stall),
        }
    }

    /// `setSinceSold`: whether the seller set the quantity after this sale took its
    /// units, by their order in the stream. The seller has counted them already.
    pub fn set_since_sold(&self, order: &str) -> bool {
        let mut events = self.history.iter();
        let sold = events.any(|event| {
            let used = &event.payload["quantityUse"];
            used["orderId"] == order && used["change"] == "sold"
        });
        sold && events.any(sets)
    }

    /// `countsOrders`: stock alone limits a listing that follows it, and the seller
    /// of a channel-only one could not set a new quantity.
    fn counts(&self) -> bool {
        self.listing.status != Status::Withdrawn && !self.terms.follows && self.listing.native
    }

    /// `SellListingQuantity`: `units` leave the quantity, the newest first, or the
    /// listing is sold out. Nothing where the order took its units before.
    pub fn sell(&self, order: &str, units: &Value) -> Result<Vec<Event>, Stop> {
        if self.used(order, "sold").is_some() {
            return Ok(vec![]);
        }
        let whole = |units: &f64| units.fract() == 0.0 && *units > 0.0;
        let units = units.as_f64().filter(whole).ok_or(Stop::Poison)?;
        if !self.counts() || self.listing.sold_out() {
            return Ok(vec![]);
        }
        let cap = self.listing.cap;
        if units >= cap as f64 {
            // The cap keeps its last number.
            let mut paused = json!({
                "reason": SOLD,
                "quantityUse": {
                    "orderId": order,
                    "change": "sold",
                    "units": cap,
                    "feeLocks": self.terms.locks()?,
                },
            });
            if let Some(reason) = self.kept() {
                paused["reasonBeforeSold"] = reason.into();
            }
            return Ok(vec![(PAUSED, paused)]);
        }
        let units = units as i64;
        let (left, sold) = split(self.terms.locks()?, units)?;
        let used = json!({ "orderId": order, "change": "sold", "units": units, "feeLocks": sold });
        Ok(vec![self.offers(cap - units, left, used)?])
    }

    /// `reasonKeptWhileSold`: a listing that was removed has no reason of its own,
    /// and stays off sale until its seller publishes it.
    fn kept(&self) -> Option<&str> {
        match self.listing.reason() {
            _ if self.listing.status != Status::Paused => None,
            Some(CAPACITY) => None,
            None | Some(SOLD) => Some("seller"),
            reason => reason,
        }
    }

    /// `ReturnListingQuantity`: the units the order took come back at the terms
    /// they had and the price of now, as many as fit beside `others`, the caps of the
    /// item's other listings that are offered. A sold-out listing then goes on with the
    /// pause it had. Nothing where they came back before.
    pub fn give_back(&self, order: &str, others: &[i64], supply: i64) -> Result<Vec<Event>, Stop> {
        let sold = match self.used(order, "sold").map(|used| &used["feeLocks"]) {
            None | Some(Value::Null) => return Ok(vec![]),
            Some(locks) => locks.as_array().ok_or(Stop::Stall)?,
        };
        let price = self.listing.amount()?.filter(|price| !price.is_empty());
        let (false, false, Some(price)) = (
            sold.is_empty(),
            self.used(order, "returned").is_some(),
            price,
        ) else {
            return Ok(vec![]);
        };
        let price = Cents::parse(price)?;
        let back: Result<Vec<_>, _> = sold.iter().map(|lock| requote(lock, price)).collect();
        let back = self.fitting(back?, others, supply)?;
        if !self.counts() || back.is_empty() {
            return Ok(vec![]);
        }
        let units = total(&back)?;
        let sold_out = self.listing.sold_out();
        let mut locks = match sold_out {
            true => vec![],
            false => self.terms.locks()?.to_vec(),
        };
        for lock in back {
            join(&mut locks, lock)?;
        }
        let used = json!({ "orderId": order, "change": "returned", "units": units });
        let mut events = vec![self.offers(total(&locks)?, locks, used)?];
        if sold_out {
            let reason = self.listing.reason_before_sold().unwrap_or(CAPACITY);
            events.push((PAUSED, json!({ "reason": reason })));
        }
        Ok(events)
    }

    /// `unitsThatFit`: another listing may offer some of them already.
    fn fitting(&self, back: Vec<Value>, others: &[i64], supply: i64) -> Result<Vec<Value>, Stop> {
        if !self.listing.offered() || others.is_empty() {
            return Ok(back);
        }
        let units = total(&back)?;
        let left = supply - self.listing.cap - others.iter().sum::<i64>();
        match units - left {
            ..=0 => Ok(back),
            over => Ok(split(&back, over.min(units))?.0),
        }
    }

    /// Whether stock alone keeps `next`, what this sold-out listing becomes, off
    /// sale, and there is stock for it beside `others`.
    pub fn returns_to_sale(&self, next: &Self, others: &[i64], supply: i64) -> bool {
        let caps = [&[next.listing.cap], others].concat();
        self.listing.sold_out()
            && next.listing.paused_for(CAPACITY)
            && next.listing.native
            && listing::fit(&caps, supply)
    }

    /// Whether `next`, what this sold-out listing becomes, goes on waiting for photos with
    /// more units than there are beside `others`.
    pub fn overfills(&self, next: &Self, others: &[i64], supply: i64) -> bool {
        let caps = [&[next.listing.cap], others].concat();
        self.listing.sold_out() && next.listing.paused_for(PHOTOS) && !listing::fit(&caps, supply)
    }

    /// `quantity-cap-updated` with `feeLockProjectionFields`. The seller's limits
    /// stay as typed: one above what is left limits nothing.
    fn offers(&self, cap: i64, locks: Vec<Value>, used: Value) -> Result<Event, Stop> {
        let current = locks.last().ok_or(Stop::Poison)?;
        let mut data = json!({
            "quantityCap": cap,
            "purchaseLimits": self.terms.limits(),
            "quantityUse": used,
        });
        let own = [
            "marketplaceSalesFeeUnitAmount",
            "sellerNetUnitAmount",
            "feeQuoteFingerprint",
        ];
        let terms = [
            "shippingAllowancePercentageBps",
            "termsScheduleId",
            "termsAgreementId",
            "termsResolvedAt",
        ];
        for (of, names) in [(current, &own[..]), (&current["terms"], &terms[..])] {
            for name in names {
                // A member the lock lacks is left out, as JSON leaves out undefined.
                if let Some(value) = of.get(name) {
                    data[*name] = value.clone();
                }
            }
        }
        data["feeLocks"] = locks.into();
        Ok((UPDATED, data))
    }
}

/// Whether an event is the seller giving the listing its quantity.
fn sets(event: &Fact) -> bool {
    [CREATED, UPDATED].contains(&event.kind.as_str()) && !truthy(&event.payload["quantityUse"])
}

fn units(lock: &Value) -> Result<i64, Stop> {
    let units = lock["unitCount"].as_f64();
    let whole = units.filter(|units| units.fract() == 0.0 && units.abs() <= f64::from(i32::MAX));
    whole.map(|units| units as i64).ok_or(Stop::Stall)
}

fn total(locks: &[Value]) -> Result<i64, Stop> {
    locks.iter().map(units).sum()
}

/// `splitNewestFeeLockUnits`: what is left, and the `over` units taken off.
fn split(locks: &[Value], mut over: i64) -> Result<(Vec<Value>, Vec<Value>), Stop> {
    let (mut left, mut taken) = (locks.to_vec(), vec![]);
    let of = |lock: &Value, count: i64| {
        let mut lock = lock.clone();
        lock["unitCount"] = count.into();
        lock
    };
    while over > 0 {
        let newest = left.pop().ok_or(Stop::Poison)?;
        let held = units(&newest)?;
        let count = held.min(over);
        taken.insert(0, of(&newest, count));
        if held > count {
            left.push(of(&newest, held - count));
        }
        over -= count;
    }
    Ok((left, taken))
}

/// `appendFeeLockUnits` for one lock: joined to the newest on the same terms.
fn join(locks: &mut Vec<Value>, lock: Value) -> Result<(), Stop> {
    if let Some(newest) = locks.last_mut()
        && newest.get("feeQuoteFingerprint") == lock.get("feeQuoteFingerprint")
        && same_terms(&newest["terms"], &lock["terms"])?
    {
        newest["unitCount"] = (units(newest)? + units(&lock)?).into();
    } else {
        locks.push(lock);
    }
    Ok(())
}

/// `sameMarketplaceListingFeeTerms`.
fn same_terms(left: &Value, right: &Value) -> Result<bool, Stop> {
    let share = |name: &str| left[name].as_f64() == right[name].as_f64();
    let named = |name: &str| left.get(name) == right.get(name);
    let cents = |of: &Value, name: &str| match &of[name] {
        Value::Null => Ok(None),
        amount => Cents::parse(amount.as_str().ok_or(Stop::Poison)?).map(Some),
    };
    let amount = |name: &str| Ok::<_, Stop>(cents(left, name)? == cents(right, name)?);
    Ok(share("marketplaceSalesFeePercentageBps")
        && amount("marketplaceSalesFeeFixedAmount")?
        && amount("marketplaceSalesFeeCapAmount")?
        && share("shippingAllowancePercentageBps")
        && named("termsScheduleId")
        && named("termsAgreementId")
        && named("termsResolvedAt"))
}
