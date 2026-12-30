//! How the marketplace names a category. Games name theirs alike ("Singles", "Sealed Products"), so
//! a name several categories share is shown with the game it belongs to, and with its whole path
//! when the game does not tell them apart either. The stored name never changes: this only says
//! what stands beside it.
use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use crate::api::{Category, SearchCategory};

/// A category above another.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Ancestor {
    pub category_id: String,
    pub name: String,
    /// Its page; `None` when the list of categories leaves it out, as it does a category with no
    /// items of its own.
    pub slug: Option<String>,
}

/// A category's name and what it takes to tell it from the others.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CategoryName {
    pub slug: String,
    pub name: String,
    /// The categories above it, its game first.
    pub ancestors: Vec<Ancestor>,
    /// How many of `ancestors`, from the game down, its name needs beside it.
    beside: usize,
}

impl CategoryName {
    /// The top category above it; `None` for a category that is not under another.
    pub fn game(&self) -> Option<&Ancestor> {
        self.ancestors.first()
    }

    /// What its name needs beside it: its game, or the whole path to it. `None` when no other
    /// category has the name.
    pub fn beside(&self) -> Option<String> {
        (self.beside > 0).then(|| joined(self.ancestors[..self.beside].iter().map(|a| a.name.as_str()), " / "))
    }

    /// Where it belongs, for a place with room to say so beside every category.
    pub fn place(&self) -> Option<String> {
        self.beside().or_else(|| self.game().map(|game| game.name.clone()))
    }

    /// What stands before the name on its line, when it needs anything: its game and a space, or
    /// the path to it.
    pub fn lead(&self) -> Option<String> {
        let between = if self.beside > 1 { " / " } else { " " };
        self.beside().map(|beside| beside + between)
    }

    /// The name in one line: "Pokemon TCG Singles" where the game tells it apart, the path where
    /// only that does, else the name alone.
    pub fn label(&self) -> String {
        self.lead().unwrap_or_default() + &self.name
    }

    /// The name after everything above it, whether or not another category has it: "Magic: The
    /// Gathering Singles".
    pub fn in_full(&self) -> String {
        joined(self.ancestors.iter().map(|a| a.name.as_str()).chain([self.name.as_str()]), " ")
    }

    /// What its name needs beside it where its game is already said: the path below the game.
    pub fn below_game(&self) -> Option<String> {
        (self.beside > 1).then(|| joined(self.ancestors[1..self.beside].iter().map(|a| a.name.as_str()), " / "))
    }

    /// The whole path, as schema.org writes a product's category.
    pub fn path(&self) -> String {
        joined(self.ancestors.iter().map(|a| a.name.as_str()).chain([self.name.as_str()]), " > ")
    }
}

fn joined<'a>(names: impl Iterator<Item = &'a str>, between: &str) -> String {
    names.collect::<Vec<_>>().join(between)
}

/// A category with its name told apart from the rest of its list.
#[derive(Clone, Debug)]
pub struct NamedCategory {
    pub category: SearchCategory,
    pub name: CategoryName,
}

/// A name as its words, so two that differ only in case, accents or punctuation are one name:
/// "pokemon tcg" is "Pok\u{e9}mon TCG".
fn words(name: &str) -> String {
    let lower = name.nfd().filter(|c| !is_combining_mark(*c)).collect::<String>().to_lowercase();
    lower.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ")
}

/// The categories above `category`, its game first. A parent the list leaves out is known only by
/// the name its child gives, and ends the walk; so does a parent already passed.
fn above<'a>(category: &'a SearchCategory, listed: &BTreeMap<&str, &'a SearchCategory>) -> Vec<Ancestor> {
    let mut passed = BTreeSet::from([category.category_id.as_str()]);
    let mut above = Vec::new();
    let mut at = category;
    while let Some(id) = at.parent_category_id.as_deref()
        && passed.insert(id)
    {
        if let Some(parent) = listed.get(id).copied() {
            above.push(Ancestor { category_id: id.to_owned(), name: parent.name.clone(), slug: Some(parent.slug.clone()) });
            at = parent;
        } else {
            above.extend(at.parent_category.as_ref().map(|parent| Ancestor {
                category_id: id.to_owned(),
                name: parent.name.clone(),
                slug: None,
            }));
            break;
        }
    }
    above.reverse();
    above
}

