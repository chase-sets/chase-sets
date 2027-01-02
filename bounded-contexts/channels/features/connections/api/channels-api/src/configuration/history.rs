//! What was said of a connection so far: `channelPublicationConfigurationEventCodec` and
//! `evolveChannelPublicationConfiguration`. An event of another shape is refused, as there, so that nothing is
//! decided over what nobody can read.

use super::{CANDIDATES_FOUND, DIMENSIONS, MAPPING_DECIDED, MESSAGE_SAID, SETTINGS_SAID};
use crate::{Row, safe};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// `channelMappingConfidenceTiers`
pub const TIERS: [&str; 4] = ["manual", "high", "medium", "low"];
/// `channelMappingReviewStatuses`
pub const STATUSES: [&str; 5] = [
    "proposed",
    "accepted",
    "auto-accepted",
    "rejected",
    "revoked",
];
const FOUND_BY: [&str; 2] = ["compose-discovered", "export-discovered"];

/// `MAX_PRICE_INCREASE_PERCENT`
pub const MOST_INCREASE: i64 = 100;
/// `shippedMessageMaxLength`
pub const LONGEST_MESSAGE: usize = 400;
/// `MAX_MINIMUM_PRICE_AMOUNT_MINOR`
const MOST_LEAST: i64 = 100_000_000;
/// `channelUnmatchedConditionChoices`
const UNMATCHED: [&str; 3] = ["state", "near-mint", "skip"];
/// What an event may say of its settings that no request may.
const RULES: [&str; 2] = ["minimumPriceAmountMinor", "unmatchedCondition"];
const MOST_UNITS: i64 = 1_000;
const MOST_KEYS: usize = 1_000;
const MOST_CANDIDATES: usize = 500;

/// An object with all of `keys`, perhaps some of `optional`, and nothing else.
pub fn closed<'a>(value: &'a Value, keys: &[&str], optional: &[&str]) -> Option<&'a Row> {
    let row = value.as_object()?;
    let is_known = |key: &String| keys.contains(&key.as_str()) || optional.contains(&key.as_str());
    let is_closed = row.keys().all(is_known) && keys.iter().all(|key| row.contains_key(*key));
    is_closed.then_some(row)
}

/// A text of one character or more. A character is a code point.
pub fn text(value: &Value, most: usize) -> bool {
    value.as_str() != Some("") && holds(value, most)
}

/// A text that may be empty.
fn holds(value: &Value, most: usize) -> bool {
    let text = value.as_str();
    text.is_some_and(|text| text.chars().count() <= most)
}

fn one_of(value: &Value, known: &[&str]) -> bool {
    value.as_str().is_some_and(|text| known.contains(&text))
}

/// `stringArray`: each of them once.
fn keys(value: &Value) -> Option<Vec<String>> {
    let list = value.as_array().filter(|list| list.len() <= MOST_KEYS)?;
    let mut seen = HashSet::new();
    let list = list.iter().map(|key| {
        let new = key.as_str().filter(|_| text(key, 128))?;
        seen.insert(new).then(|| new.to_owned())
    });
    list.collect()
}

/// A whole number from 1 to `most`, or none for what is not there. None where it is anything else.
fn units(row: &Row, name: &str, most: i64) -> Option<Option<i64>> {
    match row.get(name) {
        None | Some(Value::Null) => Some(None),
        Some(value) => {
            let units = value.as_f64().and_then(safe);
            units.filter(|units| (1..=most).contains(units)).map(Some)
        }
    }
}

/// `ChannelPublicationSettings`
#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    prefix: String,
    suffix: String,
    footer: String,
    allowed: Option<Vec<String>>,
    excluded: Vec<String>,
    cap: Option<i64>,
    withheld: Option<i64>,
    increase: Option<i64>,
    /// The lowest price that is published, in cents.
    least: Option<i64>,
    /// What is done with a card in a condition the channel has no name for.
    unmatched: Option<String>,
}

