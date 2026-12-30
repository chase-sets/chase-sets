//! Where a seller's own orders show that shipping gets dearer: `shippingBands` and
//! `suggestedShippingThreshold` of `market-trades/domain/net-shipping.ts`, which says why it asks so much.

use chase_sets_pricing_js_math::pow;

/// What shipping an order cost its seller, less what they were paid for it.
#[derive(Clone, Debug)]
pub struct Observed {
    pub order_id: String,
    pub subtotal: i64,
    pub net: i64,
}

/// The orders on each side of a threshold, and the mean net cost of each side once both have enough.
#[derive(Debug, PartialEq)]
pub struct Bands {
    pub below: usize,
    pub above: usize,
    pub costs: Option<[i64; 2]>,
}

/// Orders a side needs before its costs count.
const ENOUGH: usize = 20;
/// The least that shipping has to rise by, in cents.
const STEP: f64 = 25.0;
/// The largest order a threshold is looked for at.
const CEILING: i64 = 100_000;

pub fn bands<'a>(orders: impl IntoIterator<Item = &'a Observed>, threshold: i64) -> Bands {
    let (below, above): (Vec<&Observed>, Vec<&Observed>) = orders
        .into_iter()
        .partition(|order| order.subtotal < threshold);
    let is_enough = below.len() >= ENOUGH && above.len() >= ENOUGH;
    Bands {
        below: below.len(),
        above: above.len(),
        costs: is_enough.then(|| [mean(&below), mean(&above)]),
    }
}

/// In whole cents, a half away from nothing.
fn mean(orders: &[&Observed]) -> i64 {
    let total: i128 = orders.iter().map(|order| i128::from(order.net)).sum();
    let count = orders.len() as i128;
    let mean = (total.abs() * 2 + count) / (count * 2);
    (mean * total.signum()) as i64
}

fn square(number: f64) -> f64 {
    pow(number, 2.0)
}

/// Running sums over orders by subtotal, so that any range of them is a difference of two entries:
/// how many, the subtotals, the costs, and the squares and products of both.
struct Running {
    subtotals: Vec<i64>,
    sums: Vec<[f64; 6]>,
}

impl Running {
    fn of<'a>(orders: impl IntoIterator<Item = &'a Observed>) -> Self {
        let mut sorted: Vec<&Observed> = orders.into_iter().collect();
        sorted.sort_by_key(|order| order.subtotal);
        let mut last = [0.0; 6];
        let mut sums = vec![last];
        for order in &sorted {
            let (at, net) = (order.subtotal as f64 / 100.0, order.net as f64);
            let [n, x, y, xx, xy, yy] = last;
            last = [
                n + 1.0,
                x + at,
                y + net,
                xx + at * at,
                xy + at * net,
                yy + net * net,
            ];
            sums.push(last);
        }
        let subtotals = sorted.iter().map(|order| order.subtotal).collect();
        Self { subtotals, sums }
    }

    fn index(&self, cents: i64) -> usize {
        self.subtotals.partition_point(|subtotal| *subtotal < cents)
    }
}

/// What an order right at a subtotal costs, judging from one side of it alone.
struct Edge {
    cost: f64,
    variance: f64,
    squares: f64,
}

/// `edgeCost`: a straight line through the orders from one subtotal to below another.
fn edge(running: &Running, from: i64, to: i64, at: i64, least: usize) -> Option<Edge> {
    let (i, j) = (running.index(from), running.index(to));
    let count = j.checked_sub(i).filter(|count| *count >= least.max(3))?;
    let n = count as f64;
    let of = |k: usize| running.sums[j][k] - running.sums[i][k];
    let [sx, sy, sxx, sxy, syy] = [of(1), of(2), of(3), of(4), of(5)];
    let x = sx / n - at as f64 / 100.0;
    let y = sy / n;
    let cxx = sxx - square(sx) / n;
    let cxy = sxy - (sx * sy) / n;
    let cyy = (syy - square(sy) / n).max(0.0);
    // Orders all at one subtotal have no trend.
    if cxx <= 1e-9 * n {
        return Some(Edge {
            cost: y,
            variance: cyy / (n - 1.0) / n,
            squares: cyy,
        });
    }
    let slope = cxy / cxx;
    let squares = (cyy - slope * cxy).max(0.0);
    Some(Edge {
        cost: y - slope * x,
        variance: (squares / (n - 2.0)) * (1.0 / n + square(x) / cxx),
        squares,
    })
}

#[derive(Clone, Copy)]
struct Jump {
    cents: f64,
    /// In standard errors.
    score: f64,
}

impl Jump {
    fn passes(self, score: f64) -> bool {
        self.cents >= STEP && self.score >= score
    }
}

/// `jumpAt`: a cost that rises smoothly with an order's value has a slope and no jump.
fn jump(running: &Running, threshold: i64) -> Option<Jump> {
    let below = edge(running, half(threshold), threshold, threshold, ENOUGH)?;
    let above = edge(running, threshold, threshold * 2 + 1, threshold, ENOUGH)?;
    let cents = above.cost - below.cost;
    let error = (below.variance + above.variance).sqrt();
    let score = if error > 0.0 {
        cents / error
    } else if cents > 0.0 {
        f64::INFINITY
    } else {
        f64::NEG_INFINITY
    };
    Some(Jump { cents, score })
}

/// Rounded up.
pub fn half(threshold: i64) -> i64 {
    (threshold + 1) / 2
}

