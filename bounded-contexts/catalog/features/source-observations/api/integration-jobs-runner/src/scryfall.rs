//! What Scryfall is asked for, and the records its cards become. `providers/scryfall/adapter.ts`.
use crate::{json, mapping::plain, normalize::UNREADABLE};
use chase_sets_catalog_sync_scope_planner::championship::{self, Deck};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, value::RawValue};
use std::collections::BTreeMap;

pub const CARDS: &str = "scryfall:mtg:single-card:reference-data";
pub const PICTURES: &str = "scryfall:mtg:single-card:image-evidence";
/// All that is asked of Scryfall is below it.
pub const HOST: &str = "https://api.scryfall.com/";

/// What an import asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// Every print of a set, by its code.
    Set(String),
    /// A World Championship deck, whose cards are some of a set's.
    Deck(&'static Deck),
    Card(String),
}

impl Plan {
    /// `planImport` of what a target says.
    pub fn read(unit: &str, values: &BTreeMap<&str, String>) -> Result<Self, String> {
        if ![CARDS, PICTURES].contains(&unit) {
            return Err(format!(
                "Scryfall adapter does not support Catalog integration unit '{unit}'."
            ));
        }
        let said = |member: &str| {
            let text = js::trim(values.get(member)?);
            (!text.is_empty()).then(|| text.to_owned())
        };
        let card = said("cardId");
        let set = said("setCode").or_else(|| said("setName").filter(|_| card.is_none()));
        let told = "Scryfall import planning requires setCode, cardId, or exactName.";
        let Some(set) = set else {
            return card.map(Self::Card).ok_or_else(|| told.to_owned());
        };
        if let Some(words) = championship::code_refused(&set) {
            return Err(words);
        }
        Ok(championship::deck(&set).map_or(Self::Set(set), Self::Deck))
    }

    pub fn url(&self) -> String {
        match self {
            Self::Set(code) => set_url(code),
            Self::Deck(deck) => set_url(&deck.scryfall_set),
            Self::Card(id) => format!("{HOST}cards/{id}"),
        }
    }

    /// What a page of it is called where it cannot be read.
    pub fn place(&self, page: usize) -> String {
        match self {
            Self::Set(_) | Self::Deck(_) => format!("/cards/search page {page}"),
            Self::Card(_) => "/cards/:id".to_owned(),
        }
    }

    /// The cards of an answer as they were sent, and where the next ones are. None where the
    /// answer is not one.
    pub fn cards(&self, body: &str) -> Option<(Vec<Box<RawValue>>, Option<String>)> {
        if matches!(self, Self::Card(_)) {
            return Some((vec![serde_json::from_str(body).ok()?], None));
        }
        let page: BTreeMap<String, Box<RawValue>> = serde_json::from_str(body).ok()?;
        let said = |member: &str| page.get(member).and_then(|raw| json::parse(raw.get()));
        let cards = page.get("data").filter(|raw| raw.get() != "null");
        let cards = cards.map(|raw| serde_json::from_str(raw.get()));
        let cards: Vec<Box<RawValue>> = cards.transpose().ok()?.unwrap_or_default();
        let has_more = said("has_more") == Some(true.into());
        let next = said("next_page").filter(|_| has_more);
        let next = next.as_ref().and_then(Value::as_str);
        Some((cards, next.filter(|url| !url.is_empty()).map(str::to_owned)))
    }

    /// Why none of these cards is recorded: no year of World Championship decks goes into another
    /// set, whatever Scryfall answers.
    pub fn refused(&self, cards: &[Box<RawValue>]) -> Option<String> {
        if !matches!(self, Self::Set(_)) {
            return None;
        }
        cards.iter().find_map(|card| {
            let card = json::parse(card.get())?;
            let set = card.get("set").and_then(Value::as_str)?;
            let is_year = !championship::decks_of(set).is_empty();
            is_year.then(|| championship::whole_refused(set)).flatten()
        })
    }

    /// `championshipCard`: gives a card of a World Championship deck that deck as its set. False
    /// where the card is none of those asked for.
    fn place_in_deck(&self, card: &mut Map<String, Value>) -> Result<bool, String> {
        if matches!(self, Self::Set(_)) {
            return Ok(true);
        }
        let said = |member: &str| card.get(member).and_then(Value::as_str).unwrap_or_default();
        let set = said("set");
        let deck = championship::deck_of_card(set, said("collector_number"));
        if let Self::Deck(wanted) = self
            && deck != Some(*wanted)
        {
            return Ok(false);
        }
        let Some(deck) = deck else {
            return if championship::decks_of(set).is_empty() {
                Ok(true)
            } else {
                Err(NO_CARD_OF_A_DECK.to_owned())
            };
        };
        card.insert("set".to_owned(), deck.code.as_str().into());
        card.insert("set_id".to_owned(), deck.code.as_str().into());
        card.insert("set_name".to_owned(), deck.name.as_str().into());
        Ok(true)
    }
}

const NO_CARD_OF_A_DECK: &str = "This is a player's bio, a deck list, a blank card or an advert from a World Championship deck, so it is not imported.";

fn set_url(code: &str) -> String {
    let query = encoded(&format!("set:{code}"));
    format!("{HOST}cards/search?q={query}&unique=prints")
}

