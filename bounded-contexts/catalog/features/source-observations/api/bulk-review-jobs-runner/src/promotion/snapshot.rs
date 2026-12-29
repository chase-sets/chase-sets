//! What a candidate says of its Item once its approver's choices are made and the facts no record
//! of an Item states are left out. `snapshotWithConflictResolutions` and `snapshotWithAuthoredFacts`.
use super::{Refusal, author::Author, facts, list, text};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// Where a promotion finds a fact of an Item and which field of the profile it sets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fact {
    pub name: &'static str,
    /// Its place in `fieldKeys` of the profile.
    pub field: &'static str,
    pub is_localized: bool,
    pub is_required: bool,
}

const fn fact(name: &'static str, field: &'static str) -> Fact {
    Fact {
        name,
        field,
        is_localized: false,
        is_required: false,
    }
}

/// `promotionFacts`, in the order of a plan.
pub const FACTS: [Fact; 7] = [
    Fact {
        name: "name",
        field: "cardName",
        is_localized: true,
        is_required: true,
    },
    fact("collectorNumber", "cardNumber"),
    fact("rarity", "rarity"),
    fact("inkColor", "inkColor"),
    fact("productForm", "cardVariant"),
    fact("cardVariant", "cardVariant"),
    fact("releaseYear", "releaseYear"),
];

impl Fact {
    pub fn path(&self) -> String {
        path_of(self.name)
    }
}

pub fn path_of(name: &str) -> String {
    format!("catalogItem.{name}")
}

/// The fact a path names: `/^catalogItem\.([^.]+)$/`.
pub fn fact_of(path: &str) -> Option<&str> {
    let name = path.strip_prefix("catalogItem.")?;
    (!name.is_empty() && !name.contains('.')).then_some(name)
}

/// An object of the members that are there.
pub fn object<const N: usize>(members: [(&str, Option<Value>); N]) -> Value {
    let members = members.into_iter();
    let members = members.filter_map(|(name, value)| Some((name.to_owned(), value?)));
    Value::Object(members.collect())
}

/// `normalizeConflictResolutionValues`. An error is the path whose choice is still a list.
pub fn chosen(resolutions: &[Value]) -> Result<Vec<Value>, String> {
    let one = |resolution: &Value| {
        let mut resolution = resolution.clone();
        let path = text(&resolution, "fieldPath").filter(|path| fact_of(path).is_some());
        let Some((path, values)) = path.zip(resolution["chosenValue"].as_array()) else {
            return Ok(resolution);
        };
        let [value] = &values[..] else {
            return Err(path.to_owned());
        };
        if value.is_object() || value.is_array() {
            return Err(path.to_owned());
        }
        resolution["chosenValue"] = value.clone();
        Ok(resolution)
    };
    resolutions.iter().map(one).collect()
}

fn facts_of(snapshot: &Value) -> Map<String, Value> {
    let facts = snapshot["proposedCatalogItemFacts"].as_object();
    facts.cloned().unwrap_or_default()
}

fn is_on(entry: &Value, path: &str) -> bool {
    entry["fieldPath"] == path
}

