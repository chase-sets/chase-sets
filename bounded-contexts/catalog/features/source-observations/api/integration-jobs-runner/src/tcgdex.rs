//! What TCGdex is asked for, and the records its cards become: `providers/tcgdex-client.ts` and
//! `providers/tcgdex/adapter.ts`.
use crate::{json::ordered, mapping::plain, scryfall::encoded};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{is_truthy, pictures, text};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::{cmp::Ordering, collections::BTreeMap};

pub mod aliases;
mod elsewhere;
mod prints;
mod references;
pub mod sets;
#[cfg(test)]
mod tests;
mod variants;

const CARDS: &str = "tcgdex:pokemon:single-card:source-observation-import";
/// All that is asked of TCGdex is below it.
pub const HOST: &str = "https://api.tcgdex.net/";

/// The set an import asks for, and where its profile says it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub language: String,
    set: String,
    series: Option<String>,
    /// The address of a set and that of a card, with holes for what is asked for.
    places: [String; 2],
    /// The address of a series, for what English calls it.
    of_series: Option<String>,
    picture: String,
}

/// What English may have a name of its own for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Entity {
    Card,
    Set,
    Series,
}

/// What TCGdex says of a set.
#[derive(Debug, Clone, PartialEq)]
pub struct Set {
    /// All of it but its list of cards.
    about: Value,
    /// The ids of its cards.
    pub cards: Vec<String>,
}

impl Plan {
    /// `planImport` of what a target says, and the connector of the profile.
    pub fn read(
        unit: &str,
        values: &BTreeMap<&str, String>,
        profile: &Value,
    ) -> Result<Self, String> {
        if unit != CARDS {
            return Err(format!(
                "TCGdex adapter does not support Catalog integration unit '{unit}'."
            ));
        }
        let said = |member: &str| {
            let small = js::trim(values.get(member)?).to_lowercase();
            (!small.is_empty()).then_some(small)
        };
        let set = said("setId").or_else(|| said("expansionId"));
        let connector = &profile["connector"];
        let place = |of: &str| {
            let path = text(&connector["endpoints"], of)?;
            Some(format!("{}{path}", text(connector, "baseUrl")?))
        };
        let places = place("expansionDetail").zip(place("productDetail"));
        let is_own = connector["kind"] == "tcgdex-json";
        let picture = text(connector, "highQualityAssetVariant");
        let (true, Some((of_set, of_card)), Some(picture)) = (is_own, places, picture) else {
            let provider = text(profile, "providerKey").unwrap_or_default();
            return Err(format!(
                "Catalog provider '{provider}' does not use the TCGdex JSON connector."
            ));
        };
        Ok(Self {
            language: said("languageCode").unwrap_or_else(|| "en".to_owned()),
            set: set.ok_or(
                "TCGdex expansion import planning requires a setId or expansionId scope value.",
            )?,
            series: said("seriesId"),
            places: [of_set, of_card],
            of_series: place("seriesDetail"),
            picture: picture.to_owned(),
        })
    }

    fn place(&self, of: &str, hole: &str, value: &str) -> String {
        let place = of.replacen("{language}", &encoded(&self.language), 1);
        place.replacen(hole, &encoded(value), 1)
    }

    pub fn set_url(&self) -> String {
        self.place(&self.places[0], "{expansionId}", &self.set)
    }

    pub fn card_url(&self, card: &str) -> String {
        self.place(&self.places[1], "{cardId}", card)
    }

    /// Where `fetchTcgdexEnglishMirrorEntity` asks for the same id.
    pub fn english_url(&self, of: Entity, id: &str) -> Option<String> {
        let (place, hole) = match of {
            Entity::Card => (&self.places[1], "{cardId}"),
            Entity::Set => (&self.places[0], "{expansionId}"),
            Entity::Series => (self.of_series.as_ref()?, "{seriesId}"),
        };
        let place = place.replacen("{language}", aliases::ENGLISH, 1);
        Some(place.replacen(hole, &encoded(js::trim(id)), 1))
    }

    /// `buildObservationId`. The variant that stands for the card itself has no key.
    pub fn observation(&self, card: &str, variant: Option<&str>) -> String {
        let card = js::trim(card).to_lowercase();
        let parts = ["tcgdex", &self.language, &card, variant.unwrap_or_default()].join("_");
        let is_kept = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
        let parts = parts.split(|c| !is_kept(c)).filter(|part| !part.is_empty());
        parts.collect::<Vec<_>>().join("_")
    }

