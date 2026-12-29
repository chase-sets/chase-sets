//! Which listings a checkout is sold from and which orders that makes: `chooseBestPlan` with what it
//! goes through.

use super::{
    asked::{Goal, Line},
    holds::Hold,
    supply::{Listing, Supply, Terms},
};
use crate::changes::Stop;
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_ordering_offer_acceptance_runner::{
    self as rules,
    money::Cents,
    order::Quote,
    plan::{Described, Priced, sort_by_locale},
    rates::Rates,
};
use chase_sets_projection_runner::{
    js,
    package_plan::{self, Policy},
};
use serde_json::Value;
use std::{collections::HashMap, time::Instant};

const NO_MONEY: &str = "Money cents must be between 0 and 999999999999.";
const NO_NET: &str = "Money amount must be a non-negative decimal at or below 9999999999.99.";
const NO_MEASURE: &str = "Product measurements are required before checkout can be confirmed.";
/// The share of a sale a seller ships for where no line says one.
const USUAL_ALLOWANCE_BPS: i64 = 500;

impl From<rules::Stop> for Stop {
    /// Of an amount, which is the only thing of a plan that a stored value and a quantity decide.
    fn from(stop: rules::Stop) -> Self {
        match stop {
            rules::Stop::Poison => Self::refused(NO_MONEY),
            rules::Stop::Data | rules::Stop::Shape => Self::Failed(rows::unread()),
        }
    }
}

/// A line that can be sold, with the listing it is locked to.
#[derive(Clone, Copy, Debug)]
pub struct Ready<'a> {
    pub line: &'a Line,
    pub locked: Option<usize>,
}

/// Units of one listing that a checkout takes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Take {
    pub listing: usize,
    pub units: f64,
    /// The most of the listing that may be sold together with these.
    pub most: i64,
    /// The line whose words the order has where the listing has none, for a listing nobody locked.
    pub described_by: Option<usize>,
}

/// How a shipment is priced.
#[derive(Debug)]
pub struct Postage {
    pub option: &'static str,
    pub policy: Policy,
    pub rates: Rates,
}

/// `CheckoutPlan`
#[derive(Debug)]
pub struct Plan {
    /// By seller.
    pub drafts: Vec<Draft>,
    pub total: i128,
    pub subtotal: i128,
}

/// One order that a plan makes: what one seller sends from one place.
#[derive(Debug)]
pub struct Draft {
    pub place: usize,
    pub lines: Vec<Sold>,
    pub reservations: Vec<Reserved>,
    pub quote: Quote,
}

/// Units of a listing that are sold under one of its fees.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Sold {
    pub listing: usize,
    pub units: i64,
    pub total: Cents,
    lock: usize,
    fee_unit: Cents,
    described_by: Option<usize>,
}

/// Units of one item, however many lines take them.
#[derive(Clone, Debug, PartialEq)]
pub struct Reserved {
    pub item: String,
    pub units: f64,
    /// The hold the checkout has of just these.
    pub hold: Option<String>,
}

/// One entry of `buildCheckoutDemandOptions`.
enum Demand<'a> {
    /// A line that names its listing.
    Locked(Take),
    /// All units of a product that may come from any listing.
    Open {
        units: f64,
        of: &'a [usize],
        beside: Vec<Take>,
        described_by: usize,
    },
}

