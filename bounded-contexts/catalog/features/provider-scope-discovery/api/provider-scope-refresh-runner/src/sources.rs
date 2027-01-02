//! The lists of sets, series and languages a provider keeps: where each is read, and
//! the records the incumbent's adapters make of it (`provider-option-queries.ts`).
use crate::{profile::Tcgdex, scope::UNQUALIFIED, text};
use chase_sets_catalog_sync_scope_planner::championship;
use chase_sets_projection_runner::js;
use serde::{
    Deserialize, Deserializer,
    de::{DeserializeSeed, Error as _, IgnoredAny, MapAccess, SeqAccess, Unexpected, Visitor},
};
use serde_json::{Map, Value, error::Category, json};
use std::{
    collections::{HashMap, HashSet},
    fmt,
    time::Duration,
};

/// What is kept of an answer. The rest is skipped as it is read: some answers run to
/// tens of megabytes.
#[derive(Debug, Clone, Copy)]
enum Kept {
    Whole,
    /// Of an object these members.
    Members(&'static [(&'static str, Kept)]),
    /// Of an object every member, each as a name and a value, in JavaScript's order.
    Entries(&'static Kept),
    /// Of a list every item, none of which may be null.
    Items(&'static Kept),
    /// Of a list only how many items it has.
    Length,
}
use Kept::{Entries, Items, Length, Members, Whole};

const MTGJSON: Kept = Members(&[
    (
        "data",
        Items(&Members(&[
            ("code", Whole),
            ("name", Whole),
            ("releaseDate", Whole),
            ("totalSetSize", Whole),
            ("type", Whole),
        ])),
    ),
    ("meta", Members(&[("version", Whole)])),
]);
const LORCANAJSON: Kept = Members(&[
    (
        "metadata",
        Members(&[("formatVersion", Whole), ("generatedOn", Whole)]),
    ),
    (
        "sets",
        Entries(&Members(&[
            ("id", Whole),
            ("code", Whole),
            ("name", Whole),
            ("releaseDate", Whole),
            ("prereleaseDate", Whole),
            ("type", Whole),
            ("number", Whole),
            ("cardCount", Whole),
            ("totalCards", Whole),
        ])),
    ),
    (
        "cards",
        Items(&Members(&[("setCode", Whole), ("promoGrouping", Whole)])),
    ),
]);
const LORCAST: Kept = Members(&[(
    "results",
    Items(&Members(&[
        ("id", Whole),
        ("code", Whole),
        ("name", Whole),
        ("released_at", Whole),
        ("prereleased_at", Whole),
    ])),
)]);
const SCRYFALL: Kept = Members(&[(
    "data",
    Items(&Members(&[
        ("id", Whole),
        ("code", Whole),
        ("name", Whole),
        ("set_type", Whole),
        ("released_at", Whole),
        ("card_count", Whole),
        ("digital", Whole),
    ])),
)]);
const YGOPRODECK: Kept = Items(&Members(&[
    ("set_name", Whole),
    ("set_code", Whole),
    ("num_of_cards", Whole),
    ("tcg_date", Whole),
]));
const YGOJSON: Kept = Items(&Members(&[
    ("id", Whole),
    ("name", Entries(&Whole)),
    ("locales", Entries(&Members(&[("date", Whole)]))),
    ("contents", Items(&Members(&[("cards", Length)]))),
    (
        "externalIDs",
        Members(&[("yugipedia", Members(&[("id", Whole)]))]),
    ),
]));
const TCGDEX: Kept = Items(&Members(&[
    ("id", Whole),
    ("name", Whole),
    ("logo", Whole),
    ("symbol", Whole),
    (
        "cardCount",
        Members(&[("total", Whole), ("official", Whole)]),
    ),
]));

/// One of those lists, by the operation a profile names it with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Source {
    Mtgjson,
    Lorcanajson,
    Lorcast,
    Scryfall,
    Ygoprodeck,
    Ygojson,
    TcgdexLanguages,
    TcgdexSeries,
    TcgdexExpansions,
}

impl Source {
    pub fn named(operation: &str) -> Option<Self> {
        Some(match operation {
            "mtgjson-list-sets" => Self::Mtgjson,
            "lorcanajson-list-sets" => Self::Lorcanajson,
            "lorcast-list-sets" => Self::Lorcast,
            "scryfall-list-sets" => Self::Scryfall,
            "ygoprodeck-list-sets" => Self::Ygoprodeck,
            "ygojson-list-sets" => Self::Ygojson,
            "tcgdex-list-languages" => Self::TcgdexLanguages,
            "tcgdex-list-series" => Self::TcgdexSeries,
            "tcgdex-list-expansions" => Self::TcgdexExpansions,
            _ => return None,
        })
    }

