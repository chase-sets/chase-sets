//! A Catalog Merge Candidate: what its stream says of it, and what an operator decides about it.
//! `source-observations/domain/catalog-merge-candidate.ts`.

use crate::{
    Refused,
    command::{Event, Record},
    must,
    observation::Unread,
    order::{compare, sorted_unique},
    sent,
};
use chase_sets_event_store::Context;
use chase_sets_projection_runner::js;
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

const KIND: &str = "catalog.merge-candidate.";
pub const CREATED: &str = "catalog.merge-candidate.created";
pub const UNCREATED: &str = "Catalog Merge Candidate must be created first.";
const TWICE: &str = "Catalog Merge Candidate observations must be unique.";
pub const INTENTS: [&str; 3] = [
    "create-catalog-item",
    "update-catalog-item",
    "link-existing-catalog-item",
];

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub id: String,
    pub status: String,
    pub status_reason: Option<String>,
    pub snapshot: Value,
}

impl Record for Candidate {
    /// `evolveCatalogMergeCandidate`
    fn after(now: Option<Self>, kind: &str, payload: &Value) -> Option<Self> {
        let kind = kind.strip_prefix(KIND)?;
        let text = |name: &str| Some(payload[name].as_str()?.to_owned());
        let snapshot = |name: &str| Some(payload[name].clone()).filter(Value::is_object);
        if kind == "created" {
            return Some(Self {
                id: text("candidateId")?,
                status: text("status")?,
                status_reason: None,
                snapshot: snapshot("snapshot")?,
            });
        }
        let mut now = now?;
        let why = || payload["audit"]["reason"].as_str();
        let (status, reason) = match kind {
            "refreshed" => {
                now.snapshot = snapshot("snapshot")?;
                (text("status")?, None)
            }
            "updated" => {
                now.snapshot = snapshot("snapshot")?;
                (
                    text("status")?,
                    Some(format!("Candidate updated: {}", why()?)),
                )
            }
            "split" => {
                now.snapshot = snapshot("remainingSnapshot")?;
                (
                    text("status")?,
                    Some(format!("Candidate split: {}", why()?)),
                )
            }
            "marked-stale" => ("stale".into(), Some(text("reason")?)),
            "superseded" => {
                now.snapshot["membership"] = json!([]);
                ("stale".into(), Some(text("reason")?))
            }
            "observation-added" => {
                let more = payload.get("member")?.clone();
                now.snapshot["membership"] = joined(now.members().to_vec(), more).ok()?.into();
                ("stale".into(), Some(MOVED.into()))
            }
            "observation-removed" => {
                let left = payload.get("observationId")?;
                let mut kept = now.members().to_vec();
                kept.retain(|member| &member["observationId"] != left);
                now.snapshot["membership"] = kept.into();
                let why = payload["reason"].as_str().and_then(filled);
                let why = why.map(|why| format!("Source Observation membership changed: {why}"));
                ("stale".into(), Some(why.unwrap_or_else(|| MOVED.into())))
            }
            "promoted" => {
                let why = why()?;
                let told = format!("Candidate accepted for Catalog promotion planning: {why}");
                ("promoted".into(), Some(told))
            }
            "ignored" => (
                "rejected".into(),
                Some(format!("Candidate ignored: {}", why()?)),
            ),
            "deferred" => ("deferred".into(), Some(why()?.to_owned())),
            "promotion-planned" | "promotion-applied" => return Some(now),
            _ => return None,
        };
        (now.status, now.status_reason) = (status, reason);
        Some(now)
    }
}

const MOVED: &str = "Source Observation membership changed; refresh candidate before review.";

/// Why, by whom and when something is decided, and what is chosen for each conflict.
pub struct Decision<'a> {
    pub reason: &'a str,
    pub by: &'a Context,
    pub at: &'a str,
    /// As a caller sent them.
    pub resolutions: &'a [Value],
}

impl Candidate {
    /// The observations it is made of.
    pub fn members(&self) -> &[Value] {
        list(&self.snapshot, "membership")
    }

    /// `requireReviewActionable`
    fn open(&self) -> Result<(), Refused> {
        must(
            !["promoted", "rejected"].contains(&self.status.as_str()),
            "Terminal Catalog Merge Candidates cannot be changed.",
        )
    }

