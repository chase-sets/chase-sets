//! Which Item each card of a set is: `matchCardProducts` of `card-product-matching.ts`. A card that fits no
//! printing, or that shares one with another card its name does not settle, is left out and named.

use chase_sets_projection_runner::js;
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategoryGroup, UnicodeGeneralCategory};

/// A card as TCGplayer lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Card {
    pub id: i32,
    pub name: String,
    pub number: Option<String>,
    pub rarity: Option<String>,
}

/// A printing the Catalog holds as an Item, as its own card source identifies it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Printing {
    pub item: String,
    pub name: String,
    pub number: String,
    /// The rarity of a Yu-Gi-Oh! card, or the art of a One Piece card that is not its ordinary one.
    pub variant: Option<String>,
}

/// A key that TCGplayer's card has here, and the Item that has it: `product:1`, or `product:1:foil` where
/// another printing has the plain one.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Reference {
    pub key: String,
    pub item: String,
}

impl Reference {
    /// The product the key is of, as it is written there.
    pub fn product(&self) -> &str {
        product(&self.key)
    }
}

pub fn product(key: &str) -> &str {
    key.split(':').nth(1).unwrap_or_default()
}

/// The key an Item is to have of a card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Match {
    /// Its place among the cards.
    pub card: usize,
    pub item: String,
    pub key: String,
}

/// The references there are: the cards each Item has, and the Item each card is on.
#[derive(Debug, Default)]
pub struct Linked {
    pub cards: HashMap<String, HashSet<i32>>,
    pub items: HashMap<i32, String>,
}

/// By their places among the cards and the printings.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Found {
    pub matches: Vec<(usize, usize)>,
    pub left_out: Vec<(usize, &'static str)>,
}

pub const AMBIGUOUS: &str = "marketplace-product-ambiguous";

/// The arts a One Piece card can have besides its ordinary one, by the mark TCGplayer gives each.
const ARTS: [(&str, &str); 5] = [
    ("alternate art", "altArt"),
    ("parallel", "altArt"),
    ("box topper", "altArt"),
    ("sp", "specialAltArt"),
    ("manga", "mangaAltArt"),
];
/// The later one counts where a name has two.
const ORDER: [&str; 3] = ["altArt", "specialAltArt", "mangaAltArt"];

/// What a card's name says of the printing it is.
struct Version {
    variant: Option<String>,
    name: String,
}

pub fn matched(game: &str, cards: &[Card], printings: &[Printing], linked: &Linked) -> Found {
    let mut found = Found::default();
    let by_key = grouped(
        printings
            .iter()
            .map(|one| key(&one.number, one.variant.as_deref())),
    );
    let by_number = grouped(printings.iter().map(|one| printed(&one.number)));

    let mut versions: Vec<(usize, String)> = Vec::new();
    let mut keys = Vec::new();
    for (place, card) in cards.iter().enumerate() {
        let Some(number) = &card.number else {
            found.left_out.push((place, "card-number-missing"));
            continue;
        };
        let version = match game {
            "one-piece" => {
                let number = printed(number);
                let own = by_number.of(&number).iter();
                let names = own.map(|one| plain(&printings[*one].name)).collect();
                one_piece(card, &number, &names)
            }
            _ => yugioh(card),
        };
        let Some(Version { variant, name }) = version else {
            found.left_out.push((place, "card-version-unknown"));
            continue;
        };
        keys.push(key(number, variant.as_deref()));
        versions.push((place, name));
    }

    let mut matches: Vec<(usize, usize)> = Vec::new();
    for (key, group) in &grouped(keys.into_iter()).0 {
        let group: Vec<&(usize, String)> = group.iter().map(|at| &versions[*at]).collect();
        let of_key = by_key.of(key);
        let &[printing] = of_key else {
            let code = match of_key {
                [] => "catalog-item-missing",
                _ => "catalog-item-ambiguous",
            };
            found.left_out.extend(group.iter().map(|one| (one.0, code)));
            continue;
        };
        let none = HashSet::new();
        let item = &printings[printing].item;
        let own = linked.cards.get(item).unwrap_or(&none);
        let id = |one: &&&(usize, String)| cards[one.0].id;
        let name = plain(&printings[printing].name);
        let mut named = group.iter().filter(|one| one.1 == name);
        let chosen = group
            .iter()
            .find(|one| own.contains(&id(one)))
            .or(match group.as_slice() {
                [_] => group.first(),
                _ => named.next().filter(|_| named.next().is_none()),
            });
        let Some((chosen, _)) = chosen else {
            let all = group.iter().map(|one| (one.0, AMBIGUOUS));
            found.left_out.extend(all);
            continue;
        };
        let others = group.iter().filter(|one| one.0 != *chosen);
        found.left_out.extend(others.map(|one| (one.0, AMBIGUOUS)));
        let id = cards[*chosen].id;
        if linked.items.get(&id).is_some_and(|holder| holder != item) {
            let code = "marketplace-product-on-another-item";
            found.left_out.push((*chosen, code));
        } else if !own.is_empty() && !own.contains(&id) {
            let code = "catalog-item-has-another-product";
            found.left_out.push((*chosen, code));
        } else {
            matches.push((*chosen, printing));
        }
    }

    // Two printings can be one Item. It takes one card, and nothing here says which.
    let by_item = grouped(matches.iter().map(|one| printings[one.1].item.clone()));
    for one in matches {
        match by_item.of(&printings[one.1].item) {
            [_] => found.matches.push(one),
            _ => found.left_out.push((one.0, AMBIGUOUS)),
        }
    }
    found
}

