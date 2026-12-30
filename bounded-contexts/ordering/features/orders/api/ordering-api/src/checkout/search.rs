//! The search for the best way to meet the demands of a checkout: `demand-plans.ts`. It is counted and
//! not timed, so a preview, its confirm and both runtimes choose the same plan. What is counted, where,
//! and the order of ways, sellers and changes are therefore all part of the rule.

use super::{plan::Take, supply::Supply};
use crate::changes::Stop;
use std::collections::{HashMap, HashSet};

/// `maxAllocationsPriced`: up to this every way to meet a checkout is priced, and past it a part of them.
const MOST_PRICED: usize = 10_000;
/// `maxSearchSteps`: how many steps finding ways to meet one demand may take.
const MOST_STEPS: usize = 20_000;
/// `maxPreferredSellers`: how many sellers, besides the cheapest, are tried first for a product.
const MOST_SELLERS: usize = 12;

/// One entry of `buildCheckoutDemandOptions`.
pub enum Demand<'a> {
    /// A line that names its listing.
    Locked(Take),
    /// All units of a product that may come from any listing.
    Open(Open<'a>),
}

/// `OpenDemand`
pub struct Open<'a> {
    pub units: f64,
    pub of: &'a [usize],
    /// What locked lines of the same product take.
    pub beside: Vec<Take>,
    /// The line whose words its orders have.
    pub described_by: Option<usize>,
}

/// One way to meet a demand.
type Way = Vec<Take>;

/// `fitsStock`: whether these can all be given together. An order reserves an item once, so the units of
/// one item are either exactly one of the checkout's own holds or come from what nobody holds.
pub fn fits(supply: &Supply, takes: &[Take]) -> bool {
    let (mut of_listing, mut of_item) = (HashMap::new(), HashMap::new());
    for take in takes {
        *of_listing.entry(take.listing).or_insert(0.0) += take.units;
        let item = supply.listings[take.listing].item.as_str();
        *of_item.entry(item).or_insert(0.0) += take.units;
    }
    takes.iter().all(|take| {
        let listing = &supply.listings[take.listing];
        let units: f64 = of_item[listing.item.as_str()];
        of_listing[&take.listing] <= take.most as f64
            && (units <= listing.unheld as f64
                || listing.own.iter().any(|held| *held as f64 == units))
    })
}

/// The most units of its item that a listing can give.
fn most_of_item(supply: &Supply, listing: usize) -> f64 {
    let listing = &supply.listings[listing];
    let own = listing.own.iter().copied().max();
    own.map_or(listing.unheld, |own| own.max(listing.unheld)) as f64
}

/// What a listing with at most `most` units can still give beside these.
fn spare(supply: &Supply, listing: usize, most: i64, taken: &[Take]) -> f64 {
    let item = &supply.listings[listing].item;
    let (mut of_listing, mut of_item) = (0.0, 0.0);
    for take in taken {
        if take.listing == listing {
            of_listing += take.units;
        }
        if supply.listings[take.listing].item == *item {
            of_item += take.units;
        }
    }
    (most as f64 - of_listing).min(most_of_item(supply, listing) - of_item)
}

/// A place among the listings of a search: how many units are still to take from it on, and how many of
/// them its listing gives now.
#[derive(Clone, Copy)]
struct Place {
    at: usize,
    units: f64,
    part: f64,
}

