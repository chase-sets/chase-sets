//! What a card eBay does not have yet would be listed as (`ebay-publication/domain/new-listing.ts`).
use crate::{condition, matching::Scan, sku};
use chase_sets_channels_desired_state_runner::{
    compose::{self, Composed, Connection, Listing, Reference, Settings, compose},
    link::Link,
};
use chase_sets_channels_ebay_setup_check_runner::problems::{Problem, stops};
use chase_sets_channels_ebay_setup_runner::Selection;
use chase_sets_projection_runner::js;
use std::collections::HashSet;

/// eBay's category for a single trading card, raw or graded.
pub const SINGLE_CARDS: &str = "183454";
/// eBay refuses a fixed price below this many cents.
const LEAST: i64 = 99;
// In UTF-16 units, as eBay's limits are read there.
const TITLE: usize = 80;
const ASPECT: usize = 65;
const CERTIFICATE: usize = 30;

/// Games by the categories Catalog files their single cards under, with eBay's name for each.
/// A category that Catalog gives a name of its own goes by that name instead.
const GAMES: [([&str; 2], &str); 5] = [
    (
        ["ctg_seed_singles", "ctg_seed_pokemon_tcg"],
        "Pok\u{e9}mon TCG",
    ),
    (
        ["ctg_seed_magic_card_prints", "ctg_seed_magic_the_gathering"],
        "Magic: The Gathering",
    ),
    (
        ["ctg_seed_yugioh_card_prints", "ctg_seed_yugioh"],
        "Yu-Gi-Oh! TCG",
    ),
    (
        [
            "ctg_seed_one_piece_card_prints",
            "ctg_seed_one_piece_card_game",
        ],
        "One Piece CCG",
    ),
    (
        ["ctg_seed_lorcana_card_prints", "ctg_seed_lorcana"],
        "Disney Lorcana",
    ),
];

/// What Chase Sets knows of a listing (`NewListingFacts`).
#[derive(Debug, Clone, PartialEq)]
pub struct Facts {
    pub listing_id: String,
    pub listing: Listing,
    pub item_id: String,
    pub storage: Option<String>,
    /// The eBay products Catalog knows for this exact card.
    pub products: Vec<String>,
    /// The card's categories, each with the name Catalog gives its game on eBay.
    pub games: Vec<(String, Option<String>)>,
}

/// What a seller's listings are judged by (`NewListingScope`).
#[derive(Debug, Clone)]
pub struct Scope {
    pub connection: Connection,
    pub settings: Settings,
    pub setup: Selection,
    /// What the last check of the setup found wrong with it.
    pub problems: Vec<Problem>,
    pub scan: Scan,
    /// The certificates of the graded cards the last check saw for sale on eBay.
    pub listed: HashSet<String>,
}

/// Why a listing cannot be sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stopped {
    /// Only the seller's eBay setup is in the way.
    Setup,
    /// Anything else: the page that shows a seller what asks the incumbent.
    Other,
}

/// Everything eBay needs for a listing it does not have yet, apart from its photos
/// (`NewEbayListing`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct New {
    pub sku: String,
    pub title: String,
    pub description: String,
    pub game: String,
    pub card: String,
    pub number: Option<String>,
    pub condition: condition::Condition,
    pub certificate: Option<String>,
    pub quantity: i64,
    /// In cents.
    pub price: i64,
    pub location: String,
    /// The seller's fulfillment, payment and return policies.
    pub policies: [String; 3],
}

/// The listing as eBay would get it now, or what stops it (`judgeNewEbayListing`).
pub fn judge(scope: &Scope, facts: &Facts) -> Result<New, Stopped> {
    let listing = described(scope, facts).ok_or(Stopped::Other)?;
    // Last, so a listing that something else stops too is not kept for this.
    if stops(&scope.problems, &listing.location) {
        return Err(Stopped::Setup);
    }
    Ok(listing)
}