/// Places by what they have in common, in the order each was first met.
pub struct Groups(pub Vec<(String, Vec<usize>)>, HashMap<String, usize>);

impl Groups {
    pub fn of(&self, key: &str) -> &[usize] {
        self.1.get(key).map_or(&[], |at| &self.0[*at].1)
    }
}

pub fn grouped(keys: impl Iterator<Item = String>) -> Groups {
    let mut groups = Groups(Vec::new(), HashMap::new());
    for (place, key) in keys.enumerate() {
        let Groups(all, at) = &mut groups;
        let at = *at.entry(key.clone()).or_insert_with(|| {
            all.push((key, Vec::new()));
            all.len() - 1
        });
        all[at].1.push(place);
    }
    groups
}

fn key(number: &str, variant: Option<&str>) -> String {
    format!("{}|{}", printed(number), variant.unwrap_or_default())
}

fn printed(number: &str) -> String {
    js::trim(number).to_uppercase()
}

/// Case and punctuation differ by source.
pub fn plain(text: &str) -> String {
    let lower = text.nfkd().collect::<String>().to_lowercase();
    let is_told = |one: &char| {
        let group = one.general_category_group();
        matches!(
            group,
            GeneralCategoryGroup::Letter | GeneralCategoryGroup::Number
        )
    };
    lower.chars().filter(is_told).collect()
}

/// The art a One Piece card's name says it has. None for a name that says something this does not know,
/// unless the Catalog calls a card of this number so.
fn one_piece(card: &Card, number: &str, names: &HashSet<String>) -> Option<Version> {
    let short = number.rsplit('-').next().unwrap_or(number);
    let mut art: Option<usize> = None;
    let mut is_unknown = false;
    let name = without_marks(&without_number(&card.name, number), |text| {
        let words: Vec<&str> = text.split_whitespace().collect();
        let value = words.join(" ").to_lowercase();
        if value.to_uppercase() == number || value == short {
            return true;
        }
        let Some((_, next)) = ARTS.iter().find(|(mark, _)| *mark == value) else {
            is_unknown = true;
            return false;
        };
        art = art.max(ORDER.iter().position(|one| one == next));
        true
    });
    let name = plain(&name);
    // An unknown mark may be part of the card's own name, as in "Mr.2.Bon.Kurei(Bentham)".
    (!is_unknown || names.contains(&name)).then(|| Version {
        variant: art.map(|art| ORDER[art].to_owned()),
        name,
    })
}

/// Yu-Gi-Oh! prints one card in several rarities under one number, so the rarity names the printing.
fn yugioh(card: &Card) -> Option<Version> {
    let rarity = card.rarity.as_ref()?;
    let told = plain(rarity);
    let lower = js::trim(rarity).to_lowercase();
    let parts = lower.split(|one: char| !one.is_ascii_lowercase() && !one.is_ascii_digit());
    let parts: Vec<&str> = parts.filter(|part| !part.is_empty()).collect();
    let variant = match parts.join("-") {
        short if short == "common-short-print" => "common".to_owned(),
        variant => variant,
    };
    let name = plain(&without_marks(&card.name, |text| plain(text) == told));
    Some(Version {
        variant: Some(variant),
        name,
    })
}