/// The best plan there is for these lines.
pub fn plan(
    supply: &Supply,
    ready: &[Ready<'_>],
    goal: Goal,
    postage: &Postage,
    holds: &[Hold],
    until: Instant,
) -> Result<Plan, Stop> {
    let demands = demands(supply, ready, until)?;
    let mut search = Search {
        supply,
        demands: &demands,
        goal,
        postage,
        until,
        best: None,
    };
    search.from(0, &mut Vec::new())?;
    let none = || Stop::refused("No valid checkout plan could be created.");
    let mut plan = search.best.ok_or_else(none)?;
    reserve(supply, &mut plan.drafts, holds);
    let seller = |draft: &Draft| supply.places[draft.place].seller.as_str();
    let drafts = plan.drafts.into_iter();
    let mut drafts: Vec<_> = drafts.map(|draft| (seller(&draft), draft)).collect();
    sort_by_locale(&mut drafts, |(seller, _)| seller)?;
    plan.drafts = drafts.into_iter().map(|(_, draft)| draft).collect();
    Ok(plan)
}

fn demands<'a>(
    supply: &'a Supply,
    ready: &[Ready<'_>],
    until: Instant,
) -> Result<Vec<Demand<'a>>, Stop> {
    let locked = ready
        .iter()
        .filter_map(|ready| Some((ready, ready.locked?)));
    let locked = locked.map(|(ready, listing)| Take {
        listing,
        units: ready.line.quantity,
        most: supply.listings[listing].available,
        described_by: None,
    });
    let locked: Vec<Take> = locked.collect();
    let beside = |product: &str| -> Vec<Take> {
        let is_of_it = |take: &&Take| supply.listings[take.listing].product == product;
        locked.iter().filter(is_of_it).copied().collect()
    };
    let missing = |title: &str| {
        Stop::Refused(format!(
            "Not enough active supply is available for {title}."
        ))
    };
    // By product, in the order the lines name them.
    let mut open: Vec<(&str, usize, f64)> = Vec::new();
    for (at, ready) in ready.iter().enumerate() {
        if ready.locked.is_some() {
            continue;
        }
        let product = ready.line.signature()?;
        match open.iter_mut().find(|(known, ..)| *known == product) {
            Some((_, _, units)) => *units += ready.line.quantity,
            None => open.push((product, at, ready.line.quantity)),
        }
    }
    for take in &locked {
        let listing = &supply.listings[take.listing];
        // What is sold beside open lines is looked at with them.
        let is_open = open.iter().any(|(product, ..)| *product == listing.product);
        if !is_open && !fits(supply, &beside(&listing.product), &[]) {
            return Err(missing(listing.title.as_deref().unwrap_or("Item")));
        }
    }
    let mut demands: Vec<_> = locked.iter().copied().map(Demand::Locked).collect();
    for (product, described_by, units) in open {
        let (of, beside) = (supply.product(product)?, beside(product));
        if !is_covered(supply, units, of, &beside, until)? {
            return Err(missing(&ready[described_by].line.title));
        }
        demands.push(Demand::Open {
            units,
            of,
            beside,
            described_by,
        });
    }
    Ok(demands)
}

/// `fitsStock`: whether these can all be given together. An order reserves an item once, so the units of
/// one item are either exactly one of the checkout's own holds or come from what nobody holds.
fn fits(supply: &Supply, locked: &[Take], chosen: &[Take]) -> bool {
    let all = || locked.iter().chain(chosen);
    all().all(|take| {
        let listing = &supply.listings[take.listing];
        let units = |is_same: &dyn Fn(&Take) -> bool| {
            let same = all().filter(|other| is_same(other));
            same.map(|other| other.units).sum::<f64>()
        };
        let of_item = units(&|other| supply.listings[other.listing].item == listing.item);
        units(&|other| other.listing == take.listing) <= take.most as f64
            && (of_item <= listing.unheld as f64
                || listing.own.iter().any(|held| *held as f64 == of_item))
    })
}

/// Whether so many units can be taken from these listings, beside what is locked.
pub fn is_covered(
    supply: &Supply,
    units: f64,
    of: &[usize],
    locked: &[Take],
    until: Instant,
) -> Result<bool, Stop> {
    let ways = Ways {
        supply,
        locked,
        described_by: None,
        until,
    };
    // The first way ends the search.
    let went_through = ways.each(units, of, &mut Vec::new(), &mut |_| Ok(false))?;
    Ok(!went_through)
}

/// Units this buyer may have of these listings.
pub fn most_of(supply: &Supply, listings: &[usize]) -> f64 {
    let most = listings.iter().map(|at| supply.listings[*at].allowed);
    most.sum::<i64>() as f64
}

/// `demandAllocations`
struct Ways<'a> {
    supply: &'a Supply,
    locked: &'a [Take],
    described_by: Option<usize>,
    until: Instant,
}

/// Is told a way, and whether to go on.
type Visit<'a> = dyn FnMut(&[Take]) -> Result<bool, Stop> + 'a;

