//! What Lorcast is asked for, and the records its sets and cards become. `providers/lorcast/adapter.ts`.
use crate::{
    address::segment,
    job::{BULK, Estimate},
    json,
    lorcana::{code, text, year},
    mapping::{plain, said},
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub const CARDS: &str = "lorcast:lorcana:single-card:reference-data";
pub const SETS: &str = "lorcast:lorcana:set:reference-data";
/// All that is asked of Lorcast is below it.
pub const HOST: &str = "https://api.lorcast.com/v0/";

/// A set, by its code: the cards in it or the set itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    code: String,
    pub has_cards: bool,
}

/// `normalizeLorcastSet`
struct Set {
    id: String,
    code: String,
    name: String,
    released: Option<String>,
    prereleased: Option<String>,
}

impl Plan {
    /// `planImport` of what a target says. No target names one card of a set.
    pub fn read(unit: &str, values: &BTreeMap<&str, String>) -> Result<Self, String> {
        if ![CARDS, SETS].contains(&unit) {
            return Err(format!(
                "Lorcast adapter does not support Catalog integration unit '{unit}'."
            ));
        }
        let code = text(values, "setCode").ok_or("Lorcast import planning requires setCode.")?;
        // An import by a set's name alone has the name as its code too.
        if text(values, "setName") == Some(code) && !is_code(code) {
            return Err(format!(
                "'{code}' is a set name, not a Lorcast set code. Accept the set that provider discovery found, or enter its code."
            ));
        }
        Ok(Self {
            code: code.to_owned(),
            has_cards: unit == CARDS,
        })
    }

    pub fn url(&self) -> String {
        let cards = if self.has_cards { "/cards" } else { "" };
        format!("{HOST}sets/{}{cards}", segment(&code(&self.code)))
    }

    /// One request, whatever is asked for: `lorcastUsageEstimate`.
    pub fn estimate(&self) -> Estimate {
        let reason = match self.has_cards {
            true => "One selected-set cards request returns every card payload for the set.",
            false => "One selected set request returns set metadata.",
        };
        Estimate {
            strategy: BULK,
            requests: Some(1),
            reason: Some(reason.into()),
            page_size: None,
            fields: Vec::new(),
            fallback: None,
            check: "not-supported".into(),
            credits: Some("Lorcast is a public API with no credentialed usage or credit endpoint.".into()),
            degraded: Some("Respect Lorcast rate guidance: cache API data for at least 24 hours and pace requests.".into()),
        }
    }

    fn wrong(&self) -> String {
        format!("Lorcast set '{}' cannot be read.", self.code)
    }

    /// The cards of an answer.
    pub fn cards(&self, body: &str) -> Result<Vec<Value>, String> {
        match json::parse(body) {
            Some(Value::Array(cards)) => Ok(cards),
            _ => Err(self.wrong()),
        }
    }

    /// `createLorcastSetPayload`
    pub fn set(&self, body: &str) -> Result<Value, String> {
        let sent = json::parse(body).filter(|sent| !sent.is_null());
        let set = Set::read(&sent.ok_or_else(|| self.wrong())?)?;
        let released = set.released.as_deref();
        let key = format!("set:{}", set.id);
        Ok(json!({
            "kind": "lorcana-set-reference",
            "languageCode": "en",
            "observationId": format!("lorcast_set_en_{}", set.id),
            "externalKey": key,
            "sourceUrl": self.url(),
            "sourceUpdatedAt": released,
            "sourcePayload": set.source(None),
            "catalogHashMaterial": {
                "provider": "lorcast",
                "setId": set.id,
                "setCode": set.code,
                "setName": set.name,
                "releaseDate": released,
                "cardCount": null,
            },
            "externalCatalogItemReferences": [],
            "setId": set.id,
            "setCode": set.code,
            "setName": set.name,
            "name": set.name,
            "releaseDate": released,
            "releaseYear": year(released),
            "cardCount": null,
        }))
    }

