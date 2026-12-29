//! The categories a policy can be of, each with a label no other one has: `listRepricingCategories` of
//! `read-model/controls.ts` and `labelCategories` of `domain/category-labels.ts`. What is above a
//! category is Catalog's own.

use crate::{Row, text};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::Value;
use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    hash::Hash,
    sync::LazyLock,
    time::Duration,
};

const CATEGORIES: &str = "SELECT category.category_id AS id, category.name, category.status, \
        count(listing.listing_id)::integer AS \"listingCount\" \
    FROM pricing_catalog_category_inputs AS category \
    LEFT JOIN pricing_catalog_item_inputs AS catalog_item ON category.category_id = ANY(catalog_item.category_ids) \
    LEFT JOIN pricing_market_listing_inputs AS listing \
        ON listing.catalog_catalog_item_id = catalog_item.catalog_item_id \
        AND listing.seller_account_id = $1 AND listing.status <> 'withdrawn' \
    GROUP BY category.category_id";

/// `listCategoriesWithAncestors` of Catalog, which reads sixteen levels up.
const ANCESTRY: &str = "WITH RECURSIVE ancestry AS ( \
        SELECT category_id, name, parent_category_id, ARRAY[category_id] AS walked \
        FROM catalog_categories WHERE category_id = ANY($1::text[]) \
        UNION ALL \
        SELECT parent.category_id, parent.name, parent.parent_category_id, ancestry.walked || parent.category_id \
        FROM ancestry JOIN catalog_categories AS parent ON parent.category_id = ancestry.parent_category_id \
        WHERE parent.category_id <> ALL(ancestry.walked) AND cardinality(ancestry.walked) <= 16 \
    ) SELECT DISTINCT category_id AS id, name, parent_category_id AS parent FROM ancestry";

/// How long the list waits for Catalog to say where each category is.
const PATIENCE: Duration = Duration::from_secs(2);

/// A category as Catalog has it.
struct Node {
    name: String,
    parent: Option<String>,
}

type Nodes = HashMap<String, Node>;

/// `GET /account/repricing-policies/categories`
pub async fn all(db: &Pool, catalog: &Pool, account: &str) -> Result<Answer, Failed> {
    let categories = rows::all(db, CATEGORIES, &[Bind::Text(account)]).await?;
    let ids: Result<Vec<&str>, Failed> = categories.iter().map(|row| text(row, "id")).collect();
    let nodes = nodes(catalog, &ids?).await;
    labelled(categories, nodes.as_ref()).map(|told| Answer::ok(Value::Array(told)))
}

/// None when Catalog could not be asked, or did not answer in time.
async fn nodes(catalog: &Pool, ids: &[&str]) -> Option<Nodes> {
    if ids.is_empty() {
        return Some(Nodes::new());
    }
    let read = async {
        let rows = rows::all(catalog, ANCESTRY, &[Bind::Texts(ids)]).await?;
        let nodes = rows.iter().map(|row| {
            let node = Node {
                name: text(row, "name")?.into(),
                parent: row["parent"].as_str().map(str::to_owned),
            };
            Ok((text(row, "id")?.to_owned(), node))
        });
        nodes.collect::<Result<Nodes, Failed>>()
    };
    let read = tokio::time::timeout(PATIENCE, read).await;
    match read.unwrap_or_else(|_| Err(Failed("no answer in time".into()))) {
        Ok(nodes) => Some(nodes),
        Err(error) => {
            tracing::warn!(
                r#type = "pricing.repricing-categories.ancestry-read-failed",
                reason = %error,
                "Catalog did not say where the categories of a seller are."
            );
            None
        }
    }
}

struct Category {
    row: Row,
    id: String,
    name: String,
    /// The names above it, its game first.
    path: Vec<String>,
    label: String,
}