    pub fn tcgdex(self) -> bool {
        matches!(
            self,
            Self::TcgdexLanguages | Self::TcgdexSeries | Self::TcgdexExpansions
        )
    }

    /// Where the list is read. None where the profile keeps it itself.
    pub fn url(self, tcgdex: Option<&Tcgdex>, language_code: &str) -> Option<String> {
        let listed = |path: fn(&Tcgdex) -> &str| {
            tcgdex.map(|tcgdex| tcgdex.url(path(tcgdex), &[("language", language_code)]))
        };
        Some(match self {
            Self::Mtgjson => "https://mtgjson.com/api/v5/SetList.json".into(),
            Self::Lorcanajson => "https://lorcanajson.org/files/current/en/allCards.json".into(),
            Self::Lorcast => "https://api.lorcast.com/v0/sets".into(),
            Self::Scryfall => "https://api.scryfall.com/sets".into(),
            Self::Ygoprodeck => "https://db.ygoprodeck.com/api/v7/cardsets.php".into(),
            Self::Ygojson => "https://raw.githubusercontent.com/iconmaster5326/YGOJSON/refs/heads/v1/aggregate/sets.json".into(),
            Self::TcgdexLanguages => return None,
            Self::TcgdexSeries => listed(|tcgdex| &tcgdex.endpoints.series_list)?,
            Self::TcgdexExpansions => listed(|tcgdex| &tcgdex.endpoints.expansion_list)?,
        })
    }