    /// The observations a card may have beside the one it was found by, whose normalized facts
    /// these are.
    pub fn beside(&self, card: &str, normalized: &Value, profile: &Value) -> Vec<String> {
        let keys = variants::Rules::of(profile).keys_beside(&normalized["variants"]);
        let keys = keys.iter().map(|key| self.observation(card, Some(key)));
        keys.collect()
    }

    /// Those it may have by the names of its profile.
    pub fn known(&self, card: &str, profile: &Value) -> Vec<String> {
        let keys = variants::Rules::of(profile).keys();
        let keys = keys.map(|key| self.observation(card, Some(key)));
        keys.collect()
    }

    /// The order the variants of a card come in, of what was recorded of two of them.
    pub fn order(profile: &Value, left: &Value, right: &Value) -> Ordering {
        variants::Rules::of(profile).order_of(left, right)
    }

    /// `toObservations`: the payloads of the card at `url`, one for each variant it was printed in.
    /// None where it is not a card as TCGdex writes one.
    pub fn payloads(
        &self,
        profile: &Value,
        set: &Set,
        url: &str,
        sent: &Value,
    ) -> Option<Vec<Value>> {
        let of = |path: &[&str]| at(&set.about, path).cloned();
        let set_id = text(&set.about, "id").unwrap_or_default();
        let id = text(sent, "id")?;
        let count = at(&set.about, &["cardCount", "official"]).and_then(Value::as_f64);
        let place = variants::Place {
            set: set_id,
            language: &self.language,
            printed: count,
        };
        let card = variants::corrected(sent, place)?;
        let printed = variants::printed(profile, &card);
        let references = references::by_variant(profile, &card, &printed, &self.language);

        let own = |member: &str| at(sent, &[member]).cloned();
        let number = plain(at(sent, &["localId"])?)?;
        // `tcgdexCardPicture`: the one it names itself comes first.
        let named = match own("image").filter(is_truthy) {
            Some(image) => Some(image.as_str()?.to_owned()),
            None => None,
        };
        let name = at(sent, &["name"]).and_then(Value::as_str);
        let elsewhere = || elsewhere::picture(set_id, &number, name, &self.language);
        let of_card = named.or_else(elsewhere).or_else(|| {
            let folder = pictures::folder_of_set(set_id)?;
            let language = &self.language;
            Some(format!(
                "https://assets.tcgdex.net/{language}/{folder}/{number}"
            ))
        });
        let released = of(&["releaseDate"]);
        let year = match released.as_ref().filter(|date| is_truthy(date)) {
            Some(date) => year(date.as_str()?),
            None => None,
        };
        let source = unpriced(sent)?;
        let finishes = finishes(&card["variants"]);
        let abbreviation = of(&["abbreviation", "official"]).or_else(|| of(&["tcgOnline"]));
        let count = of(&["cardCount", "official"]).or_else(|| of(&["cardCount", "total"]));
        let parallel = of(&["cardCount", "reverse"]);
        let series = of(&["serie", "id"]).or_else(|| self.series.clone().map(Value::from));
        let identity = json!({
            "tcg": "pokemon",
            "productLineName": "Pokemon",
            "setName": of(&["name"]),
            "printedProductName": at(&card, &["name"]),
            "collectorNumber": number,
            "languageCode": self.language,
            "productForm": "single",
            "barcode": null,
        });

        let made = |(variant, references): (&variants::Variant, Vec<references::Reference>)| {
            let key = (!variant.is_primary).then_some(variant.key.as_str());
            let print = prints::picture(set_id, &number, &variant.key, &self.language);
            let (of_print, is_shown) = match print {
                Some(print) => (print.address, print.is_of_this_print),
                None => (None, key.is_none()),
            };
            let picture = of_print.or_else(|| of_card.clone());
            let urls = picture.iter();
            let urls: Vec<_> = urls
                .map(|image| pictures::file(image, &self.picture))
                .collect();
            let pictured = picture.as_deref().filter(|_| !is_shown);
            let disclaimer = pictured.map(|picture| disclaimer(&variant.name, picture));
            let references: Vec<_> = references
                .iter()
                .map(|(provider, key)| json!({ "providerKey": provider, "externalKey": key }))
                .collect();
            let normalized = json!({
                "kind": "pokemon-card",
                "tcg": "pokemon",
                "languageCode": self.language,
                "name": at(&card, &["name"]),
                "cardNumber": number,
                "setId": of(&["id"]),
                "setName": of(&["name"]),
                "expansionId": of(&["id"]),
                "expansionName": of(&["name"]),
                "expansionAbbreviation": abbreviation,
                "expansionCardCount": count,
                "expansionParallelSetCardCount": parallel,
                "seriesId": series,
                "seriesName": of(&["serie", "name"]),
                "rarity": at(&card, &["rarity"]),
                "illustrator": own("illustrator"),
                "releaseDate": released,
                "releaseYear": year,
                "category": own("category"),
                "imageBaseUrl": picture,
                "imageUrls": urls,
                "mergeIdentity": identity,
                "productAssetSet": null,
                "parallelSet": variant.is_parallel,
                "cardVariantKey": variant.key,
                "cardVariantLabel": variant.name,
                "cardVariantSourceKey": variant.source,
                "cardVariantIsPrimaryImage": variant.is_primary,
                "imageDisclaimer": disclaimer,
                "variants": finishes,
                "externalCatalogItemReferences": references,
            });
            json!({
                "card": card,
                "set": set.about,
                "variant": {
                    "key": variant.key,
                    "displayName": variant.name,
                    "sourceKey": variant.source,
                    "isPrimaryImage": variant.is_primary,
                    "parallelSet": variant.is_parallel,
                },
                "languageCode": self.language,
                "observationId": self.observation(id, key),
                "externalKey": key.map_or(id.to_owned(), |key| format!("{id}:{key}")),
                "sourceUrl": url,
                "sourceUpdatedAt": own("updated"),
                "sourcePayload": source,
                "sourceImageUrls": urls,
                "expansionAbbreviation": abbreviation,
                "expansionCardCount": count,
                "expansionParallelSetCardCount": parallel,
                "seriesId": series,
                "seriesName": of(&["serie", "name"]),
                "releaseDate": released,
                "releaseYear": year,
                "imageBaseUrl": picture,
                "imageDisclaimer": disclaimer,
                "variants": finishes,
                "externalCatalogItemReferences": references,
                "mergeIdentity": identity,
                "catalogHashMaterial": { "normalized": normalized, "sourcePayload": source },
            })
        };
        Some(printed.iter().zip(references).map(made).collect())
    }
}