/// `snapshotWithConflictResolutions`
pub fn resolved(snapshot: &Value, resolutions: &[Value]) -> Value {
    let mut facts = facts_of(snapshot);
    let mut provenance = list(snapshot, "fieldProvenance").to_vec();
    for resolution in resolutions {
        let Some(path) = text(resolution, "fieldPath") else {
            continue;
        };
        let Some(name) = fact_of(path) else { continue };
        let mut conflicts = list(snapshot, "conflicts").iter();
        let conflict = conflicts.find(|one| one["code"] == resolution["conflictCode"]);
        if conflict.is_some_and(|conflict| !is_on(conflict, path)) {
            continue;
        }
        facts.insert(name.to_owned(), resolution["chosenValue"].clone());
        let members = list(snapshot, "membership");
        let told = list(resolution, "observationIds");
        let of_told = members
            .iter()
            .find(|member| told.contains(&member["observationId"]));
        let entries = || list(snapshot, "fieldProvenance").iter();
        let anchor = of_told
            .or(members.first())
            .or_else(|| entries().find(|entry| is_on(entry, path)));
        let Some(anchor) = anchor else { continue };
        let of = |member| anchor.get(member).cloned();
        let said = |member| resolution.get(member).cloned();
        provenance.retain(|entry| !is_on(entry, path));
        provenance.push(object([
            ("fieldPath", Some(path.into())),
            ("value", said("chosenValue")),
            ("observationId", of("observationId")),
            ("providerKey", of("providerKey")),
            ("sourceProfileKey", of("sourceProfileKey")),
            ("sourceProfileVersion", of("sourceProfileVersion")),
            ("confidence", Some("manual".into())),
            (
                "evidence",
                Some(object([
                    ("conflictCode", said("conflictCode")),
                    ("reason", said("reason")),
                    ("observationIds", Some(told.into())),
                ])),
            ),
        ]));
    }
    with(snapshot, facts, provenance)
}

fn with(snapshot: &Value, facts: Map<String, Value>, provenance: Vec<Value>) -> Value {
    let mut snapshot = snapshot.clone();
    snapshot["proposedCatalogItemFacts"] = facts.into();
    snapshot["fieldProvenance"] = provenance.into();
    snapshot
}

/// `approvedFact` and `factValue`: a fact that is there and not only blanks.
pub fn told(facts: &Map<String, Value>, name: &str) -> Option<Value> {
    let fact = facts.get(name).filter(|fact| !fact.is_null())?;
    let is_blank = fact.as_str().is_some_and(|fact| js::trim(fact).is_empty());
    (!is_blank).then(|| fact.clone())
}

/// `snapshotWithAuthoredFacts`
pub fn authored(snapshot: &Value, authors: &[Author]) -> Result<Value, Refusal> {
    let proposed = facts_of(snapshot);
    let mut facts = proposed.clone();
    let mut provenance = list(snapshot, "fieldProvenance").to_vec();
    for fact in &FACTS {
        let approved = told(&proposed, fact.name);
        let is_carried = authors.iter().any(|author| {
            let facts = author.revision.facts();
            let stated = facts::stated(fact.name, facts, &snapshot["identity"]);
            stated.is_some_and(|(stated, is_fallback)| {
                let approved = approved.as_ref();
                !is_fallback && approved.is_none_or(|approved| facts::equal(&stated, approved))
            })
        });
        let path = fact.path();
        let is_corrected = || {
            let mut entries = list(snapshot, "fieldProvenance").iter();
            entries.any(|entry| {
                is_on(entry, &path)
                    && entry["confidence"] == "manual"
                    && facts::equal(&entry["value"], approved.as_ref().unwrap_or(&Value::Null))
            })
        };
        if is_carried || is_corrected() || (approved.is_none() && !fact.is_required) {
            continue;
        }
        if fact.is_required {
            let name = fact.name;
            let detail = format!("no item-producing member carries the approved {name}");
            return Err(Refusal::blocked("promotion-facts-missing", &detail));
        }
        facts.shift_remove(fact.name);
        provenance.retain(|entry| !is_on(entry, &path));
    }
    let kept = with(snapshot, facts, provenance);
    let inked = agreed(&kept, &inks(authors), "inkColor");
    let kept = inked.map_or(kept.clone(), |fact| added(&kept, "inkColor", fact));
    let varied = agreed(&kept, &variants(authors), "cardVariant");
    Ok(varied.map_or(kept.clone(), |fact| added(&kept, "cardVariant", fact)))
}

fn added(snapshot: &Value, name: &str, (value, entries): (String, Vec<Value>)) -> Value {
    let mut facts = facts_of(snapshot);
    facts.insert(name.to_owned(), value.into());
    let mut provenance = list(snapshot, "fieldProvenance").to_vec();
    provenance.extend(entries);
    with(snapshot, facts, provenance)
}

