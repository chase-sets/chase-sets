//! A seller's own record against what is on hand here: `compareLedger` and `combineHoldings` of
//! `import-batches/domain/ledger.ts`. The whole stock is compared, and a page of the outcome is told.
//!
//! Both can have 100,000 rows, so each row is looked at once and only its numbers are kept. The few that
//! are told in full are named by where they stand, and read again.

use chase_sets_projection_runner::js;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};

const PAGE: usize = 25;
const EXAMPLES: usize = 5;

/// A stock row of the record, as it was accepted.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stock {
    pub sku: String,
    pub location: String,
    pub game: String,
    pub form: String,
    pub language: String,
    pub currency: String,
    pub quantity: i64,
    pub price: Option<String>,
    pub source_card: Option<SourceCard>,
}

/// What another marketplace's file says of the card.
#[derive(Clone, Debug, Deserialize)]
pub struct SourceCard {
    pub title: String,
    pub printing: String,
    pub condition: String,
    pub pending: i64,
}

/// An item here, or a product that has none.
#[derive(Clone, Debug, Deserialize)]
pub struct Holding {
    pub target: String,
    pub item: Option<String>,
    pub location: String,
    pub available: i64,
    pub skus: Vec<String>,
    pub title: Option<String>,
    pub printing: Option<String>,
    pub language: Option<String>,
    pub options: Vec<String>,
    /// It stands for the items at every location.
    #[serde(skip)]
    pub is_combined: bool,
}

/// Words that have to be the same, as something of one size. Sixteen bytes of a digest do not meet.
type Key = [u8; 16];

fn key(words: &[&str]) -> Key {
    let mut digest = Sha256::new();
    for word in words {
        digest.update((word.len() as u64).to_le_bytes());
        digest.update(word);
    }
    let mut key = Key::default();
    key.copy_from_slice(&digest.finalize()[..16]);
    key
}

/// A SKU at a location: `matchKey`.
fn place(sku: &str, location: &str) -> Key {
    key(&[&js::trim(sku).to_lowercase(), location])
}

/// Where a row stands among those of its statement, from 0.
type At = u32;

/// What a stock row stands for, so that two rows for one thing are found.
#[derive(Clone, Copy)]
enum Meant {
    /// One of the items.
    Item(At),
    /// A place without one, or with two.
    Place(u32),
}

/// What is kept of a stock row.
struct Kept {
    quantity: i64,
    group: u32,
    meant: Meant,
    is_known: bool,
    has_card: bool,
}

/// What is kept of an item, or of all the items of a product.
struct Item {
    available: i64,
    location: Key,
    /// The row that says what it is.
    at: At,
    is_combined: bool,
    meant: u32,
    is_consumed: bool,
}

/// The row that has the words of a group.
#[derive(Clone, Copy)]
enum Named {
    Recorded(At),
    /// Stock the record does not have, by the location of this row.
    Extra(At),
}

struct Group {
    named: Named,
    expected: i64,
    available: i64,
    differences: i64,
}

#[derive(Default)]
struct Groups {
    at: HashMap<Key, u32>,
    all: Vec<Group>,
}

impl Groups {
    fn of(&mut self, key: Key, named: Named) -> u32 {
        *self.at.entry(key).or_insert_with(|| {
            self.all.push(Group {
                named,
                expected: 0,
                available: 0,
                differences: 0,
            });
            self.all.len() as u32 - 1
        })
    }
}

struct Found {
    reason: &'static str,
    row: Option<At>,
    /// Among the items.
    item: Option<At>,
}

/// The items first, then the rows of the record, and then the [`Outcome`].
#[derive(Default)]
pub struct Comparing {
    /// Another marketplace's file has no locations, so its rows are held against the sum of the items
    /// of a product.
    is_file: bool,
    held: At,
    products: HashMap<Key, At>,
    items: Vec<Item>,
    /// None for a place that two items answer to.
    targets: HashMap<Key, Option<At>>,
    rows: Vec<Kept>,
    places: HashMap<Key, u32>,
    /// How many rows mean each of them.
    meant: Vec<u32>,
    groups: Groups,
    expected: i64,
    unpriced: i64,
    unverified: i64,
    pending: usize,
}