    /// Its provider's name in what a run records.
    fn provider(self) -> &'static str {
        match self {
            Self::Mtgjson => "MTGJSON",
            Self::Lorcanajson => "LorcanaJSON",
            Self::Lorcast => "Lorcast",
            Self::Scryfall => "Scryfall",
            Self::Ygoprodeck => "YGOPRODeck",
            Self::Ygojson => "YGOJSON",
            Self::TcgdexLanguages | Self::TcgdexSeries | Self::TcgdexExpansions => "TCGdex",
        }
    }

    /// What a run records where the provider refused.
    pub fn refused(self, status: u16, url: &str) -> String {
        let provider = self.provider();
        match self {
            Self::Scryfall => format!("Scryfall /sets failed (HTTP {status})."),
            _ if !self.tcgdex() => format!("{provider} request failed with HTTP {status}."),
            _ if (500..600).contains(&status) => {
                format!("TCGdex option query failed with upstream HTTP {status}.")
            }
            _ => format!("TCGdex request failed with {status} for {url}."),
        }
    }

    /// Where the provider was not reached, with the code Node names the failure by.
    pub fn unreached(self, code: Option<&str>) -> String {
        match (self, code) {
            (Self::Scryfall, Some(code)) => format!("Scryfall /sets failed ({code})."),
            (Self::Scryfall, None) => "Scryfall /sets failed.".into(),
            // All that `fetch` says.
            _ => "fetch failed".into(),
        }
    }

    /// Whether the incumbent asks once more after such a failure: Scryfall's adapter
    /// does, for those that may pass by themselves.
    pub fn again(self, code: Option<&str>) -> bool {
        self == Self::Scryfall && code.is_some_and(|code| code != "ENOTFOUND")
    }

    /// Where the connection ended before the answer did.
    pub fn cut(self, code: Option<&str>) -> String {
        match (self, code) {
            (Self::Scryfall, Some(code)) => {
                format!("Scryfall /sets returned invalid JSON (HTTP 200, {code}).")
            }
            (Self::Scryfall, None) => self.unread(),
            // All that reading a `Response` says.
            _ => "terminated".into(),
        }
    }

    pub fn late(self, limit: Duration) -> String {
        match self {
            Self::Lorcanajson => {
                "LorcanaJSON request timed out before the provider returned a response.".into()
            }
            _ => format!(
                "{} request did not finish within {} ms.",
                self.provider(),
                limit.as_millis()
            ),
        }
    }

    /// Where the profile names an address that is not asked.
    pub fn unasked(self) -> String {
        format!("{} has no HTTPS address to be asked at.", self.provider())
    }

    pub fn endless(self) -> String {
        format!("{} returned more than is read of a list.", self.provider())
    }

    fn unread(self) -> String {
        match self {
            Self::Scryfall => "Scryfall /sets returned invalid JSON (HTTP 200).".into(),
            _ => format!("{} did not return valid JSON.", self.provider()),
        }
    }

    fn malformed(self) -> String {
        format!(
            "{} returned something other than the list that was asked for.",
            self.provider()
        )
    }

    /// The records of an answer, or what a run then records.
    pub fn records(self, body: &[u8]) -> Result<Vec<Value>, String> {
        let kept = match self {
            Self::Mtgjson => MTGJSON,
            Self::Lorcanajson => LORCANAJSON,
            Self::Lorcast => LORCAST,
            Self::Scryfall => SCRYFALL,
            Self::Ygoprodeck => YGOPRODECK,
            Self::Ygojson => YGOJSON,
            Self::TcgdexLanguages | Self::TcgdexSeries | Self::TcgdexExpansions => TCGDEX,
        };
        let answer = match read(kept, body) {
            Ok(answer) if !answer.is_null() => answer,
            Ok(_) => return Err(self.malformed()),
            Err(Category::Data) => {
                let refusal = read(Members(&[("error", Whole)]), body).unwrap_or_default();
                return Err(match refusal["error"].as_str() {
                    Some(why) if self == Self::Ygoprodeck => {
                        format!("YGOPRODeck request failed: {why}")
                    }
                    _ => self.malformed(),
                });
            }
            Err(_) => return Err(self.unread()),
        };
        match self {
            Self::Mtgjson => items(&answer["data"])
                .map(|set| {
                    let code = match &set["code"] {
                        Value::Null => String::new(),
                        Value::String(code) => upper(code),
                        _ => return Err(self.malformed()),
                    };
                    Ok(json!({
                        "name": text(&set["name"]).unwrap_or_else(|| code.clone()),
                        "setCode": code,
                        "releaseDate": raw(&set["releaseDate"]),
                        "totalSetSize": count(&set["totalSetSize"]),
                        "type": raw(&set["type"]),
                        "mtgjsonVersion": raw(&answer["meta"]["version"]),
                    }))
                })
                .collect(),
            Self::Lorcanajson => self.lorcanajson(&answer),
            Self::Lorcast => {
                let mut sets = items(&answer["results"])
                    .map(|set| {
                        let required = |member: &str| {
                            text(&set[member]).ok_or_else(|| {
                                format!("Lorcast set payload did not include {member}.")
                            })
                        };
                        let code = upper(&required("code")?);
                        Ok(json!({
                            "name": required("name")?,
                            "setId": text(&set["id"]).unwrap_or_else(|| code.clone()),
                            "setCode": code,
                            "releaseDate": text(&set["released_at"]),
                            "prereleaseDate": text(&set["prereleased_at"]),
                            "cacheGuidance": "cache-at-least-24h",
                        }))
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                by_name(&mut sets);
                Ok(sets)
            }
            Self::Scryfall => items(&answer["data"])
                .map(|set| {
                    let code = text(&set["code"]).ok_or("Scryfall set option is missing code.")?;
                    let listed = json!({
                        "name": text(&set["name"]).unwrap_or_else(|| code.clone()),
                        "setCode": code,
                        "setId": raw(&set["id"]),
                        "setType": raw(&set["set_type"]),
                        "releasedAt": raw(&set["released_at"]),
                        "cardCount": count(&set["card_count"]),
                        "digital": match string(&set["digital"]).to_lowercase().trim() {
                            "true" => Some(true),
                            "false" => Some(false),
                            _ => None,
                        },
                    });
                    Ok(in_decks(listed))
                })
                .collect::<Result<Vec<_>, String>>()
                .map(|sets| sets.into_iter().flatten().collect()),
            Self::Ygoprodeck => items(&answer)
                .map(|set| {
                    let name = text(&set["set_name"])
                        .ok_or("YGOPRODeck set option is missing set_name.")?;
                    Ok(json!({
                        "setName": name,
                        "setCode": raw(&set["set_code"]),
                        "releaseDate": raw(&set["tcg_date"]),
                        "cardCount": count(&set["num_of_cards"]),
                    }))
                })
                .collect(),
            Self::Ygojson => items(&answer)
                .map(|set| {
                    let id = text(&set["id"]).ok_or("YGOJSON set option is missing id.")?;
                    let cards = |content: &Value| content["cards"].as_u64().unwrap_or_default();
                    Ok(json!({
                        "name": localized(entries(&set["name"])).unwrap_or_else(|| id.clone()),
                        "setId": id,
                        "releaseDate": localized(
                            entries(&set["locales"]).map(|(locale, of)| (locale, &of["date"])),
                        ),
                        "localeCount": entries(&set["locales"]).count(),
                        "printCount": items(&set["contents"]).map(cards).sum::<u64>(),
                        "packContentEvidenceCount": null,
                        "yugipediaId": text(&set["externalIDs"]["yugipedia"]["id"]),
                    }))
                })
                .collect(),
            Self::TcgdexSeries => {
                // They are sorted by name, so each needs one.
                if !identified(&answer).all(|series| series["name"].is_string()) {
                    return Err(self.malformed());
                }
                let mut series: Vec<_> = identified(&answer)
                    .map(|series| {
                        json!({
                            "seriesId": series["id"],
                            "name": series["name"],
                            "aliases": [],
                            "logoUrl": raw(&series["logo"]),
                        })
                    })
                    .collect();
                by_name(&mut series);
                Ok(series)
            }
            Self::TcgdexLanguages | Self::TcgdexExpansions => Ok(identified(&answer)
                .map(|set| {
                    let cards = &set["cardCount"];
                    json!({
                        "expansionId": set["id"],
                        "name": set["name"],
                        "seriesId": null,
                        "seriesName": null,
                        "aliases": [],
                        "logoUrl": raw(&set["logo"]),
                        "symbolUrl": raw(&set["symbol"]),
                        "cardCount": count(match &cards["total"] {
                            Value::Null => &cards["official"],
                            total => total,
                        }),
                        "officialCardCount": count(&cards["official"]),
                    })
                })
                .collect()),
        }
    }

    /// Its sets, and the promo groupings only its cards name.
    fn lorcanajson(self, answer: &Value) -> Result<Vec<Value>, String> {
        let released = (
            raw(&answer["metadata"]["formatVersion"]),
            raw(&answer["metadata"]["generatedOn"]),
        );
        let (mut in_set, mut in_grouping) = (HashMap::new(), HashMap::new());
        for card in items(&answer["cards"]) {
            for (code, cards) in [
                (&card["setCode"], &mut in_set),
                (&card["promoGrouping"], &mut in_grouping),
            ] {
                if let Some(code) = text(code) {
                    *cards.entry(upper(&code)).or_insert(0u32) += 1;
                }
            }
        }
        let mut codes = HashSet::new();
        let mut options = Vec::new();
        for (key, set) in entries(&answer["sets"]) {
            if set.is_null() {
                return Err(self.malformed());
            }
            let code = upper(text(&set["code"]).as_deref().unwrap_or(key));
            let cards = match &set["cardCount"] {
                Value::Null => &set["totalCards"],
                cards => cards,
            };
            let cards = text(cards)
                .and_then(|cards| number(&cards))
                .or_else(|| in_set.get(&code).map(|cards| f64::from(*cards)));
            options.push(json!({
                "setId": text(&set["id"]).unwrap_or_else(|| code.clone()),
                "setCode": code,
                "name": text(&set["name"]).unwrap_or_else(|| code.clone()),
                "releaseDate": text(&set["releaseDate"]),
                "prereleaseDate": text(&set["prereleaseDate"]),
                "type": text(&set["type"]),
                "setNumber": text(&set["number"]),
                "cardCount": cards,
                "formatVersion": released.0,
                "generatedOn": released.1,
            }));
            codes.insert(code);
        }
        let mut groupings: Vec<String> = in_grouping.keys().cloned().collect();
        js::sort(&mut groupings);
        for code in groupings {
            let digits = code.strip_prefix('Q').unwrap_or(&code);
            let says = if codes.contains(&code) {
                "collides with a set code"
            } else if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                "has the form of a set code"
            } else {
                options.push(json!({
                    "setId": code,
                    "setCode": code,
                    "name": code,
                    "releaseDate": null,
                    "prereleaseDate": null,
                    "type": null,
                    "setNumber": null,
                    "cardCount": in_grouping[&code],
                    "formatVersion": released.0,
                    "generatedOn": released.1,
                }));
                continue;
            };
            return Err(format!("LorcanaJSON promo grouping '{code}' {says}."));
        }
        by_name(&mut options);
        Ok(options)
    }

    /// Where TCGdex keeps the English page of one of its series or sets.
    pub fn english_url(self, tcgdex: &Tcgdex, id: &str) -> String {
        let (path, name) = match self {
            Self::TcgdexSeries => (&tcgdex.endpoints.series_detail, "seriesId"),
            _ => (&tcgdex.endpoints.expansion_detail, "expansionId"),
        };
        tcgdex.url(path, &[("language", UNQUALIFIED), (name, js::trim(id))])
    }

    /// The id a record of a TCGdex series or set has. None where nothing is left of it.
    pub fn id(self, record: &Value) -> Option<&str> {
        let id = match self {
            Self::TcgdexSeries => "seriesId",
            _ => "expansionId",
        };
        record[id].as_str().filter(|id| text::filled(id).is_some())
    }

    /// The alias the English page gives a series or set listed in another language
    /// (`buildEnglishEndpointOptionAlias`). None where the page is of another.
    pub fn alias(self, id: &str, language_code: &str, page: &[u8]) -> Option<Value> {
        let page = read(Members(&[("id", Whole), ("name", Whole)]), page).ok()?;
        let member = |name: &str| page[name].as_str().and_then(text::filled);
        if member("id")? != js::trim(id) {
            return None;
        }
        let (kind, evidence) = match self {
            Self::TcgdexSeries => ("series-equivalent", "series-id"),
            _ => ("set-equivalent", "set-id"),
        };
        let category = "provider-same-id-localized-endpoint";
        Some(json!({
            "aliasText": member("name")?,
            "aliasLanguageCode": UNQUALIFIED,
            "aliasType": kind,
            "confidence": "high",
            "reviewStatus": "pending",
            "sourceCategory": category,
            "evidence": {
                "providerId": id,
                "sharedProviderId": id,
                "evidenceKind": evidence,
                "sourceCategory": category,
                "sourceLanguageCode": language_code,
                "englishEndpointLanguageCode": UNQUALIFIED,
                "governedReviewState": "pending",
                "governedOfficial": false,
                "policyVersion": "alias-source-governance-v1",
            },
        }))
    }
}

