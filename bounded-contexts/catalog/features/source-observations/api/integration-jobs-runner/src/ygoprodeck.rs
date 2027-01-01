//! What YGOPRODeck is asked for, and the records its cards become. `providers/ygoprodeck/adapter.ts`.
use crate::{json, mapping::plain};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, value::RawValue};
use std::collections::{BTreeMap, HashSet};

pub const CARDS: &str = "ygoprodeck:yugioh:single-card:reference-data";
pub const SETS: &str = "ygoprodeck:yugioh:set:reference-data";
/// All that is asked of YGOPRODeck is below it.
pub const HOST: &str = "https://db.ygoprodeck.com/api/v7/";
const UNREADABLE: &str = "YGOPRODeck sent something that cannot be read.";

/// What an import asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// The set itself, by its name or code.
    Reference(String),
    /// The cards of a set, by its name.
    Named(String),
    /// The cards of a set whose name its code is looked up for.
    Coded(String),
    Card(String),
}

impl Plan {
    /// `planImport` of what a target says. No target names a card by its name or its print.
    pub fn read(unit: &str, values: &BTreeMap<&str, String>) -> Result<Self, String> {
        let said = |member: &str| {
            let text = js::trim(values.get(member)?);
            (!text.is_empty()).then(|| text.to_owned())
        };
        let (name, code) = (said("setName"), said("setCode"));
        match unit {
            SETS => name
                .or(code)
                .map(Self::Reference)
                .ok_or("YGOPRODeck set import planning requires setName or setCode."),
            CARDS => said("cardId")
                .map(Self::Card)
                .or(name.map(Self::Named))
                .or(code.map(Self::Coded))
                .ok_or("YGOPRODeck card import planning requires setName, setCode, cardId, or cardName."),
            _ => {
                return Err(format!(
                    "YGOPRODeck adapter does not support Catalog integration unit '{unit}'."
                ));
            }
        }
        .map_err(str::to_owned)
    }
}

/// Where the list of all sets is.
pub fn sets_url() -> String {
    format!("{HOST}cardsets.php")
}

/// Where the cards are that have `value` for a `member`.
pub fn cards_url(member: &str, value: &str) -> String {
    format!("{HOST}cardinfo.php?{member}={}", form(value))
}