    /// `PromoteCatalogMergeCandidate`
    pub fn promote(&self, of: &Decision<'_>) -> Result<Event, Refused> {
        self.open()?;
        must(
            self.status != "stale",
            "Stale Catalog Merge Candidates must be refreshed before promotion.",
        )?;
        let codes = of.resolutions.iter();
        let codes = codes.filter_map(|one| one["conflictCode"].as_str().and_then(filled));
        let codes: HashSet<&str> = codes.collect();
        let mut blocking = list(&self.snapshot, "conflicts")
            .iter()
            .filter(|one| one["severity"] == "blocking");
        must(
            blocking.all(|one| {
                one["code"]
                    .as_str()
                    .is_some_and(|code| codes.contains(code))
            }),
            "Blocking Catalog Merge Candidate conflicts require review resolutions before promotion.",
        )?;
        let audit = self.audit("promote", &self.snapshot, of)?;
        let payload = json!({ "candidateId": self.id, "promotedAt": of.at, "audit": audit });
        Ok(("catalog.merge-candidate.promoted", payload))
    }

    /// `IgnoreCatalogMergeCandidate`
    pub fn ignore(&self, of: &Decision<'_>) -> Result<Event, Refused> {
        self.open()?;
        let audit = self.audit("ignore", &self.snapshot, of)?;
        let payload = json!({ "candidateId": self.id, "ignoredAt": of.at, "audit": audit });
        Ok(("catalog.merge-candidate.ignored", payload))
    }

    /// `DeferCatalogMergeCandidate`
    pub fn defer(&self, of: &Decision<'_>) -> Result<Event, Refused> {
        self.open()?;
        let audit = self.audit("defer", &self.snapshot, of)?;
        let payload = json!({ "candidateId": self.id, "deferredAt": of.at, "audit": audit });
        Ok(("catalog.merge-candidate.deferred", payload))
    }

    /// `UpdateCatalogMergeCandidate`
    pub fn update(&self, snapshot: &Value, of: &Decision<'_>) -> Result<Event, Refused> {
        self.open()?;
        let snapshot = normalized(snapshot)?;
        let audit = self.audit("update", &snapshot, of)?;
        let payload = json!({
            "candidateId": self.id,
            "status": status(&snapshot),
            "snapshot": snapshot,
            "updatedAt": of.at,
            "audit": audit,
        });
        Ok(("catalog.merge-candidate.updated", payload))
    }

    /// `SplitCatalogMergeCandidate`. Who splits it has given each member to one side.
    pub fn split(
        &self,
        remaining: &Value,
        (id, parted): (&str, &Value),
        of: &Decision<'_>,
    ) -> Result<Event, Refused> {
        self.open()?;
        let remaining = normalized(remaining)?;
        let parted = normalized(parted)?;
        let audit = self.audit("split", &remaining, of)?;
        let payload = json!({
            "candidateId": self.id,
            "status": status(&remaining),
            "remainingSnapshot": remaining,
            "splitCandidateId": id,
            "splitSnapshot": parted,
            "splitAt": of.at,
            "audit": audit,
        });
        Ok(("catalog.merge-candidate.split", payload))
    }

    /// `actionAudit`
    fn audit(&self, action: &str, after: &Value, of: &Decision<'_>) -> Result<Value, Refused> {
        let ids = |snapshot| {
            let members = list(snapshot, "membership").iter();
            let ids = members.filter_map(|member| member["observationId"].as_str());
            ids.collect::<Vec<_>>()
        };
        let (before, now) = (ids(&self.snapshot), ids(after));
        let without = |all: &[&str], others: &[&str]| {
            let left = all.iter().filter(|id| !others.contains(id));
            let mut left: Vec<String> = left.map(|id| id.to_string()).collect();
            js::sort(&mut left);
            left
        };
        Ok(json!({
            "action": action,
            "actor": {
                "userId": filled(&of.by.performed_by_user_id),
                "accountId": filled(&of.by.for_account_id),
            },
            "reason": of.reason,
            "decidedAt": of.at,
            "beforeIdentity": self.snapshot["identity"],
            "afterIdentity": after["identity"],
            "membershipChanges": {
                "addedObservationIds": without(&now, &before),
                "removedObservationIds": without(&before, &now),
            },
            "conflictResolutions": each(of.resolutions, resolution)?,
        }))
    }
}