impl Comparing {
    pub fn new(is_file: bool) -> Self {
        Self {
            is_file,
            ..Self::default()
        }
    }

    /// How many bytes it has taken, about, with the room its tables and lists have left.
    pub fn bytes(&self) -> usize {
        let keyed = self.products.capacity() + self.targets.capacity() + self.places.capacity();
        40 * (keyed + self.groups.at.capacity())
            + size_of::<Item>() * self.items.capacity()
            + size_of::<Kept>() * self.rows.capacity()
            + size_of::<Group>() * self.groups.all.capacity()
            + size_of::<u32>() * self.meant.capacity()
    }

    /// The next item, in the order they are told.
    pub fn held(&mut self, item: &Holding) {
        let at = self.held;
        self.held += 1;
        let next = self.items.len() as At;
        let location = if self.is_file { "" } else { &item.location };
        if self.is_file {
            let first = *self.products.entry(key(&[&item.target])).or_insert(next);
            if let Some(total) = self.items.get_mut(first as usize) {
                total.available += item.available;
                total.at = at;
                total.is_combined = true;
                // Every item of a product has the SKUs of the product.
                return;
            }
        }
        self.items.push(Item {
            available: item.available,
            location: key(&["", location]),
            at,
            is_combined: false,
            meant: 0,
            is_consumed: false,
        });
        for sku in &item.skus {
            let target = self.targets.entry(place(sku, location));
            target.and_modify(|held| *held = None).or_insert(Some(next));
        }
    }

    /// The next row of the record. All items are there.
    pub fn recorded(&mut self, row: &Stock) {
        let at = self.rows.len() as At;
        let place = place(&row.sku, &row.location);
        let target = self.targets.get(&place).copied();
        let meant = match target.flatten() {
            Some(item) => {
                self.items[item as usize].meant += 1;
                Meant::Item(item)
            }
            None => {
                let next = self.meant.len() as u32;
                let place = *self.places.entry(place).or_insert(next);
                if place == next {
                    self.meant.push(0);
                }
                self.meant[place as usize] += 1;
                Meant::Place(place)
            }
        };
        let of = [
            row.game.as_str(),
            &row.form,
            &row.language,
            &row.location,
            &row.currency,
        ];
        let group = self.groups.of(key(&of), Named::Recorded(at));
        self.groups.all[group as usize].expected += row.quantity;
        self.expected += row.quantity;
        match row.price {
            None => self.unpriced += 1,
            Some(_) => self.unverified += 1,
        }
        let card = row.source_card.as_ref();
        self.pending += usize::from(card.is_some_and(|card| card.pending != 0));
        self.rows.push(Kept {
            quantity: row.quantity,
            group,
            meant,
            is_known: target.is_some(),
            has_card: card.is_some(),
        });
    }

    /// How many rows of the record are stock, and how many of those have edits that are not done.
    pub fn stock(&self) -> (usize, usize) {
        (self.rows.len(), self.pending)
    }

