//! What LorcanaJSON is asked for, and the records its files become. `providers/lorcanajson/adapter.ts`.
use crate::{
    job::{BULK, Estimate},
    json,
    lorcana::{code, text, year},
    mapping::said,
    mtgjson::{Members, members},
};
use serde_json::{Value, json, value::RawValue};
use std::{collections::BTreeMap, time::Duration};

pub const CARDS: &str = "lorcanajson:lorcana:single-card:reference-data";
pub const SETS: &str = "lorcanajson:lorcana:set:reference-data";
/// All that is asked of LorcanaJSON is below it.
pub const HOST: &str = "https://lorcanajson.org/files/current/en/";
/// How long a file may take.
pub const READING: Duration = Duration::from_secs(30);
pub const LATE: &str = "LorcanaJSON request timed out before the provider returned a response.";

/// A set or a promo grouping, by its code: the cards in it or the set itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    /// As the job says it.
    given: String,
    code: String,
    pub has_cards: bool,
}

/// What a file says of a set, and the set's cards as they were sent.
pub struct File<'a> {
    url: String,
    /// `formatVersion` and `generatedOn` of the file.
    format: Value,
    generated: Value,
    code: String,
    name: String,
    released: Option<String>,
    count: Option<usize>,
    pub cards: Vec<&'a RawValue>,
}

/// A finish a card is recorded in. Only the foil of a card that is printed nonfoil too has a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Finish {
    key: Option<&'static str>,
    variant: Option<&'static str>,
}

impl Plan {
    /// `planImport` of what a target says. No target names one card of a set.
    pub fn read(unit: &str, values: &BTreeMap<&str, String>) -> Result<Self, String> {
        if ![CARDS, SETS].contains(&unit) {
            return Err(format!(
                "LorcanaJSON adapter does not support Catalog integration unit '{unit}'."
            ));
        }
        let given = text(values, "setCode").ok_or("LorcanaJSON import planning requires setCode.");
        let given = given?.to_owned();
        Ok(Self {
            code: code(&given),
            given,
            has_cards: unit == CARDS,
        })
    }

    /// Only a numbered set has a file of its own. Any other code is that of a promo grouping, whose
    /// cards are in the file of all cards.
    fn has_file(&self) -> bool {
        let number = self.code.strip_prefix('Q').unwrap_or(&self.code);
        !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
    }

    pub fn url(&self) -> String {
        match self.has_file() {
            true => format!("{HOST}sets/setdata.{}.json", self.code),
            false => format!("{HOST}allCards.json"),
        }
    }

    /// One file, whatever is asked for.
    pub fn estimate(&self) -> Estimate {
        let reason = match (self.has_file(), self.has_cards) {
            (true, true) => "One selected set file contains every card payload for the set.",
            (true, false) => "One selected set file contains set metadata and card list.",
            _ => {
                "allCards.json is the only LorcanaJSON file that publishes a promo grouping's cards."
            }
        };
        Estimate {
            strategy: BULK,
            requests: Some(1),
            reason: Some(reason.into()),
            page_size: None,
            fields: Vec::new(),
            fallback: None,
            check: "not-supported".into(),
            credits: None,
            degraded: None,
        }
    }

    fn wrong(&self) -> String {
        format!("LorcanaJSON set '{}' cannot be read.", self.given)
    }

