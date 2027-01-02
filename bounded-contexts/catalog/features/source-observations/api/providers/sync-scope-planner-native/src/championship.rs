//! The decks of the Magic World Championships, which Scryfall keeps a year at a time and which are
//! sets of their own here: `providers/scryfall/championship-decks.ts`.
use std::sync::LazyLock;

use serde::Deserialize;

#[derive(Debug, PartialEq, Eq)]
pub struct Deck {
    /// With a hyphen, which no set code of Scryfall has.
    pub code: String,
    pub name: String,
    /// The set that has its cards at Scryfall.
    pub scryfall_set: String,
    /// What the numbers of its cards start with.
    prefix: String,
}

struct Year {
    set: String,
    name: String,
    decks: Vec<Deck>,
}

static YEARS: LazyLock<Vec<Year>> = LazyLock::new(|| {
    #[derive(Deserialize)]
    struct Listed {
        set: String,
        name: String,
        decks: Vec<Of>,
    }
    #[derive(Deserialize)]
    struct Of {
        prefix: String,
        player: String,
        deck: String,
    }
    let years: Vec<Listed> = serde_json::from_str(include_str!("championship-decks.json"))
        .expect("the list of decks is JSON");
    let years = years.into_iter().map(|Listed { set, name, decks }| {
        let decks = decks.into_iter().map(|of| Deck {
            code: format!("{set}-{}", of.prefix),
            name: format!("{name}: {}, {}", of.player, of.deck),
            scryfall_set: set.clone(),
            prefix: of.prefix,
        });
        let decks = decks.collect();
        Year { set, name, decks }
    });
    years.collect()
});

/// The decks in one of Scryfall's nine sets of them; none for any other set.
pub fn decks_of(scryfall_set: &str) -> &'static [Deck] {
    let year = YEARS.iter().find(|year| year.set == scryfall_set);
    year.map_or(&[], |year| &year.decks)
}

pub fn deck(code: &str) -> Option<&'static Deck> {
    let code = code.to_lowercase();
    let mut decks = YEARS.iter().flat_map(|year| &year.decks);
    decks.find(|deck| deck.code == code)
}

/// The deck a card of one of the nine sets is from. None for a player's bio (`jk0a`), a printed deck
/// list (`jk0b`), a blank card (`00`) and an advert (`0`).
pub fn deck_of_card(scryfall_set: &str, collector_number: &str) -> Option<&'static Deck> {
    let digits = collector_number.trim_start_matches(|letter: char| letter.is_ascii_lowercase());
    let prefix = collector_number.strip_suffix(digits)?;
    let is_card = digits.starts_with(|digit: char| ('1'..='9').contains(&digit));
    let mut decks = decks_of(scryfall_set).iter();
    decks.find(|deck| is_card && deck.prefix == prefix)
}

/// Why no set is imported by this code. `setCodeRefusal`.
pub fn code_refused(code: &str) -> Option<String> {
    if deck(code).is_some() {
        return None;
    }
    if !code.is_empty() && code.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return whole_refused(code);
    }
    Some(format!(
        "'{code}' is not a Scryfall set code. Accept the set that provider discovery found, or enter its code."
    ))
}

/// Why one of the nine sets is not imported whole.
pub fn whole_refused(code: &str) -> Option<String> {
    let code = code.to_lowercase();
    let Year { set, name, decks } = YEARS.iter().find(|year| year.set == code)?;
    let codes: Vec<_> = decks.iter().map(|deck| deck.code.as_str()).collect();
    Some(format!(
        "{name} ({set}) is imported one deck at a time, because each deck is a set of its own. Choose one of {}.",
        codes.join(", ")
    ))
}