    /// What it comes to, and a page of it from each of these.
    pub fn outcome(mut self, offset: usize, group_offset: usize) -> Outcome {
        let (mut agreeing, mut agree, mut differ) = (0_i64, 0_i64, 0_i64);
        let (mut duplicated, mut unresolved, mut available) = (0_i64, 0_i64, 0_i64);
        let (mut sold_out, mut examples) = (0_usize, Vec::new());
        // What moves stock comes first.
        let (mut moving, mut still) = (Vec::new(), Vec::new());
        for (at, row) in self.rows.iter().enumerate() {
            let totals = &mut self.groups.all[row.group as usize];
            let (item, meant) = match row.meant {
                Meant::Item(item) => (Some(item), self.items[item as usize].meant),
                Meant::Place(place) => (None, self.meant[place as usize]),
            };
            let is_duplicate = meant > 1;
            let held = item.map(|item| &mut self.items[item as usize]);
            let held = held.map(|held| {
                if !is_duplicate && !held.is_consumed {
                    held.is_consumed = true;
                    totals.available += held.available;
                }
                held.available
            });
            let reason = match held {
                _ if is_duplicate => {
                    duplicated += 1;
                    "duplicate"
                }
                None if !row.has_card && row.quantity == 0 && !row.is_known => {
                    agree += 1;
                    continue;
                }
                None => {
                    unresolved += 1;
                    "unresolved"
                }
                Some(held) if held != row.quantity => {
                    differ += 1;
                    "quantity"
                }
                Some(_) => {
                    agree += 1;
                    agreeing += row.quantity;
                    continue;
                }
            };
            totals.differences += 1;
            let at = at as At;
            if row.has_card && reason == "unresolved" && row.quantity == 0 {
                sold_out += 1;
                if examples.len() < EXAMPLES {
                    examples.push(at);
                }
                continue;
            }
            let moves_stock = row.quantity != 0 || held.is_some_and(|held| held != 0);
            let row = Some(at);
            if moves_stock { &mut moving } else { &mut still }.push(Found { reason, row, item });
        }
        for (at, item) in self.items.iter().enumerate() {
            available += item.available;
            if item.is_consumed || item.available == 0 {
                continue;
            }
            let group = self.groups.of(item.location, Named::Extra(item.at));
            let totals = &mut self.groups.all[group as usize];
            totals.available += item.available;
            if item.meant > 0 {
                continue;
            }
            totals.differences += 1;
            differ += 1;
            moving.push(Found {
                reason: "extra",
                row: None,
                item: Some(at as At),
            });
        }

        let (count, group_count) = (moving.len() + still.len(), self.groups.all.len());
        let next = |count: usize, offset: usize| (count > offset + PAGE).then_some(offset + PAGE);
        let previous = |offset: usize| (offset > 0).then(|| offset.saturating_sub(PAGE));
        let page = moving.into_iter().chain(still).skip(offset).take(PAGE);
        let page = page.map(|found| {
            let item = found.item.map(|at| &self.items[at as usize]);
            Difference {
                reason: found.reason,
                row: found.row,
                item: item.map(|item| (item.at, item.available, item.is_combined)),
            }
        });
        Outcome {
            is_file: self.is_file,
            differences: count + sold_out,
            examples,
            page: page.collect(),
            groups: (self.groups.all.into_iter())
                .skip(group_offset)
                .take(PAGE)
                .collect(),
            told: json!({
                "units": {
                    "agreeingUnits": agreeing,
                    "agree": agree,
                    "differ": differ,
                    "duplicated": duplicated,
                    "unresolved": unresolved,
                    "expected": self.expected,
                    "available": available,
                },
                "prices": { "unpriced": self.unpriced, "unverified": self.unverified },
                "soldOutUnlinked": { "count": sold_out, "examples": [] },
                "differenceCount": count + sold_out,
                "groups": [],
                "groupCount": group_count,
                "differences": [],
                "next": next(count, offset),
                "offset": offset,
                "groupOffset": group_offset,
                "nextGroup": next(group_count, group_offset),
                "previousGroup": previous(group_offset),
                "previous": previous(offset),
            }),
        }
    }
}

struct Difference {
    reason: &'static str,
    row: Option<At>,
    /// The row that says what the item is, how many are available, and whether it stands for several.
    item: Option<(At, i64, bool)>,
}

/// What a comparison came to, but for the words of the rows it tells.
pub struct Outcome {
    is_file: bool,
    pub differences: usize,
    examples: Vec<At>,
    page: Vec<Difference>,
    groups: Vec<Group>,
    told: Value,
}

impl Outcome {
    /// The rows of the record and the items whose words it tells.
    pub fn named(&self) -> (BTreeSet<At>, BTreeSet<At>) {
        let (mut rows, mut items) = (BTreeSet::from_iter(self.examples.clone()), BTreeSet::new());
        for difference in &self.page {
            rows.extend(difference.row);
            items.extend(difference.item.map(|(at, ..)| at));
        }
        for group in &self.groups {
            match group.named {
                Named::Recorded(at) => rows.insert(at),
                Named::Extra(at) => items.insert(at),
            };
        }
        (rows, items)
    }

