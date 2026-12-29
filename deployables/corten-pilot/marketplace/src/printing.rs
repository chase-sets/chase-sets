//! A card's printing or edition ("Nonfoil", "Parallel Set - Reverse Foil"), which tells apart cards
//! that share a title and a set line. The words are the card's own game's, as Catalog stores them.
use std::{collections::BTreeMap, time::Duration};

use crate::{
    api::{CartLine, Item, ListingRow, OfferMatch, Search as _, SellListRow, SellerListing, SessionLine, SubmittedOffer},
    app::Config,
};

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
    of_card(item.blueprint_id.as_deref(), item.field_values.iter().find(|field| field.field_id == FIELD)?.value.as_str())
}

/// The value kept for an item of `blueprint`, when it is a card's.
pub fn of_card<'a>(blueprint: Option<&str>, value: Option<&'a str>) -> Option<&'a str> {
    value.filter(|_| blueprint.is_some_and(|id| CARDS.contains(&id)))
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

/// The item in words, where only its title is said: "Acidic Slime, Foil".
pub fn named(title: &str, printing: Option<&str>) -> String {
    match unsaid(printing, Some(title)) {
        Some(printing) => format!("{title}, {printing}"),
        None => title.to_owned(),
    }
}

/// The item in words with its set line: "Acidic Slime, Magic 2011 #161, Foil".
pub fn identity(title: &str, subtitle: Option<&str>, printing: Option<&str>) -> String {
    let subtitle = subtitle.map(str::trim).filter(|subtitle| !subtitle.is_empty());
    std::iter::once(title).chain(subtitle).chain(unsaid(printing, subtitle)).collect::<Vec<_>>().join(", ")
}

/// How long a page waits for its rows' printings (`Config::printings_wait`).
pub const WAIT: Duration = Duration::from_millis(300);
/// The items Discovery's read takes at once (`MAX_CARD_VARIANT_ITEMS`).
const AT_ONCE: usize = 250;

/// A row that names its catalog item, from a context that keeps no printing of it.
pub trait Row {
    fn item(&self) -> &str;
    fn printing(&mut self) -> &mut Option<String>;
}

macro_rules! rows {
    ($($row:ty: $item:ident),+ $(,)?) => {
        $(impl Row for $row {
            fn item(&self) -> &str {
                &self.$item
            }
            fn printing(&mut self) -> &mut Option<String> {
                &mut self.card_variant
            }
        })+
    };
}

rows! {
    CartLine: catalog_catalog_item_id,
    SessionLine: catalog_item_id,
    SellListRow: catalog_catalog_item_id,
    SubmittedOffer: catalog_catalog_item_id,
    OfferMatch: catalog_catalog_item_id,
    ListingRow: catalog_catalog_item_id,
    SellerListing: catalog_catalog_item_id,
}

/// The printings of a page's items, by item. They are public, so they are read for no one in
/// particular, in one request, and only to be shown: a page whose read of them fails or is slow is
/// drawn without them.
#[derive(Default)]
pub struct Printings(BTreeMap<String, String>);

impl Printings {
    pub async fn of<'a, R: Row + 'a>(config: &Config, rows: impl IntoIterator<Item = &'a R>) -> Self {
        let mut items: Vec<&str> = Vec::new();
        for item in rows.into_iter().map(Row::item).filter(|item| !item.is_empty()) {
            if items.len() < AT_ONCE && !items.contains(&item) {
                items.push(item);
            }
        }
        if items.is_empty() {
            return Self::default();
        }
        match tokio::time::timeout(config.printings_wait, config.anonymous().card_variants(&items)).await {
            Ok(Ok(printings)) => Self(printings),
            Ok(Err(error)) => {
                tracing::warn!("the printings could not be read: {error}");
                Self::default()
            }
            Err(_) => {
                tracing::warn!("the printings took too long to read");
                Self::default()
            }
        }
    }

    /// Gives each row its printing.
    pub fn fill<R: Row>(&self, rows: &mut [R]) {
        for row in rows {
            *row.printing() = self.0.get(row.item()).cloned();
        }
    }
}

/// Reads the printings of `rows` and gives each its own, where nothing else is read meanwhile.
pub async fn fill<R: Row>(config: &Config, rows: &mut [R]) {
    Printings::of(config, &*rows).await.fill(rows);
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
    fn only_a_card_has_a_printing_and_its_name_says_it_once() {
        assert_eq!(of_card(Some("bpr_seed_magic_card_print"), Some("Foil")), Some("Foil"));
        assert_eq!(of_card(Some("bpr_seed_magic_sealed_product"), Some("booster-pack")), None);
        assert_eq!(of_card(None, Some("Foil")), None);
        assert_eq!(named("Acidic Slime", Some("Foil")), "Acidic Slime, Foil");
        assert_eq!(named("Acidic Slime (Foil)", Some("Foil")), "Acidic Slime (Foil)");
        assert_eq!(named("Acidic Slime", None), "Acidic Slime");
        assert_eq!(identity("Acidic Slime", Some("Magic 2011 #161"), Some("Foil")), "Acidic Slime, Magic 2011 #161, Foil");
        assert_eq!(identity("Charizard", Some("Base Set Shadowless"), Some("Shadowless")), "Charizard, Base Set Shadowless");
        assert_eq!(identity("Charizard", Some(" "), None), "Charizard");
    }

    #[test]
    fn the_field_and_the_single_card_blueprints_are_catalogs() {
        let seed = include_str!("../../../../contracts/catalog-seed/ids.ts");
        assert!(seed.contains(&format!("cardVariant: \"{FIELD}\"")));
        let ids = seed.split('"').filter(|id| id.starts_with("bpr_seed_") && id.contains("_card_"));
        assert_eq!(ids.collect::<Vec<_>>(), CARDS);
    }
}