impl Ways<'_> {
    /// Tells every way to take `units`, first the ones with most from the first listing. False is a
    /// search that was ended.
    fn each(
        &self,
        units: f64,
        of: &[usize],
        chosen: &mut Vec<Take>,
        visit: &mut Visit<'_>,
    ) -> Result<bool, Stop> {
        if Instant::now() > self.until {
            // A search the TypeScript API would go on with, answering nobody else meanwhile.
            return Err(Failed("a checkout can be sold in too many ways".into()).into());
        }
        if units == 0.0 {
            return if fits(self.supply, self.locked, chosen) {
                visit(chosen)
            } else {
                Ok(true)
            };
        }
        let Some((&listing, rest)) = of.split_first() else {
            return Ok(true);
        };
        let most = self.supply.listings[listing].allowed;
        let left = most_of(self.supply, rest);
        let mut part = units.min(most as f64);
        while part >= 0.0 && units - part <= left {
            let before = chosen.len();
            if part > 0.0 {
                chosen.push(Take {
                    listing,
                    units: part,
                    most,
                    described_by: self.described_by,
                });
            }
            let goes_on = self.each(units - part, rest, chosen, visit)?;
            chosen.truncate(before);
            if !goes_on {
                return Ok(false);
            }
            part -= 1.0;
        }
        Ok(true)
    }
}

struct Search<'a> {
    supply: &'a Supply,
    demands: &'a [Demand<'a>],
    goal: Goal,
    postage: &'a Postage,
    until: Instant,
    best: Option<Plan>,
}

impl Search<'_> {
    /// Prices every way to meet the demands from this one on, beside what is chosen for those before.
    fn from(&mut self, at: usize, chosen: &mut Vec<Take>) -> Result<(), Stop> {
        let demands = self.demands;
        match demands.get(at) {
            None => {
                let plan = priced(self.supply, chosen, self.postage)?;
                let best = self.best.as_ref();
                if best.is_none_or(|best| plan.is_better(best, self.goal)) {
                    self.best = Some(plan);
                }
                Ok(())
            }
            Some(Demand::Locked(take)) => {
                chosen.push(*take);
                let searched = self.from(at + 1, chosen);
                chosen.pop();
                searched
            }
            Some(Demand::Open {
                units,
                of,
                beside,
                described_by,
            }) => {
                let ways = Ways {
                    supply: self.supply,
                    locked: beside,
                    described_by: Some(*described_by),
                    until: self.until,
                };
                let mut visit = |way: &[Take]| {
                    let before = chosen.len();
                    chosen.extend_from_slice(way);
                    let searched = self.from(at + 1, chosen);
                    chosen.truncate(before);
                    searched.map(|()| true)
                };
                ways.each(*units, of, &mut Vec::new(), &mut visit).map(drop)
            }
        }
    }
}

impl Plan {
    fn is_better(&self, other: &Self, goal: Goal) -> bool {
        let orders = self.drafts.len().cmp(&other.drafts.len());
        let total = self.total.cmp(&other.total);
        let order = match goal {
            Goal::FewestShipments => orders.then(total),
            Goal::LowestTotal => total.then(self.subtotal.cmp(&other.subtotal)).then(orders),
        };
        order.is_lt()
    }

    /// Units of each listing, in the order they are sold.
    pub fn units(&self) -> Vec<(usize, i64)> {
        let mut units: Vec<(usize, i64)> = Vec::new();
        for sold in self.drafts.iter().flat_map(|draft| &draft.lines) {
            match units
                .iter_mut()
                .find(|(listing, _)| *listing == sold.listing)
            {
                Some((_, units)) => *units += sold.units,
                None => units.push((sold.listing, sold.units)),
            }
        }
        units
    }
}

/// One draft while its lines are added: its place, lines and reservations.
type Open = (usize, Vec<Sold>, Vec<Reserved>);