/// The listing without regard to what is wrong with the setup.
fn described(scope: &Scope, facts: &Facts) -> Option<New> {
    let Scope { setup, scan, .. } = scope;
    let Facts {
        listing, item_id, ..
    } = facts;
    let known = scan.held_items.contains(item_id)
        || facts
            .products
            .iter()
            .any(|p| scan.held_products.contains(p))
        || (scan.assigned.iter()).any(|known| known.link.inventory_item_id == *item_id);
    let graded = listing.graded.as_ref();
    let said = |member: &str| graded.and_then(|card| card[member].as_str());
    let certificate = condition::certificate(said("certificationNumber"));
    let certificate = condition::identifying(certificate.as_deref());
    // A certificate names one physical card, so stock added since the check is found by it too.
    if known || certificate.is_some_and(|slab| scope.listed.contains(slab)) {
        return None;
    }
    // Prices, quantities and the seller's own rules are the ones every later update follows.
    // Stored facts those updates could not follow stop the listing as well.
    let composed = compose(&compose::Facts {
        connection: &scope.connection,
        settings: Some(&scope.settings),
        listing_id: &facts.listing_id,
        listing: Some(listing),
        reference: Reference::Unlinked,
        current: true,
        link: &Link::default(),
    });
    let Ok(Composed::Desired { content, .. }) = composed else {
        return None;
    };
    let quantity = content["quantity"].as_i64()?;
    let price = content["price"]["amountMinor"].as_i64()?;
    let [name, subtitle, summary] = &listing.texts;
    let name = name.as_deref()?;
    let subtitle = subtitle.as_deref().unwrap_or_default();
    let summary = summary.as_deref().unwrap_or_default();

    let options = condition::chosen(&listing.options);
    if price < LEAST || (graded.is_none() && options.is_empty()) {
        return None;
    }
    let game = game(&listing.categories, &facts.games)?.to_owned();
    let condition = condition::of(&options, graded.is_some())?;
    let mut pairs = setup.locations.iter();
    let pair = pairs.find(|pair| facts.storage.as_ref() == Some(&pair.storage))?;
    let policy = |kind: &str| {
        let mut policies = setup.policies.iter();
        policies
            .find(|(known, _)| known == kind)
            .map(|(_, policy)| policy.id.clone())
    };

    let slab = said("gradingCompany").zip(said("grade"));
    let slab = slab.map(|(company, grade)| format!("{company} {grade}"));
    let (card, number) = numbered(name).map_or((name, None), |(card, no)| (card, Some(no)));
    let mut lines = vec![name];
    for line in [subtitle, summary] {
        if !lines.contains(&line) {
            lines.push(line);
        }
    }
    lines.retain(|line| !line.is_empty());
    let lines = lines.iter().map(|line| format!("<p>{}</p>", escaped(line)));
    Some(New {
        sku: sku(item_id),
        title: shorten(
            &[slab.as_deref().unwrap_or_default(), name, subtitle],
            TITLE,
        ),
        description: lines.collect(),
        game,
        card: shorten(&[card], ASPECT),
        number: number.map(|number| shorten(&[number], ASPECT)),
        condition,
        certificate: certificate
            .filter(|text| js::length(text) <= CERTIFICATE)
            .map(str::to_owned),
        quantity,
        price,
        location: pair.location.id.clone(),
        policies: [
            policy("fulfillment")?,
            policy("payment")?,
            policy("return")?,
        ],
    })
}

/// The one game a card's categories name. A card of none or of several is not listed
/// (`resolveGame`).
fn game<'a>(categories: &[String], named: &'a [(String, Option<String>)]) -> Option<&'a str> {
    let mut games = HashSet::new();
    for id in categories {
        let given = named.iter().rfind(|(category, _)| category == id);
        let given = given.and_then(|(_, name)| name.as_deref());
        if let Some(name) = given.filter(|name| !name.is_empty()) {
            games.insert(js::trim(name));
        } else {
            let known = GAMES.iter().filter(|(ids, _)| ids.contains(&id.as_str()));
            games.extend(known.map(|(_, name)| *name));
        }
    }
    let mut games = games.into_iter();
    games
        .next()
        .filter(|name| !name.is_empty() && games.next().is_none())
}

/// Catalog names a card by its name and then its number, as in "Dragonite 4/62":
/// `/^(.+)\s(\S*\d\S*)$/u`.
fn numbered(name: &str) -> Option<(&str, &str)> {
    let (at, space) = name.char_indices().rfind(|(_, c)| js::is_whitespace(*c))?;
    let (card, number) = (&name[..at], &name[at + space.len_utf8()..]);
    let line_end = |c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    let named = !card.is_empty() && !card.contains(line_end);
    (named && number.contains(|c: char| c.is_ascii_digit())).then_some((card, number))
}

/// The parts joined, without cutting a word in half unless one word alone is too long. One
/// cut within a character ends in U+FFFD, where the incumbent sends half of it.
fn shorten(parts: &[&str], most: usize) -> String {
    let words = parts.iter().flat_map(|part| part.split(js::is_whitespace));
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    let text = words.join(" ");
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= most {
        return text;
    }
    let space = units[..=most]
        .iter()
        .rposition(|unit| *unit == u16::from(b' '));
    String::from_utf16_lossy(&units[..space.unwrap_or(most)])
}

fn escaped(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' | '<' | '>' | '"' => out += &format!("&#{};", c as u32),
            _ => out.push(c),
        }
    }
    out
}
