//! What MTGJSON is asked for, and the records its sets become. `providers/mtgjson/adapter.ts`.
use crate::{json, scryfall::finishes};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::is_truthy;
use chase_sets_catalog_sync_scope_planner::championship;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json, value::RawValue};
use std::collections::BTreeMap;

pub const CARDS: &str = "mtgjson:mtg:single-card:reference-data";
pub const SETS: &str = "mtgjson:mtg:set:reference-data";
/// All that is asked of MTGJSON is below it.
pub const HOST: &str = "https://mtgjson.com/";

/// `MTGJSON_SET_SUMMARY_FIELDS`: what a record keeps of its set, whose file holds every card, token
/// and product too.
const SUMMARY: [&str; 18] = [
    "code",
    "name",
    "type",
    "block",
    "parentCode",
    "releaseDate",
    "baseSetSize",
    "totalSetSize",
    "keyruneCode",
    "mtgoCode",
    "tcgplayerGroupId",
    "mcmId",
    "mcmName",
    "isFoilOnly",
    "isNonFoilOnly",
    "isOnlineOnly",
    "isPartialPreview",
    "languages",
];

/// A set an import asks for: each of its cards, or the set itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub code: String,
    pub has_cards: bool,
}

impl Plan {
    /// `planImport` of what a target says. No target names a card by its name or its `uuid`.
    pub fn read(unit: &str, values: &BTreeMap<&str, String>) -> Result<Self, String> {
        if ![CARDS, SETS].contains(&unit) {
            return Err(format!(
                "MTGJSON adapter does not support Catalog integration unit '{unit}'."
            ));
        }
        let code = values.get("setCode").or_else(|| values.get("setName"));
        let code = code
            .map(|code| js::trim(code))
            .filter(|code| !code.is_empty());
        let code = code.ok_or("MTGJSON import planning requires setCode.")?;
        let plan = Self {
            code: code.to_owned(),
            has_cards: unit == CARDS,
        };
        plan.refused(code).map_or(Ok(plan), Err)
    }

    /// `assertNoChampionship`: why the cards of this set are not imported.
    fn refused(&self, code: &str) -> Option<String> {
        let refused = || championship::mtgjson_cards_refused(code);
        self.has_cards.then(refused).flatten()
    }

    pub fn url(&self) -> String {
        format!("{HOST}api/v5/{}.json", self.code.to_uppercase())
    }
}

/// The file of a set, whose cards are still as they were sent.
pub struct File<'a> {
    url: String,
    meta: Value,
    set: Value,
    pub cards: Vec<&'a RawValue>,
}

pub(crate) type Members<'a> = BTreeMap<String, &'a RawValue>;

impl<'a> File<'a> {
    pub fn read(plan: &Plan, body: &'a str) -> Result<Self, String> {
        let wrong = || format!("MTGJSON set '{}' cannot be read.", plan.code);
        let whole: &RawValue = serde_json::from_str(body).map_err(|_| wrong())?;
        let sent: Members = members(whole);
        let parsed = |raw: &RawValue| json::parse(raw.get()).ok_or_else(wrong);
        let data = sent.get("data").filter(|data| is_something(data));
        let data = data.ok_or_else(|| {
            let code = &plan.code;
            format!("MTGJSON set '{code}' response did not include data.")
        })?;
        let mut data: Members = members(data);
        let cards = data.remove("cards").filter(|raw| raw.get() != "null");
        let cards = cards.map(|raw| serde_json::from_str(raw.get()));
        let mut set = Map::new();
        for member in SUMMARY {
            if let Some(raw) = data.get(member) {
                set.insert(member.to_owned(), parsed(raw)?);
            }
        }
        let code = set.get("code").and_then(Value::as_str).map(js::trim);
        if let Some(words) = code.and_then(|code| plan.refused(code)) {
            return Err(words);
        }
        let meta = sent.get("meta").map(|raw| parsed(raw)).transpose()?;
        Ok(Self {
            url: plan.url(),
            meta: meta.filter(|meta| !meta.is_null()).unwrap_or(json!({})),
            set: set.into(),
            cards: cards.transpose().map_err(|_| wrong())?.unwrap_or_default(),
        })
    }

    /// The payload of the set itself.
    pub fn reference(&self) -> Value {
        self.payload("set-reference", None, None)
    }

    /// The payloads of one of its cards, one for each finish it is printed in, nonfoil first.
    pub fn payloads(&self, card: &RawValue) -> Result<Vec<Value>, String> {
        let wrong = "MTGJSON card payload cannot be read.";
        let card = json::parse(card.get()).filter(|card| !card.is_null());
        let card = card.ok_or(wrong)?;
        let finishes = finishes(card.get("finishes")).ok_or(wrong)?.into_iter();
        let payloads = finishes.map(|finish| {
            let finish = finish.map(|of| json!({ "key": of.key, "variant": of.variant }));
            self.payload("single-card", Some(&card), finish)
        });
        Ok(payloads.collect())
    }

    fn payload(&self, kind: &str, card: Option<&Value>, finish: Option<Value>) -> Value {
        let members = [
            ("kind", Some(kind.into())),
            ("meta", Some(self.meta.clone())),
            ("set", Some(self.set.clone())),
            ("card", card.cloned()),
            ("finish", finish),
            ("sourceUrl", Some(self.url.clone().into())),
        ];
        let members = members.into_iter();
        let members = members.filter_map(|(member, value)| Some((member.to_owned(), value?)));
        Value::Object(members.collect())
    }
}

/// The members of an object. Anything else has none.
pub(crate) fn members(raw: &RawValue) -> Members<'_> {
    serde_json::from_str(raw.get()).unwrap_or_default()
}

/// Whether JavaScript takes it for true. An object or a list is not read for that.
fn is_something(raw: &RawValue) -> bool {
    raw.get().starts_with(['{', '[']) || json::parse(raw.get()).is_some_and(|of| is_truthy(&of))
}

#[cfg(test)]
mod tests;