/// `quotePlan`
fn priced(supply: &Supply, takes: &[Take], postage: &Postage) -> Result<Plan, Stop> {
    let mut taken: HashMap<usize, f64> = HashMap::new();
    let mut open: Vec<Open> = Vec::new();
    for take in takes {
        let listing = &supply.listings[take.listing];
        let nowhere =
            |missing: rules::address::Missing| Stop::Refused(missing.says("Shipping origin"));
        let place = listing.place.map_err(nowhere)?;
        let earlier = taken.entry(take.listing).or_default();
        let sold = sold(listing, take, *earlier)?;
        *earlier += take.units;
        let at = open.iter().position(|(known, ..)| *known == place);
        let at = at.unwrap_or_else(|| {
            open.push((place, Vec::new(), Vec::new()));
            open.len() - 1
        });
        let (_, lines, reservations) = &mut open[at];
        lines.extend(sold);
        match reservations
            .iter_mut()
            .find(|known| known.item == listing.item)
        {
            Some(known) => known.units += take.units,
            None => reservations.push(Reserved {
                item: listing.item.clone(),
                units: take.units,
                hold: None,
            }),
        }
    }
    let mut plan = Plan {
        drafts: Vec::with_capacity(open.len()),
        total: 0,
        subtotal: 0,
    };
    for (place, lines, reservations) in open {
        let quote = quoted(supply, &lines, postage)?;
        plan.total += quote.total.cents();
        plan.subtotal += quote.subtotal.cents();
        plan.drafts.push(Draft {
            place,
            lines,
            reservations,
            quote,
        });
    }
    Ok(plan)
}

fn quoted(supply: &Supply, lines: &[Sold], postage: &Postage) -> Result<Quote, Stop> {
    let terms = |sold: &Sold| sold.terms(&supply.listings[sold.listing]);
    let terms = lines.iter().map(terms).collect::<Result<Vec<_>, _>>()?;
    let allowance_bps = terms.iter().map(|terms| terms.allowance_bps).min();
    let subtotal = Cents::sum(lines.iter().map(|sold| sold.total))?;
    let shipped = lines.iter().map(|sold| {
        let listing = &supply.listings[sold.listing];
        let measure = listing.measure.as_ref().map_err(|_| rows::unread())?;
        Ok(package_plan::Line {
            product: listing.product.clone(),
            quantity: sold.units as f64,
            measure: measure.clone(),
        })
    });
    let shipped = shipped.collect::<Result<Vec<_>, Failed>>()?;
    if shipped.iter().any(|line| line.measure.is_none()) {
        return Err(Stop::refused(NO_MEASURE));
    }
    let quote = Quote::of(
        subtotal,
        allowance_bps.unwrap_or(USUAL_ALLOWANCE_BPS),
        &shipped,
        postage.option,
        &postage.policy,
        &postage.rates,
    );
    Ok(quote?)
}

/// The units under each fee of the listing, after the ones that are sold earlier in the plan.
fn sold(listing: &Listing, take: &Take, earlier: f64) -> Result<Vec<Sold>, Stop> {
    let refused = |rest: &str| Stop::Refused(format!("Listing {} {rest}", listing.id));
    let (mut skipped, mut left) = (earlier, take.units);
    let mut parts = Vec::new();
    for (at, lock) in listing.locks.iter().enumerate() {
        if left <= 0.0 {
            break;
        }
        let used = skipped.min(lock.units as f64);
        skipped -= used;
        let units = left.min(lock.units as f64 - used);
        if units > 0.0 {
            parts.push((at, units));
        }
        left -= units;
    }
    if left != 0.0 {
        return Err(refused("does not have enough fee-locked units."));
    }
    let sold = parts.into_iter().map(|(lock, units)| {
        let terms = listing.locks[lock]
            .terms
            .as_ref()
            .ok_or_else(rows::unread)?;
        let fee = listing
            .price
            .share_up(terms.fee_bps)?
            .plus(terms.fee_fixed)?;
        let fee_unit = terms.fee_cap.map_or(fee, |cap| cap.min(fee));
        if fee_unit.to_string() != terms.fee_unit {
            return Err(refused(
                "fee snapshot does not reproduce its locked unit fee.",
            ));
        }
        let whole = rows::whole(units).ok_or_else(|| {
            let units = js::stringify(&Value::from(units));
            Stop::Refused(format!(
                "The number {units} cannot be converted to a BigInt because it is not an integer"
            ))
        })?;
        let total = listing.price.times(whole)?;
        fee_unit.times(whole)?;
        if listing.price < fee_unit {
            return Err(Stop::refused(NO_NET));
        }
        Ok(Sold {
            listing: take.listing,
            units: whole,
            total,
            lock,
            fee_unit,
            described_by: take.described_by,
        })
    });
    sold.collect()
}

