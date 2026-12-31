//! What an edit or a split makes of the snapshot a Catalog Merge Candidate has.
//! `source-observation-merge-candidate-runtime.ts` and
//! `promotion/catalog-merge-candidate-review-command-payloads.ts`.

use crate::{
    candidate::{INTENTS, list},
    sent,
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// Why an edit or a split is refused: a code, and what the caller is told.
pub type Refusal = (&'static str, &'static str);

pub const NOT_EDITABLE: Refusal = (
    "edit_fact_not_editable",
    "An edit can correct only the candidate's text facts.",
);
/// A candidate that another one replaced has no member any more.
pub const MEMBERLESS: Refusal = (
    "validation_failed",
    "Catalog Merge Candidate edit requires at least one Source Observation.",
);
pub const NOT_MEMBERS: Refusal = (
    "split_selection_invalid",
    "A split names only the candidate's own Source Observations.",
);
pub const NONE_LEFT: Refusal = (
    "split_requires_two_members",
    "A split must leave at least one Source Observation on the candidate.",
);
pub const NO_REFERENCE: Refusal = (
    "split_requires_separable_reference_provenance",
    "Each side of a split needs an external reference of its own.",
);

const ITEMS: &str = "proposedExternalCatalogItemReferences";
const PRODUCTS: &str = "proposedExternalProductReferences";

/// `CatalogMergeCandidateEditRequest`: what it leaves out stays as it is stored.
#[derive(Debug, Default, PartialEq)]
pub struct Edit {
    intent: Option<String>,
    /// Some(None) takes the matched item away.
    item: Option<Option<String>>,
    products: Option<Vec<String>>,
    facts: Vec<(String, String)>,
    dropped_items: HashSet<i64>,
    dropped_products: HashSet<i64>,
}

impl Edit {
    /// `catalogMergeCandidateEditRequestFromJson`. None for one with a member of the wrong shape.
    pub fn read(sent: &Value) -> Option<Self> {
        let sent = sent.as_object()?;
        let text = |value: &Value| value.as_str().map(str::to_owned);
        let mut edit = Self::default();
        if let Some(intent) = sent.get("promotionIntent") {
            let intent = text(intent).filter(|intent| INTENTS.contains(&intent.as_str()));
            edit.intent = Some(intent?);
        }
        if let Some(item) = sent.get("catalogItemId") {
            edit.item = Some(if item.is_null() {
                None
            } else {
                Some(text(item)?)
            });
        }
        if let Some(ids) = sent.get("productIds") {
            edit.products = Some(ids.as_array()?.iter().map(text).collect::<Option<_>>()?);
        }
        if let Some(facts) = sent.get("factOverrides") {
            let facts = facts.as_array()?.iter();
            let facts = facts.map(|fact| Some((text(&fact["key"])?, text(&fact["value"])?)));
            edit.facts = facts.collect::<Option<_>>()?;
        }
        let indexes = |name| match sent.get(name) {
            None => Some(HashSet::new()),
            Some(indexes) => indexes.as_array()?.iter().map(sent::version).collect(),
        };
        edit.dropped_items = indexes("droppedExternalCatalogItemReferenceIndexes")?;
        edit.dropped_products = indexes("droppedExternalProductReferenceIndexes")?;
        Some(edit)
    }

    /// `editedCatalogMergeCandidateSnapshot`. A corrected fact is `manual` provenance of the first
    /// member.
    pub fn on(&self, stored: &Value) -> Result<Value, Refusal> {
        let is_text = |key: &str| {
            let facts = stored["proposedCatalogItemFacts"].as_object();
            facts.and_then(|facts| facts.get(key)?.as_str()).is_some()
        };
        let mut keys = self.facts.iter().map(|(key, _)| js::trim(key));
        if !keys.all(is_text) {
            return Err(NOT_EDITABLE);
        }
        let first = list(stored, "membership").first().ok_or(MEMBERLESS)?;
        let mut snapshot = stored.clone();
        let mut provenance = list(stored, "fieldProvenance").to_vec();
        let facts = self.facts.iter().map(|(key, value)| (js::trim(key), value));
        for (key, value) in facts.filter(|(key, _)| !key.is_empty()) {
            snapshot["proposedCatalogItemFacts"][key] = value.as_str().into();
            let path = format!("catalogItem.{key}");
            provenance.retain(|entry| entry["fieldPath"] != path.as_str());
            provenance.push(json!({
                "fieldPath": path,
                "value": value,
                "observationId": first["observationId"],
                "providerKey": first["providerKey"],
                "sourceProfileKey": first["sourceProfileKey"],
                "sourceProfileVersion": first["sourceProfileVersion"],
                "confidence": "manual",
                "evidence": { "operatorCorrection": true },
            }));
        }
        snapshot["fieldProvenance"] = provenance.into();
        if let Some(item) = &self.item {
            snapshot["matches"]["catalogItemId"] = json!(item);
        }
        if let Some(ids) = &self.products {
            // `uniqueTrimmedIds`: a blank one is left out rather than refused.
            let ids = ids.iter().map(|id| js::trim(id));
            let ids: Vec<&str> = ids.filter(|id| !id.is_empty()).collect();
            snapshot["matches"]["productIds"] = json!(ids);
        }
        for (name, dropped) in [
            (ITEMS, &self.dropped_items),
            (PRODUCTS, &self.dropped_products),
        ] {
            let references = (0_i64..).zip(list(stored, name));
            let kept = references.filter(|(at, _)| !dropped.contains(at));
            snapshot[name] = kept.map(|(_, one)| one.clone()).collect();
        }
        if let Some(intent) = &self.intent {
            snapshot["promotionIntent"] = intent.as_str().into();
        }
        Ok(snapshot)
    }
}

/// `CatalogMergeCandidateSplitPlan`
#[derive(Debug, PartialEq)]
pub struct Split {
    /// Of the candidate that is new.
    pub id: String,
    pub remaining: Value,
    pub parted: Value,
}

impl Split {
    /// `planCatalogMergeCandidateSplit`
    pub fn of(candidate: &str, snapshot: &Value, ids: &[String]) -> Result<Self, Refusal> {
        let ids: HashSet<&str> = ids.iter().map(|id| js::trim(id)).collect();
        let members = list(snapshot, "membership");
        if !ids
            .iter()
            .all(|id| members.iter().any(|one| of(one) == *id))
        {
            return Err(NOT_MEMBERS);
        }
        let (parted, remaining): (Vec<&Value>, Vec<&Value>) =
            members.iter().partition(|one| ids.contains(of(one)));
        if remaining.is_empty() {
            return Err(NONE_LEFT);
        }
        let id = format!("{candidate}__split__{}", sorted(&parted, plain).join("__"));
        let remaining = side(snapshot, &remaining, "remaining");
        let parted = side(snapshot, &parted, "split");
        let has_none =
            |side: &Value| list(side, ITEMS).is_empty() && list(side, PRODUCTS).is_empty();
        if has_none(&remaining) || has_none(&parted) {
            return Err(NO_REFERENCE);
        }
        Ok(Self {
            id,
            remaining,
            parted,
        })
    }
}

/// The observation a member, or an entry of the provenance, is of.
fn of(member: &Value) -> &str {
    member["observationId"].as_str().unwrap_or_default()
}

fn sorted(members: &[&Value], as_told: fn(&str) -> String) -> Vec<String> {
    let mut ids: Vec<String> = members.iter().map(|one| as_told(of(one))).collect();
    js::sort(&mut ids);
    ids
}

/// `safeIdentifier`
fn plain(id: &str) -> String {
    let id = js::trim(id).to_lowercase();
    let parts = id.split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit());
    let parts: Vec<&str> = parts.filter(|part| !part.is_empty()).collect();
    parts.join("_")
}

