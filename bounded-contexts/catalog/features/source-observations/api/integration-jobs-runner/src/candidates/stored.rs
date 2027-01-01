//! What a candidate's stream says of it, and what an import writes to it:
//! `domain/catalog-merge-candidate.ts`.
use super::{
    Proposed,
    matching::{fact, sorted_unique},
};
use chase_sets_catalog_api::decisions::{Unread, joined, member};
use chase_sets_catalog_bulk_review_jobs_runner::{
    candidate::FAILED,
    promotion::{alike, list, text},
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::sync::Arc;

const EVENT: &str = "catalog.merge-candidate.";
pub const CREATED: &str = "catalog.merge-candidate.created";
pub const REFRESHED: &str = "catalog.merge-candidate.refreshed";
pub const SUPERSEDED: &str = "catalog.merge-candidate.superseded";

/// `CatalogMergeCandidateState` of a stream, which may be empty.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Candidate {
    pub id: Option<String>,
    pub status: String,
    reason: Option<String>,
    pub snapshot: Option<Arc<Value>>,
    is_planned: bool,
    /// The field its approved plan names for the finish of a card.
    pub finish: Option<String>,
    /// The Item its approved plan was carried out on.
    pub applied: Option<String>,
    pub version: i64,
    /// Whether anything but an import wrote to it.
    is_reviewed: bool,
    is_superseded: bool,
}

impl Candidate {
    /// `evolveCatalogMergeCandidate` of one more event.
    pub fn follow(&mut self, kind: &str, event: &Value) -> Result<(), String> {
        let unread = || format!("Catalog Merge Candidate event '{kind}' cannot be read.");
        let said = |member: &str| event.get(member).cloned().ok_or_else(unread);
        let told = |member: &str| text(event, member).map(str::to_owned);
        let why = |what: &str| {
            let reason = text(&event["audit"], "reason").unwrap_or_default();
            Some(format!("{what}{reason}"))
        };
        self.version += 1;
        self.is_reviewed |= ![CREATED, REFRESHED, SUPERSEDED].contains(&kind);
        self.is_superseded = kind == SUPERSEDED;
        match kind.strip_prefix(EVENT).ok_or_else(unread)? {
            "created" => {
                self.id = Some(told("candidateId").ok_or_else(unread)?);
                self.hold(event, said("snapshot")?, None)?;
            }
            "refreshed" => self.hold(event, said("snapshot")?, None)?,
            "updated" => self.hold(event, said("snapshot")?, why("Candidate updated: "))?,
            "split" => self.hold(event, said("remainingSnapshot")?, why("Candidate split: "))?,
            "marked-stale" => self.become_("stale", told("reason")),
            "superseded" => self.keep_members(|_| Ok(Vec::new()), told("reason"))?,
            "observation-added" => {
                let more = said("member")?;
                let told =
                    "Source Observation membership changed; refresh candidate before review.";
                self.keep_members(|held| joined(held, more), Some(told.into()))?;
            }
            "observation-removed" => {
                let left = said("observationId")?;
                let why = told("reason").unwrap_or_default();
                let why = format!("Source Observation membership changed: {}", js::trim(&why));
                let kept = |mut held: Vec<Value>| {
                    held.retain(|member| member["observationId"] != left);
                    Ok(held)
                };
                self.keep_members(kept, Some(why))?;
            }
            "promoted" => {
                let why = why("Candidate accepted for Catalog promotion planning: ");
                self.become_("promoted", why);
            }
            "ignored" => self.become_("rejected", why("Candidate ignored: ")),
            "deferred" => self.become_("deferred", why("")),
            "promotion-planned" => {
                self.is_planned = true;
                let mut fields = list(&event["plan"]["catalogMapping"], "fields").iter();
                let field = fields.find(|field| field["fieldPath"] == "catalogItem.cardVariant");
                self.finish = field.and_then(|field| Some(text(field, "fieldId")?.to_owned()));
            }
            "promotion-applied" => self.applied = told("catalogItemId"),
            _ => return Err(unread()),
        }
        Ok(())
    }

    fn become_(&mut self, status: &str, reason: Option<String>) {
        self.status = status.to_owned();
        self.reason = reason;
    }

    fn hold(&mut self, event: &Value, of: Value, reason: Option<String>) -> Result<(), String> {
        let status = text(event, "status");
        let status = status.ok_or("A Catalog Merge Candidate event has no status.")?;
        self.become_(status, reason);
        self.snapshot = Some(Arc::new(of));
        Ok(())
    }

    fn keep_members(
        &mut self,
        kept: impl FnOnce(Vec<Value>) -> Result<Vec<Value>, Unread>,
        reason: Option<String>,
    ) -> Result<(), String> {
        let snapshot = self.snapshot.as_mut();
        let snapshot = snapshot.ok_or("Catalog Merge Candidate must be created first.")?;
        let snapshot = Arc::make_mut(snapshot);
        let held = list(snapshot, "membership").to_vec();
        snapshot["membership"] = kept(held).map_err(words)?.into();
        self.become_("stale", reason);
        Ok(())
    }

    /// Its id and what it says, once it was created.
    pub fn held(&self) -> Option<(&str, &Arc<Value>)> {
        self.id.as_deref().zip(self.snapshot.as_ref())
    }

