//! The pictures of single prints of English cards that Scrydex has, where TCGdex has one for the
//! card: `providers/tcgdex/print-pictures.ts`.
use super::aliases::ENGLISH;
use chase_sets_catalog_bulk_review_jobs_runner::promotion::pictures;
use serde_json::Value;
use std::{collections::HashMap, sync::LazyLock};

/// A file there; null where the card's one picture at TCGdex already shows this print; or as `like`
/// the file of the print that looks most like it, where nobody has a picture of this one.
type Prints = HashMap<String, HashMap<String, Value>>;

/// By the set at TCGdex, the card's number there and the key of its variant.
static LISTED: LazyLock<HashMap<String, Prints>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("scrydex-print-pictures.json")).expect("the list is JSON")
});

#[derive(Debug, PartialEq, Eq)]
pub struct Print {
    /// None for the card's own picture.
    pub address: Option<String>,
    pub is_of_this_print: bool,
}

/// `printPicture`: what is listed for one print, or None where its card's one picture has to do.
pub fn picture(set: &str, number: &str, variant: &str, language: &str) -> Option<Print> {
    if !language.eq_ignore_ascii_case(ENGLISH) {
        return None;
    }
    let listed = LISTED.get(set)?.get(number)?.get(variant)?;
    Some(Print {
        address: file(listed).map(pictures::of_print),
        is_of_this_print: !listed.is_object(),
    })
}

fn file(listed: &Value) -> Option<&str> {
    listed.as_str().or_else(|| listed["like"].as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_list_is_the_incumbents() {
        let read = |text| serde_json::from_str::<serde_json::Value>(text).unwrap();
        let own = read(include_str!("scrydex-print-pictures.json"));
        let incumbents = include_str!("../../../providers/tcgdex/scrydex-print-pictures.json");
        assert_eq!(own, read(incumbents));
        let prints = LISTED.values().flat_map(HashMap::values);
        for listed in prints.flat_map(HashMap::values) {
            assert!(listed.is_null() || file(listed).is_some(), "{listed}");
            if let Some(file) = file(listed) {
                let address = pictures::of_print(file);
                assert!(pictures::is_known("tcgdex", &address), "{address}");
                assert!(pictures::is_of_print(&address), "{address}");
            }
        }
    }

    #[test]
    fn a_print_has_its_own_picture_or_the_one_most_like_it() {
        let of = |variant, language| picture("base1", "4", variant, language);
        let there = |file: &str| Some(format!("https://images.scrydex.com/pokemon/{file}/large"));
        let print = |address, is_of_this_print| {
            Some(Print {
                address,
                is_of_this_print,
            })
        };
        assert_eq!(of("holofoil", "en"), print(there("base1-4u"), true));
        assert_eq!(of("shadowless", "EN"), print(there("base1-4s"), true));
        assert_eq!(of("1999-2000-print", "en"), print(there("base1-4u"), false));
        assert_eq!(of("1st-edition", "en"), print(None, true));
        assert_eq!(of("reverse-holo", "en"), None);
        assert_eq!(of("holofoil", "de"), None);
        assert_eq!(picture("base1", "400", "holofoil", "en"), None);
        assert_eq!(picture("base2", "4", "holofoil", "en"), None);
    }
}