/// A value as `URLSearchParams` writes it.
fn form(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        match byte {
            b' ' => out.push('+'),
            b'*' | b'-' | b'.' | b'_' => out.push(byte.into()),
            _ if byte.is_ascii_alphanumeric() => out.push(byte.into()),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// The set of a list that goes by this name, or else by this code.
pub fn found(body: &str, wanted: &str) -> Result<Option<Map<String, Value>>, String> {
    let sent = json::parse(body).ok_or(UNREADABLE)?;
    refused(&sent)?;
    let sets = objects(Some(sent))?;
    let wanted = lookup(Some(&wanted.into()));
    let goes_by = |member: &str| {
        let mut sets = sets.iter();
        sets.find(|set| lookup(set.get(member)) == wanted).cloned()
    };
    Ok(goes_by("set_name").or_else(|| goes_by("set_code")))
}

/// The payload of a set itself.
pub fn reference(set: Map<String, Value>) -> Value {
    Map::from_iter([
        ("kind".to_owned(), "set-reference".into()),
        ("set".to_owned(), set.into()),
        ("sourceUrl".to_owned(), sets_url().into()),
    ])
    .into()
}

/// The cards of an answer as they were sent, and where the next ones are.
pub fn page(body: &str) -> Result<(Vec<Box<RawValue>>, Option<String>), String> {
    let page: BTreeMap<String, Box<RawValue>> =
        serde_json::from_str(body).map_err(|_| UNREADABLE)?;
    let said = |member: &str| match page.get(member) {
        Some(raw) => json::parse(raw.get()).ok_or(UNREADABLE),
        None => Ok(Value::Null),
    };
    refused(&Map::from_iter([("error".to_owned(), said("error")?)]).into())?;
    let cards = page.get("data").filter(|raw| raw.get() != "null");
    let cards = cards.map(|raw| serde_json::from_str(raw.get()));
    let cards = cards.transpose().map_err(|_| UNREADABLE)?;
    let next = match &said("meta")?["next_page"] {
        Value::Null => None,
        Value::String(url) => Some(url.clone()).filter(|url| !url.is_empty()),
        _ => return Err(UNREADABLE.into()),
    };
    Ok((cards.unwrap_or_default(), next))
}

/// An answer may hold only why there is none.
fn refused(sent: &Value) -> Result<(), String> {
    match sent.get("error").and_then(Value::as_str) {
        Some(told) => Err(format!("YGOPRODeck request failed: {told}")),
        None => Ok(()),
    }
}

/// A card without its prices.
#[derive(Debug)]
pub struct Card {
    sent: Map<String, Value>,
    prints: Vec<Map<String, Value>>,
    /// Its picture, if all its prints have the same.
    picture: Option<Value>,
}

impl Card {
    pub fn read(raw: &RawValue) -> Result<Self, String> {
        let Some(Value::Object(mut sent)) = json::parse(raw.get()) else {
            return Err(UNREADABLE.into());
        };
        sent.shift_remove("card_prices");
        let listed = sent.shift_remove("card_sets").filter(|of| !of.is_null());
        let is_listed = listed.is_some();
        let mut listed = objects(listed)?;
        for print in &mut listed {
            print.shift_remove("set_price");
        }
        let prints = prints(&listed);
        if is_listed {
            sent.insert("card_sets".into(), listed.into());
        }
        Ok(Self {
            picture: picture(objects(sent.get("card_images").cloned())?),
            sent,
            prints,
        })
    }

    pub fn has_id(&self, id: &str) -> bool {
        said(self.sent.get("id")).as_deref() == Some(id)
    }

    /// The payloads of its prints in a set.
    pub fn in_set(&self, name: &str, url: &str) -> Result<Vec<Value>, String> {
        let name = lookup(Some(&name.into()));
        let prints = self.prints.iter();
        let prints = prints.filter(|print| lookup(print.get("set_name")) == name);
        prints.map(|print| self.payload(Some(print), url)).collect()
    }

    /// The payload of the card by itself, as the first of its prints.
    pub fn alone(&self, url: &str) -> Result<Value, String> {
        self.payload(self.prints.first(), url)
    }

    fn payload(&self, print: Option<&Map<String, Value>>, url: &str) -> Result<Value, String> {
        said(self.sent.get("id")).ok_or("YGOPRODeck card payload is missing id.")?;
        let print = print.map_or(Value::Null, |print| print.clone().into());
        let mut payload = Map::from_iter([
            ("kind".to_owned(), "single-card".into()),
            ("card".to_owned(), self.sent.clone().into()),
            ("selectedPrint".to_owned(), print),
        ]);
        let picture = self.picture.iter().cloned();
        payload.extend(picture.map(|url| ("imageUrls".to_owned(), vec![url].into())));
        payload.insert("sourceUrl".into(), url.into());
        Ok(payload.into())
    }
}

/// The objects of a list, or none where there is no list.
fn objects(list: Option<Value>) -> Result<Vec<Map<String, Value>>, String> {
    let Some(list) = list.filter(|list| !list.is_null()) else {
        return Ok(Vec::new());
    };
    serde_json::from_value(list).map_err(|_| UNREADABLE.into())
}

/// `ygoprodeckCardPrints`: one print for each set, number and rarity. A row whose rarity is only a
/// note counts where no other has its number.
fn prints(listed: &[Map<String, Value>]) -> Vec<Map<String, Value>> {
    let rows: Vec<_> = listed
        .iter()
        .map(|row| {
            let mut print = row.clone();
            let rarity = rarity(print.shift_remove("set_rarity").as_ref());
            let number = (lookup(row.get("set_name")), lookup(row.get("set_code")));
            if let Some(rarity) = &rarity {
                print.insert("set_rarity".into(), rarity.clone().into());
            }
            (number, rarity.map(|rarity| rarity.to_lowercase()), print)
        })
        .collect();
    let rare = rows.iter().filter(|(_, rarity, _)| rarity.is_some());
    let rare: HashSet<_> = rare.map(|(number, ..)| number.clone()).collect();
    let mut known = HashSet::new();
    let rows = rows.into_iter().filter(|(number, rarity, _)| {
        (rarity.is_some() || !rare.contains(number))
            && known.insert((number.clone(), rarity.clone()))
    });
    rows.map(|(.., print)| print).collect()
}

/// `printedRarity`: the rarity a print has, none where its text is a note about the print.
fn rarity(written: Option<&Value>) -> Option<String> {
    let text = said(written)?;
    let small = text.to_lowercase();
    let notes = ["new", "new artwork", "reprint", "force-smw"];
    let is_debut = small.strip_suffix("debut").is_some_and(|before| {
        let is_word = |of: char| of.is_ascii_alphanumeric() || of == '_';
        let breaks = ['\n', '\r', '\u{2028}', '\u{2029}'];
        !before.ends_with(is_word) && !before.contains(breaks)
    });
    if small.bytes().all(|byte| byte.is_ascii_digit())
        || notes.contains(&small.as_str())
        || is_debut
    {
        return None;
    }
    // Short prints are commons packed less often.
    let known = match small.as_str() {
        "cr" => "Collector's Rare",
        "extra secret" => "Extra Secret Rare",
        "platinum secret rare" => "Platinum Secret Rare",
        "short print" | "super short print" => "Common",
        "starfoil" => "Starfoil Rare",
        _ => return Some(text),
    };
    Some(known.to_owned())
}

/// `ygoprodeckPrintPicture`: nothing says which print has which art, so a card with several has no
/// picture.
fn picture(images: Vec<Map<String, Value>>) -> Option<Value> {
    let images = images.iter().map(|image| said(image.get("image_url")));
    let images: HashSet<_> = images.collect();
    let only = <[_; 1]>::try_from(images.into_iter().collect::<Vec<_>>());
    only.ok().and_then(|[url]| url).map(Value::from)
}

/// `stringValue`
fn said(value: Option<&Value>) -> Option<String> {
    let text = plain(value?)?;
    let text = js::trim(&text);
    (!text.is_empty()).then(|| text.to_owned())
}

/// `normalizeLookup`
fn lookup(value: Option<&Value>) -> String {
    said(value).unwrap_or_default().to_lowercase()
}

#[cfg(test)]
mod tests;