impl Open<'_> {
    /// `demandAllocations`: tells each way to take the units from these listings, first those with the
    /// most from the first one, until `visit` says that it has enough or the steps are used up. It keeps
    /// its own stack, because a way may be as long as there are listings.
    fn each(&self, supply: &Supply, of: &[usize], visit: &mut dyn FnMut(&[Take]) -> bool) {
        // Locked lines that ask for more than there is do not fit beside anything.
        let is_over = |take: &Take| spare(supply, take.listing, take.most, &self.beside) < 0.0;
        if self.beside.iter().any(is_over) {
            return;
        }
        let mut taken = self.beside.clone();
        if self.units == 0.0 {
            if fits(supply, &taken) {
                visit(&[]);
            }
            return;
        }
        let left = left(supply, of);
        let place = |at: usize, units: f64, taken: &[Take]| {
            let spare = of.get(at).map_or(0.0, |listing| {
                spare(supply, *listing, supply.listings[*listing].allowed, taken)
            });
            Place {
                at,
                units,
                part: units.min(spare),
            }
        };
        let mut steps = 0;
        let mut open = vec![place(0, self.units, &taken)];
        while let Some(last) = open.last_mut() {
            let Place { at, units, part } = *last;
            if at == of.len() || units > left[at] {
                open.pop();
                if let Some(before) = open.last_mut() {
                    before.part -= 1.0;
                    taken.pop();
                }
                continue;
            }
            if part <= 0.0 || units - part > left[at + 1] {
                steps += 1;
                if steps > MOST_STEPS {
                    return;
                }
                *last = place(at + 1, units, &taken);
                continue;
            }
            taken.push(Take {
                listing: of[at],
                units: part,
                most: supply.listings[of[at]].allowed,
                described_by: self.described_by,
            });
            if units > part {
                let next = place(at + 1, units - part, &taken);
                open.push(next);
                continue;
            }
            let goes_on = !fits(supply, &taken) || visit(&taken[self.beside.len()..]);
            taken.pop();
            last.part -= 1.0;
            if !goes_on {
                return;
            }
        }
    }

    /// The first way there is.
    fn first(&self, supply: &Supply, of: &[usize]) -> Option<Way> {
        let mut first = None;
        self.each(supply, of, &mut |way| {
            first = Some(way.to_vec());
            false
        });
        first
    }

    /// Whether there is a way at all.
    pub fn is_covered(&self, supply: &Supply) -> bool {
        self.first(supply, self.of).is_some()
    }
}

/// The most units that the listings from each one on can give together.
fn left(supply: &Supply, of: &[usize]) -> Vec<f64> {
    let mut left = vec![0.0; of.len() + 1];
    let mut of_item: HashMap<&str, f64> = HashMap::new();
    for (at, listing) in of.iter().enumerate().rev() {
        let (most, listing) = (most_of_item(supply, *listing), &supply.listings[*listing]);
        let known = of_item.entry(&listing.item).or_default();
        let together = known.max(most.min(*known + listing.allowed as f64));
        left[at] = left[at + 1] + together - *known;
        *known = together;
    }
    left
}

/// `everyWay`: every way to meet a demand, or none when pricing them all would be too much.
fn every_way(supply: &Supply, demand: &Demand<'_>) -> Option<Vec<Way>> {
    let open = match demand {
        Demand::Locked(take) => return Some(vec![vec![*take]]),
        Demand::Open(open) => open,
    };
    let (mut ways, mut allocated) = (Vec::new(), 0);
    open.each(supply, open.of, &mut |way| {
        allocated += way.len();
        let is_priced = allocated <= MOST_PRICED;
        if is_priced {
            ways.push(way.to_vec());
        }
        is_priced
    });
    (allocated <= MOST_PRICED).then_some(ways)
}

