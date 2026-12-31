//! The rarity of a Japanese card from the English print of the same artwork.
//! `english-print-rarity.ts`.
use super::alike;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashSet;

/// `sharedRarities`
const SHARED: [&str; 3] = [
    "Illustration rare",
    "Special illustration rare",
    "Ultra Rare",
];

/// One card of a TCGdex set, whatever its printings, and the observation that speaks for it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Card {
    pub observation: String,
    pub external: String,
    pub hash: String,
    pub id: Option<String>,
    pub set: Option<String>,
    pub number: Option<String>,
    /// The count printed on the cards of the set.
    pub official: Value,
    pub total: Value,
    pub category: Option<String>,
    pub illustrator: Option<String>,
    pub rarity: Option<String>,
    pub hp: Value,
    pub retreat: Value,
    pub attacks: Value,
}

/// `englishSetIds`
fn reprinted(set: &str) -> &'static [&'static str] {
    match set {
        "SV1S" => &["sv01"],
        "SV1a" | "SV2D" | "SV2P" => &["sv02"],
        "SV3" => &["sv03"],
        "SV3a" | "SV4K" | "SV4M" => &["sv04"],
        "SV7" => &["sv07"],
        "SV7a" => &["sv07", "sv08"],
        "SV8a" => &["sv08.5"],
        _ => &[],
    }
}

/// `englishSetIdsOf`: the English sets to look in for the card with this key.
pub fn sets_of(external: &str) -> &'static [&'static str] {
    reprinted(external.split('-').next().unwrap_or_default())
}

/// `englishPrintWithRarity`: the print that settles the rarity of this card, if one does.
pub fn matching(card: &Card, english: Vec<Card>) -> Option<Card> {
    let sets = reprinted(card.set.as_deref()?);
    let is_stated = |rarity: &String| !js::trim(rarity).is_empty();
    if sets.is_empty() || card.rarity.as_ref().is_some_and(is_stated) {
        return None;
    }
    let artwork = artwork(card)?;
    if !sets.iter().all(|set| is_complete(&english, set)) {
        return None;
    }
    let is_same = |print: &Card| {
        let set = print.set.as_deref();
        set.is_some_and(|set| sets.contains(&set))
            && self::artwork(print).is_some_and(|own| alike(&own, &artwork))
    };
    let mut matches: Vec<Card> = english.into_iter().filter(is_same).collect();
    matches.sort_by_cached_key(|print| {
        let id = print.id.as_deref().unwrap_or_default();
        id.encode_utf16().collect::<Vec<_>>()
    });
    let rarity = matches.first()?.rarity.as_deref()?;
    let mut all = matches.iter();
    let is_settled =
        SHARED.contains(&rarity) && all.all(|print| print.rarity.as_deref() == Some(rarity));
    is_settled.then(|| matches.swap_remove(0))
}

/// Whether every card of the set is stored.
fn is_complete(english: &[Card], set: &str) -> bool {
    let of_set = || {
        let all = english.iter();
        all.filter(|print| print.set.as_deref() == Some(set))
    };
    let total = of_set().next().and_then(|print| print.total.as_f64());
    let cards: HashSet<_> = of_set().map(|print| &print.id).collect();
    total.is_some_and(|total| total != 0.0 && cards.len() as f64 >= total)
}

/// `artworkOf`: what both languages print alike on one artwork.
fn artwork(card: &Card) -> Option<Value> {
    let number = card.number.as_deref()?;
    let is_number = !number.is_empty() && number.bytes().all(|of| of.is_ascii_digit());
    let is_above = is_number && number.parse::<f64>().ok()? > card.official.as_f64()?;
    let illustrator = card.illustrator.as_deref()?.to_lowercase();
    let illustrator = illustrator.chars().filter(|of| of.is_alphanumeric());
    let illustrator: String = illustrator.collect();
    let has_hp = match &card.hp {
        Value::Null | Value::Bool(false) => false,
        Value::Number(hp) => hp.as_f64() != Some(0.0),
        Value::String(hp) => !hp.is_empty(),
        _ => true,
    };
    let is_told = is_above && has_hp && !illustrator.is_empty();
    let attacks = card.attacks.as_array()?;
    if card.category.as_deref() != Some("Pokemon") || !is_told || attacks.is_empty() {
        return None;
    }
    let retreat = match &card.retreat {
        Value::Null => json!(0),
        retreat => retreat.clone(),
    };
    let attacks: Vec<Value> = attacks.iter().map(attack).collect();
    Some(json!([illustrator, card.hp, retreat, attacks]))
}

/// How much energy it costs, and the digits of its damage.
fn attack(attack: &Value) -> Value {
    let of = |member: &str| attack.get(member).unwrap_or(&Value::Null);
    let cost = of("cost").as_array().map_or(0, Vec::len);
    let damage = match of("damage") {
        Value::String(damage) => damage.clone(),
        damage => js::stringify(damage),
    };
    let digits: String = damage.chars().filter(char::is_ascii_digit).collect();
    json!([cost, digits])
}

#[cfg(test)]
pub mod tests;