/// `splitSnapshotForMembers`
fn side(snapshot: &Value, members: &[&Value], role: &str) -> Value {
    let ids: HashSet<&str> = members.iter().map(|one| of(one)).collect();
    let key = |one: &Value| {
        let text = |name: &str| js::trim(one[name].as_str().unwrap_or_default()).to_lowercase();
        (text("providerKey"), text("externalKey"))
    };
    let keys: HashSet<_> = members.iter().map(|one| key(one)).collect();
    let kept = |name: &str, is_kept: &dyn Fn(&Value) -> bool| -> Vec<Value> {
        let all = list(snapshot, name).iter();
        all.filter(|one| is_kept(one)).cloned().collect()
    };
    let is_about = |one: &Value| {
        let mut about = list(one, "observationIds").iter().filter_map(Value::as_str);
        about.any(|id| ids.contains(id))
    };
    let mut side = snapshot.clone();
    let print = snapshot["identityFingerprint"].as_str().unwrap_or_default();
    let all = sorted(members, str::to_owned).join(",");
    side["identityFingerprint"] = format!("{print}:{role}:{all}").into();
    side["membership"] = members.iter().copied().cloned().collect();
    for name in [ITEMS, PRODUCTS] {
        side[name] = kept(name, &|one| keys.contains(&key(one))).into();
    }
    for name in ["conflicts", "warnings"] {
        side[name] = kept(name, &is_about).into();
    }
    let provenance = kept("fieldProvenance", &|one| ids.contains(of(one)));
    if let Some(facts) = facts(&provenance) {
        side["proposedCatalogItemFacts"] = facts.into();
    }
    side["fieldProvenance"] = provenance.into();
    side
}