impl Sold {
    fn terms<'a>(&self, listing: &'a Listing) -> Result<&'a Terms, Failed> {
        listing.locks[self.lock]
            .terms
            .as_ref()
            .ok_or_else(rows::unread)
    }

    /// Its line of an order. `ready` are the lines it was planned for.
    pub fn priced(
        &self,
        supply: &Supply,
        ready: &[Ready<'_>],
        buyer: &str,
        destination: &Value,
    ) -> Result<Priced, Stop> {
        let listing = &supply.listings[self.listing];
        let place = listing.place.map_err(|_| rows::unread())?;
        let (terms, place) = (self.terms(listing)?, &supply.places[place]);
        let asked = self.described_by.map(|at| ready[at].line);
        let described = Described {
            listing: &listing.id,
            item: &listing.item,
            catalog: &listing.catalog,
            product: &listing.product,
            title: self.title(supply, ready),
            subtitle: (listing.subtitle.as_deref())
                .or_else(|| asked.and_then(|line| line.subtitle.as_deref())),
            summary: self.summary(supply, ready),
            options: &self.options(supply, ready),
            graded: &listing.graded,
            evidence: &Value::Null,
        };
        let net_unit = listing.price.less(self.fee_unit)?;
        Ok(Priced {
            buyer: buyer.to_owned(),
            destination: destination.clone(),
            seller: place.seller.clone(),
            origin: place.origin.clone(),
            product: listing.product.clone(),
            measure: (listing.measure.as_ref().map_err(|_| rows::unread())?).clone(),
            item: listing.item.clone(),
            quantity: self.units,
            unit_price: listing.price,
            total: self.total,
            fee_bps: terms.fee_bps,
            fee_fixed: terms.fee_fixed,
            fee_cap: terms.fee_cap,
            fee_unit: self.fee_unit,
            fee_total: self.fee_unit.times(self.units)?,
            net_unit,
            net_total: net_unit.times(self.units)?,
            allowance_bps: terms.allowance_bps,
            schedule: terms.schedule.clone(),
            agreement: terms.agreement.clone(),
            resolved_at: Some(terms.resolved_at.clone()),
            described: described.members()?,
        })
    }

    /// What the seller gets of it.
    pub fn net(&self, supply: &Supply) -> Result<Cents, Stop> {
        let net = supply.listings[self.listing].price.less(self.fee_unit)?;
        Ok(net.times(self.units)?)
    }

    pub fn options(&self, supply: &Supply, ready: &[Ready<'_>]) -> Value {
        let own = self.described_by.map(|at| &ready[at].line.options);
        match (&supply.listings[self.listing].options, own) {
            (options @ Value::Array(_), _) | (options, None) => options.clone(),
            (_, Some(own)) => own.clone().into(),
        }
    }

    pub fn title<'a>(&self, supply: &'a Supply, ready: &[Ready<'a>]) -> &'a str {
        let asked = self.described_by.map(|at| ready[at].line);
        let title = supply.listings[self.listing].title.as_deref();
        title.unwrap_or(asked.map_or("Item", |line| &line.title))
    }

    pub fn summary<'a>(&self, supply: &'a Supply, ready: &[Ready<'a>]) -> Option<&'a str> {
        let asked = self
            .described_by
            .and_then(|at| ready[at].line.summary.as_deref());
        let summary = supply.listings[self.listing].summary.as_deref();
        rules::plan::optional(summary.or(asked))
    }
}

/// `consumeCheckoutReservationHoldId`: an order takes over a hold of the checkout that is of just its
/// units.
fn reserve(supply: &Supply, drafts: &mut [Draft], holds: &[Hold]) {
    let mut holds: Vec<&Hold> = holds.iter().collect();
    for draft in drafts {
        let seller = &supply.places[draft.place].seller;
        for reserved in &mut draft.reservations {
            let same = |one: &str, other: &str| js::trim(one) == js::trim(other);
            let own = holds.iter().position(|hold| {
                same(&hold.seller, seller)
                    && same(&hold.item, &reserved.item)
                    && hold.quantity == reserved.units
            });
            reserved.hold = own.map(|at| holds.remove(at).id.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkout::{asked::Asked, preview::tests::soon, supply::tests::supply};
    use serde_json::json;

    /// The orders of the best plan: units of each listing by its number, and the units each reserves.
    type Told = Vec<(Vec<(usize, i64, String)>, Vec<(String, f64)>)>;

    fn told(listings: &[Value], lines: Value, goal: Goal) -> Result<(Told, i128), Stop> {
        let supply = supply(listings);
        let body = json!({ "checkoutSessionId": "chk_1", "sourceType": "buy-now", "lines": lines });
        let lines = Asked::read(&body, false).unwrap().lines;
        let ready = lines.iter().map(|line| Ready {
            line,
            locked: line
                .locked
                .as_deref()
                .map(|id| supply.listing(id).unwrap().unwrap()),
        });
        let ready: Vec<_> = ready.collect();
        let postage = Postage {
            option: "standard",
            policy: Policy::stored(Some(&crate::postage::usual())).unwrap(),
            rates: Rates::stored(None).unwrap(),
        };
        let plan = plan(&supply, &ready, goal, &postage, &[], soon())?;
        let drafts = plan.drafts.iter().map(|draft| {
            let lines = draft.lines.iter();
            let lines = lines.map(|sold| (sold.listing, sold.units, sold.fee_unit.to_string()));
            let reserved = draft
                .reservations
                .iter()
                .map(|one| (one.item.clone(), one.units));
            (lines.collect(), reserved.collect())
        });
        Ok((drafts.collect(), plan.subtotal))
    }

    fn open(units: f64) -> Value {
        json!([{ "productId": "p", "quantity": units, "itemTitle": "Asked" }])
    }

    fn sold(told: &Told) -> Vec<Vec<(usize, i64)>> {
        let of = told
            .iter()
            .map(|(lines, _)| lines.iter().map(|(at, units, _)| (*at, *units)));
        of.map(Iterator::collect).collect()
    }

    #[test]
    fn the_goal_decides_between_the_ways_to_buy() {
        // Two cheap ones of two sellers, or both from one who asks more.
        let one = |price: &str| json!({ "price_amount": price, "available_quantity": 1 });
        let all = [one("1.00"), one("1.00"), json!({ "price_amount": "5.00" })];
        let (told_, subtotal) = told(&all, open(2.0), Goal::LowestTotal).unwrap();
        assert_eq!(
            (sold(&told_), subtotal),
            (vec![vec![(0, 1)], vec![(1, 1)]], 200)
        );
        let (told_, subtotal) = told(&all, open(2.0), Goal::FewestShipments).unwrap();
        assert_eq!((sold(&told_), subtotal), (vec![vec![(2, 2)]], 1000));
        // Of two that cost the same, the listing that is found first.
        let (told_, _) = told(&[json!({}), json!({})], open(1.0), Goal::LowestTotal).unwrap();
        assert_eq!(sold(&told_), [[(0, 1)]]);
    }

    #[test]
    fn an_open_line_leaves_what_is_locked_beside_it() {
        let lines = json!([
            { "productId": "p", "quantity": 3 },
            { "lockedListingId": "lst_0", "productId": "p", "quantity": 2 },
        ]);
        let of_one = json!({ "price_amount": "50.00" });
        let (told_, _) = told(&[json!({}), of_one], lines, Goal::LowestTotal).unwrap();
        // Two of the four are locked, so one of the three is the other seller's.
        assert_eq!(sold(&told_), [vec![(0, 2), (0, 2)], vec![(1, 1)]]);
        assert_eq!(told_[0].1, [("itm_0".to_owned(), 4.0)]);
    }

    #[test]
    fn an_item_is_either_one_own_hold_or_what_nobody_holds() {
        let same = |own: Value| {
            json!({
                "inventory_item_id": "itm_0", "seller_account_id": "acc_0",
                "unheld_quantity": 1, "own_hold_quantities": own,
            })
        };
        let units = |own: Value, units: f64| {
            let told = told(
                &[same(own.clone()), same(own)],
                open(units),
                Goal::LowestTotal,
            );
            told.map(|(told, _)| told[0].1.clone())
        };
        let refused = Err(Stop::refused(
            "Not enough active supply is available for Asked.",
        ));
        assert_eq!(units(json!([2]), 1.0), Ok(vec![("itm_0".to_owned(), 1.0)]));
        assert_eq!(units(json!([2]), 2.0), Ok(vec![("itm_0".to_owned(), 2.0)]));
        // Not a hold and one more, and not two holds.
        assert_eq!(units(json!([2]), 3.0), refused);
        assert_eq!(units(json!([2, 2]), 4.0), refused);
    }

    #[test]
    fn units_are_sold_under_the_fees_they_were_listed_with() {
        let lock = |units: i64, fee: &str| json!({ "unitCount": units, "marketplaceSalesFeeUnitAmount": fee });
        let locks = |second: &str| json!({ "fee_locks": [lock(3, "0.10"), lock(1, second)] });
        let lines = json!([
            { "lockedListingId": "lst_0", "productId": "p", "quantity": 2 },
            { "lockedListingId": "lst_0", "productId": "p", "quantity": 1 },
        ]);
        let (told_, _) = told(&[locks("0.20")], lines.clone(), Goal::LowestTotal).unwrap();
        let fee = |fee: &str| (0, 1, fee.to_owned());
        assert_eq!(told_[0].0, [fee("0.20"), fee("0.10"), fee("0.10")]);
        assert_eq!(
            told(&[locks("11.00")], lines, Goal::LowestTotal),
            Err(Stop::refused(NO_NET))
        );
    }

    #[test]
    fn what_cannot_be_planned_says_why() {
        let says = |listing: Value, lines: Value| {
            let told = told(&[listing], lines, Goal::LowestTotal);
            match told {
                Err(Stop::Refused(says)) => says,
                told => panic!("{}", told.is_ok()),
            }
        };
        let locked = |units: f64| json!([{ "lockedListingId": "lst_0", "productId": "p", "quantity": units }]);
        let none = "Not enough active supply is available for";
        assert_eq!(says(json!({}), locked(5.0)), format!("{none} Card."));
        assert_eq!(
            says(json!({ "item_title": null }), locked(5.0)),
            format!("{none} Item.")
        );
        assert_eq!(says(json!({}), open(5.0)), format!("{none} Asked."));
        assert_eq!(
            says(json!({}), locked(1.5)),
            "The number 1.5 cannot be converted to a BigInt because it is not an integer"
        );
        assert_eq!(
            says(json!({ "product_measure_snapshot": null }), open(1.0)),
            NO_MEASURE
        );
        assert_eq!(
            says(json!({ "ship_from_address": {} }), open(1.0)),
            "Shipping origin name is required."
        );
        assert_eq!(
            says(
                json!({ "fee_locks": [
                { "unitCount": 1, "marketplaceSalesFeeUnitAmount": "0.10" },
            ] }),
                open(2.0)
            ),
            "Listing lst_0 does not have enough fee-locked units."
        );
        assert_eq!(told(&[], json!([]), Goal::LowestTotal), Ok((Vec::new(), 0)));
    }

    #[test]
    fn an_order_takes_over_a_hold_of_just_its_units() {
        let supply = supply(&[json!({}), json!({ "seller_account_id": "acc_0" })]);
        let hold = |id: &str, seller: &str, item: &str, quantity: f64| Hold {
            id: id.into(),
            seller: seller.into(),
            item: item.into(),
            quantity,
        };
        let holds = [
            hold("h_1", "acc_0", "itm_0", 2.0),
            hold("h_2", "acc_1", "itm_0", 1.0),
            hold("h_3", " acc_0", "itm_0 ", 1.0),
        ];
        let draft = |item: &str| Draft {
            place: 0,
            lines: Vec::new(),
            reservations: vec![Reserved {
                item: item.into(),
                units: 1.0,
                hold: None,
            }],
            quote: Quote::of(
                Cents::default(),
                0,
                &[],
                "standard",
                &Policy::stored(Some(&crate::postage::usual())).unwrap(),
                &Rates::stored(None).unwrap(),
            )
            .unwrap(),
        };
        let mut drafts = [draft("itm_0"), draft("itm_0"), draft("itm_1")];
        reserve(&supply, &mut drafts, &holds);
        let held = drafts.map(|draft| draft.reservations[0].hold.clone());
        assert_eq!(held, [Some("h_3".to_owned()), None, None]);
    }
}
