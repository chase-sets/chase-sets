//! The sets of the cards a page names, and those a listing's title names, so that the page can tell which
//! card the title means.

use crate::{printings::named, told};
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_discovery_search_paging::lexical::text::normalize_identity_text as comparable;
use chase_sets_discovery_set_browse::{
    NullRelationship, ReferenceGraph, ReferenceRecord, SET_TYPES, set_code,
};
use chase_sets_discovery_suggestions::query_parameter;
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::{HeaderValue, StatusCode, header::CACHE_CONTROL};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

const MOST: usize = 50;
/// As much of a title as a search reads, in code points.
const TITLE: usize = 256;
/// `discovery.features.search.api.route.card.sets.count`
pub const HOW_MANY: &str = "Ask for the sets of 1 to 50 items.";

const PRODUCT_LINE: &str = "product-line";
/// Several sets may share a name with the series they are part of.
const SERIES: &str = "series";

const CARDS: &str = "
SELECT catalog_item_id, language_code, set_code,
       card_set ->> 'referenceId' AS set_id, card_set ->> 'referenceLabel' AS set_name,
       jsonb_path_query_first(reference_filter_values, '$[*] ? (@.typeKey == $type)',
                              jsonb_build_object('type', $3::text)) ->> 'referenceId' AS product_line_id
FROM discovery_search_items
LEFT JOIN LATERAL (
  SELECT value AS card_set
  FROM jsonb_array_elements(reference_filter_values) WITH ORDINALITY AS reference(value, place)
  WHERE value ->> 'typeKey' = ANY($2::text[])
  ORDER BY place
  LIMIT 1
) AS reference ON true
WHERE catalog_item_id = ANY($1::text[]) AND status = 'active'
ORDER BY catalog_item_id";
const NAMES: &str = "
SELECT reference_record_id, type_key, name
FROM discovery_search_catalog_reference_records
WHERE type_key = ANY($1::text[]) AND status = 'active'
ORDER BY reference_record_id";

#[derive(Deserialize)]
struct Card {
    catalog_item_id: String,
    language_code: String,
    set_code: Option<String>,
    set_id: Option<String>,
    set_name: Option<String>,
    product_line_id: Option<String>,
}

#[derive(Deserialize)]
struct Name {
    reference_record_id: String,
    type_key: String,
    name: String,
}

/// What the Catalog knows of the set of one card.
#[derive(Debug, PartialEq, Serialize)]
struct CardSet<'a> {
    catalog_item_id: &'a str,
    language_code: &'a str,
    set_name: Option<&'a str>,
    /// In small letters, the printed one first.
    set_codes: Vec<String>,
    /// The number printed after a card's own.
    set_size: Option<u64>,
    release_year: Option<u16>,
    product_line_id: Option<&'a str>,
}

#[derive(Debug, PartialEq, Serialize)]
struct TitleSet<'a> {
    name: &'a str,
    product_line_id: Option<&'a str>,
}

/// A reference that is a set, with what it is compared by.
struct Set<'a> {
    record: &'a ReferenceRecord,
    name: String,
    product_line_id: Option<&'a str>,
}

/// What was found is anyone's, and may be kept for a while.
pub async fn card_sets(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let Some(items) = named(query, MOST) else {
        let status = StatusCode::BAD_REQUEST;
        return Ok(Answer::error(status, "validation_failed", HOW_MANY));
    };
    let title = query_parameter(query.raw(), "title").unwrap_or_default();
    let title: String = title.chars().take(TITLE).collect();

    let items: Vec<&str> = items.iter().map(String::as_str).collect();
    let binds = [
        Bind::Texts(&items),
        Bind::Texts(&SET_TYPES),
        Bind::Text(PRODUCT_LINE),
    ];
    let cards: Vec<Card> = typed(rows::all(db, CARDS, &binds).await?)?;
    let [set, expansion] = SET_TYPES;
    let types = [set, expansion, SERIES];
    let names: Vec<Name> = typed(rows::all(db, NAMES, &[Bind::Texts(&types)]).await?)?;
    let in_title = named_in(&names, &title);
    let of_cards: HashSet<String> = cards
        .iter()
        .map(|card| comparable(card.set_name.as_deref().unwrap_or_default()))
        .collect();
    let roots = names.iter().filter(|row| {
        let name = comparable(&row.name);
        row.type_key != SERIES && (of_cards.contains(&name) || in_title.contains(&name))
    });
    let roots: Vec<String> = roots.map(|row| row.reference_record_id.clone()).collect();

    let mut graph = ReferenceGraph::from_roots(roots.clone());
    while let Some(missing) = graph.missing() {
        let ids: Vec<&str> = missing.ids.iter().map(String::as_str).collect();
        let found = rows::all(db, missing.statement(), &[Bind::Texts(&ids)]).await?;
        let added = graph.add(typed(found)?);
        added.map_err(|NullRelationship| Failed("a reference has a null relationship".into()))?;
    }
    let sets: Vec<Set<'_>> = roots.iter().filter_map(|id| Set::of(&graph, id)).collect();

    let items: Vec<CardSet<'_>> = cards.iter().map(|card| set_of(card, &sets)).collect();
    let title_sets = distinct(sets.iter().filter(|set| in_title.contains(&set.name)));
    let mut answer = told(200, json!({ "items": items, "title_sets": title_sets }))?;
    let kept = HeaderValue::from_static("public, max-age=60, stale-while-revalidate=300");
    answer.headers.push((CACHE_CONTROL, kept));
    Ok(answer)
}