/// A name without those of its `(...)` that say what is known otherwise.
fn without_marks(name: &str, mut is_known: impl FnMut(&str) -> bool) -> String {
    let (mut kept, mut rest) = (String::new(), name);
    while let Some(at) = rest.find('(') {
        let (before, mark) = rest.split_at(at);
        kept.push_str(before);
        let inner = &mark[1..];
        let end = inner.find(['(', ')']);
        let end = end.filter(|end| inner[*end..].starts_with(')'));
        match end {
            Some(end) => {
                if !is_known(&inner[..end]) {
                    kept.push_str(&mark[..end + 2]);
                }
                rest = &inner[end + 1..];
            }
            None => {
                kept.push('(');
                rest = inner;
            }
        }
    }
    kept + rest
}

/// A name without the first ` - ` its number follows, in any case, before a space or the end.
fn without_number(name: &str, number: &str) -> String {
    let name: Vec<char> = name.chars().collect();
    let number: Vec<char> = number.chars().collect();
    let begins = |at: usize| {
        let (Some(dash), Some(own)) = (
            name.get(at..at + 3),
            name.get(at + 3..at + 3 + number.len()),
        ) else {
            return false;
        };
        dash[0].is_whitespace()
            && dash[1] == '-'
            && dash[2].is_whitespace()
            && own.iter().zip(&number).all(|(a, b)| same(*a, *b))
            && name
                .get(at + 3 + number.len())
                .is_none_or(|next| next.is_whitespace())
    };
    match (0..name.len()).find(|at| begins(*at)) {
        Some(at) => {
            let rest = &name[at + 3 + number.len()..];
            name[..at].iter().chain(rest).collect()
        }
        None => name.into_iter().collect(),
    }
}

