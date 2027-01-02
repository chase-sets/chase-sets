//! What a card eBay does not have yet would be listed as (`ebay-publication/domain/new-listing.ts`).
use crate::{condition, matching::Scan, sku};
use chase_sets_channels_desired_state_runner::{
    compose::{self, Composed, Connection, Listing, Reference, Settings, compose},
    link::Link,
};
use chase_sets_channels_ebay_setup_check_runner::problems::{Problem as Wrong, stops};
use chase_sets_channels_ebay_setup_runner::Selection;
use chase_sets_projection_runner::js;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// eBay's category for a single card of a trading card game, raw or graded.
const SINGLE_CARDS: &str = "183454";
/// eBay's category for a single collectible card or sticker of no game and no sport.
const OTHER_CARDS: &str = "183050";
/// Catalog's category for such cards.
const OF_NO_GAME: &str = "ctg_seed_collectible_cards";
/// eBay refuses a fixed price below this many cents.
pub const LEAST: i64 = 99;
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
    pub problems: Vec<Wrong>,
    pub scan: Scan,
    /// The graded cards the last check saw for sale on eBay.
    pub listed: Vec<Slab>,
}

/// A graded card the seller's last check saw for sale on eBay (`ListedSlab`). The page tells it
/// in the order it is stored in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Slab {
    pub title: Option<String>,
    pub certificate: String,
}

/// What stops a listing and its seller can change (`newListingProblems`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem {
    Matches,
    Location,
    Setup,
    Price,
    Condition,
    Sealed,
    Game,
    Settings,
}

impl Problem {
    /// All of them, in the order a seller is shown them.
    pub const ALL: [Self; 8] = [
        Self::Matches,
        Self::Location,
        Self::Setup,
        Self::Price,
        Self::Condition,
        Self::Sealed,
        Self::Game,
        Self::Settings,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Matches => "matches",
            Self::Location => "location",
            Self::Setup => "setup",
            Self::Price => "price",
            Self::Condition => "condition",
            Self::Sealed => "sealed",
            Self::Game => "game",
            Self::Settings => "settings",
        }
    }
}

/// Why a listing cannot be sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stopped {
    Problem(Problem),
    /// eBay has this same slab in another listing.
    OnEbay(Slab),
    /// Sold out, not for sale, or already on eBay: nothing its seller is told.
    Unavailable,
    /// Stored facts that say nothing a later update could follow.
    Unread,
}

impl Stopped {
    /// Only the seller's eBay setup is in the way.
    pub(crate) const SETUP: Self = Self::Problem(Problem::Setup);

    /// What the seller can change, where there is something.
    pub fn problem(&self) -> Option<Problem> {
        match self {
            Self::Problem(problem) => Some(*problem),
            Self::OnEbay(_) => Some(Problem::Matches),
            Self::Unavailable | Self::Unread => None,
        }
    }
}

/// Everything eBay needs for a listing it does not have yet, apart from its photos
/// (`NewEbayListing`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct New {
    pub sku: String,
    pub title: String,
    pub description: String,
    /// None for a card of no game.
    pub game: Option<String>,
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

impl New {
    /// The category it is listed in on eBay.
    pub(crate) fn category(&self) -> &'static str {
        self.game.as_ref().map_or(OTHER_CARDS, |_| SINGLE_CARDS)
    }
}

/// Why a composed listing may be blocked when only the seller's own rules are in the way, and when
/// its price is as well.
const RULES: [&str; 3] = [
    "listing-excluded",
    "category-not-allowed",
    "low-stock-withheld",
];
const PRICES: [&str; 3] = ["missing-price", "price-out-of-range", "invalid-currency"];

fn blocked(reasons: &[&str]) -> Stopped {
    if reasons.iter().all(|reason| RULES.contains(reason)) {
        return Stopped::Problem(Problem::Settings);
    }
    let price = |reason: &&str| RULES.contains(reason) || PRICES.contains(reason);
    if reasons.iter().all(price) {
        return Stopped::Problem(Problem::Price);
    }
    Stopped::Unavailable
}