    /// With those rows and items. None where one of them is not there.
    pub fn told(
        mut self,
        rows: &BTreeMap<At, Stock>,
        items: &BTreeMap<At, Holding>,
    ) -> Option<Value> {
        let examples = self.examples.iter().map(|at| Some(&rows.get(at)?.sku));
        let examples: Vec<&String> = examples.collect::<Option<_>>()?;
        self.told["soldOutUnlinked"]["examples"] = json!(examples);
        let groups = self.groups.iter().map(|group| {
            let mut told = match group.named {
                Named::Recorded(at) => {
                    let row = rows.get(&at)?;
                    json!({
                        "game": row.game,
                        "form": row.form,
                        "language": row.language,
                        "location": row.location,
                        "currency": row.currency,
                    })
                }
                Named::Extra(at) => {
                    let location = &items.get(&at)?.location;
                    json!({
                        "game": "",
                        "form": "",
                        "language": "",
                        "currency": "",
                        "location": if self.is_file { "" } else { location },
                    })
                }
            };
            told["expected"] = group.expected.into();
            told["available"] = group.available.into();
            told["differences"] = group.differences.into();
            Some(told)
        });
        self.told["groups"] = groups.collect::<Option<Vec<_>>>()?.into();
        let page = self.page.iter().map(|difference| {
            let row = match difference.row {
                Some(at) => Some(rows.get(&at)?),
                None => None,
            };
            let item = match difference.item {
                Some((at, available, is_combined)) => {
                    let mut item = items.get(&at)?.clone();
                    item.available = available;
                    item.is_combined = is_combined;
                    if self.is_file {
                        item.location = String::new();
                    }
                    Some(item)
                }
                None => None,
            };
            Some(difference.told(row, item.as_ref()))
        });
        self.told["differences"] = page.collect::<Option<Vec<_>>>()?.into();
        Some(self.told)
    }
}

impl Difference {
    fn told(&self, row: Option<&Stock>, item: Option<&Holding>) -> Value {
        let source = row.and_then(|row| row.source_card.as_ref());
        let mut told = card(item, source);
        let sku = match row {
            Some(row) => Some(row.sku.as_str()),
            None => item.and_then(|item| item.skus.first()).map(String::as_str),
        };
        let location = row.map(|row| &row.location);
        let location = location.or(item.map(|item| &item.location));
        for (name, value) in [
            ("reason", json!(self.reason)),
            ("sku", json!(sku)),
            ("location", json!(location)),
            ("expected", json!(row.map(|row| row.quantity))),
            ("available", json!(item.map(|item| item.available))),
            ("price", json!(row.and_then(|row| row.price.as_deref()))),
            ("currency", json!(row.map(|row| &row.currency))),
        ] {
            told.insert(name.into(), value);
        }
        Value::Object(told)
    }
}