/// `sellersToPrefer`: those who already ship a part of the checkout, then those with most of its products.
fn preferred<'a>(supply: &'a Supply, demands: &[Demand<'_>]) -> Vec<&'a str> {
    let mut products: Vec<(&str, usize)> = Vec::new();
    let mut known: HashMap<&str, usize> = HashMap::new();
    for demand in demands {
        let (of, weight) = match demand {
            Demand::Locked(take) => (std::slice::from_ref(&take.listing), demands.len()),
            Demand::Open(open) => (open.of, 1),
        };
        // A demand counts once for a seller, however many of its listings are theirs.
        let mut counted = HashSet::new();
        for listing in of {
            let seller = supply.listings[*listing].seller.as_str();
            let at = *known.entry(seller).or_insert_with(|| {
                products.push((seller, 0));
                products.len() - 1
            });
            if counted.insert(at) {
                products[at].1 += weight;
            }
        }
    }
    products.sort_by_key(|(_, products)| std::cmp::Reverse(*products));
    products.into_iter().map(|(seller, _)| seller).collect()
}

/// `bestDemandPlans`: the best way to meet all demands together, as `quote` prices it and `is_better`
/// compares. Few enough ways are all priced, and the first best one wins. Otherwise it starts from the
/// cheapest copies, and from each of a few sellers for as much as they have, and changes one product at a
/// time for as long as that helps.
pub fn best<P>(
    supply: &Supply,
    demands: &[Demand<'_>],
    quote: &mut dyn FnMut(&[Take]) -> Result<P, Stop>,
    is_better: &dyn Fn(&P, &P) -> bool,
) -> Result<Option<P>, Stop> {
    let mut all: Vec<Vec<Way>> = Vec::new();
    let mut combinations = 1;
    for demand in demands {
        if combinations > MOST_PRICED {
            break;
        }
        let Some(ways) = every_way(supply, demand) else {
            break;
        };
        combinations *= ways.len();
        all.push(ways);
    }
    let allocated = all.iter().map(|ways| {
        let of_all = ways.iter().map(Vec::len).sum::<usize>();
        of_all * combinations / ways.len().max(1)
    });
    if all.len() == demands.len() && allocated.sum::<usize>() <= MOST_PRICED {
        best_of_all(&all, quote, is_better)
    } else {
        best_of_some(supply, demands, quote, is_better)
    }
}

fn best_of_all<P>(
    all: &[Vec<Way>],
    quote: &mut dyn FnMut(&[Take]) -> Result<P, Stop>,
    is_better: &dyn Fn(&P, &P) -> bool,
) -> Result<Option<P>, Stop> {
    if all.iter().any(Vec::is_empty) {
        return Ok(None);
    }
    let mut chosen = vec![0; all.len()];
    let mut best = None;
    loop {
        let takes = all.iter().zip(&chosen).flat_map(|(ways, at)| &ways[*at]);
        let plan = quote(&takes.copied().collect::<Vec<_>>())?;
        if best.as_ref().is_none_or(|best| is_better(&plan, best)) {
            best = Some(plan);
        }
        // The ways of the last demand change first.
        let next = (0..all.len()).rev();
        let mut next = next.filter(|demand| chosen[*demand] + 1 < all[*demand].len());
        let Some(next) = next.next() else {
            return Ok(best);
        };
        chosen[next] += 1;
        chosen[next + 1..].fill(0);
    }
}

/// The ways of one demand that are tried where not all of them are.
struct Tried<'a> {
    /// The cheapest one first, and then the ones that prefer a seller. Two may be the same way.
    ways: Vec<Way>,
    /// Which of them prefers a seller.
    of_seller: HashMap<&'a str, usize>,
}

/// A plan with the way of each demand that it is of.
struct Priced<P> {
    plan: P,
    chosen: Vec<usize>,
}

struct Climb<'a, P> {
    tried: &'a [Tried<'a>],
    quote: &'a mut dyn FnMut(&[Take]) -> Result<P, Stop>,
    is_better: &'a dyn Fn(&P, &P) -> bool,
    /// Units of listings that were priced so far.
    priced: usize,
}

impl<P> Climb<'_, P> {
    fn is_over(&self) -> bool {
        self.priced >= MOST_PRICED
    }

    fn price(&mut self, chosen: Vec<usize>) -> Result<Priced<P>, Stop> {
        let takes = self.tried.iter().zip(&chosen);
        let takes = takes.flat_map(|(tried, at)| &tried.ways[*at]);
        let takes: Vec<Take> = takes.copied().collect();
        self.priced += takes.len();
        Ok(Priced {
            plan: (self.quote)(&takes)?,
            chosen,
        })
    }

    /// Changes one product at a time for as long as that helps.
    fn improve(&mut self, mut best: Priced<P>) -> Result<Priced<P>, Stop> {
        let tried = self.tried;
        loop {
            let mut is_improved = false;
            for (demand, tried) in tried.iter().enumerate() {
                for way in 0..tried.ways.len() {
                    if self.is_over() {
                        return Ok(best);
                    }
                    if way == best.chosen[demand] {
                        continue;
                    }
                    let mut chosen = best.chosen.clone();
                    chosen[demand] = way;
                    let changed = self.price(chosen)?;
                    if (self.is_better)(&changed.plan, &best.plan) {
                        best = changed;
                        is_improved = true;
                    }
                }
            }
            if !is_improved {
                return Ok(best);
            }
        }
    }
}

