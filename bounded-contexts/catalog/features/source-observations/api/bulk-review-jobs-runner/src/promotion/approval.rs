//! A Catalog Merge Candidate's stream as a promotion reads it, and the three decisions a promotion
//! writes to it. `loadCandidateApplication` and `domain/catalog-merge-candidate.ts`.
use super::{Entry, Refusal, alike, list, profile::small, text};
use crate::candidate::{self, Actor, FAILED};
use chase_sets_catalog_api::decisions::compare;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashSet;

const EVENT: &str = "catalog.merge-candidate.";
pub const PROMOTED: &str = "catalog.merge-candidate.promoted";
pub const PLANNED: &str = "catalog.merge-candidate.promotion-planned";
pub const APPLIED: &str = "catalog.merge-candidate.promotion-applied";
const UNCREATED: &str = "Catalog Merge Candidate must be created first.";

/// `LoadedCandidate`
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Candidate {
    pub id: Option<String>,
    pub status: String,
    pub snapshot: Option<Value>,
    /// The plan its approval is bound to.
    pub plan: Option<Value>,
    /// That the plan was carried out.
    pub application: Option<Value>,
    pub version: usize,
    /// The version of the event that approved it.
    pub approval: Option<usize>,
    /// What its approver chose for each conflict.
    pub resolved: Vec<Value>,
}

