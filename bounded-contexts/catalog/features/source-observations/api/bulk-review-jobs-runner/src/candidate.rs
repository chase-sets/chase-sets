//! Catalog Merge Candidates: what their streams say of them, and the deferral of
//! those a scope has left (`reviewCandidate` of a `merge-candidate-defer` job).
use crate::{Decision, Event, Outcome, Unread};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub const KIND: &str = "merge-candidate-defer";
/// Of a job from before a promotion applied what it approved. None is asked for any more.
pub const RETIRED: &str = "merge-candidate-promote";
/// `catalogMergeCandidatePromotionApplicationJobKind`: of a job that applies what it approves.
pub const PROMOTION: &str = "merge-candidate-promote-application-v1";
/// How each unit of a `RETIRED` job ends.
pub const RESUBMIT: &str = "promotion-application-legacy-job: submit a new scope promotion job to apply approved candidates.";
pub const STREAM: &str = "catalog.merge-candidate-";
pub const FAILED: &str = "Catalog Merge Candidate bulk review failed.";
/// Of a job that has fewer units than it had candidates.
pub const LOST: &str = "Catalog Merge Candidate bulk job is missing enumerated work units.";
/// `maxConflictAttempts`: on this attempt and any later one a unit fails of what might have
/// passed. Each attempt is one try.
pub const ATTEMPTS: i32 = 5;
pub(crate) const DEFERRED: &str = "catalog.merge-candidate.deferred";
pub const SKIPPED: &str = "skipped-not-eligible";
const NOT_FOUND: &str = "Catalog Merge Candidate was not found.";
const UNCREATED: &str = "Catalog Merge Candidate must be created first.";

/// `evolveCatalogMergeCandidate`, as far as a deferral needs it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct State {
    /// Of a candidate that was created.
    id: Option<String>,
    status: String,
    /// Why it was deferred, if that was the last thing that happened to it.
    deferred: Option<String>,
    /// The identity its snapshot has.
    identity: Option<Value>,
}

impl State {
    pub fn read(history: &[Event]) -> Result<Self, Unread> {
        let mut state = Self::default();
        for Event { kind, payload } in history {
            let kind = kind.strip_prefix("catalog.merge-candidate.");
            let kind = kind.ok_or(Unread(None))?;
            state.follow(kind, payload)?;
        }
        Ok(state)
    }

    fn follow(&mut self, kind: &str, payload: &Value) -> Result<(), Unread> {
        let text = |of: Option<&Value>, member: &str| {
            let text = of.and_then(|of| of.get(member)?.as_str());
            text.map(str::to_owned).ok_or(Unread(None))
        };
        let mut deferred = None;
        let status = match kind {
            "created" | "refreshed" | "updated" | "split" => {
                let snapshot = match kind {
                    "split" => "remainingSnapshot",
                    _ => "snapshot",
                };
                let identity = payload.get(snapshot).and_then(|of| of.get("identity"));
                self.identity = Some(identity.ok_or(Unread(None))?.clone());
                if kind == "created" {
                    self.id = Some(text(Some(payload), "candidateId")?);
                }
                text(Some(payload), "status")?
            }
            "superseded" | "observation-added" | "observation-removed"
                if self.identity.is_none() =>
            {
                return Err(UNCREATED.into());
            }
            "marked-stale" | "superseded" | "observation-added" | "observation-removed" => {
                "stale".into()
            }
            "promoted" => "promoted".into(),
            "ignored" => "rejected".into(),
            "deferred" => {
                deferred = Some(text(payload.get("audit"), "reason")?);
                "deferred".into()
            }
            "promotion-planned" | "promotion-applied" => return Ok(()),
            _ => return Err(Unread(None)),
        };
        (self.status, self.deferred) = (status, deferred);
        Ok(())
    }
}

/// Who asked for a job, as the audit of what it decides names them.
#[derive(Debug, Clone, Copy)]
pub struct Actor<'a> {
    pub user: &'a str,
    pub account: &'a str,
}

/// `DeferCatalogMergeCandidate` for a job, if the candidate still needs it. One that
/// this job has deferred before counts as deferred again.
pub fn defer(history: &[Event], job: &str, reason: &str, actor: Actor<'_>, now: &str) -> Decision {
    let skipped = |words: String| Decision::End(Outcome::told(SKIPPED, words));
    let state = match State::read(history) {
        Ok(state) => state,
        Err(Unread(words)) => {
            let words = words.unwrap_or_else(|| FAILED.into());
            return Decision::End(Outcome::failed(words));
        }
    };
    let (Some(id), Some(identity)) = (state.id, state.identity) else {
        return skipped(NOT_FOUND.into());
    };
    let marker = format!("(bulk job {job})");
    if state.deferred.is_some_and(|why| why.ends_with(&marker)) {
        return Decision::End(Outcome::done("deferred"));
    }
    if !["has-conflicts", "stale"].contains(&state.status.as_str()) {
        return skipped(format!("Catalog Merge Candidate is {}.", state.status));
    }
    let audit = audit(
        "defer",
        actor,
        &format!("{reason} {marker}"),
        now,
        &identity,
    );
    let payload = json!({ "candidateId": id, "deferredAt": now, "audit": audit });
    Decision::Write(DEFERRED, payload, Outcome::done("deferred"))
}

/// `actionAudit` of a job that changes neither who a candidate is nor whose.
pub fn audit(action: &str, actor: Actor<'_>, reason: &str, now: &str, identity: &Value) -> Value {
    let named = |of: &str| {
        Some(js::trim(of))
            .filter(|of| !of.is_empty())
            .map(str::to_owned)
    };
    json!({
        "action": action,
        "actor": { "userId": named(actor.user), "accountId": named(actor.account) },
        "reason": js::trim(reason),
        "decidedAt": now,
        "beforeIdentity": identity,
        "afterIdentity": identity,
        "membershipChanges": { "addedObservationIds": [], "removedObservationIds": [] },
        "conflictResolutions": [],
    })
}

/// What a job's progress calls the way its last candidate ended.
pub fn progress_status(status: &str) -> &str {
    if status == SKIPPED { "skipped" } else { status }
}