    /// `fetchLorcanajsonImportSource`
    pub fn file<'a>(&self, body: &'a str) -> Result<File<'a>, String> {
        let wrong = || self.wrong();
        let sent: Members<'a> = serde_json::from_str(body).map_err(|_| wrong())?;
        let parsed = |of: &Members<'_>, member: &str| match of.get(member) {
            Some(raw) => json::parse(raw.get()).ok_or_else(wrong),
            None => Ok(Value::Null),
        };
        let about = sent.get("metadata").map(|raw| members(raw));
        let about = about.unwrap_or_default();
        let (format, generated) = (
            parsed(&about, "formatVersion")?,
            parsed(&about, "generatedOn")?,
        );
        let listed = sent.get("cards").filter(|raw| raw.get() != "null");
        let listed = listed.map(|raw| serde_json::from_str::<Vec<&RawValue>>(raw.get()));
        let listed = listed.transpose().map_err(|_| wrong())?;
        let all = listed.as_ref().map(Vec::len);
        let (has_file, mut cards) = (self.has_file(), Vec::new());
        if has_file {
            let name = said(Some(&parsed(&sent, "name")?));
            let name = name.ok_or("LorcanaJSON set payload did not include a name.")?;
            for card in listed.unwrap_or_default() {
                if self.grouping(card)?.is_none() {
                    cards.push(card);
                }
            }
            let own = said(Some(&parsed(&sent, "code")?)).map(|own| own.to_uppercase());
            return Ok(File {
                url: self.url(),
                format,
                generated,
                code: own.unwrap_or_else(|| self.code.clone()),
                name,
                released: said(Some(&parsed(&sent, "releaseDate")?)),
                count: all,
                cards,
            });
        }
        let grouping = &self.code;
        if self.names_a_set(&parsed(&sent, "sets")?)? {
            return Err(format!(
                "LorcanaJSON promo grouping '{grouping}' collides with a set code."
            ));
        }
        for card in listed.unwrap_or_default() {
            if self.grouping(card)?.as_ref() == Some(grouping) {
                cards.push(card);
            }
        }
        if cards.is_empty() {
            return Err(format!(
                "LorcanaJSON allCards.json did not include promo grouping '{grouping}'."
            ));
        }
        Ok(File {
            url: self.url(),
            format,
            generated,
            code: grouping.clone(),
            name: grouping.clone(),
            released: None,
            count: Some(cards.len()),
            cards,
        })
    }

    /// `promoGroupingCode`
    fn grouping(&self, card: &RawValue) -> Result<Option<String>, String> {
        if card.get() == "null" {
            return Err(self.wrong());
        }
        let said_of = members(card).remove("promoGrouping");
        let grouping = said_of.map(|raw| json::parse(raw.get()).ok_or_else(|| self.wrong()));
        let grouping = said(grouping.transpose()?.as_ref());
        Ok(grouping.map(|of| of.to_uppercase()))
    }

    /// Whether one of these sets has the code.
    fn names_a_set(&self, sets: &Value) -> Result<bool, String> {
        let sets = match sets {
            Value::Null => return Ok(false),
            Value::Object(sets) => sets,
            _ => return Err(self.wrong()),
        };
        if sets.values().any(Value::is_null) {
            return Err(self.wrong());
        }
        Ok(sets.iter().any(|(key, set)| {
            let own = set.get("code").filter(|own| !own.is_null());
            code(&said(own).unwrap_or_else(|| key.clone())) == self.code
        }))
    }
}