fn typed<T: DeserializeOwned>(found: Vec<Map<String, Value>>) -> Result<Vec<T>, Failed> {
    let found = found.into_iter().map(Value::Object);
    found.map(rows::read).collect()
}

impl<'a> Set<'a> {
    fn of(graph: &'a ReferenceGraph, id: &str) -> Option<Self> {
        let record = graph.get(id)?;
        let line = graph.nearest(id, PRODUCT_LINE);
        Some(Self {
            record,
            name: comparable(&record.name),
            product_line_id: line.map(|line| line.reference_record_id.as_str()),
        })
    }

    fn attribute(&self, name: &str) -> Option<&'a Value> {
        self.record.attributes.get(name)
    }

    fn is_in(&self, language: &str) -> bool {
        let editions = self
            .attribute("language-editions")
            .and_then(Value::as_array);
        editions.is_none_or(|editions| editions.is_empty() || editions.contains(&language.into()))
    }

    fn size(&self) -> Option<u64> {
        let count = |name| self.attribute(name).and_then(count);
        count("printed-card-count").or_else(|| count("card-count"))
    }

    fn year(&self) -> Option<u16> {
        let released = coerce::text(self.attribute("release-date"))?;
        let (year, _) = released.split_once('-')?;
        let is_year = year.len() == 4 && year.bytes().all(|digit| digit.is_ascii_digit());
        is_year.then(|| year.parse().ok()).flatten()
    }
}