fn best_of_some<P>(
    supply: &Supply,
    demands: &[Demand<'_>],
    quote: &mut dyn FnMut(&[Take]) -> Result<P, Stop>,
    is_better: &dyn Fn(&P, &P) -> bool,
) -> Result<Option<P>, Stop> {
    let sellers = preferred(supply, demands);
    let tried = demands.iter().map(|demand| tried(supply, demand, &sellers));
    let Some(tried) = tried.collect::<Option<Vec<_>>>() else {
        return Ok(None);
    };
    let mut climb = Climb {
        tried: &tried,
        quote,
        is_better,
        priced: 0,
    };
    let mut starts = vec![climb.price(vec![0; tried.len()])?];
    for seller in sellers.iter().take(MOST_SELLERS) {
        if climb.is_over() {
            break;
        }
        let theirs = |tried: &Tried<'_>| tried.of_seller.get(seller).copied().unwrap_or(0);
        starts.push(climb.price(tried.iter().map(theirs).collect())?);
    }
    let mut first = 0;
    for (at, start) in starts.iter().enumerate() {
        if is_better(&start.plan, &starts[first].plan) {
            first = at;
        }
    }
    let first = starts.remove(first);
    let mut best = climb.improve(first)?;
    for start in starts {
        if climb.is_over() {
            break;
        }
        let other = climb.improve(start)?;
        if is_better(&other.plan, &best.plan) {
            best = other;
        }
    }
    Ok(Some(best.plan))
}

/// None where a demand has no way at all.
fn tried<'a>(supply: &Supply, demand: &Demand<'_>, sellers: &[&'a str]) -> Option<Tried<'a>> {
    let open = match demand {
        Demand::Locked(take) => {
            return Some(Tried {
                ways: vec![vec![*take]],
                of_seller: HashMap::new(),
            });
        }
        Demand::Open(open) => open,
    };
    let mut ways = vec![open.first(supply, open.of)?];
    let mut of_seller = HashMap::new();
    let is_theirs = |listing: usize, seller: &str| supply.listings[listing].seller == seller;
    let theirs = sellers.iter().copied();
    let theirs = theirs.filter(|seller| open.of.iter().any(|at| is_theirs(*at, seller)));
    for seller in theirs.take(MOST_SELLERS) {
        let (mut ordered, others): (Vec<usize>, Vec<usize>) =
            open.of.iter().partition(|at| is_theirs(**at, seller));
        ordered.extend(others);
        if let Some(way) = open.first(supply, &ordered) {
            of_seller.insert(seller, ways.len());
            ways.push(way);
        }
    }
    Some(Tried { ways, of_seller })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkout::supply::tests::supply;
    use serde_json::{Value, json};

    /// The same numbers on every run.
    struct Numbers(u64);

    impl Numbers {
        fn below(&mut self, most: u64) -> u64 {
            self.0 = self.0 * 48_271 % 2_147_483_647;
            self.0 % most
        }
    }

    fn open(units: f64, of: &[usize], beside: Vec<Take>) -> Open<'_> {
        Open {
            units,
            of,
            beside,
            described_by: None,
        }
    }

    fn take(supply: &Supply, listing: usize, units: f64) -> Take {
        Take {
            listing,
            units,
            most: supply.listings[listing].available,
            described_by: None,
        }
    }

    type Told = Vec<(usize, f64)>;

    fn told(takes: &[Take]) -> Told {
        let takes = takes.iter();
        takes.map(|take| (take.listing, take.units)).collect()
    }

    /// Items at their price and 499 for every seller who ships some.
    fn cost(supply: &Supply, takes: &[Take]) -> i128 {
        let of = |take: &Take| &supply.listings[take.listing];
        let sellers: HashSet<&str> = takes.iter().map(|take| &*of(take).seller).collect();
        let items = takes.iter();
        let items = items.map(|take| of(take).price.cents() * take.units as i128);
        items.sum::<i128>() + sellers.len() as i128 * 499
    }

    type Best = (i128, Told);

    /// The best plan, and how many units of listings were priced for it.
    fn found(supply: &Supply, demands: &[Demand<'_>]) -> (Option<Best>, usize) {
        let mut priced = 0;
        let mut quote = |takes: &[Take]| {
            priced += takes.len();
            Ok((cost(supply, takes), told(takes)))
        };
        let is_better = |plan: &Best, than: &Best| plan.0 < than.0;
        let best = best(supply, demands, &mut quote, &is_better).unwrap();
        (best, priced)
    }

    /// Every way, looked through without leaving anything out.
    fn all_ways(supply: &Supply, open: &Open<'_>) -> Vec<Told> {
        fn go(
            supply: &Supply,
            (units, of, beside): (f64, &[usize], usize),
            taken: &mut Vec<Take>,
            ways: &mut Vec<Told>,
        ) {
            if units == 0.0 {
                if fits(supply, taken) {
                    ways.push(told(&taken[beside..]));
                }
                return;
            }
            let Some((&listing, rest)) = of.split_first() else {
                return;
            };
            let mut part = units.min(supply.listings[listing].allowed as f64);
            while part > 0.0 {
                taken.push(take(supply, listing, part));
                go(supply, (units - part, rest, beside), taken, ways);
                taken.pop();
                part -= 1.0;
            }
            go(supply, (units, rest, beside), taken, ways);
        }
        let mut ways = Vec::new();
        let from = (open.units, open.of, open.beside.len());
        go(supply, from, &mut open.beside.clone(), &mut ways);
        ways
    }

    #[test]
    fn the_ways_are_the_ones_of_a_full_search_in_its_order() {
        let mut next = Numbers(7);
        let mut found = 0;
        for _ in 0..400 {
            let stock = (0..3).map(|item| {
                let own = (next.below(3) == 0).then(|| vec![1 + next.below(4)]);
                json!({
                    "inventory_item_id": format!("itm_{item}"),
                    "unheld_quantity": next.below(4),
                    "own_hold_quantities": own,
                })
            });
            let stock: Vec<Value> = stock.collect();
            let listings = (0..1 + next.below(5)).map(|_| {
                let mut listing = stock[next.below(3) as usize].clone();
                listing["available_quantity"] = json!(1 + next.below(4));
                listing
            });
            let supply = supply(&listings.collect::<Vec<_>>());
            let of: Vec<usize> = (0..supply.listings.len()).collect();
            let is_locked = next.below(3) == 0;
            let beside = is_locked.then(|| take(&supply, 0, (1 + next.below(2)) as f64));
            let units = (1 + next.below(7)) as f64;
            let open = open(units, &of, beside.into_iter().collect());
            let mut ways = Vec::new();
            open.each(&supply, &of, &mut |way| {
                ways.push(told(way));
                true
            });
            assert_eq!(ways, all_ways(&supply, &open));
            assert_eq!(open.is_covered(&supply), !ways.is_empty());
            found += ways.len();
        }
        assert!(found > 400);
    }

    #[test]
    fn a_hard_search_ends() {
        // Sixty listings of twenty items cannot give one unit more than those have.
        let few = (0..60).map(|at| {
            json!({
                "inventory_item_id": format!("itm_{}", at % 20),
                "available_quantity": 3, "unheld_quantity": 3,
            })
        });
        let few = supply(&few.collect::<Vec<_>>());
        let of: Vec<usize> = (0..60).collect();
        assert!(open(60.0, &of, Vec::new()).is_covered(&few));
        assert!(!open(61.0, &of, Vec::new()).is_covered(&few));
        // Holds of three each cannot make a hundred, which no count of what is left tells.
        let held =
            json!({ "unheld_quantity": 0, "own_hold_quantities": [3], "available_quantity": 3 });
        let held = supply(&vec![held; 60]);
        assert!(open(99.0, &of, Vec::new()).is_covered(&held));
        assert!(!open(100.0, &of, Vec::new()).is_covered(&held));
        // A way may be as long as there are listings.
        let one = json!({ "available_quantity": 1, "unheld_quantity": 1 });
        let single = supply(&vec![one; 3_000]);
        let of: Vec<usize> = (0..3_000).collect();
        assert!(open(3_000.0, &of, Vec::new()).is_covered(&single));
    }

    #[test]
    fn a_small_cart_is_priced_in_every_way() {
        let mut next = Numbers(11);
        for _ in 0..60 {
            let (mut listings, mut carts) = (Vec::new(), Vec::new());
            for _ in 0..1 + next.below(3) {
                let units = (1 + next.below(3)) as f64;
                let of = listings.len()..listings.len() + 3 + next.below(2) as usize;
                for _ in of.clone() {
                    let available = 1 + next.below(3);
                    listings.push(json!({
                        "seller_account_id": format!("acc_{}", next.below(4)),
                        "price_amount": format!("{}.00", 1 + next.below(5)),
                        "available_quantity": available, "unheld_quantity": available,
                    }));
                }
                carts.push((units, of.collect::<Vec<_>>()));
            }
            let supply = supply(&listings);
            let mut plans = vec![Told::new()];
            for (units, of) in &carts {
                let ways = all_ways(&supply, &open(*units, of, Vec::new()));
                let with = |plan: &Told| {
                    let ways = ways.iter();
                    ways.map(|way| [&plan[..], way].concat())
                        .collect::<Vec<_>>()
                };
                plans = plans.iter().flat_map(with).collect();
            }
            let mut expected: Option<Best> = None;
            for plan in plans {
                let takes = plan.iter().map(|(at, units)| take(&supply, *at, *units));
                let cost = cost(&supply, &takes.collect::<Vec<_>>());
                if expected.as_ref().is_none_or(|(best, _)| cost < *best) {
                    expected = Some((cost, plan));
                }
            }
            let demands = carts.iter();
            let demands = demands.map(|(units, of)| Demand::Open(open(*units, of, Vec::new())));
            let demands: Vec<_> = demands.collect();
            assert_eq!(found(&supply, &demands).0, expected);
        }
    }

    #[test]
    fn a_large_cart_takes_a_bounded_amount_of_work() {
        let mut next = Numbers(3);
        // Every product is listed by thirty sellers. One of them has all, a little above the others.
        let (mut listings, mut carts) = (Vec::new(), Vec::new());
        for _ in 0..40 {
            let of = listings.len()..listings.len() + 30;
            carts.push((1 + next.below(4), of.collect::<Vec<_>>()));
            let mut listed = vec![(1_100, "acc_all".to_owned(), 4)];
            for _ in 1..30 {
                let seller = format!("acc_{}", next.below(200));
                listed.push((1_000 + next.below(300), seller, 1 + next.below(3)));
            }
            listed.sort_by_key(|(cents, ..)| *cents);
            listings.extend(listed.into_iter().map(|(cents, seller, available)| {
                json!({
                    "seller_account_id": seller,
                    "price_amount": format!("{}.{:02}", cents / 100, cents % 100),
                    "available_quantity": available, "unheld_quantity": available,
                })
            }));
        }
        let supply = supply(&listings);
        let opens = carts.iter();
        let opens = opens.map(|(units, of)| open(*units as f64, of, Vec::new()));
        let opens: Vec<_> = opens.collect();
        let cheapest = opens
            .iter()
            .flat_map(|open| open.first(&supply, open.of).unwrap());
        let cheapest = cost(&supply, &cheapest.collect::<Vec<_>>());
        let demands: Vec<_> = opens.into_iter().map(Demand::Open).collect();
        let (best, priced) = found(&supply, &demands);
        let units = carts.iter().map(|(units, _)| *units).sum::<u64>();
        assert!(priced < MOST_PRICED + units as usize);
        let (cost, _) = best.as_ref().unwrap();
        assert!(*cost <= cheapest.min(i128::from(units) * 1_100 + 499));
        assert_eq!(found(&supply, &demands).0, best);
    }

    #[test]
    fn a_product_joins_the_parcel_of_a_locked_line() {
        let listings =
            (0..300).map(|at| json!({ "price_amount": format!("{}.00", 10 + at.min(1)) }));
        let mut listings: Vec<Value> = listings.collect();
        listings.push(json!({ "seller_account_id": "acc_299" }));
        let supply = supply(&listings);
        let of: Vec<usize> = (0..300).collect();
        let demands = [
            Demand::Locked(take(&supply, 300, 1.0)),
            Demand::Open(open(2.0, &of, Vec::new())),
        ];
        let (best, _) = found(&supply, &demands);
        assert_eq!(best.unwrap().1, [(300, 1.0), (299, 2.0)]);
    }

    #[test]
    fn a_cart_of_nothing_is_priced_once() {
        let supply = supply(&[]);
        assert_eq!(found(&supply, &[]).0, Some((0, Vec::new())));
        let none = Demand::Open(open(1.0, &[], Vec::new()));
        assert_eq!(found(&supply, &[none]).0, None);
    }
}