/// Without Catalog's answer each keeps its bare name. A number would look like an identity, and
/// stand for another category than the label read a moment before.
fn labelled(rows: Vec<Row>, nodes: Option<&Nodes>) -> Result<Vec<Value>, Failed> {
    let categories = rows.into_iter().map(|row| {
        let (id, name) = (text(&row, "id")?.to_owned(), text(&row, "name")?.to_owned());
        Ok(Category {
            path: nodes.map_or_else(Vec::new, |nodes| above(&id, nodes)),
            label: name.clone(),
            row,
            id,
            name,
        })
    });
    let mut categories = categories.collect::<Result<Vec<_>, Failed>>()?;
    if nodes.is_some() {
        tell_apart(&mut categories);
    }
    categories.sort_by(|left, right| {
        compared(&left.label, &right.label).then_with(|| by_id(left, right))
    });
    let told = categories.into_iter().map(|category| {
        let mut row = category.row;
        let path = nodes.map_or(Value::Null, |_| category.path.into());
        row.insert("path".into(), path);
        row.insert("label".into(), category.label.into());
        Value::Object(row)
    });
    Ok(told.collect())
}

/// A parent Catalog did not return, or one already passed, ends the walk.
fn above(id: &str, nodes: &Nodes) -> Vec<String> {
    let of = |id: &str| {
        let parent = nodes.get(id)?.parent.as_deref()?;
        nodes.get_key_value(parent)
    };
    let mut passed = HashSet::from([id]);
    let mut names = Vec::new();
    let mut parent = of(id);
    while let Some((id, node)) = parent.filter(|(id, _)| passed.insert(id)) {
        names.push(node.name.clone());
        parent = of(id);
    }
    names.reverse();
    names
}

/// The name alone when no other category has it, with its game when that is enough, and otherwise
/// with all that is above it. Labels that still read the same are numbered in the order of the ids.
fn tell_apart(categories: &mut [Category]) {
    let in_game = |it: &Category| (it.path.first().map(|game| words(game)), words(&it.name));
    let by_name = tally(categories.iter().map(|it| words(&it.name)));
    let by_game = tally(categories.iter().map(in_game));
    for category in &mut *categories {
        let beside = if by_name[&words(&category.name)] == 1 {
            0
        } else if by_game[&in_game(category)] == 1 {
            1
        } else {
            category.path.len()
        };
        let mut parts: Vec<&str> = category.path.iter().map(String::as_str).collect();
        parts.truncate(beside);
        let between = if parts.len() > 1 { " / " } else { " " };
        parts.push(&category.name);
        category.label = parts.join(between);
    }
    let by_label = tally(categories.iter().map(|it| words(&it.label)));
    let mut taken: HashSet<String> = by_label.keys().cloned().collect();
    let shared = categories.iter_mut();
    let mut shared: Vec<&mut Category> = shared
        .filter(|it| by_label[&words(&it.label)] != 1)
        .collect();
    shared.sort_by(|left, right| by_id(left, right));
    for category in shared {
        let mut number = 1;
        while !taken.insert(words(&format!("{} #{number}", category.label))) {
            number += 1;
        }
        category.label = format!("{} #{number}", category.label);
    }
}

/// A name as its words, so two that differ only in case or punctuation are one name.
fn words(name: &str) -> String {
    let name = name.to_lowercase();
    let words = name.split(|it: char| !it.is_alphabetic() && !it.is_numeric());
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    words.join(" ")
}

fn tally<T: Eq + Hash>(keys: impl Iterator<Item = T>) -> HashMap<T, usize> {
    let mut counts = HashMap::new();
    for key in keys {
        *counts.entry(key).or_default() += 1;
    }
    counts
}

/// As JavaScript compares two texts.
fn by_id(left: &Category, right: &Category) -> Ordering {
    left.id.encode_utf16().cmp(right.id.encode_utf16())
}