/// A set of Scryfall, or the World Championship decks in it, each as a set of its own.
fn in_decks(set: Value) -> Vec<Value> {
    let decks = championship::decks_of(set["setCode"].as_str().unwrap_or_default());
    if decks.is_empty() {
        return vec![set];
    }
    let made = decks.iter().map(|deck| {
        let mut own = set.clone();
        own["name"] = deck.name.as_str().into();
        own["setCode"] = deck.code.as_str().into();
        own["setId"] = deck.code.as_str().into();
        own["cardCount"] = Value::Null;
        own
    });
    made.collect()
}

/// The records of the languages a TCGdex profile offers.
pub fn languages(codes: &[String]) -> Vec<Value> {
    let record = |code| json!({ "languageCode": code });
    codes.iter().map(record).collect()
}

fn items(list: &Value) -> impl Iterator<Item = &Value> {
    list.as_array().into_iter().flatten()
}

/// Those TCGdex gives an id. Nothing can be asked for without one.
fn identified(list: &Value) -> impl Iterator<Item = &Value> {
    items(list).filter(|of| {
        let id = of["id"].as_str();
        id.is_some_and(|id| !js::trim(id).is_empty())
    })
}

/// What `Entries` kept.
fn entries(members: &Value) -> impl Iterator<Item = (&str, &Value)> {
    items(members).filter_map(|member| Some((member[0].as_str()?, &member[1])))
}

