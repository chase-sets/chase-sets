//! Which lines of a checkout can be sold: what `previewCheckoutFulfillment` says of each line before it
//! plans, and what `buildCheckoutDemandOptions` refuses of the lines a confirm keeps.

use super::{
    asked::{Asked, Line, NO_PRODUCT},
    plan::{Ready, Take, most_of},
    search::Open,
    supply::Supply,
};
use crate::changes::Stop;
use chase_sets_projection_runner::js;
use serde_json::Value;

pub const LIMIT_REACHED: &str = "Listing purchase limit reached for this customer account.";
const TOO_FEW: &str = "Locked listing has insufficient quantity.";
const NO_SUPPLY: &str = "No active supply can fulfill this product.";
const UNCHECKED: &str = "We couldn't check this item right now. Try again shortly.";

/// A line that cannot be sold.
#[derive(Debug)]
pub struct Unavailable<'a> {
    pub key: String,
    pub line: &'a Line,
    pub reason: String,
}

#[derive(Debug)]
pub struct Triage<'a> {
    pub ready: Vec<Ready<'a>>,
    pub unavailable: Vec<Unavailable<'a>>,
}

/// Why a line cannot be sold by itself.
enum Not {
    /// In words for the buyer.
    Refused(&'static str),
    /// It is not known whether it can be. The buyer is told that alone, and the log why.
    Unchecked(Stop),
}

impl From<Stop> for Not {
    fn from(stop: Stop) -> Self {
        Self::Unchecked(stop)
    }
}

pub fn triage<'a>(supply: &Supply, asked: &'a Asked) -> Result<Triage<'a>, Stop> {
    let lines = &asked.lines;
    let unavailable = |at: usize, reason: &str| Unavailable {
        key: lines[at].key(at),
        line: &lines[at],
        reason: reason.to_owned(),
    };
    let (mut ready, mut not) = (Vec::new(), Vec::new());
    for (at, line) in lines.iter().enumerate() {
        match offered(supply, line) {
            Ok(locked) => ready.push((at, Ready { line, locked })),
            Err(Not::Refused(reason)) => not.push(unavailable(at, reason)),
            Err(Not::Unchecked(stop)) => {
                let line = unavailable(at, UNCHECKED);
                tracing::warn!(
                    checkout_session_id = asked.checkout,
                    line_key = line.key,
                    error = ?stop,
                    "A checkout line could not be checked."
                );
                not.push(line);
            }
        }
    }
    // Each line has enough stock on its own by now. Lines of one product share that stock, so they must
    // also fit together; the last ones give way.
    let mut products: Vec<&str> = Vec::new();
    for (_, ready) in &ready {
        let product = ready.line.signature()?;
        if !products.contains(&product) {
            products.push(product);
        }
    }
    for product in products {
        let is_of_it = |(_, ready): &&(usize, Ready<'_>)| js::trim(&ready.line.product) == product;
        let of: Vec<_> = ready.iter().filter(is_of_it).copied().collect();
        let mut kept = of.len();
        while kept > 0 && !fit_together(supply, product, &of[..kept])? {
            kept -= 1;
        }
        for (at, dropped) in &of[kept..] {
            ready.retain(|(other, _)| other != at);
            let reason = if dropped.locked.is_some() {
                TOO_FEW
            } else {
                NO_SUPPLY
            };
            not.push(unavailable(*at, reason));
        }
    }
    Ok(Triage {
        ready: ready.into_iter().map(|(_, ready)| ready).collect(),
        unavailable: not,
    })
}

/// The listing a line is locked to, or why the line cannot be sold by itself.
fn offered(supply: &Supply, line: &Line) -> Result<Option<usize>, Not> {
    let refused = |reason| Err(Not::Refused(reason));
    let Some(id) = &line.locked else {
        choosable(&line.options)?;
        let listings = supply.product(js::trim(&line.product))?;
        if most_of(supply, listings) < line.quantity {
            return refused(NO_SUPPLY);
        }
        if js::trim(&line.product).is_empty() {
            return refused(NO_PRODUCT);
        }
        return Ok(None);
    };
    let Some(at) = supply.listing(id)? else {
        return refused("Locked listing is unavailable.");
    };
    let listing = &supply.listings[at];
    if listing.product != js::trim(&line.product) {
        return refused("Locked listing does not match this product.");
    }
    if (listing.available as f64) < line.quantity {
        return refused(TOO_FEW);
    }
    if (listing.allowed as f64) < line.quantity {
        return refused(LIMIT_REACHED);
    }
    Ok(Some(at))
}