/// `localeCompare` in English.
pub fn compared(left: &str, right: &str) -> Ordering {
    static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
        Collator::try_new(locale!("en").into(), CollatorOptions::default())
            .expect("the collation is compiled in")
    });
    COLLATOR.compare(left, right)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Each is an id, a name and the id of its parent, if any.
    type Given<'a> = [&'a str; 3];

    fn told(listed: &[Given<'_>], above: Option<&[Given<'_>]>) -> Vec<(String, String)> {
        let rows = listed.iter().map(|[id, name, _]| {
            let row = json!({ "id": id, "name": name, "status": "active", "listingCount": 0 });
            row.as_object().unwrap().clone()
        });
        let nodes = above.map(|above| {
            let all = listed.iter().chain(above);
            let nodes = all.map(|&[id, name, parent]| {
                let node = Node {
                    name: name.into(),
                    parent: (!parent.is_empty()).then(|| parent.into()),
                };
                (id.to_owned(), node)
            });
            nodes.collect::<Nodes>()
        });
        let told = labelled(rows.collect(), nodes.as_ref()).unwrap();
        let told = told.into_iter().map(|row| {
            assert_eq!(row["path"].is_null(), above.is_none());
            let of = |name: &str| row[name].as_str().unwrap().to_owned();
            (of("id"), of("label"))
        });
        told.collect()
    }

    fn pairs(told: &[(String, String)]) -> Vec<(&str, &str)> {
        told.iter().map(|(id, label)| (&**id, &**label)).collect()
    }

    const GAMES: [Given<'static>; 4] = [
        ["p", "Pokemon TCG", ""],
        ["m", "Magic", ""],
        ["en", "English", "p"],
        ["ja", "Japanese", "p"],
    ];

    #[test]
    fn a_name_alone_is_enough_until_another_category_has_it() {
        let told = told(&[["1", "Singles", "p"], ["2", "Sealed", "p"]], Some(&GAMES));
        assert_eq!(pairs(&told), [("2", "Sealed"), ("1", "Singles")]);
    }

    #[test]
    fn a_shared_name_has_its_game_or_all_that_is_above_it() {
        let listed = [
            ["1", "Singles", "p"],
            ["2", "singles!", "m"],
            ["3", "Boxes", "en"],
            ["4", "Boxes", "ja"],
            ["5", "Boxes", "m"],
        ];
        let expected = [
            ("5", "Magic Boxes"),
            ("2", "Magic singles!"),
            ("3", "Pokemon TCG / English / Boxes"),
            ("4", "Pokemon TCG / Japanese / Boxes"),
            ("1", "Pokemon TCG Singles"),
        ];
        assert_eq!(pairs(&told(&listed, Some(&GAMES))), expected);
    }

    #[test]
    fn labels_that_still_read_the_same_are_numbered_by_id() {
        // The third has a number of its own, which is passed over.
        let listed = [
            ["b", "Pins", ""],
            ["a", "PINS", ""],
            ["c", "Pins 1", ""],
            ["d", "Pins", "gone"],
        ];
        let expected = [
            ("d", "Pins #4"),
            ("c", "Pins 1"),
            ("a", "PINS #2"),
            ("b", "Pins #3"),
        ];
        let mut told = told(&listed, Some(&[]));
        told.sort_by_key(|(id, _)| expected.iter().position(|(one, _)| one == id));
        assert_eq!(pairs(&told), expected);
    }

    #[test]
    fn a_walk_ends_where_it_began_and_above_a_parent_nobody_returned() {
        let of = |nodes: &[Given<'_>]| {
            let nodes = nodes.iter().map(|&[id, name, parent]| {
                let parent = (!parent.is_empty()).then(|| parent.to_owned());
                let name = name.to_owned();
                (id.to_owned(), Node { name, parent })
            });
            above("a", &nodes.collect())
        };
        assert_eq!(of(&[]), [""; 0]);
        assert_eq!(of(&[["a", "A", "a"]]), [""; 0]);
        assert_eq!(of(&[["a", "A", "b"], ["b", "B", "a"]]), ["B"]);
        let round = [["a", "A", "b"], ["b", "B", "c"], ["c", "C", "b"]];
        assert_eq!(of(&round), ["C", "B"]);
        assert_eq!(of(&[["a", "A", "b"], ["b", "B", "gone"]]), ["B"]);
    }

    #[test]
    fn without_catalog_each_keeps_its_name() {
        let listed = [
            ["2", "Singles", "p"],
            ["1", "Singles", "m"],
            ["3", "accessories", "m"],
        ];
        let expected = [("3", "accessories"), ("1", "Singles"), ("2", "Singles")];
        assert_eq!(pairs(&told(&listed, None)), expected);
    }

    #[test]
    fn a_name_is_its_words() {
        for (name, told) in [
            ("Pok\u{e9}mon  TCG", "pok\u{e9}mon tcg"),
            ("Booster-Boxes (2)", "booster boxes 2"),
            (
                "\u{30dd}\u{30b1}\u{30e2}\u{30f3}!",
                "\u{30dd}\u{30b1}\u{30e2}\u{30f3}",
            ),
            ("Set \u{2163} \u{bd}", "set \u{2173} \u{bd}"),
            ("#!", ""),
        ] {
            assert_eq!(words(name), told);
        }
    }
}