/// `buildImageDisclaimer`
fn disclaimer(label: &str, picture: &str) -> String {
    if pictures::is_of_print(picture) {
        return format!(
            "There is no image of this print. This Catalog Item represents the {label} variant, and the image shows the print most like it."
        );
    }
    let of = match pictures::is_of_pokemon_tcg_data(picture) {
        true => "Pokemon TCG Data",
        false => "TCGDex",
    };
    format!(
        "{of} provides one image for this card number. This Catalog Item represents the {label} variant, so the image may not show the exact foil or pattern."
    )
}

impl Set {
    /// None where it is not a set as TCGdex writes one. One that has a name may name no cards.
    pub fn read(sent: &str) -> Option<Self> {
        let Value::Object(mut about) = crate::json::parse(sent)? else {
            return None;
        };
        let cards = about.shift_remove("cards").filter(|cards| !cards.is_null());
        let cards = match &cards {
            Some(cards) => &cards.as_array()?[..],
            None => about.get("name")?.as_str().map(|_| &[][..])?,
        };
        let cards = cards.iter().map(|card| plain(card.get("id")?));
        Some(Self {
            cards: cards.collect::<Option<_>>()?,
            about: about.into(),
        })
    }

    /// Why the set is not whole: it names fewer cards than it says it has, or none, and these of
    /// them have no number.
    pub fn missing(&self, unnumbered: &[&str]) -> Vec<String> {
        const NAMED: usize = 5;
        let name = &self.about["name"];
        let name = plain(name).unwrap_or_else(|| name.to_string());
        let listed = self.cards.len();
        let count = |of| at(&self.about, &["cardCount", of]);
        let stated = count("total").or_else(|| count("official"));
        let stated = stated.filter(|stated| stated.as_f64() > Some(listed as f64));
        let mut missing = Vec::new();
        if let Some(stated) = stated.and_then(plain) {
            missing.push(format!(
                "TCGdex lists {listed} of the {stated} cards of {name}."
            ));
        } else if listed == 0 {
            missing.push(format!("TCGdex lists no cards for {name}."));
        }
        if !unnumbered.is_empty() {
            let count = unnumbered.len();
            let ids = unnumbered[..count.min(NAMED)].join(", ");
            let more = if count > NAMED { " and more" } else { "" };
            missing.push(format!(
                "TCGdex gives no collector number for {count} of the cards of {name}, so they were left out: {ids}{more}."
            ));
        }
        missing
    }
}