/// `normalizeVersionSelection` of the supply reads, for what it throws alone. It is logged, and no
/// buyer reads it: the line is left out.
fn choosable(options: &[Value]) -> Result<(), Stop> {
    for option in options {
        if option.is_null() {
            let told = "Cannot read properties of null (reading 'dimensionId')";
            return Err(Stop::refused(told));
        }
        for name in ["dimensionId", "optionId"] {
            let missing = match option.get(name) {
                Some(Value::String(_)) => continue,
                Some(Value::Null) => "null",
                None => "undefined",
                Some(_) => {
                    let told = format!("entry.{name}.trim is not a function");
                    return Err(Stop::Refused(told));
                }
            };
            let told = format!("Cannot read properties of {missing} (reading 'trim')");
            return Err(Stop::Refused(told));
        }
    }
    Ok(())
}

fn fit_together(
    supply: &Supply,
    product: &str,
    lines: &[(usize, Ready<'_>)],
) -> Result<bool, Stop> {
    let (mut locked, mut open) = (Vec::new(), Vec::new());
    for (_, ready) in lines {
        match ready.locked {
            Some(listing) => locked.push(Take {
                listing,
                units: ready.line.quantity,
                most: supply.listings[listing].available,
                described_by: None,
            }),
            None => open.push(ready.line.quantity),
        }
    }
    let listings = if open.is_empty() {
        &[][..]
    } else {
        supply.product(product)?
    };
    let units = open.iter().sum::<f64>();
    let open = Open {
        units,
        of: listings,
        beside: locked,
        described_by: None,
    };
    Ok(units <= most_of(supply, listings) && open.is_covered(supply))
}

/// The lines a confirm keeps, each with its listing again. A preview knows a line by its place among the
/// ones that can be sold, so they may be others than those.
pub fn settled<'a>(supply: &Supply, lines: &[&'a Line]) -> Result<Vec<Ready<'a>>, Stop> {
    let mut ready = Vec::with_capacity(lines.len());
    for line in lines {
        let Some(id) = &line.locked else {
            ready.push(Ready { line, locked: None });
            continue;
        };
        if id.is_empty() {
            return Err(Stop::refused(
                "Locked checkout line must reference a listing.",
            ));
        }
        let missing = || {
            Stop::Refused(format!(
                "Locked listing is not available for {}.",
                line.title
            ))
        };
        let at = supply.listing(id)?.ok_or_else(missing)?;
        let listing = &supply.listings[at];
        if listing.product != js::trim(&line.product) {
            let told = "Locked listing does not match the selected product.";
            return Err(Stop::refused(told));
        }
        if (listing.allowed as f64) < line.quantity {
            let title = listing.title.as_deref().unwrap_or("Item");
            let told = format!("Not enough active supply is available for {title}.");
            return Err(Stop::Refused(told));
        }
        ready.push(Ready {
            line,
            locked: Some(at),
        });
    }
    for ready in ready.iter().filter(|ready| ready.locked.is_none()) {
        ready.line.signature()?;
        choosable(&ready.line.options)?;
    }
    Ok(ready)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkout::supply::tests::{supply, unread};
    use serde_json::json;

    fn asked(lines: Value) -> Asked {
        let body = json!({ "checkoutSessionId": "chk_1", "sourceType": "buy-now", "lines": lines });
        Asked::read(&body, false).unwrap()
    }

    /// The keys of the lines that can be sold, and the others with the reason.
    fn told(supply: &Supply, given: Value) -> (Vec<String>, Vec<(String, String)>) {
        let asked = asked(given);
        let lines = &asked.lines;
        let triage = triage(supply, &asked).unwrap();
        let place = |line: &Line| {
            lines
                .iter()
                .position(|other| std::ptr::eq(other, line))
                .unwrap()
        };
        let ready = triage
            .ready
            .iter()
            .map(|ready| ready.line.key(place(ready.line)));
        let not = triage.unavailable.into_iter();
        (
            ready.collect(),
            not.map(|not| (not.key, not.reason)).collect(),
        )
    }

    #[test]
    fn a_line_that_cannot_be_sold_says_why() {
        let limited = json!({ "max_units_per_order": 1 });
        let supply = supply(&[json!({}), limited]);
        let locked = |id: &str, product: &str, quantity: f64| json!([{ "lockedListingId": id, "productId": product, "quantity": quantity }]);
        let open = |product: &str, quantity: Value, options: Value| json!([{ "productId": product, "quantity": quantity, "selectedOptions": options }]);
        for (given, reason) in [
            (locked("lst_9", "p", 1.0), "Locked listing is unavailable."),
            (
                locked("lst_0", "q", 1.0),
                "Locked listing does not match this product.",
            ),
            (locked("lst_0", "p", 5.0), TOO_FEW),
            (locked("lst_1", "p", 2.0), LIMIT_REACHED),
            (open("p", json!(6), json!([])), NO_SUPPLY),
            (open("q", json!(1), json!([])), NO_SUPPLY),
            (open(" ", json!(1), json!([])), NO_SUPPLY),
            (open("p", json!(1), json!([null])), UNCHECKED),
            (
                open("p", json!(1), json!([{ "dimensionId": null }])),
                UNCHECKED,
            ),
            (open("p", json!(1), json!(["x"])), UNCHECKED),
            (
                open(
                    "p",
                    json!(1),
                    json!([{ "dimensionId": "d", "optionId": 1 }]),
                ),
                UNCHECKED,
            ),
        ] {
            let (ready, not) = told(&supply, given);
            assert!(ready.is_empty(), "{reason}");
            assert_eq!(not[0].1, reason);
        }
        assert_eq!(told(&supply, locked("lst_0", " p ", 4.0)).0, ["lst_0"]);
        assert_eq!(told(&supply, open("p", json!(5), json!([]))).0, ["p:0"]);
    }

    #[test]
    fn what_cannot_be_read_stops_only_the_lines_that_need_it() {
        let supply = supply(&[json!({}), json!({ "product_id": "q" })]);
        let supply = unread(supply, "lst_1", "p");
        let (ready, not) = told(
            &supply,
            json!([
                { "cartLineId": "a", "productId": "p", "quantity": 1 },
                { "cartLineId": "b", "lockedListingId": "lst_0", "productId": "p", "quantity": 1 },
                { "cartLineId": "c", "lockedListingId": "lst_1", "productId": "q", "quantity": 1 },
                { "cartLineId": "d", "productId": "q", "quantity": 1 },
            ]),
        );
        assert_eq!(ready, ["b", "d"]);
        assert_eq!(
            not,
            ["a", "c"].map(|key| (key.to_owned(), UNCHECKED.to_owned()))
        );
    }

    #[test]
    fn the_last_lines_of_a_product_give_way() {
        let supply = supply(&[json!({}), json!({ "product_id": "q" })]);
        let (ready, not) = told(
            &supply,
            json!([
                { "cartLineId": "a", "productId": "p", "quantity": 2 },
                { "cartLineId": "b", "lockedListingId": "lst_1", "productId": "q", "quantity": 3 },
                { "cartLineId": "c", "lockedListingId": "lst_0", "productId": "p", "quantity": 2 },
                { "cartLineId": "d", "productId": "p", "quantity": 1 },
                { "cartLineId": "e", "lockedListingId": "lst_1", "productId": "q", "quantity": 2 },
            ]),
        );
        assert_eq!(ready, ["a", "b", "c"]);
        let not: Vec<_> = not
            .iter()
            .map(|(key, reason)| (key.as_str(), reason.as_str()))
            .collect();
        assert_eq!(not, [("d", NO_SUPPLY), ("e", TOO_FEW)]);
    }

    #[test]
    fn a_kept_line_is_looked_up_again() {
        let supply = supply(&[json!({ "max_units_per_order": 1, "item_title": null })]);
        let told = |given: Value| {
            let asked = asked(json!([given]));
            let lines: Vec<&Line> = asked.lines.iter().collect();
            let ready = settled(&supply, &lines);
            ready
                .map(|ready| ready[0].locked)
                .map_err(|stop| match stop {
                    Stop::Refused(told) => told,
                    stop => panic!("{stop:?}"),
                })
        };
        let locked = |id: &str, product: &str, quantity: Value| {
            json!({
                "fulfillmentMode": "locked-listing", "lockedListingId": id, "productId": product,
                "itemTitle": "Card", "quantity": quantity,
            })
        };
        assert_eq!(told(locked("lst_0", "p", json!(1))), Ok(Some(0)));
        assert_eq!(told(json!({ "productId": "p", "quantity": 1 })), Ok(None));
        for (given, says) in [
            (
                locked("", "p", json!(1)),
                "Locked checkout line must reference a listing.",
            ),
            (
                locked("lst_9", "p", json!(1)),
                "Locked listing is not available for Card.",
            ),
            (
                locked("lst_0", "q", json!(1)),
                "Locked listing does not match the selected product.",
            ),
            (
                locked("lst_0", "p", json!(2)),
                "Not enough active supply is available for Item.",
            ),
            (json!({ "quantity": 1 }), "Product id is required."),
        ] {
            assert_eq!(told(given), Err(says.to_owned()));
        }
    }
}