/// `encodeURIComponent`
pub(crate) fn encoded(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte.into());
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// A foil finish of a Magic card.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Finish {
    /// The end of its keys.
    pub key: &'static str,
    /// What its variant is called.
    pub variant: &'static str,
}

/// The finishes a card of Scryfall or MTGJSON is printed in, the nonfoil first, which is none.
/// `magicCardFinishes`. A text lists what stands in it. None where it is neither that nor a list.
pub fn finishes(listed: Option<&Value>) -> Option<Vec<Option<Finish>>> {
    let listed = listed.unwrap_or(&Value::Null);
    if !matches!(listed, Value::Null | Value::String(_) | Value::Array(_)) {
        return None;
    }
    let is_listed = |finish: &str| match listed {
        Value::String(text) => text.contains(finish),
        Value::Array(listed) => listed.contains(&finish.into()),
        _ => false,
    };
    let foils = [("foil", "Foil"), ("etched", "Etched Foil")].into_iter();
    let foils = foils.filter(|(key, _)| is_listed(key));
    let foils: Vec<_> = foils
        .map(|(key, variant)| Some(Finish { key, variant }))
        .collect();
    let has_plain = foils.is_empty() || is_listed("nonfoil");
    let plain = has_plain.then_some(None);
    Some(plain.into_iter().chain(foils).collect())
}

/// The languages Magic sells sets in, by Scryfall's codes.
const READABLE: [&str; 11] = [
    "en", "es", "fr", "de", "it", "pt", "ja", "ko", "ru", "zhs", "zht",
];

/// `sanitizeScryfallCard`: a card with two printed sides has its pictures on each side only, so
/// its front's are the card's.
fn take_front(card: &mut Map<String, Value>) {
    if card.get("image_uris").is_some_and(|uris| !uris.is_null()) {
        return;
    }
    let front = card.get("card_faces").and_then(|faces| faces.get(0));
    let front = front.and_then(|face| face.get("image_uris"));
    if let Some(uris) = front.filter(|uris| uris.is_object()).cloned() {
        card.insert("image_uris".to_owned(), uris);
    }
}

/// `sanitizeScryfallCard`: a printed name in another language is none a collector can read, so the
/// card goes by its English one.
fn set_aside(card: &mut Map<String, Value>) {
    let is_unreadable = match card.get("lang") {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::String(language)) => {
            !language.is_empty() && !READABLE.contains(&language.as_str())
        }
        Some(Value::Number(number)) => number.as_f64() != Some(0.0),
        Some(_) => true,
    };
    if is_unreadable && let Some(name) = card.shift_remove("printed_name") {
        card.insert(UNREADABLE.to_owned(), name);
    }
}

/// The payloads of one card, one for each finish it is printed in, nonfoil first. None of a card that
/// was not asked for.
pub fn payloads(plan: &Plan, unit: &str, card: &RawValue) -> Result<Vec<Value>, String> {
    let card = json::parse(card.get());
    let wrong = "Scryfall card payload cannot be read.";
    let card = card.ok_or(wrong)?;
    let missing = "Scryfall card payload is missing id.";
    let Value::Object(mut card) = card else {
        return Err(missing.into());
    };
    if !plan.place_in_deck(&mut card)? {
        return Ok(Vec::new());
    }
    card.shift_remove("prices");
    take_front(&mut card);
    set_aside(&mut card);
    let id = card.get("id").and_then(plain);
    if id.is_none_or(|id| js::trim(&id).is_empty()) {
        return Err(missing.into());
    }
    // What an image evidence record says of its pictures beside the card.
    let pictures = card.get("image_uris").filter(|uris| !uris.is_null());
    let pictures = pictures.cloned().unwrap_or_else(|| Map::new().into());
    let made = |print: Map<String, Value>, finish: Option<Value>| {
        let mut payload = Map::new();
        let kind = if unit == PICTURES {
            "image-evidence"
        } else {
            "single-card"
        };
        payload.insert("kind".into(), kind.into());
        payload.insert("card".into(), print.into());
        payload.extend(finish.map(|finish| ("finish".to_owned(), finish)));
        if unit == PICTURES {
            payload.insert("imageUris".into(), pictures.clone());
        }
        Value::from(payload)
    };

    let finishes = finishes(card.get("finishes")).ok_or(wrong)?;
    let count = finishes.len();
    let mut payloads = Vec::with_capacity(count);
    for (at, finish) in finishes.into_iter().enumerate() {
        let mut print = card.clone();
        let Some(Finish { key, variant }) = finish else {
            payloads.push(made(print, None));
            continue;
        };
        let product = print.shift_remove("tcgplayer_id");
        let etched = print.shift_remove("tcgplayer_etched_id");
        let own = match key {
            // Most etched cards are sold as a product of their own.
            "etched" => etched
                .filter(|id| !id.is_null())
                .or(product.filter(|_| count == 1)),
            _ => product,
        };
        print.extend(own.map(|id| ("tcgplayer_id".to_owned(), id)));
        let mut finish = Map::from_iter([
            ("key".to_owned(), key.into()),
            ("variant".to_owned(), variant.into()),
        ]);
        // It shares the product of the nonfoil before it.
        if key == "foil" && at > 0 {
            finish.insert("tcgplayerPrinting".into(), "foil".into());
        }
        payloads.push(made(print, Some(finish.into())));
    }
    Ok(payloads)
}