fn by_name(records: &mut [Value]) {
    let name = |record: &Value| record["name"].as_str().unwrap_or_default().to_owned();
    records.sort_by(|left, right| text::compare(&name(left), &name(right)));
}

/// The English text of several, or the first that is not blank.
fn localized<'a>(texts: impl Iterator<Item = (&'a str, &'a Value)>) -> Option<String> {
    let texts: Vec<_> = texts
        .filter_map(|(locale, value)| Some((locale, text(value)?)))
        .collect();
    let english = texts.iter().find(|(locale, _)| *locale == UNQUALIFIED);
    english.or(texts.first()).map(|(_, text)| text.clone())
}

/// `normalizeSetCode`.
fn upper(code: &str) -> String {
    js::trim(code).to_uppercase()
}

/// `String(value)`.
pub fn string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => {
            let items = items.iter().map(|item| match item {
                Value::Null => String::new(),
                item => string(item),
            });
            items.collect::<Vec<_>>().join(",")
        }
        Value::Object(_) => "[object Object]".into(),
        scalar => js::stringify(scalar),
    }
}

/// `stringValue`: a scalar as trimmed text. None where nothing is left, and for
/// anything else.
pub fn text(value: &Value) -> Option<String> {
    match value {
        Value::String(_) | Value::Number(_) | Value::Bool(_) => {
            text::filled(&string(value)).map(str::to_owned)
        }
        _ => None,
    }
}

