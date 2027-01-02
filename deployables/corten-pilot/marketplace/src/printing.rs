//! A card's printing or edition ("Nonfoil", "Parallel Set - Reverse Foil"), which tells apart cards
//! that share a title and a set line. The words are the card's own game's, as Catalog stores them.
use std::{collections::BTreeMap, time::Duration};

pub use platform::printing::{named, unsaid};

use crate::{
    api::{
        CartLine, ContentLine, Item, LinkedItem, ListingRow, OfferMatch, Search as _, SellListRow, SellerListing, SessionLine,
        SubmittedOffer,
    },
    app::Config,
};

/// The item's field that holds it (`fields.cardVariant` in Catalog's seed).
const FIELD: &str = "fld_seed_card_variant";

/// The item's printing, from its fields.
pub fn of(item: &Item) -> Option<&str> {
    item.field_values.iter().find(|field| field.field_id == FIELD)?.value.as_str()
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

impl Row for LinkedItem {
    fn item(&self) -> &str {
        &self.item.catalog_item_id
    }
    fn printing(&mut self) -> &mut Option<String> {
        &mut self.item.card_variant
    }
}

/// Gives what comes in a product its printing, which Discovery's lines leave out: two cards in one box can share
/// their title and set line.
pub async fn fill_contents(config: &Config, contents: &mut [ContentLine]) {
    let printings = Printings::of(config, contents.iter().filter_map(|line| line.contained_item.as_ref())).await;
    for linked in contents.iter_mut().filter_map(|line| line.contained_item.as_mut()) {
        printings.fill(std::slice::from_mut(linked));
    }
}

/// An item whose page may be drawn again with a refused form, what comes in it named as on the page itself.
pub async fn contents_named(config: &Config, mut item: Item) -> Item {
    fill_contents(config, &mut item.contents).await;
    item
}

/// Reads the printings of `rows` and gives each its own, where nothing else is read meanwhile.
pub async fn fill<R: Row>(config: &Config, rows: &mut [R]) {
    Printings::of(config, &*rows).await.fill(rows);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_says_the_printing_once() {
        assert_eq!(identity("Acidic Slime", Some("Magic 2011 #161"), Some("Foil")), "Acidic Slime, Magic 2011 #161, Foil");
        assert_eq!(identity("Charizard", Some("Base Set Shadowless"), Some("Shadowless")), "Charizard, Base Set Shadowless");
        assert_eq!(identity("Charizard", Some(" "), None), "Charizard");
    }

    #[test]
    fn the_field_is_catalogs() {
        let seed = include_str!("../../../../contracts/catalog-seed/ids.ts");
        assert!(seed.contains(&format!("cardVariant: \"{FIELD}\"")));
    }
}