/// `hasCollectorNumber` of the record of a card.
pub fn has_number(sent: &Value) -> bool {
    let is_blank = |number: &str| js::trim(number).is_empty();
    at(sent, &["localId"]).is_some_and(|number| !number.as_str().is_some_and(is_blank))
}

/// `matchTcgdexEnglishEndpointEntity`: what is called so in an answer about this id.
pub fn english_name(sent: &str, id: &str) -> Option<String> {
    let sent = crate::json::parse(sent)?;
    let said = |member| js::trim(text(&sent, member)?).to_owned().into();
    let (own, name): (String, String) = Option::zip(said("id"), said("name"))?;
    (!own.is_empty() && own == js::trim(id) && !name.is_empty()).then_some(name)
}

/// What is there and not null.
fn at<'a>(of: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let found = path.iter().try_fold(of, |of, member| of.get(member));
    found.filter(|value| !value.is_null())
}

/// `releaseYearFromDate`
fn year(date: &str) -> Option<i64> {
    let head: String = date.chars().take(4).collect();
    let head = js::trim(&head);
    let digits = head.trim_start_matches('+');
    let length = digits.bytes().take_while(u8::is_ascii_digit).count();
    digits[..length].parse().ok()
}

/// `sanitizeTcgdexCardPayload`: a card without its prices, and its versions without theirs.
fn unpriced(card: &Value) -> Option<Value> {
    let mut card = card.as_object()?.clone();
    card.shift_remove("pricing");
    if let Some(details) = card.get_mut("variants_detailed").filter(|of| !of.is_null()) {
        for detail in details.as_array_mut()? {
            let mut members = spread(detail)?;
            members.shift_remove("pricing");
            *detail = members.into();
        }
    }
    Some(card.into())
}

/// The members JavaScript copies of a value that was sent as a version: those of a list and of a text
/// go by their index, and a number or a mark has none. None where it can copy nothing, and where a text
/// would come apart inside a character.
fn spread(of: &Value) -> Option<Map<String, Value>> {
    let by_index = |(at, item): (usize, Value)| (at.to_string(), item);
    Some(match of {
        Value::Null => return None,
        Value::Object(members) => members.clone(),
        Value::Array(items) => items.iter().cloned().enumerate().map(by_index).collect(),
        Value::String(text) if text.chars().any(|c| c.len_utf16() > 1) => return None,
        Value::String(text) => {
            let signs = text.chars().map(|c| c.to_string().into());
            signs.enumerate().map(by_index).collect()
        }
        Value::Bool(_) | Value::Number(_) => Map::new(),
    })
}

/// `normalizeVariants`
fn finishes(variants: &Value) -> Value {
    let marks = variants.as_object().into_iter().flatten();
    let mut marks: Vec<_> = marks.filter(|(_, mark)| mark.is_boolean()).collect();
    marks.sort_by(|(left, _), (right, _)| compared(left, right));
    let marks = marks
        .into_iter()
        .map(|(name, mark)| (name.clone(), mark.clone()));
    ordered(marks.collect::<Map<_, _>>().into())
}

/// `localeCompare` of names in plain letters: signs first, then digits, then letters, where a
/// capital only counts if nothing else differs.
fn compared(left: &str, right: &str) -> Ordering {
    const SIGNS: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let place = |c: char| match SIGNS.find(c) {
        Some(at) => (0, at as u32),
        None => (1, c.to_ascii_lowercase().into()),
    };
    let places = |text: &str| text.chars().map(place).collect::<Vec<_>>();
    let capitals = |text: &str| {
        text.chars()
            .map(|c| c.is_ascii_uppercase())
            .collect::<Vec<_>>()
    };
    let by_letter = places(left).cmp(&places(right));
    by_letter.then_with(|| capitals(left).cmp(&capitals(right)))
}
