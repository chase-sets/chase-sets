//! Which lines of a checkout its orders hold, and how many copies of each: `ordered-lines.ts`.

use super::asked::Line;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashMap;

/// A line a checkout asked for: `AskedCheckoutLine`.
#[derive(Clone, Debug, PartialEq)]
pub struct Wanted {
    /// What Checkout knows it by.
    key: String,
    product: String,
    /// The listing the buyer chose. Without one, any of the product will do.
    listing: Option<String>,
    quantity: f64,
}

/// A line of an order.
#[derive(Clone, Copy, Debug)]
pub struct Held<'a> {
    pub listing: &'a str,
    pub product: &'a str,
    pub quantity: i64,
}

impl Wanted {
    /// `at` is its place among all lines of the checkout.
    pub fn of(line: &Line, at: usize) -> Self {
        Self {
            key: line.key(at),
            product: js::trim(&line.product).to_owned(),
            listing: line.locked.clone(),
            quantity: line.quantity,
        }
    }

    /// Takes its copies out of what is left.
    fn take(&self, left: Option<&mut i64>) -> i64 {
        let Some(left) = left else {
            return 0;
        };
        // No more than is left, so it is a whole number of the same size.
        let taken = self.quantity.min(*left as f64) as i64;
        *left -= taken;
        taken
    }
}

/// `orderedCheckoutLines`: the lines that got a copy, in the order they were asked for. Lines that name a
/// listing take theirs first. What is left covers the lines that take any.
pub fn ordered<'a>(wanted: &[Wanted], held: impl Iterator<Item = Held<'a>>) -> Value {
    let mut of_listing: HashMap<&str, (&str, i64)> = HashMap::new();
    for line in held {
        let (_, copies) = of_listing.entry(line.listing).or_insert((line.product, 0));
        *copies += line.quantity;
    }
    let mut taken = vec![0; wanted.len()];
    for (line, taken) in wanted.iter().zip(&mut taken) {
        if let Some(listing) = &line.listing {
            *taken = line.take(of_listing.get_mut(&**listing).map(|(_, left)| left));
        }
    }
    let mut of_product: HashMap<&str, i64> = HashMap::new();
    for (product, left) in of_listing.into_values() {
        *of_product.entry(product).or_default() += left;
    }
    for (line, taken) in wanted.iter().zip(&mut taken) {
        if line.listing.is_none() {
            *taken = line.take(of_product.get_mut(&*line.product));
        }
    }
    let lines = wanted.iter().zip(taken).filter(|(_, taken)| *taken > 0);
    let lines = lines.map(|(line, taken)| json!({ "lineKey": line.key, "quantity": taken }));
    lines.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wanted(key: &str, listing: Option<&str>, quantity: f64) -> Wanted {
        Wanted {
            key: key.into(),
            product: "p".into(),
            listing: listing.map(str::to_owned),
            quantity,
        }
    }

    fn held(listing: &str, quantity: i64) -> Held<'_> {
        Held {
            listing,
            product: "p",
            quantity,
        }
    }

    #[test]
    fn a_line_that_names_a_listing_takes_its_copies_first() {
        let asked = [wanted("any", None, 3.0), wanted("own", Some("a"), 2.0)];
        let told = ordered(
            &asked,
            [held("a", 2), held("b", 1), held("a", 1)].into_iter(),
        );
        assert_eq!(
            told.to_string(),
            r#"[{"lineKey":"any","quantity":2},{"lineKey":"own","quantity":2}]"#
        );
    }

    #[test]
    fn a_line_without_a_copy_is_not_named() {
        let asked = [
            wanted("first", None, 2.0),
            wanted("second", None, 2.0),
            wanted("third", None, 1.0),
            wanted("gone", Some("z"), 1.0),
        ];
        let told = ordered(&asked, [held("a", 3)].into_iter());
        assert_eq!(
            told,
            json!([
                { "lineKey": "first", "quantity": 2 },
                { "lineKey": "second", "quantity": 1 },
            ])
        );
        assert_eq!(ordered(&asked, std::iter::empty()), json!([]));
    }

    #[test]
    fn lines_with_one_key_are_told_apart() {
        let asked = [wanted("a", Some("a"), 1.0), wanted("a", Some("a"), 2.0)];
        let told = ordered(&asked, [held("a", 2)].into_iter());
        assert_eq!(
            told,
            json!([{ "lineKey": "a", "quantity": 1 }, { "lineKey": "a", "quantity": 1 }])
        );
    }

    #[test]
    fn a_line_is_asked_for_by_its_own_key_and_what_it_names() {
        let line = Line {
            product: " p ".into(),
            quantity: 1.0,
            ..Line::default()
        };
        assert_eq!(Wanted::of(&line, 3), wanted(" p :3", None, 1.0));
        let named = Line {
            locked: Some("a".into()),
            ..line
        };
        assert_eq!(Wanted::of(&named, 0), wanted(" p :0", Some("a"), 1.0));
    }
}