/// Every category of the marketplace's list with its name told apart.
pub fn named(categories: Vec<SearchCategory>) -> Vec<NamedCategory> {
    let paths: Vec<Vec<Ancestor>> = {
        let listed = categories.iter().map(|c| (c.category_id.as_str(), c)).collect();
        categories.iter().map(|c| above(c, &listed)).collect()
    };
    let in_game =
        |category: &SearchCategory, path: &[Ancestor]| (path.first().map(|game| words(&game.name)), words(&category.name));
    let mut by_name: BTreeMap<String, usize> = BTreeMap::new();
    let mut by_game: BTreeMap<(Option<String>, String), usize> = BTreeMap::new();
    for (category, path) in categories.iter().zip(&paths) {
        *by_name.entry(words(&category.name)).or_default() += 1;
        *by_game.entry(in_game(category, path)).or_default() += 1;
    }
    categories
        .into_iter()
        .zip(paths)
        .map(|(category, ancestors)| {
            let beside = if by_name[&words(&category.name)] == 1 {
                0
            } else if by_game[&in_game(&category, &ancestors)] == 1 {
                ancestors.len().min(1)
            } else {
                ancestors.len()
            };
            let name = CategoryName { slug: category.slug.clone(), name: category.name.clone(), ancestors, beside };
            NamedCategory { category, name }
        })
        .collect()
}

/// An item's categories, each once, named as `listed` tells them apart. One the list does not
/// have, or any when the list could not be read, keeps its name alone.
pub fn of_item(categories: &[Category], listed: &[NamedCategory]) -> Vec<CategoryName> {
    let mut seen = BTreeSet::new();
    categories
        .iter()
        .filter(|c| seen.insert(c.category_id.as_str()))
        .map(|c| match listed.iter().find(|l| l.category.category_id == c.category_id) {
            Some(listed) => listed.name.clone(),
            None => CategoryName { slug: c.slug.clone(), name: c.name.clone(), ancestors: Vec::new(), beside: 0 },
        })
        .collect()
}

/// What an address that does not use a category's slug asked for.
#[derive(Debug, PartialEq, Eq)]
pub enum Asked<'a> {
    /// One category, by its slug.
    One(&'a str),
    /// A name several categories have, as it is written.
    Several(&'a str),
    Unknown,
}

/// The category `asked` names by its id, its name or its key. A name several categories share is
/// none of them, even where it is also one's key, so a typed "singles" never picks a game.
pub fn asked<'a>(listed: &'a [NamedCategory], asked: &str) -> Asked<'a> {
    if let Some(one) = listed.iter().find(|l| l.category.category_id == asked || l.category.slug == asked) {
        return Asked::One(&one.category.slug);
    }
    match *sharing(listed, asked) {
        [] => listed
            .iter()
            .find(|l| l.category.key.as_deref() == Some(asked))
            .map_or(Asked::Unknown, |one| Asked::One(&one.category.slug)),
        [one] => Asked::One(&one.category.slug),
        [first, ..] => Asked::Several(&first.category.name),
    }
}

/// The categories called `name`.
pub fn sharing<'a>(listed: &'a [NamedCategory], name: &str) -> Vec<&'a NamedCategory> {
    let wanted = words(name);
    listed.iter().filter(|l| !wanted.is_empty() && words(&l.category.name) == wanted).collect()
}

/// A game and the categories under it, for a list that groups them.
#[derive(Debug)]
pub struct Game<'a> {
    pub id: &'a str,
    pub name: &'a str,
    /// The game's own category, when the list has it.
    pub category: Option<&'a NamedCategory>,
    /// Those under it, each after the one it is under.
    pub under: Vec<&'a NamedCategory>,
}

impl Game<'_> {
    fn items(&self) -> u64 {
        self.category.iter().chain(&self.under).map(|c| c.category.item_count).sum()
    }
}