    pub fn members(&self) -> &[Value] {
        self.snapshot.as_ref().map_or(&[], |of| members(of))
    }

    /// Whether its reviewer decided for good.
    pub fn is_decided(&self) -> bool {
        ["promoted", "rejected"].contains(&self.status.as_str())
    }

    /// `carriesReviewState`
    pub fn carries_review(&self) -> bool {
        let is_open = ["ready", "has-conflicts"].contains(&self.status.as_str());
        !is_open || self.is_planned || self.is_reviewed
    }

    /// `receiverCarriesReviewState`: one that an earlier import emptied may be filled again.
    pub fn refuses_members(&self) -> bool {
        let is_empty = self.status == "stale" && !self.is_planned && self.members().is_empty();
        match is_empty {
            true => self.is_reviewed || !self.is_superseded,
            false => self.carries_review(),
        }
    }

    /// The event that makes it what an import says of it now, or None where that would change its
    /// timestamps alone. `CreateCatalogMergeCandidate`, `RefreshCatalogMergeCandidate` and
    /// `isUnchangedRefresh`.
    pub fn refreshed(
        &self,
        by: &Proposed,
        now: &str,
    ) -> Result<Option<(&'static str, Value)>, String> {
        let Some((id, held)) = self.held() else {
            let snapshot = normalized(&by.snapshot)?;
            let event = json!({
                "candidateId": by.id,
                "status": status_of(&snapshot),
                "snapshot": snapshot,
                "createdAt": now,
            });
            return Ok(Some((CREATED, event)));
        };
        self.may_change()?;
        let snapshot = normalized(&by.snapshot)?;
        let status = status_of(&snapshot);
        let is_as_before = self.status == status && self.reason.is_none();
        if is_as_before && alike(&untimed(&snapshot), &untimed(held)) {
            return Ok(None);
        }
        let event = json!({
            "candidateId": id,
            "status": status,
            "snapshot": snapshot,
            "refreshedAt": now,
        });
        Ok(Some((REFRESHED, event)))
    }

    /// `SupersedeCatalogMergeCandidate`
    pub fn superseded(
        &self,
        successors: &[String],
        now: &str,
    ) -> Result<(&'static str, Value), String> {
        self.may_change()?;
        let released = self.members().iter().filter_map(observation);
        let event = json!({
            "candidateId": self.id,
            "successorCandidateIds": successors,
            "releasedObservationIds": sorted_unique(released),
            "reason": format!(
                "Superseded after a repeat import re-keyed its Source Observations into {}.",
                successors.join(", ")
            ),
            "supersededAt": now,
        });
        Ok((SUPERSEDED, event))
    }

    /// `requireRefreshable`
    fn may_change(&self) -> Result<(), String> {
        match self.is_decided() {
            true => Err("Terminal Catalog Merge Candidates cannot be changed.".into()),
            false => Ok(()),
        }
    }
}

pub fn members(snapshot: &Value) -> &[Value] {
    list(snapshot, "membership")
}

/// The id of the observation a member is.
pub fn observation(member: &Value) -> Option<&str> {
    text(member, "observationId")
}

/// What it says without when each member joined it.
fn untimed(snapshot: &Value) -> Value {
    let mut untimed = snapshot.clone();
    for member in untimed["membership"].as_array_mut().into_iter().flatten() {
        if let Some(member) = member.as_object_mut() {
            member.shift_remove("addedAt");
        }
    }
    untimed
}

/// Why a member is none.
fn words(Unread(words): Unread) -> String {
    words.unwrap_or_else(|| FAILED.into())
}

fn status_of(snapshot: &Value) -> &'static str {
    let mut conflicts = list(snapshot, "conflicts").iter();
    match conflicts.any(|conflict| conflict["severity"] == "blocking") {
        true => "has-conflicts",
        false => "ready",
    }
}

/// `normalizeReviewSnapshot` of what an import made, whose texts are trimmed already.
fn normalized(snapshot: &Value) -> Result<Value, String> {
    let mut snapshot = snapshot.clone();
    let runs = list(&snapshot, "syncRunIds")
        .iter()
        .filter_map(Value::as_str);
    if { runs }.any(|run| run.to_lowercase() == "legacy") {
        return Err("Catalog sync run ID cannot use the retired legacy marker.".into());
    }
    let members: Result<Vec<Value>, Unread> = members(&snapshot).iter().map(member).collect();
    snapshot["membership"] = members.map_err(words)?.into();
    for list in ["conflicts", "warnings"] {
        for of in snapshot[list].as_array_mut().into_iter().flatten() {
            let ids = of["observationIds"].as_array().into_iter().flatten();
            of["observationIds"] = sorted_unique(ids.filter_map(Value::as_str)).into();
        }
    }
    for of in snapshot["fieldProvenance"]
        .as_array_mut()
        .into_iter()
        .flatten()
    {
        for (name, is_key) in [
            ("providerKey", true),
            ("sourceProfileKey", true),
            ("sourceProfileVersion", false),
        ] {
            let said = fact(of.get(name)).unwrap_or_default();
            let said = if is_key {
                said.to_lowercase()
            } else {
                said.to_owned()
            };
            of[name] = said.into();
        }
    }
    Ok(snapshot)
}