/// `CreateCatalogMergeCandidate` of an id nothing was created with.
pub fn created(id: &str, snapshot: &Value, at: &str) -> Result<Event, Refused> {
    let snapshot = normalized(snapshot)?;
    let payload = json!({
        "candidateId": id,
        "status": status(&snapshot),
        "snapshot": snapshot,
        "createdAt": at,
    });
    Ok((CREATED, payload))
}

/// `statusForSnapshot`
fn status(snapshot: &Value) -> &'static str {
    let mut conflicts = list(snapshot, "conflicts").iter();
    if conflicts.any(|one| one["severity"] == "blocking") {
        "has-conflicts"
    } else {
        "ready"
    }
}

/// `normalizeReviewSnapshot`
fn normalized(of: &Value) -> Result<Value, Refused> {
    let (identity, matches) = (&of["identity"], &of["matches"]);
    let snapshot = json!({
        "identityFingerprint": required(of, "identityFingerprint", "Catalog Merge Candidate identity fingerprint")?,
        "syncRunIds": runs(list(of, "syncRunIds"))?,
        "identity": {
            "scopeRecordId": required(identity, "scopeRecordId", "Catalog Merge Candidate scope record ID")?,
            "collectorNumber": or_none(identity, "collectorNumber"),
            "languageCode": required(identity, "languageCode", "Catalog Merge Candidate language code")?.to_lowercase(),
            "productForm": or_none(identity, "productForm"),
            "variantKey": or_none(identity, "variantKey"),
            "barcode": or_none(identity, "barcode"),
        },
        "membership": membership(list(of, "membership")).map_err(untold)?,
        "matches": {
            "catalogItemId": or_none(matches, "catalogItemId"),
            "productIds": texts(list(matches, "productIds"), "Matched Product ID")?,
        },
        "proposedCatalogItemFacts": of["proposedCatalogItemFacts"],
        "proposedExternalCatalogItemReferences": references(
            of, "proposedExternalCatalogItemReferences", "External Catalog Item Reference",
            |_| Ok(Map::new()),
        )?,
        "proposedExternalProductReferences": references(
            of, "proposedExternalProductReferences", "External Product Reference", options,
        )?,
        "conflicts": each(list(of, "conflicts"), conflict)?,
        "warnings": each(list(of, "warnings"), |one| Ok(json!({
            "code": required(one, "code", "Warning code")?,
            "message": required(one, "message", "Warning message")?,
            "fieldPath": or_none(one, "fieldPath"),
            "observationIds": observations(one)?,
        })))?,
        "fieldProvenance": each(list(of, "fieldProvenance"), provenance)?,
        "promotionIntent": of["promotionIntent"],
    });
    let intent = snapshot["promotionIntent"].as_str();
    must(
        intent.is_some_and(|intent| INTENTS.contains(&intent)),
        "Catalog Merge Candidate promotion intent is not supported.",
    )?;
    Ok(snapshot)
}

fn untold(Unread(words): Unread) -> Refused {
    Refused(words.unwrap_or_else(|| "A Source Observation has a text that is none.".into()))
}

/// `normalizeOptionalTextList`
fn runs(of: &[Value]) -> Result<Vec<String>, Refused> {
    let runs = of.iter().filter_map(|run| run.as_str().and_then(filled));
    let runs = sorted_unique(runs.map(str::to_owned).collect());
    must(
        runs.iter().all(|run| run.to_lowercase() != "legacy"),
        "Catalog sync run ID cannot use the retired legacy marker.",
    )?;
    Ok(runs)
}

