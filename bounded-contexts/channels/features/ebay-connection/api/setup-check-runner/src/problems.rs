//! What stops a seller's setup from being used for new listings
//! (`domain/setup-problems.ts`), and what the last check recorded of it
//! (`decodeChannelSellerSetupEligibility`).
use crate::{
    check::{ELIGIBILITY, RESULTS},
    material::Listed,
};
use chase_sets_channels_ebay_setup_runner::Selection;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// What a problem with an eBay location is about, beside the three kinds of policy.
pub const LOCATION: &str = "location";
const ITEMS: [&str; 4] = ["fulfillment", "payment", "return", LOCATION];
/// The most problems a check records.
const MOST: usize = 1000;
/// `Number.MAX_SAFE_INTEGER`
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    /// eBay has it no longer.
    Missing,
    /// A policy that covers only motor vehicles, or a location eBay has turned off.
    Unusable,
}

/// Something the seller chose that eBay will not take a listing with (`SetupProblem`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    /// The kind of the policy, or `LOCATION`.
    pub item: &'static str,
    /// Its id at eBay.
    pub key: String,
    pub reason: Reason,
}

impl Problem {
    pub fn stored(&self) -> Value {
        let reason = match self.reason {
            Reason::Missing => "missing",
            Reason::Unusable => "unusable",
        };
        json!({ "item": self.item, "key": self.key, "reason": reason })
    }

    fn read(stored: &Value) -> Option<Self> {
        let stored = stored.as_object().filter(|stored| stored.len() == 3)?;
        let text = |name: &str| stored.get(name)?.as_str();
        let (item, key) = (text("item")?, text("key")?);
        Some(Self {
            item: ITEMS.into_iter().find(|known| *known == item)?,
            key: (1..=256)
                .contains(&js::length(key))
                .then(|| key.to_owned())?,
            reason: match text("reason")? {
                "missing" => Reason::Missing,
                "unusable" => Reason::Unusable,
                _ => return None,
            },
        })
    }
}

/// What is wrong with a choice, as far as eBay has listed all it has of a kind
/// (`findSetupProblems`). A list has nothing about what the seller did not choose.
pub fn find(chosen: &Selection, lists: &HashMap<&str, Listed>) -> Vec<Problem> {
    let policies = chosen.policies.iter();
    let policies = policies.map(|(kind, policy)| (kind.as_str(), &policy.id));
    let locations = chosen.locations.iter();
    let locations = locations.map(|pair| (LOCATION, &pair.location.id));
    let mut problems: Vec<Problem> = Vec::new();
    for (kind, key) in policies.chain(locations) {
        let known = ITEMS.into_iter().find(|item| *item == kind);
        let (Some(item), Some(list)) = (known, lists.get(kind)) else {
            continue;
        };
        let reason = match list.get(key) {
            None => Reason::Missing,
            Some(false) => Reason::Unusable,
            Some(true) => continue,
        };
        if !problems.iter().any(|it| it.item == item && it.key == *key) {
            problems.push(Problem {
                item,
                key: key.clone(),
                reason,
            });
        }
    }
    problems
}

/// What is wrong now, from what the last check recorded and what eBay lists at this moment, and whether
/// something recorded is over (`currentSetupProblems`). `lists` has only what eBay listed in full. The
/// check asked eBay about each missing item itself, so a list alone never adds one, but one that shows
/// the item working again overrules what was recorded.
pub fn current(
    recorded: &[Problem],
    chosen: &Selection,
    lists: &HashMap<&str, Listed>,
) -> (Vec<Problem>, bool) {
    let listed = find(chosen, lists);
    let is_among = |all: &[Problem], one: &Problem| {
        let mut all = all.iter();
        all.any(|other| other.item == one.item && other.key == one.key)
    };
    let stands =
        |problem: &&Problem| !lists.contains_key(problem.item) || is_among(&listed, problem);
    let standing: Vec<_> = recorded.iter().filter(stands).cloned().collect();
    let is_over = standing.len() < recorded.len();
    let unusable: Vec<_> = listed
        .iter()
        .filter(|problem| problem.reason == Reason::Unusable)
        .cloned()
        .collect();
    let mut problems = standing;
    problems.retain(|problem| !is_among(&unusable, problem));
    problems.extend(unusable);
    (problems, is_over)
}

/// Whether a listing from this eBay location cannot be created (`stopsLocation`). A policy
/// stops every location.
pub fn stops(problems: &[Problem], location: &str) -> bool {
    let mut problems = problems.iter();
    problems.any(|problem| problem.item != LOCATION || problem.key == location)
}

/// The problems a stored `ChannelSellerSetupEligibility` names. None for one that the
/// incumbent refuses.
pub fn recorded(eligibility: &Value) -> Option<Vec<Problem>> {
    let stored = eligibility.as_object()?;
    let text = |name: &str| stored.get(name)?.as_str();
    let problems = stored.get("problems");
    let result = text("result").filter(|result| RESULTS.contains(result))?;
    let current = result == "current";
    let valid = stored.len() == 7 + usize::from(problems.is_some())
        && text("schemaVersion") == Some(ELIGIBILITY)
        && text("connectionId").is_some_and(|id| {
            (1..=256).contains(&js::length(id)) && !id.contains(|c: char| c < ' ')
        })
        && generation(stored, "setupGeneration")
        && generation(stored, "scheduleGeneration")
        && stored.get("eligible") == Some(&Value::Bool(current))
        && text("observedAt").is_some_and(instant)
        && !(current && problems.is_some());
    if !valid {
        return None;
    }
    let Some(problems) = problems else {
        return Some(Vec::new());
    };
    let problems = problems.as_array()?;
    if !(1..=MOST).contains(&problems.len()) {
        return None;
    }
    problems.iter().map(Problem::read).collect()
}

fn generation(stored: &Map<String, Value>, name: &str) -> bool {
    let number = stored.get(name).and_then(Value::as_f64);
    number.is_some_and(|n| n.fract() == 0.0 && (1.0..=MAX_SAFE).contains(&n))
}

/// `parseIsoUtcTimestamp`: a time in UTC, to the millisecond at most.
fn instant(text: &str) -> bool {
    let Some((whole, rest)) = text.split_at_checked(19) else {
        return false;
    };
    let fraction = rest.strip_suffix('Z').map(|rest| match rest {
        "" => true,
        rest => rest.strip_prefix('.').is_some_and(|digits| {
            (1..=3).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
        }),
    });
    whole.as_bytes()[10] == b'T'
        && fraction == Some(true)
        && matches!(time::parse(text), Parsed::Ms(_))
}
