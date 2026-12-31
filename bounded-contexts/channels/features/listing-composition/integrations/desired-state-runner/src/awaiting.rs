//! What a listing may still be sent while its creation waits:
//! `awaiting-creation.ts`, and the row `shown-offer.ts` looks for.
use crate::compose::{Composed, Listing, Quantity, desired};
use crate::link::{DELIST, Link, Price};
use chase_sets_projection_runner::js;

/// Reasons that come from the card's category and references, which may not be
/// written down yet.
const CARD_REASONS: [&str; 3] = [
    "category-not-allowed",
    "category-unmapped",
    "category-ambiguous",
];

/// What a channel showed for a listing nothing was sent for yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shown {
    pub quantity: i64,
    pub price: Option<Price>,
}

/// `composeWhileCreationWaits`: what a listing may be sent while its creation
/// waits, given what it would be sent otherwise. None sends nothing.
///
/// A listing no channel has yet waits for its creation. One that is for sale
/// there already must not show stock that is gone, so an end that does not follow
/// from the card goes out, and so does a lower quantity, with all else as it was
/// last sent or shown.
pub fn compose(
    link: &Link,
    listing: Option<&Listing>,
    composed: Composed,
    shown: Option<Shown>,
) -> Option<Composed> {
    let external = link.external_listing.is_some();
    if !external && !link.asked() {
        return None;
    }
    if composed
        .reasons()
        .iter()
        .any(|reason| !CARD_REASONS.contains(reason))
    {
        return Some(composed);
    }
    let listing = listing?;
    let Quantity::Units(quantity) = listing.quantity else {
        return None;
    };
    let draft = match composed {
        Composed::Desired {
            intent, content, ..
        } if intent != DELIST => Some(content),
        _ => None,
    };
    let draft = if let Some(last) = link.last_desired().filter(|_| link.asked()) {
        // What was asked for last may not have arrived, so the channel can still
        // show what it took before.
        let most = last.offered().max(link.pushed.quantity.unwrap_or(0));
        if last.intent == DELIST || quantity >= most {
            return None;
        }
        let mut draft = last.content.clone();
        draft["listingRevision"] = listing.revision.into();
        draft["quantity"] = quantity.into();
        draft
    } else {
        let mut draft = draft?;
        if let Some(shown) = shown {
            if quantity >= shown.quantity {
                return None;
            }
            if let Some(price) = shown.price {
                draft["price"] = price.json();
            }
        }
        draft
    };
    let intent = if external { "update" } else { "publish" };
    Some(desired(intent, "draft", draft))
}

/// `tcgplayerExternalListingId`.
pub fn external(key: &str, condition: Option<&str>) -> String {
    let condition = condition.unwrap_or_default();
    let (of_key, of_condition) = (js::length(key), js::length(condition));
    format!("tcgplayer:{of_key}:{key}:{of_condition}:{condition}")
}

/// `parseTcgplayerExternalListingId`: the key and the condition a listing's
/// identity names. None for anything that is not one.
pub fn parse(identity: &str) -> Option<(&str, Option<&str>)> {
    let (length, rest) = identity.strip_prefix("tcgplayer:")?.split_once(':')?;
    let length: usize = length.parse().ok()?;
    let mut units = 0;
    let end = rest.char_indices().find(|(_, character)| {
        let before = units;
        units += character.len_utf16();
        before >= length
    });
    let (key, rest) = rest.split_at(end.map_or(rest.len(), |(at, _)| at));
    let (_, condition) = rest.strip_prefix(':')?.split_once(':')?;
    let condition = (!condition.is_empty()).then_some(condition);
    (external(key, condition) == identity).then_some((key, condition))
}
