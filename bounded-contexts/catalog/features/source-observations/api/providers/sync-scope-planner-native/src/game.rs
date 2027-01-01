//! What a profile unit's key says: its game, its form and what it asks the operator's extension.
use chase_sets_projection_runner::js;

use crate::scope::ReferenceKind;

const DOMAINS: [&str; 5] = ["pokemon", "magic", "yugioh", "one-piece", "lorcana"];

/// The units that name a game's sets, with the game's number at the marketplace.
const SET_NAMES: [(&str, &str, u32); 5] = [
    (
        "mtg",
        "tcgplayer:mtg:single-card:source-observation-import",
        1,
    ),
    (
        "yugioh",
        "tcgplayer:yugioh:single-card:source-observation-import",
        2,
    ),
    (
        "pokemon",
        "tcgplayer:pokemon:single-card:source-observation-import",
        3,
    ),
    (
        "one-piece",
        "tcgplayer:one-piece:single-card:source-observation-import",
        68,
    ),
    (
        "lorcana",
        "tcgplayer:lorcana:single-card:source-observation-import",
        71,
    ),
];
/// The games whose sealed products the extension names.
const SEALED: [&str; 3] = ["mtg", "pokemon", "lorcana"];
/// The games whose cards it names, because their own source has no marketplace product id for all of them.
const CARDS: [&str; 3] = ["yugioh", "one-piece", "pokemon"];

/// A Catalog game by any of its names.
pub fn domain(value: &str) -> Option<&'static str> {
    let value = js::trim(value).to_lowercase();
    let value = if value == "mtg" { "magic" } else { &value };
    DOMAINS.into_iter().find(|domain| *domain == value)
}

/// Whether the unit is of this game.
pub fn is_of_domain(unit: &str, wanted: &str) -> bool {
    let own = unit.split(':').nth(1).and_then(domain);
    own.is_some() && own == domain(wanted)
}

/// Whether the unit is of this product form.
pub fn is_of_form(unit: &str, form: &str) -> bool {
    unit.split(':').nth(2) == Some(form)
}

/// The line of a unit that asks for a game's set names.
pub fn set_names_line(unit: &str) -> Option<u32> {
    let known = SET_NAMES.iter().find(|(_, key, _)| *key == unit)?;
    Some(known.2)
}

/// The unit that asks for the set names of this game.
pub fn set_names_unit(domain: &str) -> Option<&'static str> {
    let mut units = SET_NAMES.iter().map(|(_, unit, _)| *unit);
    units.find(|unit| is_of_domain(unit, domain))
}

/// The line of a unit that asks for a set's sealed products.
pub fn sealed_line(unit: &str) -> Option<u32> {
    let known = SET_NAMES.iter().find(|(game, key, _)| {
        SEALED.contains(game) && key.replace(":single-card:", ":sealed-product:") == unit
    })?;
    Some(known.2)
}

/// The line of a unit that asks for a set's cards.
pub fn cards_line(unit: &str) -> Option<u32> {
    let known = SET_NAMES
        .iter()
        .find(|(game, key, _)| CARDS.contains(game) && *key == unit)?;
    Some(known.2)
}

/// The line of a unit that asks for a set's products, sealed ones or cards.
pub fn products_line(unit: &str) -> Option<u32> {
    sealed_line(unit).or_else(|| cards_line(unit))
}

/// Whether a unit asks for one set's products at this kind of scope. A game whose cards are named
/// has one unit for both questions: its sets at the product line, its cards at a set.
pub fn asks_for_products(unit: &str, kind: ReferenceKind) -> bool {
    sealed_line(unit).is_some() || kind.names_a_set() && cards_line(unit).is_some()
}