/// An event a decision writes.
pub type Written = (&'static str, Value);

impl Candidate {
    /// A checkpoint of a promotion counts only where the decision that writes it would write
    /// exactly that event.
    pub fn read(id: &str, history: &[Entry]) -> Result<Self, Refusal> {
        let conflict = |words: String| Refusal::refused("conflicting-history", &words);
        let mut now = Self::default();
        for (at, Entry { kind, payload, .. }) in history.iter().enumerate() {
            if [PLANNED, APPLIED].contains(&kind.as_str()) {
                let (_, admitted) = now
                    .checkpoint(kind, payload)
                    .map_err(|words| conflict(format!("{kind} is not admitted: {words}")))?;
                if now.id.as_deref() != Some(id) || !alike(&admitted, payload) {
                    let words = format!("{kind} is not the checkpoint its candidate admits");
                    return Err(conflict(words));
                }
            } else if now.plan.is_some() {
                return Err(conflict(format!("{kind} follows the bound plan")));
            }
            now.follow(kind, payload)?;
            now.version = at + 1;
            if kind == PROMOTED {
                if now.approval.is_some() {
                    return Err(conflict("more than one approval is recorded".into()));
                }
                now.approval = Some(at + 1);
                now.resolved = list(&payload["audit"], "conflictResolutions").to_vec();
            }
        }
        let bound = now
            .plan
            .as_ref()
            .map(|plan| plan["approvalVersion"].as_u64());
        if bound.is_some_and(|bound| bound != now.approval.map(|at| at as u64)) {
            let words = "the application plan does not bind the recorded approval";
            return Err(conflict(words.into()));
        }
        Ok(now)
    }

    fn checkpoint(&self, kind: &str, stored: &Value) -> Result<Written, String> {
        let at = |member| text(stored, member).unwrap_or_default();
        match kind {
            PLANNED => self.plan(&stored["plan"], at("plannedAt")),
            _ => self.apply(stored, at("appliedAt")),
        }
    }

    /// `evolveCatalogMergeCandidate`. A stale candidate that is deferred can still be approved, so
    /// who is left in it counts.
    fn follow(&mut self, kind: &str, payload: &Value) -> Result<(), Refusal> {
        let unread = || Refusal::from(FAILED);
        let said = |member: &str| payload.get(member).cloned().ok_or_else(unread);
        let status = match kind.strip_prefix(EVENT).unwrap_or_default() {
            kind @ ("created" | "refreshed" | "updated" | "split") => {
                self.snapshot = Some(match kind {
                    "split" => said("remainingSnapshot")?,
                    _ => said("snapshot")?,
                });
                if kind == "created" {
                    self.id = text(payload, "candidateId").map(str::to_owned);
                }
                text(payload, "status").ok_or_else(unread)?
            }
            change @ ("superseded" | "observation-added" | "observation-removed") => {
                let snapshot = self.snapshot.as_mut().ok_or(UNCREATED)?;
                let before = list(snapshot, "membership").to_vec();
                snapshot["membership"] = match change {
                    "superseded" => Vec::new(),
                    "observation-added" => joined(before, said("member")?)?,
                    _ => {
                        let left = said("observationId")?;
                        let mut kept = before;
                        kept.retain(|member| member["observationId"] != left);
                        kept
                    }
                }
                .into();
                "stale"
            }
            "marked-stale" => "stale",
            "promoted" => "promoted",
            "ignored" => "rejected",
            "deferred" => "deferred",
            "promotion-planned" => {
                self.plan = Some(said("plan")?);
                return Ok(());
            }
            "promotion-applied" => {
                self.application = Some(application_of(payload));
                return Ok(());
            }
            _ => return Err(unread()),
        };
        self.status = status.to_owned();
        Ok(())
    }

    fn created(&self) -> Result<(&str, &Value), String> {
        let created = self.id.as_deref().zip(self.snapshot.as_ref());
        created.ok_or_else(|| UNCREATED.into())
    }

    /// `PromoteCatalogMergeCandidate` of a job, which resolves no conflict.
    pub fn approve(&self, reason: &str, actor: Actor<'_>, now: &str) -> Result<Written, String> {
        let (id, snapshot) = self.created()?;
        must(
            !["promoted", "rejected"].contains(&self.status.as_str()),
            "Terminal Catalog Merge Candidates cannot be changed.",
        )?;
        must(
            self.status != "stale",
            "Stale Catalog Merge Candidates must be refreshed before promotion.",
        )?;
        let conflicts = list(snapshot, "conflicts");
        must(
            conflicts.iter().all(|one| one["severity"] != "blocking"),
            "Blocking Catalog Merge Candidate conflicts require review resolutions before promotion.",
        )?;
        let reason = crate::required(reason, "Promotion reason is required.")?;
        let audit = candidate::audit("promote", actor, reason, now, &snapshot["identity"]);
        let payload = json!({ "candidateId": id, "promotedAt": now, "audit": audit });
        Ok((PROMOTED, payload))
    }

    fn approved(&self) -> Result<(&str, &Value), String> {
        let created = self.created()?;
        must(
            self.status == "promoted",
            "Only approved Catalog Merge Candidates can be applied.",
        )?;
        Ok(created)
    }

    /// `PlanCatalogMergeCandidatePromotion`
    pub fn plan(&self, plan: &Value, now: &str) -> Result<Written, String> {
        let (id, snapshot) = self.approved()?;
        must(
            self.plan.is_none(),
            "Catalog Merge Candidate approval already has an application plan.",
        )?;
        let plan = checked(plan)?;
        must(
            plan["identityFingerprint"] == snapshot["identityFingerprint"],
            "Catalog Merge Candidate application plan must bind the approved snapshot.",
        )?;
        let at = crate::required(now, "Planned at is required.")?;
        let payload = json!({ "candidateId": id, "plan": plan, "plannedAt": at });
        Ok((PLANNED, payload))
    }

    /// `RecordCatalogMergeCandidatePromotionApplied`
    pub fn apply(&self, application: &Value, now: &str) -> Result<Written, String> {
        let (id, _) = self.approved()?;
        let told = "Catalog Merge Candidate application requires a bound plan.";
        let plan = self.plan.as_ref().ok_or(told)?;
        must(
            self.application.is_none(),
            "Catalog Merge Candidate application is already recorded.",
        )?;
        let bound = application_for(plan);
        must(
            alike(&bound, &application_of(application)),
            "Catalog Merge Candidate application must complete its bound plan.",
        )?;
        let mut payload = json!({ "candidateId": id });
        for (member, value) in bound.as_object().into_iter().flatten() {
            payload[member] = value.clone();
        }
        payload["appliedAt"] = crate::required(now, "Applied at is required.")?.into();
        Ok((APPLIED, payload))
    }

    /// The candidate once this is stored too.
    pub fn with(mut self, (kind, payload): &Written) -> Result<Self, Refusal> {
        self.follow(kind, payload)?;
        self.version += 1;
        Ok(self)
    }
}

/// `normalizeObservationMembership` with one more.
pub fn joined(mut all: Vec<Value>, more: Value) -> Result<Vec<Value>, Refusal> {
    all.push(more);
    let all: Result<Vec<Value>, Refusal> = all.iter().map(member).collect();
    let mut all = all?;
    let id = |of: &Value| text(of, "observationId").unwrap_or_default().to_owned();
    let mut seen = HashSet::new();
    if !all.iter().all(|one| seen.insert(id(one))) {
        return Err("Catalog Merge Candidate observations must be unique.".into());
    }
    all.sort_by(|left, right| compare(&id(left), &id(right)));
    Ok(all)
}

/// `normalizeObservationMember`
pub fn member(of: &Value) -> Result<Value, Refusal> {
    let said = |member: &str, name: &str| {
        let said = text(of, member).ok_or(FAILED)?;
        crate::required(said, &format!("{name} is required.")).map_err(Refusal::plain)
    };
    let source = |member: &str, name: &str| said(member, &format!("Source Observation {name}"));
    let run = text(of, "syncRunId")
        .map(js::trim)
        .filter(|run| !run.is_empty());
    Ok(json!({
        "observationId": source("observationId", "ID")?,
        "syncRunId": run,
        "providerKey": small(source("providerKey", "provider key")?),
        "externalKey": source("externalKey", "external key")?,
        "sourceRecordHash": source("sourceRecordHash", "source record hash")?,
        "sourceProfileKey": small(source("sourceProfileKey", "source profile key")?),
        "sourceProfileVersion": source("sourceProfileVersion", "source profile version")?,
        "sourceMappingFingerprint": source("sourceMappingFingerprint", "source mapping fingerprint")?,
        "observedAt": source("observedAt", "observed timestamp")?,
        "addedAt": said("addedAt", "Catalog Merge Candidate membership timestamp")?,
    }))
}

/// `CatalogMergeCandidatePromotionApplication` of a plan that was carried out.
pub fn application_for(plan: &Value) -> Value {
    json!({
        "approvalVersion": plan["approvalVersion"],
        "catalogItemId": plan["catalogItemId"],
        "appliedMode": plan["mode"],
        "planFingerprint": plan["planFingerprint"],
        "jobId": plan["jobId"],
        "unitId": plan["unitId"],
    })
}

fn application_of(payload: &Value) -> Value {
    json!({
        "approvalVersion": payload["approvalVersion"],
        "catalogItemId": payload["catalogItemId"],
        "appliedMode": payload["appliedMode"],
        "planFingerprint": payload["planFingerprint"],
        "jobId": payload["jobId"],
        "unitId": payload["unitId"],
    })
}

/// `normalizePromotionPlan`
fn checked(plan: &Value) -> Result<Value, String> {
    let whole = |of: &Value| of.as_u64().filter(|of| *of <= js_safe());
    must(
        whole(&plan["approvalVersion"]).is_some_and(|version| version > 0),
        "Application plan approval version is invalid.",
    )?;
    let mode = text(plan, "mode").unwrap_or_default();
    must(
        ["create", "refresh", "link-existing"].contains(&mode),
        "Application plan mode is invalid.",
    )?;
    let baseline = &plan["targetBaseline"];
    let version = whole(&baseline["streamVersion"]);
    let version = version.ok_or("Application plan target baseline is invalid.")?;
    let is_new = version == 0 && baseline["status"].is_null();
    let is_old = version > 0 && !baseline["status"].is_null();
    must(
        if mode == "create" { is_new } else { is_old },
        "Application plan target baseline does not match its mode.",
    )?;
    for (member, told) in [
        (
            "commands",
            "Application plan requires at least one Catalog Item command.",
        ),
        (
            "membership",
            "Application plan requires approved Source Observation provenance.",
        ),
        (
            "profiles",
            "Application plan requires resolved promotion profile versions.",
        ),
    ] {
        must(!list(plan, member).is_empty(), told)?;
    }
    let mut plan = plan.clone();
    for (member, label) in [
        ("planFingerprint", "Application plan fingerprint"),
        ("jobId", "Application job ID"),
        ("unitId", "Application work unit ID"),
        ("catalogItemId", "Application Catalog Item ID"),
    ] {
        let given = text(&plan, member).unwrap_or_default();
        let given = crate::required(given, &format!("{label} is required."))?;
        let is_one = member != "planFingerprint" || is_fingerprint(given);
        must(is_one, "Application plan fingerprint is invalid.")?;
        plan[member] = given.to_owned().into();
    }
    Ok(plan)
}

fn is_fingerprint(text: &str) -> bool {
    text.strip_prefix("sha256:").is_some_and(is_sha256)
}

/// `/^[a-f0-9]{64}$/`
pub fn is_sha256(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `Number.MAX_SAFE_INTEGER`
pub const fn js_safe() -> u64 {
    (1 << 53) - 1
}

fn must(holds: bool, told: &str) -> Result<(), String> {
    holds.then_some(()).ok_or_else(|| told.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACTOR: Actor<'_> = Actor {
        user: "usr_1",
        account: " ",
    };

    fn snapshot() -> Value {
        json!({
            "identityFingerprint": "fp", "identity": { "scopeRecordId": "s" },
            "membership": [{ "observationId": "o" }], "conflicts": [],
        })
    }

    fn plan() -> Value {
        json!({
            "approvalVersion": 2, "jobId": "job", "unitId": "unit", "catalogItemId": "cat_1",
            "mode": "create", "targetBaseline": { "streamVersion": 0, "status": null },
            "identityFingerprint": "fp", "membership": [{}], "profiles": [{}], "commands": [{}],
            "planFingerprint": format!("sha256:{}", "a".repeat(64)),
        })
    }

    fn entry(kind: &str, payload: Value) -> Entry {
        Entry {
            kind: format!("{EVENT}{kind}"),
            payload,
            corrects: None,
        }
    }

    fn created() -> Entry {
        let payload = json!({ "candidateId": "c", "status": "ready", "snapshot": snapshot() });
        entry("created", payload)
    }

    fn stored((kind, payload): Written) -> Entry {
        Entry {
            kind: kind.into(),
            payload,
            corrects: None,
        }
    }

    /// A candidate that was approved, planned and applied.
    fn whole() -> Vec<Entry> {
        let mut history = vec![created()];
        let read = |history: &[Entry]| Candidate::read("c", history).unwrap();
        let approved = read(&history).approve(" why ", ACTOR, "t1").unwrap();
        history.push(stored(approved));
        let planned = read(&history).plan(&plan(), "t2").unwrap();
        history.push(stored(planned));
        let applied = read(&history).apply(&application_for(&plan()), "t3");
        history.push(stored(applied.unwrap()));
        history
    }

    #[test]
    fn what_a_promotion_writes_is_read_back() {
        let history = whole();
        let now = Candidate::read("c", &history).unwrap();
        assert_eq!((now.version, now.approval), (4, Some(2)));
        assert_eq!(now.application, Some(application_for(&plan())));
        assert_eq!(now.plan, Some(plan()));
        assert_eq!(
            history[1].payload.to_string(),
            r#"{"candidateId":"c","promotedAt":"t1","audit":{"action":"promote","actor":{"userId":"usr_1","accountId":null},"reason":"why","decidedAt":"t1","beforeIdentity":{"scopeRecordId":"s"},"afterIdentity":{"scopeRecordId":"s"},"membershipChanges":{"addedObservationIds":[],"removedObservationIds":[]},"conflictResolutions":[]}}"#
        );
        assert_eq!(history[3].payload["appliedAt"], "t3");
        let first = Candidate::read("c", &history[..1]).unwrap();
        let after = first.with(&(PROMOTED, history[1].payload.clone())).unwrap();
        assert_eq!((after.status.as_str(), after.version), ("promoted", 2));
    }

    fn refused(history: &[Entry]) -> String {
        Candidate::read("c", history).unwrap_err().words
    }

    #[test]
    fn a_stale_candidate_has_the_members_that_are_left() {
        let of = |id: &str| {
            json!({
                "observationId": id, "syncRunId": null, "providerKey": "scrydex",
                "externalKey": "e", "sourceRecordHash": "h", "sourceProfileKey": "cards",
                "sourceProfileVersion": "1", "sourceMappingFingerprint": "m", "observedAt": "t",
                "addedAt": "t",
            })
        };
        let mut first = created();
        first.payload["snapshot"]["membership"] = json!([of("b")]);
        let read = |last: Entry| Candidate::read("c", &[first.clone(), last]);
        let left = |last: Entry| {
            let now = read(last).unwrap();
            assert_eq!(now.status, "stale");
            now.snapshot.unwrap()["membership"].clone()
        };
        let mut sent = of(" a ");
        sent["providerKey"] = " Scrydex".into();
        sent["syncRunId"] = " ".into();
        let added = |member: Value| entry("observation-added", json!({ "member": member }));
        assert_eq!(left(added(sent)), json!([of("a"), of("b")]));
        let words = |last: Entry| read(last).unwrap_err().words;
        assert_eq!(
            words(added(of("b"))),
            "Catalog Merge Candidate observations must be unique."
        );
        let mut empty = of("a");
        empty["addedAt"] = " ".into();
        assert_eq!(
            words(added(empty)),
            "Catalog Merge Candidate membership timestamp is required."
        );
        let removed = |id: &str| entry("observation-removed", json!({ "observationId": id }));
        assert_eq!(left(removed("a")), json!([of("b")]));
        assert_eq!(left(removed("b")), json!([]));
        assert_eq!(left(entry("superseded", json!({}))), json!([]));
        assert_eq!(refused(&[entry("superseded", json!({}))]), UNCREATED);
    }

    #[test]
    fn a_checkpoint_that_its_candidate_would_not_write_is_refused() {
        let code = "promotion-application-conflicting-history: ";
        let history = whole();
        let mut other = history.clone();
        other[2].payload["plan"]["unitId"] = " unit".into();
        assert_eq!(
            refused(&other),
            format!("{code}{PLANNED} is not the checkpoint its candidate admits")
        );
        for (member, value, told) in [
            (
                "approvalVersion",
                json!(0),
                "Application plan approval version is invalid.",
            ),
            ("mode", json!("x"), "Application plan mode is invalid."),
            (
                "mode",
                json!("refresh"),
                "Application plan target baseline does not match its mode.",
            ),
            (
                "commands",
                json!([]),
                "Application plan requires at least one Catalog Item command.",
            ),
            (
                "planFingerprint",
                json!("sha256:A"),
                "Application plan fingerprint is invalid.",
            ),
            (
                "identityFingerprint",
                json!("x"),
                "Catalog Merge Candidate application plan must bind the approved snapshot.",
            ),
        ] {
            let mut other = history.clone();
            other[2].payload["plan"][member] = value;
            assert_eq!(
                refused(&other),
                format!("{code}{PLANNED} is not admitted: {told}")
            );
        }
        let mut other = history.clone();
        other[3].payload["jobId"] = "x".into();
        assert_eq!(
            refused(&other),
            format!(
                "{code}{APPLIED} is not admitted: Catalog Merge Candidate application must complete its bound plan."
            )
        );
        let mut other = history.clone();
        other[2].payload["plan"]["approvalVersion"] = 1.into();
        assert_eq!(
            refused(&other[..3]),
            format!("{code}the application plan does not bind the recorded approval")
        );
        let mut after = history[..3].to_vec();
        after.push(entry("deferred", json!({})));
        assert_eq!(
            refused(&after),
            format!("{code}catalog.merge-candidate.deferred follows the bound plan")
        );
        let twice = [&history[..2], &history[1..2]].concat();
        assert_eq!(
            refused(&twice),
            format!("{code}more than one approval is recorded")
        );
        assert_eq!(
            Candidate::read("d", &history[..3]).unwrap_err().words,
            format!("{code}{PLANNED} is not the checkpoint its candidate admits")
        );
        assert_eq!(refused(&[entry("unheard-of", json!({}))]), FAILED);
    }

    #[test]
    fn only_a_candidate_without_an_open_conflict_is_approved() {
        let mut blocked = created();
        blocked.payload["snapshot"]["conflicts"] = json!([{ "severity": "blocking" }]);
        let approve = |history: &[Entry]| {
            let now = Candidate::read("c", history).unwrap();
            now.approve("why", ACTOR, "t").unwrap_err()
        };
        assert_eq!(
            approve(&[blocked]),
            "Blocking Catalog Merge Candidate conflicts require review resolutions before promotion."
        );
        let stale = [created(), entry("marked-stale", json!({}))];
        assert_eq!(
            approve(&stale),
            "Stale Catalog Merge Candidates must be refreshed before promotion."
        );
        assert_eq!(
            approve(&whole()),
            "Terminal Catalog Merge Candidates cannot be changed."
        );
        assert_eq!(approve(&[]), UNCREATED);
    }
}
