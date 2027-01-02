//! The Yu-Gi-Oh! cards that were printed in one edition only, and so settle which printing a SKU
//! of theirs has (`provesOnlyEdition` in `domain/resolution.ts`).
use crate::vocabulary::{YUGIOH_PRINTINGS, option_keys};
use serde::Deserialize;
use std::{collections::HashMap, sync::LazyLock};

/// The file of contracts/tcgplayer-market-observations, whose folder no host is built from.
pub(crate) const LISTED: &str = include_str!("yugioh-single-editions.json");

/// By edition and by what stands before a number's last digits, those digits as ranges.
#[derive(Deserialize)]
struct Editions {
    #[serde(rename = "printedNumbers")]
    numbers: HashMap<String, HashMap<String, String>>,
}

/// `yugiohSingleEdition`: the only edition a card with this whole number printed on it came in, none
/// where the list names none.
pub fn single_edition(number: &str) -> Option<&'static str> {
    static EDITIONS: LazyLock<Editions> =
        LazyLock::new(|| serde_json::from_str(LISTED).expect("the list is compiled in"));
    let digits = number.trim_end_matches(|c: char| c.is_ascii_digit()).len();
    let (prefix, digits) = number.split_at(digits);
    let holds = |range: &str| {
        let (from, to) = range.split_once('-').unwrap_or((range, range));
        // Of equal length, digits compare as text the way their numbers do.
        digits.len() == from.len() && (from..=to).contains(&digits)
    };
    let mut editions = EDITIONS.numbers.iter();
    let (edition, _) = editions.find(|(_, prefixes)| {
        let ranges = prefixes.get(prefix);
        !digits.is_empty() && ranges.is_some_and(|ranges| ranges.split(',').any(holds))
    })?;
    Some(edition)
}

/// `catalogSeedIds.blueprints.yugiohCardPrint`
pub const YUGIOH_CARD: &str = "bpr_seed_yugioh_card_print";

/// What of a Catalog Item tells whether it settles its own printing.
#[derive(Debug, Clone, Copy)]
pub struct Printed<'a> {
    pub blueprint: Option<&'a str>,
    pub language: &'a str,
    pub number: Option<&'a str>,
}

/// Whether a number names a card that came in one edition only, and a printing is that one.
pub fn names_only_edition(number: Option<&str>, printing: &str) -> bool {
    number
        .and_then(single_edition)
        .is_some_and(|edition| option_keys(printing, YUGIOH_PRINTINGS).contains(&edition))
}

/// `provesOnlyEdition`: whether a card was printed in one edition only and its SKU is of that one.
/// `listing` is the number on the seller's listing, which has to be the card's own to the letter.
pub fn proves_only_edition(card: Printed<'_>, listing: Option<&str>, printing: &str) -> bool {
    let known = card.blueprint == Some(YUGIOH_CARD) && card.language == "en";
    known && card.number == listing && names_only_edition(listing, printing)
}
