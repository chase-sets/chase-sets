//! The pictures of English cards that TCGdex has none of and pokemon-tcg-data has: `pokemonTcgDataPicture`.
use super::aliases::ENGLISH;
use chase_sets_catalog_bulk_review_jobs_runner::promotion::pictures;
use std::{collections::HashMap, sync::LazyLock};

/// The `number`, `name` and `file` of each card.
type Cards = Vec<HashMap<String, String>>;

/// The cards by their set at TCGdex. Each was matched by set and number, and its name compared.
static LISTED: LazyLock<HashMap<String, Cards>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("pokemon-tcg-data-pictures.json")).expect("the list is JSON")
});

/// Under another name it is not the card that was compared.
pub fn picture(set: &str, number: &str, name: Option<&str>, language: &str) -> Option<String> {
    if !language.eq_ignore_ascii_case(ENGLISH) {
        return None;
    }
    let mut cards = LISTED.get(set)?.iter();
    let listed = cards.find(|card| card["number"] == number)?;
    (Some(listed["name"].as_str()) == name).then(|| pictures::of_pokemon_tcg_data(&listed["file"]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_list_is_the_incumbents() {
        let read = |text| serde_json::from_str::<serde_json::Value>(text).unwrap();
        let own = read(include_str!("pokemon-tcg-data-pictures.json"));
        let incumbents = include_str!("../../../providers/tcgdex/pokemon-tcg-data-pictures.json");
        assert_eq!(own, read(incumbents));
        for card in LISTED.values().flatten() {
            let address = pictures::of_pokemon_tcg_data(&card["file"]);
            assert!(pictures::is_known("tcgdex", &address), "{address}");
        }
    }

    #[test]
    fn only_the_english_card_that_was_compared_has_its_picture_there() {
        let of = |set, number, name, language| picture(set, number, name, language);
        let there = Some("https://images.pokemontcg.io/ecard2/H1_hires.png".to_owned());
        assert_eq!(of("ecard2", "H01", Some("Ampharos"), "en"), there);
        assert_eq!(of("ecard2", "H01", Some("Ampharos"), "EN"), there);
        for (set, number, name, language) in [
            ("ecard2", "H01", Some("Arcanine"), "en"),
            ("ecard2", "H01", None, "en"),
            ("ecard2", "H99", Some("Ampharos"), "en"),
            ("ecard1", "H01", Some("Ampharos"), "en"),
            ("ecard2", "H01", Some("Ampharos"), "de"),
        ] {
            assert_eq!(
                of(set, number, name, language),
                None,
                "{set} {number} {language}"
            );
        }
    }
}