/// The listing as eBay would get it now, or the first thing that stops it
/// (`judgeNewEbayListing`).
pub fn judge(scope: &Scope, facts: &Facts) -> Result<New, Stopped> {
    let Scope { setup, scan, .. } = scope;
    let Facts {
        listing, item_id, ..
    } = facts;
    let mut assigned = scan.assigned.iter();
    let known = assigned.find(|known| known.link.inventory_item_id == *item_id);
    if known.is_some_and(|it| it.managed && it.link.connection_id == scope.connection.id) {
        return Err(Stopped::Unavailable);
    }
    // Prices, quantities and the seller's own rules are the ones every later update follows.
    let composed = compose(&compose::Facts {
        connection: &scope.connection,
        settings: Some(&scope.settings),
        listing_id: &facts.listing_id,
        listing: Some(listing),
        reference: Reference::Unlinked,
        current: true,
        link: &Link::default(),
    });
    let content = match composed.map_err(|_| Stopped::Unread)? {
        Composed::Blocked(reasons) => return Err(blocked(&reasons)),
        Composed::Desired { content, .. } => content,
    };
    let [name, subtitle, summary] = &listing.texts;
    let name = name.as_deref().ok_or(Stopped::Unavailable)?;
    let quantity = content["quantity"].as_i64().ok_or(Stopped::Unread)?;
    let price = content["price"]["amountMinor"].as_i64();
    let price = price.ok_or(Stopped::Unread)?;

    let graded = listing.graded.as_ref();
    let said = |member: &str| graded.and_then(|card| card[member].as_str());
    let certificate = condition::certificate(said("certificationNumber"));
    let certificate = condition::identifying(certificate.as_deref());
    // A certificate names one physical card, so stock added since the check is found by it too.
    let mut listed = scope.listed.iter();
    if let Some(slab) = listed.find(|slab| certificate == Some(slab.certificate.as_str())) {
        return Err(Stopped::OnEbay(slab.clone()));
    }
    let stop = |problem| Err(Stopped::Problem(problem));
    let mut products = facts.products.iter();
    if known.is_some()
        || scan.held_items.contains(item_id)
        || products.any(|product| scan.held_products.contains(product))
    {
        return stop(Problem::Matches);
    }

    let options = condition::chosen(&listing.options);
    if graded.is_none() && options.is_empty() {
        return stop(Problem::Sealed);
    }
    // A card is of one game, or is filed as one of none and nowhere else: another category may be
    // a game's own without naming that game.
    let games = games(&listing.categories, &facts.games);
    let game = match games.as_slice() {
        [] if !listing.categories.is_empty()
            && listing.categories.iter().all(|id| id == OF_NO_GAME) =>
        {
            None
        }
        [game] if !game.is_empty() && !listing.categories.iter().any(|id| id == OF_NO_GAME) => {
            Some((*game).to_owned())
        }
        _ => return stop(Problem::Game),
    };
    let Some(condition) = condition::of(&options, graded.is_some()) else {
        return stop(Problem::Condition);
    };
    let condition = match game {
        Some(_) => condition,
        None => condition::of_no_game(&condition).ok_or(Stopped::Problem(Problem::Game))?,
    };
    if price < LEAST {
        return stop(Problem::Price);
    }
    let mut pairs = setup.locations.iter();
    let pair = pairs.find(|pair| facts.storage.as_ref() == Some(&pair.storage));
    let Some(pair) = pair else {
        return stop(Problem::Location);
    };
    // Last, so a listing that something else stops too is not kept for this.
    if stops(&scope.problems, &pair.location.id) {
        return Err(Stopped::SETUP);
    }
    let policy = |kind: &str| {
        let mut policies = setup.policies.iter();
        let policy = policies.find(|(known, _)| known == kind);
        policy.map(|(_, it)| it.id.clone()).ok_or(Stopped::Unread)
    };
    let subtitle = subtitle.as_deref().unwrap_or_default();
    let summary = summary.as_deref().unwrap_or_default();

    let slab = said("gradingCompany").zip(said("grade"));
    let slab = slab.map(|(company, grade)| format!("{company} {grade}"));
    // A card of no game may have no number, or a name that ends in one, as "Apollo 11".
    let numbered = game.as_ref().and_then(|_| numbered(name));
    let (card, number) = numbered.map_or((name, None), |(card, no)| (card, Some(no)));
    let mut lines = vec![name];
    for line in [subtitle, summary] {
        if !lines.contains(&line) {
            lines.push(line);
        }
    }
    lines.retain(|line| !line.is_empty());
    let lines = lines.iter().map(|line| format!("<p>{}</p>", escaped(line)));
    Ok(New {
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

/// Every game a card's categories name (`resolveGames`).
fn games<'a>(categories: &[String], named: &'a [(String, Option<String>)]) -> Vec<&'a str> {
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
    games.into_iter().collect()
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