/// `locate`: the unit within two of a threshold where the orders break, unless one beside it fits
/// about as well.
fn locate(running: &Running, threshold: i64) -> Option<i64> {
    let from = half((threshold - 300).max(100));
    let to = (threshold + 300) * 2 + 1;
    let fits: Vec<(i64, f64)> = (-3..=3)
        .map(|offset| {
            let at = threshold + offset * 100;
            let both = || {
                let below = edge(running, from, at, at, 3)?;
                let above = edge(running, at, to, at, 3)?;
                Some(below.squares + above.squares)
            };
            let fit = if at < 100 { None } else { both() };
            (at, fit.unwrap_or(f64::INFINITY))
        })
        .collect();
    let mut best = 1;
    for place in 2..fits.len() - 1 {
        if fits[place].1 < fits[best].1 {
            best = place;
        }
    }
    let (at, squares) = fits[best];
    if !squares.is_finite() {
        return None;
    }
    let count = running.index(to) as f64 - running.index(from) as f64;
    let noise = squares / (count - 4.0).max(1.0);
    let is_worse = |other: f64| other > squares && other - squares >= 9.0 * noise;
    (is_worse(fits[best - 1].1) && is_worse(fits[best + 1].1)).then_some(at)
}

/// `evidenceHalf`: whether an order is in the half that a threshold is looked for in.
fn is_searched(order_id: &str) -> bool {
    let mut hash = order_id
        .encode_utf16()
        .fold(0x811c_9dc5, |hash: u32, unit| {
            (hash ^ u32::from(unit)).wrapping_mul(0x0100_0193)
        });
    hash = (hash ^ (hash >> 16)).wrapping_mul(0x85eb_ca6b);
    hash = (hash ^ (hash >> 13)).wrapping_mul(0xc2b2_ae35);
    (hash ^ (hash >> 16)) & 1 == 0
}

/// The threshold and the mean net cost on each side of it.
pub fn threshold(observations: &[Observed]) -> Option<(i64, [i64; 2])> {
    let orders = || observations.iter().filter(|order| order.subtotal > 0);
    let search = Running::of(orders().filter(|order| is_searched(&order.order_id)));
    let check = Running::of(orders().filter(|order| !is_searched(&order.order_id)));
    let highest = orders().map(|order| order.subtotal).max()?.min(CEILING);
    let mut best: Option<(i64, Jump)> = None;
    for threshold in (100..=highest).step_by(100) {
        let Some(found) = jump(&search, threshold).filter(|jump| jump.passes(4.0)) else {
            continue;
        };
        let is_better = best.is_none_or(|(_, best)| {
            found.score > best.score || found.score == best.score && found.cents > best.cents
        });
        if is_better {
            best = Some((threshold, found));
        }
    }
    let at = locate(&search, best?.0)?;
    if locate(&check, at) != Some(at)
        || !jump(&search, at)?.passes(4.0)
        || !jump(&check, at)?.passes(3.0)
    {
        return None;
    }
    let whole = jump(&Running::of(orders()), at)?.cents;
    let costs = bands(orders(), at).costs?;
    let step = (costs[1] - costs[0]) as f64;
    let agrees = step >= STEP && step >= whole / 2.0 && step <= whole * 2.0;
    agrees.then_some((at, costs))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Orders of every whole unit up to so many, whose shipping costs what `net` says of their subtotal.
    fn orders(units: i64, net: impl Fn(i64) -> i64) -> Vec<Observed> {
        let all = (0..units * 8).map(|n| {
            let subtotal = (n % units + 1) * 100;
            Observed {
                order_id: format!("ord_{n:026}"),
                subtotal,
                net: net(subtotal) + n * 7 % 11,
            }
        });
        all.collect()
    }

    #[test]
    fn a_step_is_found_where_it_is() {
        let step = |at: i64| move |subtotal: i64| if subtotal < at { 80 } else { 480 };
        for at in [2_000, 3_500] {
            let orders = orders(60, step(at));
            let (found, [below, above]) = threshold(&orders).unwrap();
            assert_eq!(found, at);
            assert_eq!((below, above), (85, 485));
        }
    }

    #[test]
    fn what_rises_smoothly_or_falls_has_no_step() {
        assert_eq!(threshold(&[]), None);
        assert_eq!(threshold(&orders(60, |_| 80)), None);
        assert_eq!(threshold(&orders(60, |subtotal| subtotal / 10)), None);
        let falls = |subtotal: i64| if subtotal < 2_000 { 480 } else { 80 };
        assert_eq!(threshold(&orders(60, falls)), None);
        let small = |subtotal: i64| if subtotal < 2_000 { 80 } else { 100 };
        assert_eq!(threshold(&orders(60, small)), None);
        let few = orders(60, |subtotal| if subtotal < 2_000 { 80 } else { 480 });
        assert_eq!(threshold(&few[..60]), None);
    }

    #[test]
    fn a_side_needs_twenty_orders_and_keeps_its_sign() {
        let order = |subtotal: i64, net: i64| Observed {
            order_id: String::new(),
            subtotal,
            net,
        };
        let mut all = vec![order(499, -1); 19];
        all.extend(vec![order(500, 3); 20]);
        let short = Bands {
            below: 19,
            above: 20,
            costs: None,
        };
        assert_eq!(bands(&all, 500), short);
        // -29 of 20 is -1.45, and -30 of them is half way.
        all.push(order(1, -10));
        assert_eq!(bands(&all, 500).costs, Some([-1, 3]));
        all[0].net = -2;
        assert_eq!(bands(&all, 500).costs, Some([-2, 3]));
        assert_eq!(half(500), 250);
        assert_eq!(half(501), 251);
    }

    #[test]
    fn an_order_stays_in_its_half() {
        // `evidenceHalf` of the same ids, in Node.
        let halves: String = (0..24)
            .map(|n| {
                if is_searched(&format!("ord_{n:026}")) {
                    '0'
                } else {
                    '1'
                }
            })
            .collect();
        assert_eq!(halves, "001110101010110000101000");
    }
}