impl Settings {
    /// What a seller may ask for (`parseSettings`): none of what only an event can say.
    pub fn asked(value: &Value) -> Option<Self> {
        let names_rules = RULES.iter().any(|rule| value.get(rule).is_some());
        Self::of(value).filter(|_| !names_rules)
    }

    /// `assertChannelPublicationSettingsPayload`
    pub fn of(value: &Value) -> Option<Self> {
        let named = [
            "titlePrefix",
            "titleSuffix",
            "descriptionFooter",
            "categoryAllowlist",
            "excludedListingIds",
        ];
        let [least, unmatched] = RULES;
        let optional = [
            "publishQuantityCap",
            "lowStockWithholdUnits",
            "priceIncreasePercent",
            least,
            unmatched,
        ];
        let row = closed(value, &named, &optional)?;
        let words = |name: &str, most: usize| {
            let words = Some(&row[name]).filter(|words| holds(words, most))?;
            words.as_str().map(str::to_owned)
        };
        Some(Self {
            prefix: words("titlePrefix", 1_000)?,
            suffix: words("titleSuffix", 1_000)?,
            footer: words("descriptionFooter", 5_000)?,
            allowed: match &row["categoryAllowlist"] {
                Value::Null => None,
                allowed => Some(keys(allowed)?),
            },
            excluded: keys(&row["excludedListingIds"])?,
            cap: units(row, "publishQuantityCap", MOST_UNITS)?,
            withheld: units(row, "lowStockWithholdUnits", MOST_UNITS)?,
            increase: units(row, "priceIncreasePercent", MOST_INCREASE)?,
            least: units(row, least, MOST_LEAST)?,
            unmatched: match row.get(unmatched) {
                None | Some(Value::Null) => None,
                Some(choice) => {
                    let choice = Some(choice).filter(|choice| one_of(choice, &UNMATCHED))?;
                    choice.as_str().map(str::to_owned)
                }
            },
        })
    }

    /// The last two are left out while they are off, as a release that does not know them
    /// refuses an event that names them.
    pub fn told(&self) -> Value {
        let mut told = json!({
            "titlePrefix": self.prefix,
            "titleSuffix": self.suffix,
            "descriptionFooter": self.footer,
            "categoryAllowlist": self.allowed,
            "excludedListingIds": self.excluded,
            "publishQuantityCap": self.cap,
            "lowStockWithholdUnits": self.withheld,
            "priceIncreasePercent": self.increase,
        });
        let [least, unmatched] = RULES;
        if let Some(cents) = self.least {
            told[least] = json!(cents);
        }
        if let Some(choice) = &self.unmatched {
            told[unmatched] = json!(choice);
        }
        told
    }
}

/// `ChannelShippedMessageSettings`
#[derive(Clone, Debug, PartialEq)]
pub struct Message {
    is_sent: bool,
    template: String,
}

impl Message {
    /// `assertChannelShippedMessageSettingsPayload`
    pub fn of(value: &Value) -> Option<Self> {
        let row = closed(value, &["enabled", "template"], &[])?;
        let template = row["template"].as_str()?;
        is_template(js::trim(template)).then_some(Self {
            is_sent: row["enabled"].as_bool()?,
            template: template.to_owned(),
        })
    }

    /// As a seller's words are kept.
    pub fn trimmed(self) -> Self {
        Self {
            template: js::trim(&self.template).to_owned(),
            ..self
        }
    }

    pub fn told(&self) -> Value {
        json!({ "enabled": self.is_sent, "template": self.template })
    }
}

/// `validateShippedMessageTemplate`: where the link goes is said once, and nothing is marked up.
fn is_template(text: &str) -> bool {
    let Some((before, after)) = text.split_once("{trackingLink}") else {
        return false;
    };
    js::length(text) <= LONGEST_MESSAGE
        && !text.contains(['<', '>'])
        && ![before, after].iter().any(|text| text.contains(['{', '}']))
}

/// `ChannelConfigurationMapping`, no more of it than a decision needs.
#[derive(Clone, Debug, PartialEq)]
pub struct Mapping {
    pub tier: String,
    pub status: String,
    pub evidence: Value,
}

