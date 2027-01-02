//! What a listing says of a condition that the marketplace has no value for
//! (`publication-port/domain/stated-condition.ts`). Each goes out as the closest one that is
//! not better.
use crate::condition::CONDITION;

const UNLISTED: [(&str, &str); 2] = [
    ("chc_seed_condition_pristine", "Pristine"),
    ("chc_seed_condition_mint", "Mint"),
];

/// A marketplace, and its name for the condition such a card is listed under.
pub struct Marketplace {
    pub name: &'static str,
    pub listed_as: &'static str,
}

/// The words a listing states a card's real condition with (`StatedCondition`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stated {
    pub title: String,
    pub description: String,
}

/// What a listing of an ungraded card with these options has to say, as pairs of a dimension
/// and an option (`stateCondition`).
pub fn stated(options: &[(String, String)], marketplace: &Marketplace) -> Option<Stated> {
    let (_, chosen) = options
        .iter()
        .find(|(dimension, _)| dimension == CONDITION)?;
    let (_, name) = UNLISTED.iter().find(|(option, _)| option == chosen)?;
    let Marketplace {
        name: marketplace,
        listed_as,
    } = marketplace;
    Some(Stated {
        title: format!("{name} condition"),
        description: format!(
            "This card is in {name} condition. {marketplace} has no {name} option for ungraded cards, so it is listed as {listed_as}."
        ),
    })
}
