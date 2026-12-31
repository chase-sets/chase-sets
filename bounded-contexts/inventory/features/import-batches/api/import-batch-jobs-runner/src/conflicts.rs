//! Rows of an eBay file that contradict each other, or that it cannot be read by
//! (domain/ebay-import-conflicts.ts). The whole file is compared before any of it is taken.
use crate::{
    slab::Slab,
    snapshot::{Invalid, SourceRow},
    validation::number,
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization as _;

/// As many as a seller is told of.
const TOLD: usize = 20;

/// What is wrong, and the rows of the seller's spreadsheet it is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Conflict {
    Listing(usize, usize),
    Slab(usize, usize),
    Quantity(usize),
    Notation(usize),
    Parent(usize),
}

impl Conflict {
    pub fn json(self) -> Value {
        let two =
            |kind: &str, first, second| json!({ "kind": kind, "first": first, "second": second });
        let one = |kind: &str, row| json!({ "kind": kind, "row": row });
        match self {
            Self::Listing(first, second) => two("listing", first, second),
            Self::Slab(first, second) => two("slab", first, second),
            Self::Quantity(row) => one("quantity", row),
            Self::Notation(row) => one("notation", row),
            Self::Parent(row) => one("parent", row),
        }
    }
}

/// The first conflicts of a file, and how many there are.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Conflicts {
    pub told: Vec<Conflict>,
    pub total: usize,
}

impl Conflicts {
    fn add(&mut self, conflict: Conflict) {
        self.total += 1;
        if self.told.len() < TOLD {
            self.told.push(conflict);
        }
    }
}

/// `checkEbayImportConflicts`, of rows and their places in the spreadsheet. They are gone through
/// twice, and none of them is held.
pub fn find<I>(rows: impl Fn() -> I) -> Result<Conflicts, Invalid>
where
    I: Iterator<Item = Result<(usize, SourceRow), Invalid>>,
{
    let mut found = Conflicts::default();
    let of = |row: &SourceRow, key: &str| row.value(key).unwrap_or_default().to_owned();
    let is_varied = |row: &SourceRow| {
        let names = ["ebayVariationDetails", "ebayVariationId"];
        !of(row, "ebayItemId").is_empty() && names.iter().any(|name| !of(row, name).is_empty())
    };
    let mut varied = HashSet::new();
    for row in rows() {
        let (_, row) = row?;
        if is_varied(&row) {
            varied.insert(of(&row, "ebayItemId").to_lowercase());
        }
    }
    let mut slabs: HashMap<[String; 2], usize> = HashMap::new();
    let mut listings: HashMap<[String; 2], usize> = HashMap::new();
    for row in rows() {
        let (place, row) = row?;
        let row = &row;
        let [item, variation, details, certificate] = [
            "ebayItemId",
            "ebayVariationId",
            "ebayVariationDetails",
            "ebayCertificate",
        ]
        .map(|key| of(row, key));
        let ids = [&item, &variation, &certificate];
        if ids.into_iter().any(|id| is_scientific(id)) {
            found.add(Conflict::Notation(place));
            continue;
        }
        let graded = json!({
            "ebayGrader": of(row, "ebayGrader"),
            "ebayCertificate": certificate,
        });
        if let Some(slab) = Slab::of(&graded) {
            if is_several(&of(row, "totalQuantity")) {
                found.add(Conflict::Quantity(place));
            }
            match slabs.entry([slab.company, slab.number]) {
                std::collections::hash_map::Entry::Occupied(first) => {
                    found.add(Conflict::Slab(*first.get(), place));
                }
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert(place);
                }
            }
        }
        // A template's parent can stand before or after its children. No stock is read from it.
        let listing = item.to_lowercase();
        let is_alone = variation.is_empty() && details.is_empty();
        if details.contains(';') || (is_alone && varied.contains(&listing)) {
            found.add(Conflict::Parent(place));
            continue;
        }
        if listing.is_empty() {
            continue;
        }
        match listings.entry([listing, varies(&variation, &details)]) {
            std::collections::hash_map::Entry::Occupied(first) => {
                found.add(Conflict::Listing(*first.get(), place));
            }
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(place);
            }
        }
    }
    Ok(found)
}

/// `variationKey`
fn varies(id: &str, details: &str) -> String {
    if !id.is_empty() {
        return format!("id:{}", id.to_lowercase());
    }
    if details.is_empty() {
        return String::new();
    }
    let details = details.nfkc().collect::<String>().to_lowercase();
    let dimensions = details.split('|').map(|dimension| {
        let parts = dimension.split([':', '=']).map(js::trim);
        parts.collect::<Vec<_>>().join("=")
    });
    let mut dimensions: Vec<_> = dimensions.collect();
    js::sort(&mut dimensions);
    format!("details:{}", js::stringify(&json!(dimensions)))
}

/// `Number(value) > 1`
fn is_several(text: &str) -> bool {
    let text = js::trim(text);
    matches!(text, "Infinity" | "+Infinity") || number(text).is_some_and(|number| number > 1.0)
}

/// `scientificNotation`: an id that a spreadsheet wrote as a number.
fn is_scientific(id: &str) -> bool {
    fn digits(text: &str) -> (&str, &str) {
        let digit = |c: char| c.is_ascii_digit();
        text.split_at(text.find(|c| !digit(c)).unwrap_or(text.len()))
    }
    let signed = |text: &str| -> usize { usize::from(text.starts_with(['+', '-'])) };
    let id = id.strip_prefix('#').unwrap_or(id);
    let (whole, rest) = digits(&id[signed(id)..]);
    let (part, rest) = rest.strip_prefix(['.', ',']).map_or(("", rest), digits);
    let Some(power) = rest.strip_prefix(['e', 'E']) else {
        return false;
    };
    let (power, rest) = digits(&power[signed(power)..]);
    !(whole.is_empty() && part.is_empty()) && !power.is_empty() && rest.is_empty()
}
