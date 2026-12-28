//! A seller's own record against what is on hand here: `compareLedger` of
//! `import-batches/domain/ledger.ts`. The whole stock is compared, and a page of the outcome is told.

use chase_sets_projection_runner::js;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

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

/// A SKU at a location: `matchKey`.
type Place = (String, String);

fn place(sku: &str, location: &str) -> Place {
    (js::trim(sku).to_lowercase(), location.to_owned())
}

/// What a stock row stands for, so that two rows for one thing are found.
#[derive(Eq, Hash, PartialEq)]
enum Meant {
    Item(usize),
    Place(Place),
}

#[derive(Eq, Hash, PartialEq)]
enum GroupKey<'a> {
    Recorded([&'a str; 5]),
    /// Stock the record does not have, by its location.
    Extra(&'a str),
}

#[derive(Default)]
struct Group {
    told: Map<String, Value>,
    expected: i64,
    available: i64,
    differences: i64,
}

#[derive(Default)]
struct Groups<'a> {
    at: HashMap<GroupKey<'a>, usize>,
    all: Vec<Group>,
}

impl<'a> Groups<'a> {
    fn of(&mut self, dimensions: [(&str, &'a str); 5], key: GroupKey<'a>) -> &mut Group {
        let at = *self.at.entry(key).or_insert_with(|| {
            let told = dimensions.map(|(name, value)| (name.to_owned(), Value::from(value)));
            self.all.push(Group {
                told: told.into_iter().collect(),
                ..Group::default()
            });
            self.all.len() - 1
        });
        &mut self.all[at]
    }

    fn recorded(&mut self, row: &'a Stock) -> &mut Group {
        let dimensions = [
            ("game", row.game.as_str()),
            ("form", &row.form),
            ("language", &row.language),
            ("location", &row.location),
            ("currency", &row.currency),
        ];
        self.of(
            dimensions,
            GroupKey::Recorded(dimensions.map(|(_, value)| value)),
        )
    }

    fn extra(&mut self, location: &'a str) -> &mut Group {
        let dimensions = [
            ("game", ""),
            ("form", ""),
            ("language", ""),
            ("currency", ""),
            ("location", location),
        ];
        self.of(dimensions, GroupKey::Extra(location))
    }
}

struct Difference<'a> {
    reason: &'static str,
    row: Option<&'a Stock>,
    item: Option<&'a Holding>,
}

impl Difference<'_> {
    fn moves_stock(&self) -> bool {
        self.row.is_some_and(|row| row.quantity != 0)
            || self.item.is_some_and(|item| item.available != 0)
    }

    fn told(&self) -> Value {
        let source = self.row.and_then(|row| row.source_card.as_ref());
        let mut told = card(self.item, source);
        let sku = match self.row {
            Some(row) => Some(row.sku.as_str()),
            None => self
                .item
                .and_then(|item| item.skus.first())
                .map(String::as_str),
        };
        let location = self.row.map(|row| &row.location);
        let location = location.or(self.item.map(|item| &item.location));
        for (name, value) in [
            ("reason", json!(self.reason)),
            ("sku", json!(sku)),
            ("location", json!(location)),
            ("expected", json!(self.row.map(|row| row.quantity))),
            ("available", json!(self.item.map(|item| item.available))),
            (
                "price",
                json!(self.row.and_then(|row| row.price.as_deref())),
            ),
            ("currency", json!(self.row.map(|row| &row.currency))),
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

pub struct Comparison {
    pub differences: usize,
    pub told: Value,
}

pub fn compare(
    stock: &[Stock],
    holdings: &[Holding],
    offset: usize,
    group_offset: usize,
) -> Comparison {
    // None for a place that two items answer to.
    let mut targets: HashMap<Place, Option<usize>> = HashMap::new();
    for (at, item) in holdings.iter().enumerate() {
        for sku in &item.skus {
            let target = targets.entry(place(sku, &item.location));
            target.and_modify(|held| *held = None).or_insert(Some(at));
        }
    }
    let mut meant: HashMap<Meant, usize> = HashMap::new();
    let rows: Vec<_> = stock
        .iter()
        .map(|row| {
            let place = place(&row.sku, &row.location);
            let target = targets.get(&place).copied();
            let is_known = target.is_some();
            let meaning = || {
                target
                    .flatten()
                    .map_or(Meant::Place(place.clone()), Meant::Item)
            };
            *meant.entry(meaning()).or_default() += 1;
            (row, target.flatten(), meaning(), is_known)
        })
        .collect();

    let (mut agreeing, mut agree, mut differ) = (0_i64, 0_i64, 0_i64);
    let (mut duplicated, mut unresolved) = (0_i64, 0_i64);
    let (mut expected, mut available) = (0_i64, 0_i64);
    let (mut unpriced, mut unverified) = (0_i64, 0_i64);
    let (mut sold_out, mut examples) = (0_usize, Vec::new());
    let mut groups = Groups::default();
    let mut differences = Vec::new();
    let mut consumed = HashSet::new();
    for (row, at, meaning, is_known) in rows {
        let item = at.map(|at| &holdings[at]);
        let totals = groups.recorded(row);
        totals.expected += row.quantity;
        expected += row.quantity;
        match row.price {
            None => unpriced += 1,
            Some(_) => unverified += 1,
        }
        let is_duplicate = meant[&meaning] > 1;
        if let (Some(at), Some(item), false) = (at, item, is_duplicate)
            && consumed.insert(at)
        {
            totals.available += item.available;
        }
        let reason = match item {
            _ if is_duplicate => {
                duplicated += 1;
                "duplicate"
            }
            None if row.source_card.is_none() && row.quantity == 0 && !is_known => {
                agree += 1;
                continue;
            }
            None => {
                unresolved += 1;
                "unresolved"
            }
            Some(item) if item.available != row.quantity => {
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
        if row.source_card.is_some() && reason == "unresolved" && row.quantity == 0 {
            sold_out += 1;
            if examples.len() < EXAMPLES {
                examples.push(row.sku.as_str());
            }
            continue;
        }
        let row = Some(row);
        differences.push(Difference { reason, row, item });
    }
    for (at, item) in holdings.iter().enumerate() {
        available += item.available;
        if consumed.contains(&at) || item.available == 0 {
            continue;
        }
        let totals = groups.extra(&item.location);
        totals.available += item.available;
        if meant.contains_key(&Meant::Item(at)) {
            continue;
        }
        totals.differences += 1;
        differ += 1;
        differences.push(Difference {
            reason: "extra",
            row: None,
            item: Some(item),
        });
    }
    // What moves stock comes first.
    differences.sort_by_key(|difference| !difference.moves_stock());

    let (count, group_count) = (differences.len(), groups.all.len());
    let page = differences.iter().skip(offset).take(PAGE);
    let page: Vec<Value> = page.map(Difference::told).collect();
    let told = groups.all.into_iter().skip(group_offset).take(PAGE);
    let told: Vec<Value> = told
        .map(|group| {
            let mut told = group.told;
            told.insert("expected".into(), group.expected.into());
            told.insert("available".into(), group.available.into());
            told.insert("differences".into(), group.differences.into());
            Value::Object(told)
        })
        .collect();
    let next = |count: usize, offset: usize| (count > offset + PAGE).then_some(offset + PAGE);
    let previous = |offset: usize| (offset > 0).then(|| offset.saturating_sub(PAGE));
    Comparison {
        differences: count + sold_out,
        told: json!({
            "units": {
                "agreeingUnits": agreeing,
                "agree": agree,
                "differ": differ,
                "duplicated": duplicated,
                "unresolved": unresolved,
                "expected": expected,
                "available": available,
            },
            "prices": { "unpriced": unpriced, "unverified": unverified },
            "soldOutUnlinked": { "count": sold_out, "examples": examples },
            "differenceCount": count + sold_out,
            "groups": told,
            "groupCount": group_count,
            "differences": page,
            "next": next(count, offset),
            "offset": offset,
            "groupOffset": group_offset,
            "nextGroup": next(group_count, group_offset),
            "previousGroup": previous(group_offset),
            "previous": previous(offset),
        }),
    }
}

/// A file of another marketplace has no locations, so its rows are held against the sum of the items
/// of a product.
pub fn combined(holdings: Vec<Holding>) -> Vec<Holding> {
    let mut at: HashMap<String, usize> = HashMap::new();
    let mut totals: Vec<Holding> = Vec::new();
    for item in holdings {
        let item = Holding {
            location: String::new(),
            ..item
        };
        match at.get(&item.target) {
            Some(&at) => {
                let available = totals[at].available + item.available;
                totals[at] = Holding {
                    available,
                    is_combined: true,
                    ..item
                };
            }
            None => {
                at.insert(item.target.clone(), totals.len());
                totals.push(item);
            }
        }
    }
    totals
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let Comparison { differences, told } = compare(&stock, &holdings, 0, 0);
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
        let Comparison { differences, told } = compare(&[row, wanted], &[], 0, 0);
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
            let told = compare(&stock, &[], offset, group_offset).told;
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
        let other = held("inv_3", "Main", 1, &["79"]);
        let held = combined(vec![held("inv_1", "Main", 4, &["78"]), other, second]);
        assert_eq!(held.len(), 2);
        assert_eq!(
            (
                held[0].available,
                held[0].is_combined,
                held[0].location.as_str()
            ),
            (7, true, "")
        );
        assert_eq!(card(Some(&held[0]), None)["item"], Value::Null);
        assert_eq!(card(Some(&held[1]), None)["item"], "inv_3");
    }
}