/// `normalizeExternalCatalogItemReferences` and, with what an option adds, that of products.
fn references(
    of: &Value,
    name: &str,
    label: &str,
    more: impl Fn(&Value) -> Result<Map<String, Value>, Refused>,
) -> Result<Vec<Value>, Refused> {
    let mut seen = HashSet::new();
    let references = each(list(of, name), |one| {
        let provider = required(one, "providerKey", &format!("{label} provider key"))?;
        let external = required(one, "externalKey", &format!("{label} external key"))?;
        let mut told = json!({ "providerKey": provider.to_lowercase(), "externalKey": external });
        for (name, value) in more(one)? {
            told[name] = value;
        }
        Ok(told)
    })?;
    let mut keys = references.iter().map(|one| {
        let text = |name: &str| one[name].as_str().unwrap_or_default().to_owned();
        format!("{}:{}", text("providerKey"), text("externalKey"))
    });
    must(
        keys.all(|key| seen.insert(key)),
        &format!("{label}s must be unique."),
    )?;
    Ok(references)
}

fn options(of: &Value) -> Result<Map<String, Value>, Refused> {
    let options = each(list(of, "selectedOptions"), |one| {
        Ok(json!({
            "dimensionId": required(one, "dimensionId", "Selected Option dimension ID")?,
            "optionId": required(one, "optionId", "Selected Option option ID")?,
        }))
    })?;
    let mut told = Map::new();
    told.insert("selectedOptions".into(), options.into());
    told.insert("reviewEvidence".into(), of["reviewEvidence"].clone());
    Ok(told)
}

fn conflict(of: &Value) -> Result<Value, Refused> {
    let severity = &of["severity"];
    must(
        severity == "blocking" || severity == "warning",
        "Catalog Merge Candidate conflict severity is not supported.",
    )?;
    let told = json!({
        "code": required(of, "code", "Conflict code")?,
        "severity": severity,
        "message": required(of, "message", "Conflict message")?,
        "fieldPath": or_none(of, "fieldPath"),
        "observationIds": observations(of)?,
        "existingValue": of["existingValue"],
        "proposedValue": of["proposedValue"],
    });
    Ok(as_given(told, of, &["existingValue", "proposedValue"]))
}

fn provenance(of: &Value) -> Result<Value, Refused> {
    let confidence = of["confidence"].as_str().unwrap_or_default();
    must(
        ["exact", "high", "candidate", "manual"].contains(&confidence),
        "Catalog Merge Candidate field provenance confidence is not supported.",
    )?;
    let said = |name, label: &str| required(of, name, &format!("Field provenance {label}"));
    let told = json!({
        "fieldPath": said("fieldPath", "path")?,
        "value": of["value"],
        "observationId": said("observationId", "Source Observation ID")?,
        "providerKey": said("providerKey", "provider key")?.to_lowercase(),
        "sourceProfileKey": said("sourceProfileKey", "source profile key")?.to_lowercase(),
        "sourceProfileVersion": said("sourceProfileVersion", "source profile version")?,
        "confidence": confidence,
        "evidence": of["evidence"],
    });
    Ok(as_given(told, of, &["value", "evidence"]))
}

/// `normalizeConflictResolutions`, of what a caller sent.
fn resolution(of: &Value) -> Result<Value, Refused> {
    let path = sent::given(of, "fieldPath");
    must(
        path.is_none_or(Value::is_string),
        "The fieldPath of a conflict resolution must be text.",
    )?;
    let told = json!({
        "conflictCode": required(of, "conflictCode", "Conflict resolution code")?,
        "fieldPath": or_none(of, "fieldPath"),
        "chosenValue": sent::as_written(&of["chosenValue"]),
        "reason": required(of, "reason", "Conflict resolution reason")?,
        "observationIds": observations(of)?,
    });
    Ok(as_given(told, of, &["chosenValue"]))
}

/// Without those members the value it was made of does not have.
fn as_given(mut told: Value, of: &Value, names: &[&str]) -> Value {
    if let Some(told) = told.as_object_mut() {
        for name in names.iter().filter(|name| of.get(name).is_none()) {
            told.shift_remove(*name);
        }
    }
    told
}

/// `normalizeObservationMembership` with one more.
pub fn joined(mut all: Vec<Value>, more: Value) -> Result<Vec<Value>, Unread> {
    all.push(more);
    membership(&all)
}