/// What `optionalMetadata` lets through: a value JavaScript does not take for false.
fn raw(value: &Value) -> &Value {
    match value {
        Value::Bool(false) => &Value::Null,
        Value::Number(number) if number.as_f64() == Some(0.0) => &Value::Null,
        Value::String(text) if text.is_empty() => &Value::Null,
        value => value,
    }
}

/// `numberFromString(String(value))`.
fn count(value: &Value) -> Option<f64> {
    Some(string(value))
        .filter(|text| !text.is_empty())
        .and_then(|text| number(&text))
}

/// `Number(text)` of a decimal number. None where it is not finite.
fn number(text: &str) -> Option<f64> {
    let text = js::trim(text);
    if text.is_empty() {
        return Some(0.0);
    }
    // Rust also reads "inf" and "nan".
    let decimal = |b: u8| b.is_ascii_digit() || b"+-.eE".contains(&b);
    if !text.bytes().all(decimal) {
        return None;
    }
    text.parse().ok().filter(|number: &f64| number.is_finite())
}

/// `response.json()`, as far as it is kept.
fn read(kept: Kept, body: &[u8]) -> Result<Value, Category> {
    let body = body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(body);
    let mut from = serde_json::Deserializer::from_slice(body);
    kept.deserialize(&mut from)
        .and_then(|value| from.end().map(|()| value))
        .map_err(|error| error.classify())
}

impl<'de> DeserializeSeed<'de> for Kept {
    type Value = Value;

    fn deserialize<D: Deserializer<'de>>(self, from: D) -> Result<Value, D::Error> {
        match self {
            Whole => Value::deserialize(from),
            _ => from.deserialize_any(self),
        }
    }
}

impl<'de> Visitor<'de> for Kept {
    type Value = Value;

    fn expecting(&self, out: &mut fmt::Formatter) -> fmt::Result {
        out.write_str(match self {
            Whole => "a value",
            Members(_) | Entries(_) => "an object",
            Items(_) | Length => "a list",
        })
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut from: A) -> Result<Value, A::Error> {
        match self {
            // JSON.parse keeps the last of two members with one name.
            Members(wanted) => {
                let mut members = Map::new();
                while let Some(name) = from.next_key::<String>()? {
                    match wanted.iter().find(|(member, _)| *member == name) {
                        Some((_, kept)) => {
                            members.insert(name, from.next_value_seed(*kept)?);
                        }
                        None => {
                            from.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(Value::Object(members))
            }
            Entries(kept) => {
                let mut members: Vec<(String, Value)> = Vec::new();
                let mut places = HashMap::new();
                while let Some(name) = from.next_key::<String>()? {
                    let value = from.next_value_seed(*kept)?;
                    let place = *places.entry(name.clone()).or_insert(members.len());
                    match members.get_mut(place) {
                        Some(member) => member.1 = value,
                        None => members.push((name, value)),
                    }
                }
                // Members named by an array index come first, in the order of those.
                members.sort_by_key(|(name, _)| text::index(name).map_or((1, 0), |at| (0, at)));
                Ok(members
                    .into_iter()
                    .map(|(name, value)| json!([name, value]))
                    .collect())
            }
            _ => Err(A::Error::invalid_type(Unexpected::Map, &self)),
        }
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut from: A) -> Result<Value, A::Error> {
        match self {
            Items(kept) => {
                let mut items = Vec::new();
                while let Some(item) = from.next_element_seed(*kept)? {
                    if item.is_null() {
                        return Err(A::Error::invalid_type(Unexpected::Unit, kept));
                    }
                    items.push(item);
                }
                Ok(Value::Array(items))
            }
            Length => {
                let mut length = 0u64;
                while from.next_element::<IgnoredAny>()?.is_some() {
                    length += 1;
                }
                Ok(length.into())
            }
            _ => Err(A::Error::invalid_type(Unexpected::Seq, &self)),
        }
    }
}