impl File<'_> {
    /// `sourceUpdatedAt`
    fn updated(&self) -> Value {
        match &self.generated {
            Value::Null => self.released.clone().into(),
            generated => generated.clone(),
        }
    }

    /// `compactSetSourcePayload`
    fn source(&self) -> Value {
        json!({
            "provider": "lorcanajson",
            "formatVersion": self.format,
            "generatedOn": self.generated,
            "setId": self.code,
            "setCode": self.code,
            "setName": self.name,
            "releaseDate": self.released,
            "cardCount": self.count,
        })
    }

    /// `createLorcanajsonSetPayload`
    pub fn reference(&self) -> Value {
        json!({
            "kind": "lorcana-set-reference",
            "languageCode": "en",
            "observationId": format!("lorcanajson_set_en_{}", self.code),
            "externalKey": format!("set:{}", self.code),
            "sourceUrl": self.url,
            "sourceUpdatedAt": self.updated(),
            "sourcePayload": self.source(),
            "catalogHashMaterial": self.source(),
            "externalCatalogItemReferences": [],
            "setId": self.code,
            "setCode": self.code,
            "setName": self.name,
            "name": self.name,
            "releaseDate": self.released,
            "releaseYear": year(self.released.as_deref()),
            "cardCount": self.count,
        })
    }

    /// The payloads of one of its cards, one for each finish.
    pub fn payloads(&self, card: &RawValue) -> Result<Vec<Value>, String> {
        let wrong = || "LorcanaJSON card payload cannot be read.".to_owned();
        let card = json::parse(card.get()).ok_or_else(wrong)?;
        let finishes = finishes(card.get("foilTypes")).ok_or_else(wrong)?;
        let finishes = finishes.into_iter();
        finishes.map(|finish| self.payload(&card, finish)).collect()
    }

    /// `createLorcanajsonCardPayload`
    fn payload(&self, card: &Value, Finish { key, variant }: Finish) -> Result<Value, String> {
        let first = |members: &[&str]| {
            let mut said_of = members.iter().filter_map(|member| card.get(member));
            said(said_of.find(|of| !of.is_null()))
        };
        let id = first(&["id"]).ok_or("LorcanaJSON card payload did not include id.")?;
        let name = first(&["fullName", "simpleName", "name"])
            .ok_or("LorcanaJSON card payload did not include a name.")?;
        let number =
            first(&["number"]).ok_or("LorcanaJSON card payload did not include a number.")?;
        let pictures = &card["images"];
        let foil = said(pictures.get("fullFoil")).filter(|_| variant == Some("Foil"));
        let pictures = match foil {
            Some(foil) => vec![foil],
            None => {
                let pictures = [pictures.get("full"), pictures.get("thumbnail")].into_iter();
                pictures.filter_map(said).collect()
            }
        };
        let product = said(card["externalLinks"].get("tcgPlayerId"));
        // TCGplayer lists a card's nonfoil and foil under one product.
        let suffix = |mark: char| key.map(|key| format!("{mark}{key}")).unwrap_or_default();
        let sold = product.iter().map(|of| {
            json!({ "providerKey": "tcgplayer", "externalKey": format!("product:{of}{}", suffix(':')) })
        });
        let sold: Vec<_> = sold.collect();
        let (rarity, kind, ink) = (
            first(&["rarity"]),
            first(&["typeText", "type"]),
            first(&["color"]),
        );
        Ok(json!({
            "kind": "lorcana-card-reference",
            "languageCode": "en",
            "observationId": format!("lorcanajson_card_en_{id}{}", suffix('_')),
            "externalKey": format!("card:{id}{}", suffix(':')),
            "sourceUrl": self.url,
            "sourceUpdatedAt": self.updated(),
            "sourcePayload": {
                "provider": "lorcanajson",
                "formatVersion": self.format,
                "generatedOn": self.generated,
                "set": self.source(),
                "card": {
                    "id": id,
                    "name": name,
                    "cardNumber": number,
                    "rarity": rarity,
                    "cardType": kind,
                    "inkColor": ink,
                    "foilTypes": card.get("foilTypes"),
                    "tcgplayerProductId": product,
                    "imageUrls": pictures,
                },
            },
            "catalogHashMaterial": {
                "provider": "lorcanajson",
                "formatVersion": self.format,
                "generatedOn": self.generated,
                "setId": self.code,
                "setCode": self.code,
                "setName": self.name,
                "cardId": id,
                "cardNumber": number,
                "name": name,
                "rarity": rarity,
                "finish": variant,
                "tcgplayerProductId": product,
            },
            "mergeIdentity": {
                "tcg": "lorcana",
                "productLineName": "Disney Lorcana",
                "setName": self.name,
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
            "cardVariantKey": key,
            "cardVariantLabel": variant,
            "setId": self.code,
            "setCode": self.code,
            "setName": self.name,
            "rarity": rarity,
            "cardType": kind,
            "inkColor": ink,
            "releaseDate": self.released,
            "releaseYear": year(self.released.as_deref()),
            "tcgplayerProductId": product,
        }))
    }
}

/// `lorcanajsonCardFinishes`, or none where it is no list. Several foils count as one.
fn finishes(listed: Option<&Value>) -> Option<Vec<Finish>> {
    let of = |key, variant| Finish { key, variant };
    let listed = match listed {
        None | Some(Value::Null) => return Some(vec![of(None, None)]),
        Some(Value::Array(listed)) => listed,
        Some(_) => return None,
    };
    let is_plain = |one: &&Value| **one == "None";
    let plain = listed.iter().filter(is_plain).count();
    Some(match (plain > 0, plain < listed.len()) {
        (true, true) => vec![of(None, Some("Nonfoil")), of(Some("foil"), Some("Foil"))],
        (true, false) => vec![of(None, Some("Nonfoil"))],
        (false, true) => vec![of(None, Some("Foil"))],
        (false, false) => vec![of(None, None)],
    })
}

#[cfg(test)]
mod tests;