/// Whether two letters are the same to a pattern that ignores case but not what Unicode adds to that.
fn same(a: char, b: char) -> bool {
    let of = |one: char| {
        let mut upper = one.to_uppercase();
        let first = upper.next().filter(|_| upper.next().is_none());
        let is_apart = |upper: &char| one.len_utf16() > 1 || !one.is_ascii() && upper.is_ascii();
        first.filter(|upper| !is_apart(upper)).unwrap_or(one)
    };
    of(a) == of(b)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(id: i32, name: &str, number: &str, rarity: &str) -> Card {
        let some = |text: &str| Some(text.to_owned()).filter(|text| !text.is_empty());
        Card {
            id,
            name: name.into(),
            number: some(number),
            rarity: some(rarity),
        }
    }

    fn printing(item: &str, name: &str, number: &str, variant: Option<&str>) -> Printing {
        Printing {
            item: item.into(),
            name: name.into(),
            number: number.into(),
            variant: variant.map(str::to_owned),
        }
    }

    fn linked(of: &[(&str, i32)]) -> Linked {
        let mut linked = Linked::default();
        for (item, id) in of {
            let cards = linked.cards.entry((*item).to_owned()).or_default();
            cards.insert(*id);
            linked.items.insert(*id, (*item).to_owned());
        }
        linked
    }

    #[test]
    fn a_one_piece_card_is_known_by_its_number_and_its_art() {
        let printings = [
            printing("usual", "Yamato", "OP01-121", None),
            printing("art", "Yamato", "OP01-121", Some("altArt")),
            printing("manga", "Yamato", "OP01-121", Some("mangaAltArt")),
            printing("kurei", "Mr.2.Bon.Kurei(Bentham)", "OP01-070", None),
        ];
        let cards = [
            card(1, "Yamato - op01-121", "op01-121", ""),
            card(2, "Yamato (121) (Alternate  Art)", "OP01-121", ""),
            card(3, "Yamato (Manga) (Parallel)", " OP01-121", ""),
            card(4, "Mr. 2. Bon Kurei (Bentham)", "OP01-070", ""),
            card(5, "Yamato (Promo)", "OP01-121", ""),
            card(6, "Yamato", "", ""),
            card(7, "Nami (SP)", "OP01-016", ""),
        ];
        let found = matched("one-piece", &cards, &printings, &Linked::default());
        assert_eq!(found.matches, [(0, 0), (1, 1), (2, 2), (3, 3)]);
        let expected = [
            (4, "card-version-unknown"),
            (5, "card-number-missing"),
            (6, "catalog-item-missing"),
        ];
        assert_eq!(found.left_out, expected);
    }

    #[test]
    fn a_yugioh_card_is_known_by_its_number_and_its_rarity() {
        let printings = [
            printing("common", "Dark Magician", "ABC-EN001", Some("common")),
            printing("ultra", "Dark Magician", "ABC-EN001", Some("ultra-rare")),
        ];
        let cards = [
            card(1, "Dark Magician", "ABC-EN001", "Common / Short Print"),
            card(
                2,
                "Dark Magician (Ultra Rare)",
                "abc-en001",
                " Ultra Rare! ",
            ),
            card(3, "Dark Magician", "ABC-EN001", ""),
        ];
        let found = matched("yugioh", &cards, &printings, &Linked::default());
        assert_eq!(found.matches, [(0, 0), (1, 1)]);
        assert_eq!(found.left_out, [(2, "card-version-unknown")]);
    }

    #[test]
    fn of_cards_that_share_a_printing_one_is_chosen_or_none() {
        let printings = [printing("item", "Name", "N-1", Some("rare"))];
        let cards = [
            card(1, "Name", "N-1", "Rare"),
            card(2, "Other", "N-1", "Rare"),
        ];
        let of =
            |cards: &[Card], of: &[(&str, i32)]| matched("yugioh", cards, &printings, &linked(of));
        let named = of(&cards, &[]);
        assert_eq!(
            (named.matches, named.left_out),
            (vec![(0, 0)], vec![(1, AMBIGUOUS)])
        );
        let held = of(&cards, &[("item", 2)]);
        assert_eq!(
            (held.matches, held.left_out),
            (vec![(1, 0)], vec![(0, AMBIGUOUS)])
        );
        let same = of(&[cards[0].clone(), card(3, "name!", "N-1", "Rare")], &[]);
        assert_eq!(same.left_out, [(0, AMBIGUOUS), (1, AMBIGUOUS)]);
        let other = of(&cards[..1], &[("item", 9)]);
        assert_eq!(other.left_out, [(0, "catalog-item-has-another-product")]);
        let elsewhere = of(&cards[..1], &[("another", 1)]);
        assert_eq!(
            elsewhere.left_out,
            [(0, "marketplace-product-on-another-item")]
        );
    }

    #[test]
    fn an_item_takes_one_card_and_a_card_one_item() {
        let twice = [
            printing("item", "A", "N-1", Some("rare")),
            printing("item", "B", "N-2", Some("rare")),
            printing("one", "C", "N-3", Some("rare")),
            printing("two", "C", "N-3", Some("rare")),
        ];
        let cards = [
            card(1, "A", "N-1", "Rare"),
            card(2, "B", "N-2", "Rare"),
            card(3, "C", "N-3", "Rare"),
        ];
        let found = matched("yugioh", &cards, &twice, &Linked::default());
        assert_eq!(found.matches, []);
        let expected = [
            (2, "catalog-item-ambiguous"),
            (0, AMBIGUOUS),
            (1, AMBIGUOUS),
        ];
        assert_eq!(found.left_out, expected);
    }

    #[test]
    fn marks_and_numbers_are_taken_out_as_the_patterns_do() {
        let known = |text: &str| text == "a";
        assert_eq!(without_marks("x (a) (b)((a)(", known), "x  (b)((");
        assert_eq!(without_marks("x )(a", known), "x )(a");
        assert_eq!(without_number("N - a-1 (x) - A-1", "A-1"), "N (x) - A-1");
        assert_eq!(without_number("N - A-12", "A-1"), "N - A-12");
        assert_eq!(without_number("N -A-1", "A-1"), "N -A-1");
        assert!(same('\u{e9}', '\u{c9}'));
        assert!(!same('\u{17f}', 'S'));
        assert!(!same('\u{df}', 'S'));
    }
}