/// The Catalog may hold one set twice, from two sources that each know a part of it.
fn set_of<'a>(card: &'a Card, sets: &[Set<'_>]) -> CardSet<'a> {
    let is_own =
        |set: &&Set<'_>| Some(set.record.reference_record_id.as_str()) == card.set_id.as_deref();
    let name = comparable(card.set_name.as_deref().unwrap_or_default());
    let line = card.product_line_id.as_deref();
    let others = sets.iter().filter(|set| {
        let in_line =
            set.product_line_id.is_none() || line.is_none() || set.product_line_id == line;
        !is_own(set)
            && !name.is_empty()
            && set.name == name
            && in_line
            && set.is_in(&card.language_code)
    });
    let known: Vec<&Set<'_>> = sets.iter().filter(is_own).chain(others).collect();

    let codes = known.iter().flat_map(|set| {
        let given = |name| set.attribute(name).and_then(Value::as_str);
        [
            given("official-set-code"),
            set_code(&set.record.attributes),
            given("tcgdex-set-id"),
        ]
    });
    let mut seen = HashSet::new();
    let codes = std::iter::once(card.set_code.as_deref()).chain(codes);
    let codes = codes.flatten().map(|code| js::trim(code).to_lowercase());
    CardSet {
        catalog_item_id: &card.catalog_item_id,
        language_code: &card.language_code,
        set_name: card.set_name.as_deref(),
        set_codes: codes
            .filter(|code| !code.is_empty() && seen.insert(code.clone()))
            .collect(),
        set_size: known.iter().find_map(|set| set.size()),
        release_year: known.iter().find_map(|set| set.year()),
        product_line_id: line,
    }
}

/// A number a JavaScript count may be.
fn count(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    let is_count = number > 0.0 && number <= 9_007_199_254_740_991.0 && number.fract() == 0.0;
    is_count.then_some(number as u64)
}

/// The names a title has whole. One that is only part of a longer name is not meant, one that is only a
/// number may be a card's, and under one that a series has too any set of it may be sold.
fn named_in(names: &[Name], title: &str) -> HashSet<String> {
    let of_series: HashSet<String> = names
        .iter()
        .filter(|row| row.type_key == SERIES)
        .map(|row| comparable(&row.name))
        .collect();
    let mut seen = HashSet::new();
    let mut longest_first: Vec<String> = names
        .iter()
        .map(|row| comparable(&row.name))
        .filter(|name| !name.is_empty() && seen.insert(name.clone()))
        .collect();
    longest_first.sort_by_key(|name| std::cmp::Reverse(js::length(name)));

    let mut rest = format!(" {} ", comparable(title));
    longest_first.retain(|name| {
        let words = format!(" {name} ");
        let is_there = rest.contains(&words);
        if is_there {
            rest = rest.replace(&words, " | ");
        }
        let is_number = name.bytes().all(|digit| digit.is_ascii_digit());
        is_there && !of_series.contains(name) && !is_number
    });
    longest_first.into_iter().collect()
}

/// Each name once in a line of products, as the first set that has it writes it.
fn distinct<'a>(sets: impl Iterator<Item = &'a Set<'a>>) -> Vec<TitleSet<'a>> {
    let mut seen = HashSet::new();
    sets.filter(|set| seen.insert((set.name.as_str(), set.product_line_id)))
        .map(|set| TitleSet {
            name: &set.record.name,
            product_line_id: set.product_line_id,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(all: &[(&str, &str)]) -> Vec<Name> {
        let name = |(type_key, name): &(&str, &str)| Name {
            reference_record_id: (*name).into(),
            type_key: (*type_key).into(),
            name: (*name).into(),
        };
        all.iter().map(name).collect()
    }

    #[test]
    fn a_title_names_the_longest_set_it_has_whole() {
        let all = names(&[
            ("expansion", "Base Set"),
            ("expansion", "Base Set 2"),
            ("expansion", "151"),
            ("expansion", "Scarlet & Violet"),
            ("series", "Scarlet & Violet"),
            ("set", "Pok\u{e9}mon GO"),
            ("set", "!"),
        ]);
        let sets = |title: &str| {
            let mut sets: Vec<String> = named_in(&all, title).into_iter().collect();
            sets.sort_unstable();
            sets.join(",")
        };
        assert_eq!(sets("Poliwrath, BASE SET 2 (holo)"), "base set 2");
        assert_eq!(sets("Base Set 2 and base-set"), "base set,base set 2");
        assert_eq!(sets("pokemon go"), "pokemon go");
        for none in ["", "!", "Based Set", "Scarlet & Violet 151", "the base"] {
            assert_eq!(sets(none), "", "{none}");
        }
    }

    fn reference(id: &str, name: &str, attributes: Value) -> ReferenceRecord {
        ReferenceRecord {
            reference_record_id: id.into(),
            type_key: "set".into(),
            name: name.into(),
            attributes,
            relationships: json!([]),
        }
    }

    #[test]
    fn a_set_held_twice_is_told_as_one() {
        let held = [
            reference(
                "other",
                "Flames",
                json!({"card-count": 80, "language-editions": ["ja"]}),
            ),
            reference(
                "more",
                "FLAMES!",
                json!({"card-count": 94, "tcgdex-set-id": " ME02 ", "code": "pfl"}),
            ),
            reference(
                "own",
                "Flames",
                json!({"official-set-code": "PFL", "release-date": "2025-11-14"}),
            ),
        ];
        let mut graph = ReferenceGraph::from_roots(vec![]);
        graph.add(held.into()).unwrap();
        let sets: Vec<_> = ["other", "more", "own"]
            .map(|id| Set::of(&graph, id).unwrap())
            .into();
        let mut card = Card {
            catalog_item_id: "cit_1".into(),
            language_code: "en".into(),
            set_code: Some("".into()),
            set_id: Some("own".into()),
            set_name: Some("flames".into()),
            product_line_id: None,
        };
        let told = set_of(&card, &sets);
        assert_eq!(told.set_codes, ["pfl", "me02"]);
        assert_eq!((told.set_size, told.release_year), (Some(94), Some(2025)));
        card.set_name = None;
        let told = set_of(&card, &sets);
        assert_eq!(told.set_codes, ["pfl"]);
        assert_eq!((told.set_size, told.release_year), (None, Some(2025)));
    }

    #[test]
    fn a_size_and_a_year_are_read_as_they_were_written() {
        let of = |attributes: Value| {
            let record = reference("a", "A", attributes);
            let set = Set {
                record: &record,
                name: "a".into(),
                product_line_id: None,
            };
            (set.size(), set.year())
        };
        assert_eq!(
            of(json!({"printed-card-count": 1.0, "card-count": 2})),
            (Some(1), None)
        );
        assert_eq!(
            of(json!({"printed-card-count": "1", "card-count": 2})),
            (Some(2), None)
        );
        for none in [json!(0), json!(-1), json!(0.5), json!(1e300), json!(true)] {
            assert_eq!(of(json!({"card-count": none})), (None, None));
        }
        assert_eq!(of(json!({"release-date": ["0000-1"]})), (None, Some(0)));
        for none in [
            json!("2025"),
            json!(" 2025-01"),
            json!("12025-1"),
            json!(null),
        ] {
            assert_eq!(of(json!({"release-date": none})), (None, None));
        }
        assert_eq!(of(json!("2025-01")), (None, None));
    }
}