    /// `createLorcastCardPayload` of one of `count` cards.
    pub fn card(&self, card: &Value, count: usize) -> Result<Value, String> {
        let id = said(card.get("id")).ok_or("Lorcast card payload did not include id.")?;
        let name = name(card).ok_or("Lorcast card payload did not include a name.")?;
        let number = said(card.get("collector_number"))
            .ok_or("Lorcast card payload did not include collector_number.")?;
        let set = Set::read(&card["set"])?;
        let digital = &card["image_uris"]["digital"];
        let sizes = ["large", "normal", "small"].iter();
        let pictures: Vec<_> = sizes.filter_map(|of| said(digital.get(of))).collect();
        let product = said(card.get("tcgplayer_id"));
        let released = said(card.get("released_at"));
        let rarity = said(card.get("rarity"));
        let ink = said(card.get("ink"));
        let kind = self.joined(card.get("type"))?;
        let sold = product.iter();
        let sold: Vec<_> = sold
            .map(|of| json!({ "providerKey": "tcgplayer", "externalKey": format!("product:{of}") }))
            .collect();
        Ok(json!({
            "kind": "lorcana-card-reference",
            "languageCode": "en",
            "observationId": format!("lorcast_card_en_{id}"),
            "externalKey": format!("card:{id}"),
            "sourceUrl": self.url(),
            "sourceUpdatedAt": released,
            "sourcePayload": {
                "provider": "lorcast",
                "set": set.source(Some(count)),
                "card": {
                    "id": id,
                    "name": name,
                    "version": said(card.get("version")),
                    "cardNumber": number,
                    "rarity": rarity,
                    "cardType": kind,
                    "inkColor": ink,
                    "tcgplayerProductId": product,
                    "imageUrls": pictures,
                },
            },
            "catalogHashMaterial": {
                "provider": "lorcast",
                "setId": set.id,
                "setCode": set.code,
                "setName": set.name,
                "cardId": id,
                "cardNumber": number,
                "name": name,
                "rarity": rarity,
                "tcgplayerProductId": product,
            },
            "mergeIdentity": {
                "tcg": "lorcana",
                "productLineName": "Disney Lorcana",
                "setName": set.name,
                "printedProductName": name,
                "collectorNumber": number,
                "languageCode": "en",
                "productForm": "single-card",
            },
            "externalCatalogItemReferences": sold,
            "externalProductReferences": [],
            "imageUrls": pictures,
            "cardId": id,
            "name": name,
            "cardNumber": number,
            "setId": set.id,
            "setCode": set.code,
            "setName": set.name,
            "rarity": rarity,
            "cardType": kind,
            "inkColor": ink,
            "releaseDate": released,
            "releaseYear": year(released.as_deref()),
            "tcgplayerProductId": product,
        }))
    }

    /// The types of a card in one text. What is no list says none.
    fn joined(&self, types: Option<&Value>) -> Result<Option<String>, String> {
        let Some(Value::Array(types)) = types else {
            return Ok(None);
        };
        let words = types.iter().map(|of| match of {
            Value::Null => Ok(String::new()),
            of => plain(of).ok_or_else(|| self.wrong()),
        });
        Ok(Some(words.collect::<Result<Vec<_>, _>>()?.join(" ")))
    }
}

impl Set {
    fn read(sent: &Value) -> Result<Self, String> {
        let code = said(sent.get("code")).ok_or("Lorcast set payload did not include code.")?;
        let code = code.to_uppercase();
        Ok(Self {
            id: said(sent.get("id")).unwrap_or_else(|| code.clone()),
            code,
            name: said(sent.get("name")).ok_or("Lorcast set payload did not include name.")?,
            released: said(sent.get("released_at")),
            prereleased: said(sent.get("prereleased_at")),
        })
    }

    /// `compactSetSourcePayload`
    fn source(&self, count: Option<usize>) -> Value {
        json!({
            "provider": "lorcast",
            "setId": self.id,
            "setCode": self.code,
            "setName": self.name,
            "releaseDate": self.released,
            "prereleaseDate": self.prereleased,
            "cardCount": count,
        })
    }
}

/// `printedCardName`
fn name(card: &Value) -> Option<String> {
    let name = said(card.get("name"))?;
    let version = said(card.get("version"));
    let version = version.filter(|of| !name.to_lowercase().contains(&of.to_lowercase()));
    Some(version.map_or(name.clone(), |version| format!("{name} - {version}")))
}

/// `LORCAST_SET_CODE`: a number, or up to three letters with an optional number.
fn is_code(text: &str) -> bool {
    let number = text.trim_start_matches(|of: char| of.is_ascii_alphabetic());
    let letters = text.len() - number.len();
    number.bytes().all(|byte| byte.is_ascii_digit())
        && (letters > 0 || !number.is_empty())
        && letters <= 3
        && number.len() <= 3
}

#[cfg(test)]
mod tests;