type Carried<'a> = Vec<(&'a Author, String)>;

/// `authoredInkColor`: what Scrydex says, or the others where it says nothing.
fn inks(authors: &[Author]) -> Carried<'_> {
    let inks = authors.iter();
    let inks: Carried<'_> = inks
        .filter_map(|author| Some((author, author.ink()?)))
        .collect();
    let is_scrydex = |(author, _): &&(&Author, String)| {
        super::profile::same(&author.version.provider, "scrydex")
    };
    let scrydex: Carried<'_> = inks.iter().filter(is_scrydex).cloned().collect();
    if scrydex.is_empty() { inks } else { scrydex }
}

fn variants(authors: &[Author]) -> Carried<'_> {
    let variants = authors.iter();
    variants
        .filter_map(|author| Some((author, author.variant()?)))
        .collect()
}

/// `authoredCardVariant` of a candidate that has none.
pub fn variant(snapshot: &Value, authors: &[Author]) -> Option<String> {
    Some(agreed(snapshot, &variants(authors), "cardVariant")?.0)
}

/// `authoredFact`: what all who carry it agree on, unless the candidate already says something,
/// even a blank.
fn agreed(snapshot: &Value, carried: &Carried<'_>, name: &str) -> Option<(String, Vec<Value>)> {
    let path = path_of(name);
    let is_told = snapshot["proposedCatalogItemFacts"].get(name).is_some();
    let mut entries = list(snapshot, "fieldProvenance").iter();
    if is_told || entries.any(|entry| is_on(entry, &path)) {
        return None;
    }
    let (_, value) = carried.first()?;
    if carried.iter().any(|(_, other)| other != value) {
        return None;
    }
    let confidence = if carried.len() == 1 { "exact" } else { "high" };
    let entries = carried.iter().map(|(author, _)| {
        let of = &author.revision;
        let mut members = list(snapshot, "membership").iter();
        let member = members.find(|member| {
            member["providerKey"] == of.provider
                && member["externalKey"] == of.external
                && member["sourceRecordHash"] == of.hash
        });
        let observation = member.and_then(|member| text(member, "observationId"));
        json!({
            "fieldPath": path,
            "value": value,
            "observationId": observation.unwrap_or(&of.id),
            "providerKey": of.provider,
            "sourceProfileKey": of.profile,
            "sourceProfileVersion": of.profile_version,
            "confidence": confidence,
            "evidence": {
                "sourceField": name,
                "sourceMappingFingerprint": of.mapping_fingerprint,
            },
        })
    });
    Some((value.clone(), entries.collect()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::promotion::author::tests::author;

    fn snapshot() -> Value {
        json!({
            "identity": { "scopeRecordId": "s", "languageCode": "en", "collectorNumber": "7" },
            "membership": [
                { "observationId": "o0", "providerKey": "p", "sourceProfileKey": "k", "sourceProfileVersion": "v" },
                { "observationId": "o9", "providerKey": "Scrydex", "externalKey": "card-1", "sourceRecordHash": "h" },
            ],
            "conflicts": [{ "code": "rarity", "fieldPath": "catalogItem.rarity" }],
            "proposedCatalogItemFacts": { "name": "Card", "rarity": "Rare", "collectorNumber": "7" },
            "fieldProvenance": [
                { "fieldPath": "catalogItem.rarity", "value": "Rare", "confidence": "exact" },
            ],
            "promotionIntent": "create-catalog-item",
        })
    }

    fn choice(path: &str, value: Value) -> Value {
        json!({
            "conflictCode": "rarity", "fieldPath": path, "chosenValue": value,
            "observationIds": ["o9"], "reason": "why",
        })
    }

    #[test]
    fn a_choice_is_one_plain_value() {
        let rarity = "catalogItem.rarity";
        let one = |value| chosen(&[choice(rarity, value)]).map(|all| all[0]["chosenValue"].clone());
        assert_eq!(one(json!(["Rare"])), Ok(json!("Rare")));
        assert_eq!(one(json!([null])), Ok(json!(null)));
        assert_eq!(one(json!("Rare")), Ok(json!("Rare")));
        for many in [json!([]), json!(["a", "b"]), json!([{}]), json!([[]])] {
            assert_eq!(one(many), Err(rarity.to_owned()));
        }
        let other = choice("catalogItem.a.b", json!([1, 2]));
        assert_eq!(chosen(std::slice::from_ref(&other)), Ok(vec![other]));
    }

    #[test]
    fn a_choice_is_a_correction_by_hand() {
        let rarity = choice("catalogItem.rarity", json!("Common"));
        let now = resolved(&snapshot(), &[rarity]);
        assert_eq!(now["proposedCatalogItemFacts"]["rarity"], "Common");
        let expected = json!([{
            "fieldPath": "catalogItem.rarity", "value": "Common", "observationId": "o9",
            "providerKey": "Scrydex", "confidence": "manual",
            "evidence": { "conflictCode": "rarity", "reason": "why", "observationIds": ["o9"] },
        }]);
        assert_eq!(
            js::stringify(&now["fieldProvenance"]),
            js::stringify(&expected)
        );
        // One that answers a conflict of another fact changes nothing.
        let other = choice("catalogItem.name", json!("x"));
        assert_eq!(resolved(&snapshot(), &[other]), snapshot());
    }

    #[test]
    fn only_what_a_record_of_an_item_states_is_kept() {
        let card = author(json!({
            "kind": "pokemon-card", "name": "Card", "rarity": "Common", "cardVariantLabel": " Holo ",
        }));
        let now = authored(&snapshot(), &[card]).unwrap();
        // Nobody states this rarity, and the number only the identity has.
        let facts = json!({ "name": "Card", "cardVariant": "Holo" });
        assert_eq!(
            js::stringify(&now["proposedCatalogItemFacts"]),
            js::stringify(&facts)
        );
        let entries = list(&now, "fieldProvenance");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["observationId"], "o9");
        assert_eq!(entries[0]["confidence"], "exact");
        let told = authored(&snapshot(), &[author(json!({ "name": "Other" }))]).unwrap_err();
        let code = "promotion-plan-blocked:promotion-facts-missing";
        assert_eq!(told.code.as_deref(), Some(code));
    }

    #[test]
    fn records_that_disagree_state_no_variant() {
        let card = |label: &str| {
            let facts =
                json!({ "kind": "pokemon-card", "name": "Card", "cardVariantLabel": label });
            author(facts)
        };
        assert_eq!(variant(&snapshot(), &[card("A"), card("B")]), None);
        assert_eq!(
            variant(&snapshot(), &[card("A"), card("A")]).as_deref(),
            Some("A")
        );
        let mut blank = snapshot();
        blank["proposedCatalogItemFacts"]["cardVariant"] = "".into();
        assert_eq!(variant(&blank, &[card("A")]), None);
    }

    #[test]
    fn scrydex_says_which_ink_a_card_has() {
        let card = |provider: &str, ink: &str| {
            let mut card = author(json!({ "kind": "lorcana-card-print", "inkColor": ink }));
            card.version.provider = provider.into();
            card
        };
        let ink = |cards: &[Author]| agreed(&snapshot(), &inks(cards), "inkColor").map(|of| of.0);
        let both = [card("lorcast", "Ruby"), card("Scrydex", "Amber")];
        assert_eq!(ink(&both).as_deref(), Some("Amber"));
        let blank = [card("lorcast", "Ruby"), card("scrydex", " ")];
        assert_eq!(ink(&blank).as_deref(), Some("Ruby"));
    }
}