/// `factsFromProvenance`: the first entry of a field is what is proposed, the later ones are
/// alternatives. A field whose first entry has no value has none. None where no entry names a field.
fn facts(provenance: &[Value]) -> Option<Map<String, Value>> {
    let (mut named, mut facts) = (HashSet::new(), Map::new());
    for entry in provenance {
        let path = entry["fieldPath"].as_str().unwrap_or_default();
        let key = js::trim(path.rsplit('.').next().unwrap_or_default());
        if !key.is_empty() && named.insert(key) {
            facts.extend(
                entry
                    .get("value")
                    .map(|value| (key.to_owned(), value.clone())),
            );
        }
    }
    (!named.is_empty()).then_some(facts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::candidate::tests::snapshot;

    #[test]
    fn a_field_is_what_its_first_entry_says() {
        let entry = |path: &str| json!({ "fieldPath": path });
        let valued = |path: &str, value: Value| json!({ "fieldPath": path, "value": value });
        let told = |all: &[Value]| facts(all).map(Value::Object);
        assert_eq!(told(&[entry(""), entry("a. ")]), None);
        assert_eq!(
            told(&[
                entry("a.name"),
                valued("a.name", "later".into()),
                valued("a.number", Value::Null),
                valued("a.number", "4".into()),
            ]),
            Some(json!({ "number": null }))
        );
        assert_eq!(told(&[entry("a.name")]), Some(json!({})));
    }

    fn edited(sent: Value) -> Result<Value, Refusal> {
        Edit::read(&sent).unwrap().on(&snapshot())
    }

    #[test]
    fn an_edit_changes_what_it_names() {
        assert_eq!(edited(json!({})), Ok(snapshot()));
        let told = edited(json!({
            "promotionIntent": "link-existing-catalog-item",
            "catalogItemId": "cat_1",
            "productIds": [" prd_1 ", " "],
            "factOverrides": [{ "key": " name ", "value": "Charizard ex" }],
            "droppedExternalProductReferenceIndexes": [0, 7],
        }));
        let told = told.unwrap();
        assert_eq!(told["promotionIntent"], "link-existing-catalog-item");
        assert_eq!(
            told["matches"],
            json!({ "catalogItemId": "cat_1", "productIds": ["prd_1"] })
        );
        assert_eq!(told["proposedCatalogItemFacts"]["name"], "Charizard ex");
        assert_eq!(told[PRODUCTS], json!([]));
        assert_eq!(told[ITEMS], snapshot()[ITEMS]);
        let provenance = told["fieldProvenance"].as_array().unwrap();
        assert_eq!(provenance.len(), 3);
        assert_eq!(
            provenance[2],
            json!({
                "fieldPath": "catalogItem.name", "value": "Charizard ex", "observationId": "obs_a",
                "providerKey": "tcgdex", "sourceProfileKey": "p", "sourceProfileVersion": "1",
                "confidence": "manual", "evidence": { "operatorCorrection": true },
            })
        );
    }

    #[test]
    fn only_the_facts_that_are_text_are_corrected() {
        for key in ["hp", "rarity", " "] {
            let edit = json!({ "factOverrides": [{ "key": key, "value": "a" }] });
            assert_eq!(edited(edit), Err(NOT_EDITABLE), "{key}");
        }
    }

    #[test]
    fn an_edit_of_the_wrong_shape_is_none() {
        for sent in [
            json!(null),
            json!([]),
            json!({ "promotionIntent": "delete" }),
            json!({ "promotionIntent": null }),
            json!({ "catalogItemId": 1 }),
            json!({ "productIds": "prd_1" }),
            json!({ "factOverrides": [{ "key": "name" }] }),
            json!({ "droppedExternalCatalogItemReferenceIndexes": [-1] }),
            json!({ "droppedExternalProductReferenceIndexes": [0.5] }),
        ] {
            assert_eq!(Edit::read(&sent), None, "{sent}");
        }
    }

    fn split(ids: &[&str]) -> Result<Split, Refusal> {
        let ids: Vec<String> = ids.iter().map(|id| id.to_string()).collect();
        Split::of("cmc_1", &snapshot(), &ids)
    }

    #[test]
    fn a_split_gives_each_side_what_its_observations_say() {
        let told = split(&[" obs_b "]).unwrap();
        assert_eq!(told.id, "cmc_1__split__obs_b");
        assert_eq!(
            told.remaining["identityFingerprint"],
            "print:remaining:obs_a"
        );
        assert_eq!(told.parted["identityFingerprint"], "print:split:obs_b");
        assert_eq!(told.remaining[PRODUCTS], json!([]));
        assert_eq!(told.parted[ITEMS], json!([]));
        assert_eq!(
            told.remaining["proposedCatalogItemFacts"],
            json!({ "name": "Charizard", "rarity": "Rare" })
        );
        assert_eq!(
            told.parted["proposedCatalogItemFacts"],
            json!({ "rarity": "Rare Holo" })
        );
        assert_eq!(told.parted["fieldProvenance"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_split_leaves_both_sides_something() {
        assert_eq!(split(&["obs_c"]), Err(NOT_MEMBERS));
        assert_eq!(split(&["obs_a", "obs_b"]), Err(NONE_LEFT));
        let mut bare = snapshot();
        bare[ITEMS] = json!([]);
        let told = Split::of("cmc_1", &bare, &["obs_b".to_owned()]);
        assert_eq!(told, Err(NO_REFERENCE));
        assert_eq!(plain(" Obs--Ä_9 "), "obs_9");
    }
}