/// The categories by game, the game with the most items first. A category under no other, with
/// none under it, is a game with nothing under it.
pub fn by_game(listed: &[NamedCategory]) -> Vec<Game<'_>> {
    let place: BTreeMap<&str, usize> = listed.iter().enumerate().map(|(n, l)| (l.category.category_id.as_str(), n)).collect();
    // The way down to a category as places in the list, so it sorts after what it is under.
    let way = |l: &'_ NamedCategory| -> Vec<usize> {
        let above = l.name.ancestors.iter().map(|a| place.get(a.category_id.as_str()).copied().unwrap_or(listed.len()));
        above.chain([place[l.category.category_id.as_str()]]).collect()
    };
    let mut games: Vec<Game<'_>> = Vec::new();
    for l in listed {
        let (id, name) = match l.name.game() {
            Some(game) => (game.category_id.as_str(), game.name.as_str()),
            None => (l.category.category_id.as_str(), l.category.name.as_str()),
        };
        let at = games.iter().position(|game| game.id == id).unwrap_or_else(|| {
            games.push(Game { id, name, category: None, under: Vec::new() });
            games.len() - 1
        });
        let game = &mut games[at];
        if l.name.ancestors.is_empty() { game.category = Some(l) } else { game.under.push(l) }
    }
    for game in &mut games {
        game.under.sort_by_key(|l| way(l));
    }
    games.sort_by_key(|game| std::cmp::Reverse(game.items()));
    games
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::ParentCategory;

    /// A category of the list: its id, which its slug follows, its name, and its parent's id and name.
    fn category(id: &str, name: &str, parent: Option<(&str, &str)>) -> SearchCategory {
        SearchCategory {
            category_id: id.to_owned(),
            slug: format!("{id}-slug"),
            name: name.to_owned(),
            key: Some(format!("{id}-key")),
            description: None,
            item_count: 1,
            display_order: 0,
            parent_category_id: parent.map(|(id, _)| id.to_owned()),
            parent_category: parent.map(|(_, name)| ParentCategory { name: name.to_owned() }),
        }
    }

    fn labels(listed: &[NamedCategory]) -> Vec<String> {
        listed.iter().map(|l| l.name.label()).collect()
    }

    const POKEMON: Option<(&str, &str)> = Some(("pokemon", "Pokemon TCG"));
    const MAGIC: Option<(&str, &str)> = Some(("magic", "Magic: The Gathering"));

    #[test]
    fn a_name_no_other_category_has_stands_alone() {
        let listed = named(vec![category("pokemon", "Pokemon TCG", None), category("singles", "Singles", POKEMON)]);
        assert_eq!(labels(&listed), ["Pokemon TCG", "Singles"]);
        assert_eq!(listed[1].name.beside(), None);
        // A card with room still says where it belongs.
        assert_eq!(listed[1].name.place().as_deref(), Some("Pokemon TCG"));
        assert_eq!(listed[0].name.place(), None);
        assert_eq!(listed[1].name.path(), "Pokemon TCG > Singles");
        assert_eq!((listed[0].name.in_full(), listed[1].name.in_full()), ("Pokemon TCG".into(), "Pokemon TCG Singles".into()));
    }

    #[test]
    fn a_name_in_two_games_is_shown_with_its_game() {
        let listed = named(vec![
            category("pokemon", "Pokemon TCG", None),
            category("p-singles", "Singles", POKEMON),
            category("magic", "Magic: The Gathering", None),
            category("m-singles", "singles", MAGIC),
        ]);
        assert_eq!(
            labels(&listed),
            ["Pokemon TCG", "Pokemon TCG Singles", "Magic: The Gathering", "Magic: The Gathering singles"]
        );
        assert_eq!(listed[1].name.beside().as_deref(), Some("Pokemon TCG"));
        assert_eq!(listed[1].name.name, "Singles", "the stored name is as it was");
    }

    #[test]
    fn the_same_name_and_parent_name_in_two_games_is_shown_with_its_game() {
        let listed = named(vec![
            category("pokemon", "Pokemon TCG", None),
            category("p-sealed", "Sealed Products", POKEMON),
            category("p-boxes", "Booster Boxes", Some(("p-sealed", "Sealed Products"))),
            category("magic", "Magic: The Gathering", None),
            category("m-sealed", "Sealed Products", MAGIC),
            category("m-boxes", "Booster Boxes", Some(("m-sealed", "Sealed Products"))),
        ]);
        assert_eq!(listed[2].name.label(), "Pokemon TCG Booster Boxes");
        assert_eq!(listed[5].name.label(), "Magic: The Gathering Booster Boxes");
        assert_eq!(listed[5].name.path(), "Magic: The Gathering > Sealed Products > Booster Boxes");
    }

    #[test]
    fn a_name_twice_in_one_game_is_shown_with_its_whole_path() {
        let listed = named(vec![
            category("pokemon", "Pokemon TCG", None),
            category("english", "English", POKEMON),
            category("japanese", "Japanese", POKEMON),
            category("e-boxes", "Booster Boxes", Some(("english", "English"))),
            category("j-boxes", "Booster Boxes", Some(("japanese", "Japanese"))),
        ]);
        assert_eq!(listed[3].name.label(), "Pokemon TCG / English / Booster Boxes");
        assert_eq!(listed[3].name.in_full(), "Pokemon TCG English Booster Boxes");
        assert_eq!(listed[4].name.beside().as_deref(), Some("Pokemon TCG / Japanese"));
        assert_eq!(listed[4].name.below_game().as_deref(), Some("Japanese"));
    }

    /// The API leaves out a category with no items of its own, and each child still names it.
    #[test]
    fn a_parent_the_list_leaves_out_is_named_by_its_child() {
        let listed = named(vec![
            category("p-singles", "Singles", POKEMON),
            category("m-singles", "Singles", MAGIC),
            // Nothing says what this one is under.
            SearchCategory { parent_category: None, ..category("lost", "Singles", Some(("gone", ""))) },
        ]);
        assert_eq!(labels(&listed), ["Pokemon TCG Singles", "Magic: The Gathering Singles", "Singles"]);
        assert_eq!(listed[0].name.game().and_then(|game| game.slug.as_deref()), None, "it has no page to link to");
    }

    #[test]
    fn categories_under_each_other_end_the_walk() {
        let listed = named(vec![
            category("a", "Singles", Some(("b", "Boxes"))),
            category("b", "Boxes", Some(("a", "Singles"))),
            category("c", "Singles", Some(("c", "Singles"))),
        ]);
        assert_eq!(labels(&listed), ["Boxes Singles", "Boxes", "Singles"]);
        assert_eq!(by_game(&listed).len(), 3);
    }

    #[test]
    fn an_items_categories_are_named_once_each_and_alone_without_the_list() {
        let item =
            |id: &str, name: &str| Category { category_id: id.to_owned(), slug: format!("{id}-slug"), name: name.to_owned() };
        let on_item = [item("p-singles", "Singles"), item("p-singles", "Singles"), item("new", "New")];
        let listed = named(vec![category("p-singles", "Singles", POKEMON), category("m-singles", "Singles", MAGIC)]);
        let names = |listed: &[NamedCategory]| of_item(&on_item, listed).iter().map(CategoryName::label).collect::<Vec<_>>();
        assert_eq!(names(&listed), ["Pokemon TCG Singles", "New"]);
        assert_eq!(names(&[]), ["Singles", "New"]);
    }

    #[test]
    fn a_shared_name_is_none_of_its_categories() {
        let mut listed = vec![
            category("pokemon", "Pokemon TCG", None),
            category("p-singles", "Singles", POKEMON),
            category("m-singles", "Singles", MAGIC),
            category("p-sealed", "Sealed Products", POKEMON),
        ];
        // Catalog's first game took the plain key.
        listed[1].key = Some("singles".to_owned());
        let listed = named(listed);
        for typed in ["Singles", "singles", " SINGLES "] {
            assert_eq!(asked(&listed, typed), Asked::Several("Singles"), "{typed}");
        }
        for (typed, slug) in [
            ("m-singles", "m-singles-slug"),
            ("m-singles-slug", "m-singles-slug"),
            ("m-singles-key", "m-singles-slug"),
            ("pokemon-tcg", "pokemon-slug"),
            ("sealed products", "p-sealed-slug"),
        ] {
            assert_eq!(asked(&listed, typed), Asked::One(slug), "{typed}");
        }
        for typed in ["", "?", "Boosters"] {
            assert_eq!(asked(&listed, typed), Asked::Unknown, "{typed:?}");
        }
    }

    #[test]
    fn a_name_is_found_without_its_accents() {
        let listed = named(vec![category("pokemon", "Pok\u{e9}mon TCG", None), category("singles", "Singles", None)]);
        for typed in ["pokemon tcg", "Pok\u{e9}mon TCG", "Poke\u{301}mon-TCG"] {
            assert_eq!(asked(&listed, typed), Asked::One("pokemon-slug"), "{typed}");
        }
    }

    #[test]
    fn games_are_listed_by_their_items_with_each_category_after_its_parent() {
        let mut list = vec![
            category("p-packs", "Booster Packs", Some(("p-sealed", "Sealed Products"))),
            category("m-singles", "Singles", MAGIC),
            category("p-singles", "Singles", POKEMON),
            category("pokemon", "Pokemon TCG", None),
            category("p-sealed", "Sealed Products", POKEMON),
            category("supplies", "Supplies", None),
        ];
        list[2].item_count = 40;
        list[1].item_count = 6;
        let listed = named(list);
        let games: Vec<(&str, bool, Vec<&str>)> = by_game(&listed)
            .iter()
            .map(|g| (g.name, g.category.is_some(), g.under.iter().map(|l| l.category.category_id.as_str()).collect()))
            .collect();
        assert_eq!(
            games,
            [
                ("Pokemon TCG", true, vec!["p-singles", "p-sealed", "p-packs"]),
                ("Magic: The Gathering", false, vec!["m-singles"]),
                ("Supplies", true, vec![]),
            ]
        );
    }
}