impl Mapping {
    pub fn is_accepted(&self) -> bool {
        matches!(self.status.as_str(), "accepted" | "auto-accepted")
    }

    /// What an event says of a mapping, by its dimension and its key. `lead` names where it leads.
    fn of(row: &Row, lead: &str, status: &str) -> Option<((String, String), Self)> {
        let is_whole = one_of(&row["dimension"], &DIMENSIONS)
            && text(&row["sourceKey"], 512)
            && (row[lead].is_null() || text(&row[lead], 512))
            && one_of(&row["confidenceTier"], &TIERS)
            && is_evidence(&row["evidence"]);
        let said = |name: &str| row[name].as_str().map(str::to_owned);
        let mapping = Self {
            tier: said("confidenceTier")?,
            status: status.to_owned(),
            evidence: row["evidence"].clone(),
        };
        is_whole.then_some(((said("dimension")?, said("sourceKey")?), mapping))
    }
}

/// `assertChannelMappingEvidencePayload`
fn is_evidence(value: &Value) -> bool {
    let evidence = closed(value, &["listingId", "derivedFrom"], &[]);
    evidence.is_some_and(|row| text(&row["listingId"], 128) && text(&row["derivedFrom"], 512))
}

/// `ChannelPublicationConfigurationState`
#[derive(Debug, Default, PartialEq)]
pub struct Configuration {
    pub settings: Option<Settings>,
    pub message: Option<Message>,
    pub mappings: HashMap<(String, String), Mapping>,
}

impl Configuration {
    /// None where an event is not one of these.
    pub fn of<'a>(events: impl IntoIterator<Item = (&'a str, &'a Value)>) -> Option<Self> {
        let mut kept = Self::default();
        for (kind, said) in events {
            kept.apply(kind, said)?;
        }
        Some(kept)
    }

    fn apply(&mut self, kind: &str, said: &Value) -> Option<()> {
        let own: &[&str] = match kind {
            SETTINGS_SAID => &["connectionId", "settings"],
            MESSAGE_SAID => &["connectionId", "shippedMessage"],
            CANDIDATES_FOUND => &["connectionId", "provenance", "candidates"],
            MAPPING_DECIDED => &[
                "connectionId",
                "dimension",
                "sourceKey",
                "targetKey",
                "confidenceTier",
                "reviewStatus",
                "evidence",
            ],
            _ => return None,
        };
        let row = closed(said, own, &[]).filter(|row| text(&row["connectionId"], 128))?;
        match kind {
            SETTINGS_SAID => self.settings = Some(Settings::of(&row["settings"])?),
            MESSAGE_SAID => self.message = Some(Message::of(&row["shippedMessage"])?),
            CANDIDATES_FOUND => self.propose(row)?,
            _ => {
                let status = Some(&row["reviewStatus"]).filter(|it| one_of(it, &STATUSES))?;
                let (which, mapping) = Mapping::of(row, "targetKey", status.as_str()?)?;
                if mapping.is_accepted() && row["targetKey"].is_null() {
                    return None;
                }
                self.mappings.insert(which, mapping);
            }
        }
        Some(())
    }

    /// `assertChannelMappingCandidatesPayload`: each of them once.
    fn propose(&mut self, row: &Row) -> Option<()> {
        let found = row["candidates"].as_array()?;
        if !one_of(&row["provenance"], &FOUND_BY) || found.len() > MOST_CANDIDATES {
            return None;
        }
        let keys = [
            "dimension",
            "sourceKey",
            "proposedTargetKey",
            "confidenceTier",
            "evidence",
        ];
        let mut seen = HashSet::new();
        for candidate in found {
            let candidate = closed(candidate, &keys, &[])?;
            let (which, mapping) = Mapping::of(candidate, "proposedTargetKey", "proposed")?;
            if !seen.insert(which.clone()) {
                return None;
            }
            self.mappings.insert(which, mapping);
        }
        Some(())
    }
}

#[cfg(test)]
mod tests;