/// `card`: what is known here, or else what the file says.
fn card(item: Option<&Holding>, source: Option<&SourceCard>) -> Map<String, Value> {
    let mut told = Map::new();
    let known = item.filter(|item| !item.is_combined);
    let id = known.and_then(|item| item.item.as_deref());
    told.insert("item".into(), json!(id));
    let title = item.and_then(|item| item.title.as_deref());
    let printing = item.and_then(|item| item.printing.as_deref());
    for (name, known, said) in [
        ("title", title, source.map(|card| &card.title)),
        ("printing", printing, source.map(|card| &card.printing)),
    ] {
        let known = known.filter(|text| !text.is_empty());
        if let Some(text) = known.or(said.map(String::as_str)) {
            told.insert(name.into(), text.into());
        }
    }
    if let Some(item) = item {
        told.insert("language".into(), json!(item.language));
    }
    let options = match item {
        Some(item) if !item.options.is_empty() => item.options.clone(),
        _ => {
            let condition = source.map(|card| card.condition.clone());
            condition
                .filter(|text| !text.is_empty())
                .into_iter()
                .collect()
        }
    };
    told.insert("options".into(), options.into());
    told
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Comparison {
        differences: usize,
        told: Value,
    }

    fn compared(
        is_file: bool,
        stock: &[Stock],
        holdings: &[Holding],
        [offset, group_offset]: [usize; 2],
    ) -> Comparison {
        let mut comparing = Comparing::new(is_file);
        holdings.iter().for_each(|item| comparing.held(item));
        stock.iter().for_each(|row| comparing.recorded(row));
        let outcome = comparing.outcome(offset, group_offset);
        let (rows, items) = outcome.named();
        let rows = rows.into_iter().map(|at| (at, stock[at as usize].clone()));
        let items = items.into_iter();
        let items = items.map(|at| (at, holdings[at as usize].clone()));
        Comparison {
            differences: outcome.differences,
            told: outcome.told(&rows.collect(), &items.collect()).unwrap(),
        }
    }

    fn compare(stock: &[Stock], holdings: &[Holding], at: [usize; 2]) -> Comparison {
        compared(false, stock, holdings, at)
    }

    fn stock(sku: &str, location: &str, quantity: i64) -> Stock {
        Stock {
            sku: sku.into(),
            location: location.into(),
            game: "Magic".into(),
            form: "Raw".into(),
            language: "English".into(),
            currency: "USD".into(),
            quantity,
            price: Some("2.50".into()),
            source_card: None,
        }
    }

    fn held(item: &str, location: &str, available: i64, skus: &[&str]) -> Holding {
        Holding {
            target: item.into(),
            item: Some(item.into()),
            location: location.into(),
            available,
            skus: skus.iter().map(|sku| (*sku).to_owned()).collect(),
            title: Some("Weedle".into()),
            printing: None,
            language: Some("en".into()),
            options: Vec::new(),
            is_combined: false,
        }
    }

    #[test]
    fn each_row_agrees_or_says_how_it_does_not() {
        let stock = [
            stock(" CARD-1 ", "Main", 4),
            stock("card-2", "Main", 1),
            stock("card-3", "Main", 2),
            stock("CARD-3", "Main", 2),
            stock("card-4", "Main", 0),
            stock("card-5", "Main", 0),
            stock("card-6", "Main", 3),
        ];
        let holdings = [
            held("inv_1", "Main", 4, &["card-1"]),
            held("inv_2", "Main", 3, &["card-2"]),
            held("inv_3", "Main", 2, &["card-3"]),
            // Two items answer to one place.
            held("inv_4", "Main", 0, &["card-4"]),
            held("inv_5", "Main", 0, &["card-4"]),
            held("inv_6", "Side", 7, &[]),
        ];
        let Comparison { differences, told } = compare(&stock, &holdings, [0, 0]);
        assert_eq!(differences, 6);
        assert_eq!(
            told["units"].to_string(),
            r#"{"agreeingUnits":4,"agree":2,"differ":2,"duplicated":2,"unresolved":2,"expected":12,"available":16}"#
        );
        let page = told["differences"].as_array().unwrap();
        let reasons: Vec<_> = page
            .iter()
            .map(|one| (one["reason"].as_str().unwrap(), one["sku"].as_str()))
            .collect();
        // The one that moves nothing is last.
        assert_eq!(
            reasons,
            [
                ("quantity", Some("card-2")),
                ("duplicate", Some("card-3")),
                ("duplicate", Some("CARD-3")),
                ("unresolved", Some("card-6")),
                ("extra", None),
                ("unresolved", Some("card-4")),
            ]
        );
        assert_eq!(
            page[4].to_string(),
            r#"{"item":"inv_6","title":"Weedle","language":"en","options":[],"reason":"extra","sku":null,"location":"Side","expected":null,"available":7,"price":null,"currency":null}"#
        );
        // What a duplicate stands for is counted as stock the record does not have.
        assert_eq!(
            told["groups"].to_string(),
            concat!(
                r#"[{"game":"Magic","form":"Raw","language":"English","location":"Main","currency":"USD","expected":12,"available":7,"differences":5},"#,
                r#"{"game":"","form":"","language":"","currency":"","location":"Main","expected":0,"available":2,"differences":0},"#,
                r#"{"game":"","form":"","language":"","currency":"","location":"Side","expected":0,"available":7,"differences":1}]"#
            )
        );
    }

    #[test]
    fn a_file_s_own_words_stand_in_for_a_card_that_is_not_known() {
        let mut row = stock("77", "", 0);
        row.source_card = Some(SourceCard {
            title: "Kakuna".into(),
            printing: String::new(),
            condition: "Near Mint".into(),
            pending: 0,
        });
        let mut wanted = row.clone();
        wanted.sku = "78".into();
        wanted.quantity = 1;
        wanted.price = None;
        let Comparison { differences, told } = compare(&[row, wanted], &[], [0, 0]);
        assert_eq!(differences, 2);
        assert_eq!(
            told["soldOutUnlinked"],
            json!({ "count": 1, "examples": ["77"] })
        );
        assert_eq!(told["prices"], json!({ "unpriced": 1, "unverified": 1 }));
        assert_eq!(
            told["differences"].to_string(),
            r#"[{"item":null,"title":"Kakuna","printing":"","options":["Near Mint"],"reason":"unresolved","sku":"78","location":"","expected":1,"available":null,"price":null,"currency":"USD"}]"#
        );
    }

    #[test]
    fn a_page_tells_where_the_next_and_the_one_before_begin() {
        let stock: Vec<Stock> = (0..60)
            .map(|n| stock(&format!("s{n}"), &format!("l{n}"), 1))
            .collect();
        let ends = |offset, group_offset| {
            let told = compare(&stock, &[], [offset, group_offset]).told;
            let names = ["next", "previous", "nextGroup", "previousGroup"];
            let ends = names.map(|name| told[name].as_u64());
            let lengths =
                ["differences", "groups"].map(|name| told[name].as_array().unwrap().len());
            (ends, lengths)
        };
        assert_eq!(ends(0, 0), ([Some(25), None, Some(25), None], [25, 25]));
        assert_eq!(
            ends(10, 35),
            ([Some(35), Some(0), None, Some(10)], [25, 25])
        );
        assert_eq!(
            ends(50, 10_000_000),
            ([None, Some(25), None, Some(9_999_975)], [10, 0])
        );
    }

    #[test]
    fn a_product_s_items_are_one_for_a_file_without_locations() {
        let mut second = held("inv_2", "Side", 3, &["78"]);
        second.target = "inv_1".into();
        second.title = Some("Kakuna".into());
        let holdings = [
            held("inv_1", "Main", 4, &["78"]),
            held("inv_3", "Main", 1, &["79"]),
            second,
        ];
        let rows = [stock("78", "", 7), stock("79", "", 1)];
        let Comparison { differences, told } = compared(true, &rows, &holdings, [0, 0]);
        assert_eq!(
            (differences, &told["units"]["agreeingUnits"]),
            (0, &json!(8))
        );

        // Both are at no place, and only the one that is a single item is named by its id.
        let Comparison { told, .. } = compared(true, &[], &holdings, [0, 0]);
        let of = |at: usize| {
            let one = &told["differences"][at];
            ["item", "title", "available", "location"].map(|name| one[name].clone())
        };
        assert_eq!(of(0), [json!(null), json!("Kakuna"), json!(7), json!("")]);
        assert_eq!(
            of(1),
            [json!("inv_3"), json!("Weedle"), json!(1), json!("")]
        );
        assert_eq!(told["groupCount"], 1);
        assert_eq!(told["groups"][0]["location"], "");
    }

    #[test]
    fn what_is_kept_does_not_grow_with_the_words() {
        let mut comparing = Comparing::new(false);
        let long = "x".repeat(80);
        for n in 0..1000 {
            let sku = format!("{long}{n}");
            comparing.held(&held(&sku, &long, 1, &[&sku]));
            comparing.recorded(&stock(&sku, &long, 1));
        }
        assert!(comparing.bytes() < 200 * 1000, "{}", comparing.bytes());
        assert_eq!(comparing.stock(), (1000, 0));
    }
}