/// `normalizeObservationMembership`
fn membership(of: &[Value]) -> Result<Vec<Value>, Unread> {
    let all: Result<Vec<Value>, Unread> = of.iter().map(member).collect();
    let mut all = all?;
    if all.is_empty() {
        return Err("Catalog Merge Candidates require at least one Source Observation.".into());
    }
    let id = |of: &Value| of["observationId"].as_str().unwrap_or_default().to_owned();
    let mut seen = HashSet::new();
    if !all.iter().all(|one| seen.insert(id(one))) {
        return Err(TWICE.into());
    }
    all.sort_by(|left, right| compare(&id(left), &id(right)));
    Ok(all)
}

/// `normalizeObservationMember`
pub fn member(of: &Value) -> Result<Value, Unread> {
    let said = |member: &str, name: &str| {
        let said = of[member].as_str().ok_or(Unread(None))?;
        let words = || Unread(Some(format!("{name} is required.")));
        filled(said).map(str::to_owned).ok_or_else(words)
    };
    let source = |member: &str, name: &str| said(member, &format!("Source Observation {name}"));
    Ok(json!({
        "observationId": source("observationId", "ID")?,
        "syncRunId": or_none(of, "syncRunId"),
        "providerKey": source("providerKey", "provider key")?.to_lowercase(),
        "externalKey": source("externalKey", "external key")?,
        "sourceRecordHash": source("sourceRecordHash", "source record hash")?,
        "sourceProfileKey": source("sourceProfileKey", "source profile key")?.to_lowercase(),
        "sourceProfileVersion": source("sourceProfileVersion", "source profile version")?,
        "sourceMappingFingerprint": source("sourceMappingFingerprint", "source mapping fingerprint")?,
        "observedAt": source("observedAt", "observed timestamp")?,
        "addedAt": said("addedAt", "Catalog Merge Candidate membership timestamp")?,
    }))
}

fn observations(of: &Value) -> Result<Vec<String>, Refused> {
    let ids = of["observationIds"].as_array();
    let ids = ids.ok_or_else(|| Refused("observationIds must be a list of texts.".into()))?;
    texts(ids, "Source Observation ID")
}

/// `normalizeTextList`
fn texts(of: &[Value], label: &str) -> Result<Vec<String>, Refused> {
    let texts = of.iter().map(|text| {
        let text = text.as_str().and_then(filled).map(str::to_owned);
        text.ok_or_else(|| Refused(format!("{label} is required.")))
    });
    Ok(sorted_unique(texts.collect::<Result<_, _>>()?))
}

/// `requireText`. What is no text is as good as none.
fn required(of: &Value, name: &str, label: &str) -> Result<String, Refused> {
    or_none(of, name).ok_or_else(|| Refused(format!("{label} is required.")))
}

/// `value?.trim() || null`
fn or_none(of: &Value, name: &str) -> Option<String> {
    of[name].as_str().and_then(filled).map(str::to_owned)
}

fn filled(text: &str) -> Option<&str> {
    Some(js::trim(text)).filter(|text| !text.is_empty())
}

pub fn list<'a>(of: &'a Value, name: &str) -> &'a [Value] {
    of[name].as_array().map_or(&[], Vec::as_slice)
}

