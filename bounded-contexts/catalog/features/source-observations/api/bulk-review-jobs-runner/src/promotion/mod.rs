//! The promotion of a scope's approved merge candidates: each becomes one Catalog Item,
//! or joins the one that is already its card. `promotion/catalog-merge-candidate-application.ts`.
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub mod aliases;
pub mod apply;
pub mod approval;
pub mod artwork;
pub mod author;
pub mod binding;
mod casing;
pub mod detach;
pub mod discovery;
pub mod duplicate;
pub mod facts;
pub mod item;
pub mod keys;
pub mod mapping;
pub mod operator;
pub mod pictures;
pub mod plan;
pub mod preview;
pub mod profile;
pub mod reference;
pub mod rollout;
pub mod session;
pub mod single;
pub mod snapshot;
pub mod source;
pub mod target;
#[cfg(test)]
pub mod tests;
#[cfg(test)]
mod text;

/// Why a candidate cannot be promoted, as its unit tells its asker.
#[derive(Debug, Clone, PartialEq)]
pub struct Refusal {
    /// None for what the incumbent did not expect either.
    pub code: Option<String>,
    pub words: String,
    /// What the item's name lacks, if that is why.
    pub identity: Option<Box<Value>>,
    /// That an operator stopped promotions of this kind.
    pub is_stop: bool,
}

impl Refusal {
    /// Of a plan that never was made. Nothing is written for it.
    pub fn blocked(code: &str, detail: &str) -> Self {
        Self::coded(format!("promotion-plan-blocked:{code}"), detail)
    }

    /// Of a plan that is kept, or of a target that is not the plan's.
    pub fn refused(code: &str, detail: &str) -> Self {
        Self::coded(format!("promotion-application-{code}"), detail)
    }

    pub fn coded(code: String, detail: &str) -> Self {
        let words = match detail {
            "" => code.clone(),
            detail => format!("{code}: {detail}"),
        };
        Self {
            code: Some(code),
            words,
            identity: None,
            is_stop: false,
        }
    }

    pub fn plain(words: impl Into<String>) -> Self {
        Self {
            code: None,
            words: words.into(),
            identity: None,
            is_stop: false,
        }
    }
}

impl From<&str> for Refusal {
    fn from(words: &str) -> Self {
        Self::plain(words)
    }
}

/// One stored event of a stream a promotion reads.
#[derive(Debug, Clone)]
pub struct Entry {
    pub kind: String,
    pub payload: Value,
    /// Who wrote it, where its metadata say so.
    pub by: Option<By>,
    /// Its place among all events of the store. One that was not read from there has none.
    pub at: Option<i64>,
}

impl Entry {
    /// Why an applied candidate added it.
    pub fn corrects(&self) -> Option<&Correction> {
        match &self.by {
            Some(By::Candidate(why)) => Some(why),
            _ => None,
        }
    }
}

/// Two events are the same that say the same, wherever they are stored.
impl PartialEq for Entry {
    fn eq(&self, other: &Self) -> bool {
        self.kind == other.kind && self.payload == other.payload && self.by == other.by
    }
}

/// Who wrote an event of an Item, as its metadata say.
#[derive(Debug, Clone, PartialEq)]
pub enum By {
    /// An applied candidate.
    Candidate(Correction),
    /// The promotion, or the update, of this observation by itself.
    Observation(String),
}

impl By {
    pub fn metadata(&self) -> Value {
        match self {
            Self::Candidate(why) => why.metadata(),
            Self::Observation(id) => json!({ "promotedFromObservationId": id }),
        }
    }
}

/// Why an applied candidate writes to its Item again: the later evidence of its own records, or the
/// English print of its card.
#[derive(Debug, Clone, PartialEq)]
pub struct Correction {
    pub candidate: String,
    /// The observation of that print, its external key and the hash of its record.
    pub english: Option<[String; 3]>,
}

impl Correction {
    pub fn of(candidate: &str) -> Self {
        Self {
            candidate: candidate.to_owned(),
            english: None,
        }
    }

    fn metadata(&self) -> Value {
        let mut metadata = json!({ "correctedByCandidateId": self.candidate });
        if let Some([observation, external, hash]) = &self.english {
            metadata["rarityFromEnglishObservationId"] = observation.as_str().into();
            metadata["rarityFromEnglishExternalKey"] = external.as_str().into();
            metadata["rarityFromEnglishRecordHash"] = hash.as_str().into();
        }
        metadata
    }
}

/// `isDeepStrictEqual` of two values as they are stored: neither the order of members nor how a
/// number is written counts.
pub fn alike(left: &Value, right: &Value) -> bool {
    left == right || js::identity(left) == js::identity(right)
}

/// The text a value has in one of its members.
pub fn text<'a>(of: &'a Value, member: &str) -> Option<&'a str> {
    of.get(member).and_then(Value::as_str)
}

/// The list a value has in one of its members, or an empty one.
pub fn list<'a>(of: &'a Value, member: &str) -> &'a [Value] {
    of.get(member)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// Whether JavaScript takes this for true.
pub fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}
