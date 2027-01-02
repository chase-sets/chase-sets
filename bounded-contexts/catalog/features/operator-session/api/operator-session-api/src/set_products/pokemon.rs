//! Which Items the cards of a Pokemon set are: `matchPokemonCardProducts` of
//! `pokemon-card-product-matching.ts`. Their own source names TCGplayer's product of most cards, and each
//! finish of a card is an Item of its own, so a card is known by its number and its name. An Item that has
//! a product keeps it, and a card that cannot be told from another one is left out and named.

use super::cards::{AMBIGUOUS, Card, Match, Printing, Reference, grouped, plain};
use chase_sets_projection_runner::js;
use std::collections::HashSet;

/// A finish a source knows, whether or not it has an Item yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finish {
    pub number: String,
    pub variant: Option<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Found {
    pub matches: Vec<Match>,
    /// By their places among the cards.
    pub left_out: Vec<(usize, &'static str)>,
}

/// The finishes one product can have, in the order the card source lists them. The first that a card has
/// keeps the plain key, and each other one has the key of its printing.
const FINISHES: [(&str, Option<&str>); 4] = [
    ("standard", None),
    ("holofoil", Some("foil")),
    (FIRST_EDITION, Some("1st-edition")),
    ("reverse-holo", Some("reverse-holofoil")),
];
const FIRST_EDITION: &str = "1st-edition";

/// A pattern that is sold as a product of its own.
const PATTERNS: [(&str, &str); 2] = [
    ("poke ball pattern", "poke-ball"),
    ("master ball pattern", "master-ball"),
];

/// Marks that describe the card with this number and tell it from no other.
const DESCRIBING: [&str; 10] = [
    "full art",
    "alternate full art",
    "texture full art",
    "full art promo",
    "alternate art secret",
    "secret",
    "secret rare",
    "prime",
    "shiny",
    "team plasma",
];

const NAME_DIFFERS: &str = "card-name-differs";
const ELSEWHERE: &str = "marketplace-product-on-another-item";

/// What a card's name says it is.
#[derive(Debug, PartialEq, Eq)]
enum Read {
    Card {
        name: String,
        pattern: Option<&'static str>,
    },
    /// One of the finishes, sold by itself.
    Separate,
    /// It has a mark this does not know: a stamp or the print of an event.
    Unknown,
}

/// A card that could be read.
struct Known {
    place: usize,
    number: String,
    name: String,
    pattern: Option<&'static str>,
}

pub fn matched(
    cards: &[Card],
    printings: &[Printing],
    known: &[Finish],
    references: &[Reference],
) -> Found {
    let mut found = Found::default();
    let names: Vec<String> = printings.iter().map(|one| plain(&one.name)).collect();
    let by_number = grouped(printings.iter().map(|one| number(&one.number)));
    let waiting = grouped(known.iter().map(|one| number(&one.number)));
    let of_item = grouped(references.iter().map(|one| one.item.clone()));
    let of_product = grouped(references.iter().map(|one| one.product().to_owned()));

    let mut read = Vec::new();
    // The numbers of which a finish is a product of its own.
    let mut split = HashSet::new();
    for (place, card) in cards.iter().enumerate() {
        let number = card.number.as_deref().map(number).unwrap_or_default();
        if number.is_empty() {
            found.left_out.push((place, "card-number-missing"));
            continue;
        }
        let own = by_number.of(&number).iter();
        let own: HashSet<&str> = own.map(|at| names[*at].as_str()).collect();
        match read_card(&card.name, &number, &own) {
            Read::Card { name, pattern } => read.push(Known {
                place,
                number,
                name,
                pattern,
            }),
            other => {
                found.left_out.push((place, "card-version-unknown"));
                if other == Read::Separate {
                    split.insert(number);
                }
            }
        }
    }

    let groups = grouped(
        read.iter()
            .map(|one| format!("{}|{}", one.number, one.pattern.unwrap_or_default())),
    );
    for (_, group) in &groups.0 {
        let group: Vec<&Known> = group.iter().map(|at| &read[*at]).collect();
        let Known {
            number, pattern, ..
        } = group[0];
        let pattern = *pattern;
        let at_number = by_number.of(number);
        // The finishes there are, also those that wait for their Item.
        let there: Vec<&str> = at_number
            .iter()
            .map(|at| &printings[*at].variant)
            .chain(waiting.of(number).iter().map(|at| &known[*at].variant))
            .filter_map(Option::as_deref)
            .collect();
        // A first edition beside a shadowless print is that print's, which is of a set of its own.
        let is_shadowless = there.iter().any(|one| one.starts_with("shadowless"));
        let finishes: Vec<(&str, Option<&str>)> = match pattern {
            Some(pattern) => vec![(pattern, None)],
            None => FINISHES
                .into_iter()
                .filter(|(finish, _)| !(is_shadowless && *finish == FIRST_EDITION))
                .collect(),
        };
        let of_finish = |finish: &str| -> Vec<usize> {
            let all = at_number.iter().copied();
            all.filter(|at| printings[*at].variant.as_deref() == Some(finish))
                .collect()
        };
        let items: Vec<Vec<usize>> = finishes.iter().map(|one| of_finish(one.0)).collect();
        let item = |at: &usize| printings[*at].item.as_str();
        let present: Vec<usize> = items.iter().flatten().copied().collect();
        let is_twice = |same: &Vec<usize>| same.iter().any(|at| item(at) != item(&same[0]));
        let code = match present.as_slice() {
            [] => Some("catalog-item-missing"),
            _ if items.iter().any(is_twice) => Some("catalog-item-ambiguous"),
            _ => None,
        };
        if let Some(code) = code {
            let all = group.iter().map(|card| (card.place, code));
            found.left_out.extend(all);
            continue;
        }

        let mut held: Vec<(&str, Vec<&Reference>)> = Vec::new();
        for item in present.iter().map(item) {
            if held.iter().all(|(known, _)| *known != item) {
                let own = of_item.of(item).iter();
                held.push((item, own.map(|at| &references[*at]).collect()));
            }
        }
        let has = |item: &str| {
            let own = held.iter().find(|(held, _)| *held == item);
            own.map_or(&[][..], |(_, references)| references.as_slice())
        };
        let id = |card: &Known| cards[card.place].id.to_string();
        let mut is_here = vec![false; group.len()];
        for (card, is_here) in group.iter().zip(&mut is_here) {
            let id = id(card);
            for (item, references) in &held {
                for reference in references.iter().filter(|one| one.product() == id) {
                    *is_here = true;
                    found.matches.push(Match {
                        card: card.place,
                        item: (*item).to_owned(),
                        key: reference.key.clone(),
                    });
                }
            }
        }
        let is_named = |card: &Known| present.iter().all(|at| names[*at] == card.name);
        let (mut here, mut open) = (Vec::new(), Vec::new());
        for (card, is_here) in group.iter().copied().zip(is_here) {
            match is_here {
                true => here.push(card),
                false if is_named(card) => open.push(card),
                false => found.left_out.push((card.place, NAME_DIFFERS)),
            }
        }
        let firsts = items.iter().filter_map(|same| same.first());
        let without: Vec<usize> = firsts
            .filter(|at| has(item(at)).is_empty())
            .copied()
            .collect();

        // Where a finish is a product of its own, nothing says which finishes the other product has.
        let is_split = pattern.is_none() && split.contains(number);
        let chosen = match (here.as_slice(), open.as_slice()) {
            ([one], []) | ([], [one]) if !is_split => *one,
            _ => {
                let all = open.iter().map(|card| (card.place, AMBIGUOUS));
                found.left_out.extend(all);
                continue;
            }
        };
        let is_new = here.is_empty();
        let place = chosen.place;
        if is_new && held.iter().any(|(_, references)| !references.is_empty()) {
            found
                .left_out
                .push((place, "catalog-item-has-another-product"));
            continue;
        }
        if without.is_empty() {
            continue;
        }
        // One that is here already keeps its links, but gives no further one unless it is called as new ones are.
        if !is_named(chosen) {
            found.left_out.push((place, NAME_DIFFERS));
            continue;
        }
        let product = id(chosen);
        let holders = of_product.of(&product).iter().map(|at| &references[*at]);
        let holders: Vec<&Reference> = holders.collect();
        let is_known = |one: &&Reference| held.iter().any(|(item, _)| *item == one.item);
        if !holders.iter().all(is_known) {
            found.left_out.push((place, ELSEWHERE));
            continue;
        }
        let plain_key = format!("product:{product}");
        let is_taken = holders.iter().any(|one| one.key == plain_key);
        // An Item with another product means that the finishes here are not all this one's.
        let mut all = held.iter().flat_map(|(_, references)| references);
        if !is_new && all.any(|one| one.product() != product) {
            continue;
        }
        // A finish that waits for its Item keeps its place, so that no key depends on what is promoted first.
        let first = finishes.iter().find(|(finish, _)| there.contains(finish));
        let first = first.map(|(finish, _)| *finish);
        for at in without {
            let variant = printings[at].variant.as_deref();
            let shared = FINISHES.iter().find(|(finish, _)| Some(*finish) == variant);
            let key = match shared.and_then(|(_, printing)| *printing) {
                _ if variant == first && !is_taken => plain_key.clone(),
                Some(printing) => format!("{plain_key}:{printing}"),
                None => {
                    found.left_out.push((place, ELSEWHERE));
                    continue;
                }
            };
            found.matches.push(Match {
                card: place,
                item: item(&at).to_owned(),
                key,
            });
        }
    }
    found
}

/// "018/113" and "18" are one number, as are "XY01" and "XY1", or "SV1/SV94" and "SV1".
fn number(text: &str) -> String {
    let own = text.split('/').next().unwrap_or_default();
    let upper = js::trim(own).to_uppercase();
    let (mut kept, mut is_inside) = (String::new(), false);
    let mut rest = upper.chars().peekable();
    while let Some(one) = rest.next() {
        if one == '0' && !is_inside && rest.peek().is_some_and(char::is_ascii_digit) {
            continue;
        }
        is_inside = one.is_ascii_digit();
        kept.push(one);
    }
    kept
}

fn read_card(name: &str, own: &str, names: &HashSet<&str>) -> Read {
    let mut pattern = None;
    let (mut is_unknown, mut is_separate) = (false, false);
    let name = with_marks(&without_own_number(name, own), |mark| {
        let words = mark
            .split(js::is_whitespace)
            .filter(|word| !word.is_empty());
        let text = words.collect::<Vec<_>>().join(" ").to_lowercase();
        let is_own = |words: &str| {
            let words = words.strip_prefix('#').unwrap_or(words);
            printed(words) == Some(words.len()) && number(words) == own
        };
        if is_own(&text) {
            return Some("");
        }
        // "(105 Full Art)" says the number again before it describes the card.
        let after = text.split_once(' ').filter(|(first, _)| is_own(first));
        let said = after.map_or(text.as_str(), |(_, rest)| rest);
        if said == "delta species" {
            return Some("\u{3b4}");
        }
        if DESCRIBING.contains(&said) {
            return Some("");
        }
        let sold = PATTERNS.iter().find(|(mark, _)| *mark == said);
        if let (Some((_, sold)), None) = (sold, pattern) {
            pattern = Some(*sold);
            return Some("");
        }
        is_unknown = true;
        is_separate |= is_finish(said);
        None
    });
    let name = plain(&name);
    // Some marks are part of the card's own name, as in "Professor's Research [Professor Oak]".
    match is_unknown && !names.contains(name.as_str()) {
        false => Read::Card { name, pattern },
        true if is_separate => Read::Separate,
        true => Read::Unknown,
    }
}

/// Where a printed number that this begins with ends: `[A-Z]*\d+[A-Z]?(?:\/[A-Z]*\d+)?`, in any case.
fn printed(text: &str) -> Option<usize> {
    let text = text.as_bytes();
    let after = |from: usize, is: fn(&u8) -> bool| {
        let run = text[from..].iter().take_while(|one| is(one));
        from + run.count()
    };
    let digits = |from: usize| {
        let begin = after(from, u8::is_ascii_alphabetic);
        let end = after(begin, u8::is_ascii_digit);
        (end > begin).then_some(end)
    };
    let mut end = digits(0)?;
    if text.get(end).is_some_and(u8::is_ascii_alphabetic) {
        end += 1;
    }
    let of_all = text.get(end).filter(|one| **one == b'/');
    Some(of_all.and_then(|_| digits(end + 1)).unwrap_or(end))
}

/// A name without the first ` - ` and number before its marks or its end, if that is the card's own.
fn without_own_number(name: &str, own: &str) -> String {
    let begins = name.char_indices().filter_map(|(at, _)| {
        let mut rest = name[at..].chars();
        let is_space = |one: Option<char>| one.is_some_and(js::is_whitespace);
        let is_dash = is_space(rest.next()) && rest.next() == Some('-') && is_space(rest.next());
        is_dash.then_some((at, rest.as_str()))
    });
    for (at, rest) in begins {
        let Some(end) = printed(rest) else { continue };
        let (told, after) = rest.split_at(end);
        let next = after.trim_start_matches(js::is_whitespace);
        if next.is_empty() || next.starts_with(['(', '[']) {
            return match number(told) == own {
                true => format!("{}{after}", &name[..at]),
                false => name.to_owned(),
            };
        }
    }
    name.to_owned()
}

/// A name with something else for those of its `(...)` and `[...]` that are known.
fn with_marks(name: &str, mut known: impl FnMut(&str) -> Option<&'static str>) -> String {
    let (mut kept, mut rest) = (String::new(), name);
    while let Some(at) = rest.find(['(', '[']) {
        let (before, mark) = rest.split_at(at);
        kept.push_str(before);
        let (open, close) = match mark.starts_with('(') {
            true => ('(', ')'),
            false => ('[', ']'),
        };
        let inner = &mark[1..];
        let end = inner.find([open, close]);
        let end = end.filter(|end| inner[*end..].starts_with(close));
        let Some(end) = end else {
            kept.push(open);
            rest = inner;
            continue;
        };
        kept.push_str(known(&inner[..end]).unwrap_or(&mark[..end + 2]));
        rest = &inner[end + 1..];
    }
    kept + rest
}

/// Whether a mark sells one of the finishes by itself: "(Reverse Holofoil)", "(30 - Non-Holo)".
fn is_finish(mark: &str) -> bool {
    let is_word = |one: char| one.is_ascii_alphanumeric() || one == '_';
    let rest = mark.trim_start_matches(|one| is_word(one) || one == '#' || one == '/');
    let rest = rest.strip_prefix(' ').unwrap_or(rest);
    let said = rest.strip_prefix("- ").unwrap_or(mark);
    let is_one_word = |before: &str| {
        let word = before.strip_suffix(' ');
        before.is_empty() || word.is_some_and(|word| !word.is_empty() && word.chars().all(is_word))
    };
    let known = [
        "holo",
        "holofoil",
        "reverse holo",
        "reverse holofoil",
        "1st edition",
        "unlimited",
    ];
    known.contains(&said) || said.strip_suffix("non-holo").is_some_and(is_one_word)
}

#[cfg(test)]
mod tests;