fn each(
    of: &[Value],
    read: impl Fn(&Value) -> Result<Value, Refused>,
) -> Result<Vec<Value>, Refused> {
    of.iter().map(read).collect()
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Two cards, of which each has a reference of its own.
    pub fn snapshot() -> Value {
        let member = |id: &str, provider: &str, key: &str| {
            json!({
                "observationId": id, "syncRunId": null, "providerKey": provider, "externalKey": key,
                "sourceRecordHash": "h", "sourceProfileKey": "p", "sourceProfileVersion": "1",
                "sourceMappingFingerprint": "m", "observedAt": "2026-01-01T00:00:00.000Z",
                "addedAt": "2026-01-02T00:00:00.000Z",
            })
        };
        let named = |path: &str, value: &str, id: &str| {
            json!({
                "fieldPath": path, "value": value, "observationId": id, "providerKey": "tcgdex",
                "sourceProfileKey": "p", "sourceProfileVersion": "1", "confidence": "exact",
                "evidence": {},
            })
        };
        json!({
            "identityFingerprint": "print", "syncRunIds": ["run_1"],
            "identity": {
                "scopeRecordId": "csr_1", "collectorNumber": "4", "languageCode": "en",
                "productForm": null, "variantKey": null, "barcode": null,
            },
            "membership": [
                member("obs_a", "tcgdex", "base1-4"),
                member("obs_b", "tcgplayer", "sku:1"),
            ],
            "matches": { "catalogItemId": null, "productIds": [] },
            "proposedCatalogItemFacts": { "name": "Charizard", "hp": 120 },
            "proposedExternalCatalogItemReferences": [
                { "providerKey": "tcgdex", "externalKey": "base1-4" },
            ],
            "proposedExternalProductReferences": [{
                "providerKey": "tcgplayer", "externalKey": "sku:1",
                "selectedOptions": [{ "dimensionId": "dim_1", "optionId": "chc_1" }],
                "reviewEvidence": {},
            }],
            "conflicts": [], "warnings": [],
            "fieldProvenance": [
                named("catalogItem.name", "Charizard", "obs_a"),
                named("catalogItem.rarity", "Rare", "obs_a"),
                named("catalogItem.rarity", "Rare Holo", "obs_b"),
            ],
            "promotionIntent": "create-catalog-item",
        })
    }

    fn of(status: &str, snapshot: Value) -> Candidate {
        Candidate {
            id: "cmc_1".into(),
            status: status.into(),
            status_reason: None,
            snapshot,
        }
    }

    fn context() -> Context {
        Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
            trace: None,
        }
    }

    fn decision<'a>(by: &'a Context, resolutions: &'a [Value]) -> Decision<'a> {
        Decision {
            reason: "why",
            by,
            at: "2026-02-03T04:05:06.007Z",
            resolutions,
        }
    }

    #[test]
    fn what_is_decided_says_who_decided_it_and_what_it_changed() {
        let (by, now) = (context(), of("ready", snapshot()));
        let (kind, event) = now.promote(&decision(&by, &[])).unwrap();
        assert_eq!(kind, "catalog.merge-candidate.promoted");
        let identity = &now.snapshot["identity"];
        assert_eq!(
            event,
            json!({
                "candidateId": "cmc_1",
                "promotedAt": "2026-02-03T04:05:06.007Z",
                "audit": {
                    "action": "promote",
                    "actor": { "userId": "usr_1", "accountId": "acc_1" },
                    "reason": "why",
                    "decidedAt": "2026-02-03T04:05:06.007Z",
                    "beforeIdentity": identity,
                    "afterIdentity": identity,
                    "membershipChanges": { "addedObservationIds": [], "removedObservationIds": [] },
                    "conflictResolutions": [],
                },
            })
        );
        let mut left = snapshot();
        left["membership"].as_array_mut().unwrap().pop();
        let parted = ("cmc_2", &snapshot());
        let (kind, event) = now.split(&left, parted, &decision(&by, &[])).unwrap();
        assert_eq!(kind, "catalog.merge-candidate.split");
        assert_eq!(
            event["audit"]["membershipChanges"],
            json!({ "addedObservationIds": [], "removedObservationIds": ["obs_b"] })
        );
        assert_eq!(event["splitCandidateId"], "cmc_2");
    }

    #[test]
    fn only_an_open_candidate_is_decided_about() {
        let by = context();
        let ended = "Terminal Catalog Merge Candidates cannot be changed.";
        for status in ["promoted", "rejected"] {
            let (now, why) = (of(status, snapshot()), decision(&by, &[]));
            for told in [
                now.promote(&why),
                now.ignore(&why),
                now.defer(&why),
                now.update(&snapshot(), &why),
            ] {
                assert_eq!(told.unwrap_err().0, ended, "{status}");
            }
        }
        let now = of("stale", snapshot());
        assert_eq!(
            now.promote(&decision(&by, &[])).unwrap_err().0,
            "Stale Catalog Merge Candidates must be refreshed before promotion."
        );
        assert!(now.defer(&decision(&by, &[])).is_ok());
    }

    #[test]
    fn a_conflict_that_blocks_is_resolved_before_a_promotion() {
        let by = context();
        let mut torn = snapshot();
        torn["conflicts"] = json!([{
            "code": "name", "severity": "blocking", "message": "Two names", "fieldPath": null,
            "observationIds": ["obs_b", "obs_a"], "existingValue": "a", "proposedValue": "b",
        }]);
        let now = of("has-conflicts", torn.clone());
        assert_eq!(
            now.promote(&decision(&by, &[])).unwrap_err().0,
            "Blocking Catalog Merge Candidate conflicts require review resolutions before promotion."
        );
        let chosen = [json!({
            "conflictCode": " name ", "chosenValue": "b", "reason": " seen ",
            "observationIds": ["obs_b", " obs_a", "obs_b"],
        })];
        let (_, event) = now.promote(&decision(&by, &chosen)).unwrap();
        assert_eq!(
            event["audit"]["conflictResolutions"],
            json!([{
                "conflictCode": "name", "fieldPath": null, "chosenValue": "b", "reason": "seen",
                "observationIds": ["obs_a", "obs_b"],
            }])
        );
        // An edit is judged again, and a conflict stays one.
        let (_, event) = now.update(&torn, &decision(&by, &[])).unwrap();
        assert_eq!(event["status"], "has-conflicts");
        let (_, event) = now.update(&snapshot(), &decision(&by, &[])).unwrap();
        assert_eq!(event["status"], "ready");
        for (resolution, told) in [
            (json!({}), "Conflict resolution code is required."),
            (
                json!({ "conflictCode": "name", "reason": "a" }),
                "observationIds must be a list of texts.",
            ),
            (
                json!({ "conflictCode": "name", "fieldPath": 1 }),
                "The fieldPath of a conflict resolution must be text.",
            ),
        ] {
            let sent = [resolution];
            assert_eq!(now.ignore(&decision(&by, &sent)).unwrap_err().0, told);
        }
    }

    #[test]
    fn a_candidate_is_what_its_stream_made_of_it() {
        let after = |now: Option<Candidate>, kind: &str, payload: Value| {
            Candidate::after(now, &format!("{KIND}{kind}"), &payload)
        };
        let audit = json!({ "reason": "why" });
        let (kind, event) = created("cmc_1", &snapshot(), "now").unwrap();
        assert_eq!(kind, CREATED);
        let first = Candidate::after(None, kind, &event).unwrap();
        assert_eq!(first, of("ready", snapshot()));
        let told = |kind: &str, payload: Value| {
            let now = after(Some(first.clone()), kind, payload).unwrap();
            (
                now.status,
                now.status_reason,
                now.snapshot["membership"].as_array().unwrap().len(),
            )
        };
        let said = |text: &str| Some(text.to_owned());
        let member = snapshot()["membership"][0].clone();
        let mut third = member.clone();
        third["observationId"] = "obs_0".into();
        for (kind, payload, expected) in [
            (
                "deferred",
                json!({ "audit": audit }),
                ("deferred", said("why"), 2),
            ),
            (
                "ignored",
                json!({ "audit": audit }),
                ("rejected", said("Candidate ignored: why"), 2),
            ),
            (
                "promoted",
                json!({ "audit": audit }),
                (
                    "promoted",
                    said("Candidate accepted for Catalog promotion planning: why"),
                    2,
                ),
            ),
            (
                "marked-stale",
                json!({ "reason": "old" }),
                ("stale", said("old"), 2),
            ),
            (
                "superseded",
                json!({ "reason": "old" }),
                ("stale", said("old"), 0),
            ),
            (
                "observation-added",
                json!({ "member": third }),
                ("stale", said(MOVED), 3),
            ),
            (
                "observation-removed",
                json!({ "observationId": "obs_a", "reason": " gone " }),
                (
                    "stale",
                    said("Source Observation membership changed: gone"),
                    1,
                ),
            ),
            ("promotion-planned", json!({}), ("ready", None, 2)),
        ] {
            let (status, reason, members) = expected;
            let expected = (status.to_owned(), reason, members);
            assert_eq!(told(kind, payload), expected, "{kind}");
        }
        assert_eq!(after(None, "deferred", json!({ "audit": audit })), None);
        assert_eq!(after(Some(first), "unknown", json!({})), None);
        assert!(joined(vec![member.clone()], member).is_err());
    }
}
