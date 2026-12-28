//! A card's printing or edition ("Nonfoil", "Parallel Set - Reverse Foil"), which tells apart cards
//! that share a title and a set line. The words are the card's own game's, as Catalog stores them.
use crate::api::Item;

/// The item's field that holds it (`fields.cardVariant` in Catalog's seed).
const FIELD: &str = "fld_seed_card_variant";
/// The Blueprints of single cards. A sealed product keeps a key of its form, such as
/// `booster-pack`, in the same field, so any other Blueprint has no printing. Discovery's search
/// reads keep the same list (`card-variant.ts`).
const CARDS: [&str; 5] = [
    "bpr_seed_pokemon_card_single",
    "bpr_seed_magic_card_print",
    "bpr_seed_one_piece_card_print",
    "bpr_seed_lorcana_card_print",
    "bpr_seed_yugioh_card_print",
];

/// The item's printing, from its fields.
pub fn of(item: &Item) -> Option<&str> {
    item.blueprint_id.as_deref().filter(|id| CARDS.contains(id))?;
    item.field_values.iter().find(|field| field.field_id == FIELD)?.value.as_str()
}

/// The printing, unless the line above it already says it.
pub fn unsaid<'a>(printing: Option<&'a str>, line: Option<&str>) -> Option<&'a str> {
    let printing = printing.map(str::trim).filter(|printing| !printing.is_empty())?;
    let (line, words) = (line.unwrap_or_default().to_lowercase(), printing.to_lowercase());
    // Whole words: a line that says "Nonfoil" does not say "Foil".
    let ends = |c: Option<char>| !c.is_some_and(char::is_alphanumeric);
    let said = line
        .match_indices(&words)
        .any(|(at, _)| ends(line[..at].chars().next_back()) && ends(line[at + words.len()..].chars().next()));
    (!said).then_some(printing)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_printing_is_left_out_only_where_the_line_says_all_of_it() {
        assert_eq!(unsaid(Some("Foil"), Some("Magic 2011 #161")), Some("Foil"));
        assert_eq!(unsaid(Some("Foil"), None), Some("Foil"));
        assert_eq!(unsaid(Some("Foil"), Some("Magic 2011 Nonfoil Rare")), Some("Foil"));
        assert_eq!(unsaid(Some("Standard Set Foil"), Some("Base Standard Set Rare")), Some("Standard Set Foil"));
        assert_eq!(unsaid(Some("Foil"), Some("Magic 2011 foil Rare")), None);
        assert_eq!(unsaid(Some("1st Edition"), Some("Base Set, 1st Edition")), None);
        assert_eq!(unsaid(Some("  "), Some("Magic 2011")), None);
        assert_eq!(unsaid(None, Some("Magic 2011")), None);
    }

    #[test]
    fn the_field_and_the_single_card_blueprints_are_catalogs() {
        let seed = include_str!("../../../../contracts/catalog-seed/ids.ts");
        assert!(seed.contains(&format!("cardVariant: \"{FIELD}\"")));
        let ids = seed.split('"').filter(|id| id.starts_with("bpr_seed_") && id.contains("_card_"));
        assert_eq!(ids.collect::<Vec<_>>(), CARDS);
    }
}