/// Why MTGJSON's cards are not imported by the code of one of the nine sets, which it has too, or of
/// one of their decks. `mtgjsonCardsRefusal`.
pub fn mtgjson_cards_refused(code: &str) -> Option<String> {
    let code = deck(code).map_or_else(|| code.to_lowercase(), |deck| deck.scryfall_set.clone());
    let Year { set, name, decks } = YEARS.iter().find(|year| year.set == code)?;
    let codes: Vec<_> = decks.iter().map(|deck| deck.code.as_str()).collect();
    Some(format!(
        "MTGJSON keeps {name} ({set}) in one set, but here each deck is a set of its own. Import its decks from Scryfall: {}.",
        codes.join(", ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::{Asked, Planned, plan};
    use serde_json::Value;

    #[test]
    fn the_list_is_the_incumbents() {
        let read = |text| serde_json::from_str::<Value>(text).unwrap();
        let own = read(include_str!("championship-decks.json"));
        let incumbents = include_str!("../../scryfall/championship-decks.json");
        assert_eq!(own, read(incumbents));
        assert_eq!(YEARS.iter().flat_map(|year| &year.decks).count(), 40);
    }

    #[test]
    fn a_card_is_from_the_deck_its_number_starts_with() {
        let of = |set, number| deck_of_card(set, number).map(|deck| deck.code.as_str());
        assert_eq!(of("wc97", "jk352"), Some("wc97-jk"));
        assert_eq!(of("wc97", "js122sb"), Some("wc97-js"));
        assert_eq!(of("wc99", "ml347a"), Some("wc99-ml"));
        assert_eq!(of("wc99", "mlp121"), Some("wc99-mlp"));
        for number in ["jk0a", "jk0b", "0", "00", "00a", "", "jk", "xx12", "JK352"] {
            assert_eq!(of("wc97", number), None, "{number}");
        }
        assert_eq!(of("tsp", "jk352"), None);
    }

    #[test]
    fn a_deck_is_a_set_and_its_year_is_not() {
        let named = |code| deck(code).map(|deck| (deck.scryfall_set.as_str(), deck.name.as_str()));
        let name = "World Championship Decks 1997: Janosch K\u{fc}hn, Red-White-Blue Speed Control";
        assert_eq!(named("WC97-JK"), Some(("wc97", name)));
        assert_eq!((named("wc97"), named("tsp")), (None, None));
        assert_eq!(
            whole_refused("WC99").unwrap(),
            "World Championship Decks 1999 (wc99) is imported one deck at a time, because each deck is a set of its own. Choose one of wc99-js, wc99-kb, wc99-mlp, wc99-ml."
        );
        assert_eq!(
            (whole_refused("wc99-ml"), whole_refused("tsp")),
            (None, None)
        );
        let planned = |set_name| {
            let asked = Asked {
                set_id: None,
                set_name: Some(set_name),
            };
            plan("scryfall", "scryfall:mtg:single-card:reference-data", asked)
        };
        assert_eq!(
            planned("wc99"),
            Planned::Refused(whole_refused("wc99").unwrap())
        );
        assert!(matches!(planned("wc99-ml"), Planned::Import(_)));
        for no_code in [
            "\"wc97\"",
            "wc97,ptc",
            "Time Spiral",
            "(wc97)",
            "wc97-xx",
            "ts\u{ff50}",
        ] {
            let words = code_refused(no_code).unwrap();
            assert!(words.contains("is not a Scryfall set code"), "{words}");
            assert_eq!(planned(no_code), Planned::Refused(words));
        }
        for code in ["tsp", "TSP", "40k", "wc99-mlp"] {
            assert_eq!(code_refused(code), None, "{code}");
        }
    }

    #[test]
    fn mtgjsons_cards_of_a_year_are_refused_and_its_set_is_not() {
        let words = "MTGJSON keeps World Championship Decks 1999 (wc99) in one set, but here each deck is a set of its own. Import its decks from Scryfall: wc99-js, wc99-kb, wc99-mlp, wc99-ml.";
        fn planned(form: &str, set_name: &str) -> Planned {
            let asked = Asked {
                set_id: None,
                set_name: Some(set_name),
            };
            let unit = format!("mtgjson:mtg:{form}:reference-data");
            plan("mtgjson", &unit, asked)
        }
        for code in ["WC99", "wc99", "WC99-MLP"] {
            assert_eq!(planned("single-card", code), Planned::Refused(words.into()));
        }
        for year in YEARS.iter() {
            let code = year.set.to_uppercase();
            assert!(matches!(planned("single-card", &code), Planned::Refused(_)));
            assert!(matches!(planned("set", &code), Planned::Import(_)));
        }
        assert!(matches!(planned("single-card", "TSP"), Planned::Import(_)));
    }

    /// One card of each deck as Scryfall numbers it, with the player its bio names.
    #[test]
    fn each_deck_is_its_players() {
        let cards = include_str!("../../scryfall/championship-deck-cards.json");
        let cards: Vec<[String; 4]> = serde_json::from_str(cards).unwrap();
        assert_eq!(cards.len(), 40);
        for [set, number, code, player] in &cards {
            let deck = deck_of_card(set, number).unwrap();
            assert_eq!(&deck.code, code);
            assert!(
                deck.name.contains(&format!(": {player}, ")),
                "{}",
                deck.name
            );
        }
    }
}
