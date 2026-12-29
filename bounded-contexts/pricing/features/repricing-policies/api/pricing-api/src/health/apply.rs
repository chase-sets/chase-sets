//! `POST /account/pricing-health/{policyId}/apply-goal`: a goal that a dry run has shown, in force. `applyGoal`
//! of `services.ts`. A refusal says why the run no longer shows what would come of it.

use super::{Target, body, goals, runs, target};
use crate::{
    authored,
    changes::{Command, OfOne, Since, told},
    configuration::policy_key,
    dry_runs, history, invalid,
    writer::{Asked as Request, Recorded, Stop, Writer},
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce, rows};
use chase_sets_event_store::{Pool, now};
use chase_sets_pricing_repricing_round_planner::sha256;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// `ApplyGoalRequest`
struct Asked {
    run: String,
    revision: i64,
    target: String,
    candidate: String,
    goal: String,
    version: Value,
    parameters: Map<String, Value>,
    /// All that was sent, by which it is known.
    fingerprint: String,
}

impl Asked {
    fn read(body: &Value) -> Option<Self> {
        let text = |name: &str| {
            let text = body.get(name)?.as_str()?;
            (!text.is_empty()).then(|| text.to_owned())
        };
        let whole = |name: &str| {
            let number = body.get(name);
            number.filter(|_| authored::whole(number, 1.0, authored::MOST_SAFE))
        };
        let parameters = body.get("parameters")?.as_object()?;
        if !parameters.values().all(Value::is_number) {
            return None;
        }
        Some(Self {
            run: text("dryRunId")?,
            revision: whole("targetRevision")?.as_f64()? as i64,
            target: text("targetBodyHash")?,
            candidate: text("candidateBodyHash")?,
            goal: text("goalId")?,
            version: whole("goalVersion")?.clone(),
            parameters: parameters.clone(),
            fingerprint: js::identity(body),
        })
    }

    /// What the goal has moved, beside the receipt of the change.
    fn applied(&self, mut receipt: Value, policy: &str, shown: &Shown) -> Value {
        let held = shown.listings - shown.raised - shown.lowered;
        let more = json!({
            "policyId": policy,
            "previousRevision": self.revision,
            "revision": self.revision + 1,
            "bodyHash": self.candidate,
            "dryRunId": self.run,
            "goalId": self.goal,
            "goalVersion": self.version,
            "parameters": self.parameters,
            "movement": { "raised": shown.raised, "lowered": shown.lowered, "held": held },
            "alerts": { "floorBinding": shown.floors, "evidenceFloorBinding": shown.evidence_floors },
        });
        if let (Value::Object(receipt), Value::Object(more)) = (&mut receipt, more) {
            receipt.extend(more);
        }
        receipt
    }
}

/// What a dry run has shown.
struct Shown {
    listings: i64,
    raised: i64,
    lowered: i64,
    floors: i64,
    evidence_floors: i64,
    is_current: bool,
}

impl Shown {
    async fn read(db: &Pool, account: &str, run: &str, summary: &Value) -> Result<Self, Failed> {
        let facts = runs::facts(db, account, run, &now()).await?;
        let flag = |name: &str| match summary["flags"].get(name) {
            None | Some(Value::Null) => Ok(0),
            Some(count) => count.as_i64().ok_or_else(rows::unread),
        };
        Ok(Self {
            listings: summary["listingsEvaluated"]
                .as_i64()
                .ok_or_else(rows::unread)?,
            raised: facts.raised,
            lowered: facts.lowered,
            floors: flag("floor-binding")?,
            evidence_floors: flag("evidence-floor-binding")?,
            is_current: facts.is_current,
        })
    }
}

fn refused(reason: &str) -> Answer {
    let error = json!({ "code": "goal_apply_refused", "reason": reason });
    Answer::new(StatusCode::CONFLICT, json!({ "error": error }))
}

fn unstorable(why: &str) -> Answer {
    let error = json!({ "code": "validation_failed", "details": [{ "message": why }] });
    Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }))
}

pub async fn apply(
    writer: &Writer<'_>,
    id: &str,
    name: Option<&str>,
    body: Body,
) -> Result<Answer, Failed> {
    let given = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some(asked) = given.as_ref().and_then(Asked::read) else {
        return Ok(invalid());
    };
    let usual = format!("apply-goal:{}", asked.run);
    let name = name.unwrap_or(&usual);
    let (db, account) = (writer.db, writer.maker.account());

    // What was asked before is gone on with, whatever has changed since.
    let before = Request {
        key: policy_key(account, id),
        name: Some(name),
        fingerprint: asked.fingerprint.clone(),
        is_held_by_halt: true,
    };
    match writer.request(&before, &Recorded).await {
        Ok(None) => {}
        Ok(Some(receipt)) if receipt["status"] == "applied" => {
            let run = dry_runs::found(db, account, &asked.run).await?;
            let summary = run.as_ref().map(|run| &run["summary"]);
            let summary = summary
                .filter(|own| !own.is_null())
                .ok_or_else(rows::unread)?;
            let shown = Shown::read(db, account, &asked.run, summary).await?;
            return Ok(Answer::ok(asked.applied(receipt, id, &shown)));
        }
        made => return told(made, StatusCode::OK),
    }

    let Some(target) = target(db, account, id).await? else {
        return Ok(dry_runs::missing());
    };
    let (body, shown) = match shown(writer, &target, &asked).await? {
        Ok(found) => found,
        Err(reason) => return Ok(refused(reason)),
    };
    let mut body = authored::aimed(body).map_err(|why| Failed(format!("a goal: {why:?}")))?;
    body["name"] = target.name.clone();
    let change = OfOne {
        id,
        name: Some(name),
        command: Command::Revise(body),
        fingerprint: Some(before.fingerprint),
        since: Some(Since::Version(target.version)),
        is_held_by_halt: true,
    };
    match change.make(writer).await {
        Ok(Some(receipt)) if receipt["status"] == "applied" => {
            Ok(Answer::ok(asked.applied(receipt, id, &shown)))
        }
        Err(stop) => {
            let latest = super::target(db, account, id).await?;
            match (latest, stop) {
                (Some(latest), _) if latest.version != target.version => {
                    Ok(refused("policy_changed"))
                }
                (_, Stop::Unstorable(why)) => Ok(unstorable(why)),
                // What is in force and what a run was of is no error of the caller.
                (_, Stop::Told(answer)) => Err(Failed(format!("a goal: {}", answer.body))),
                (_, stop) => stop.answer(),
            }
        }
        made => told(made, StatusCode::OK),
    }
}

/// The policy with the goal, and what a run of just that has shown. An error says why it cannot be had.
async fn shown(
    writer: &Writer<'_>,
    target: &Target,
    asked: &Asked,
) -> Result<Result<(Value, Shown), &'static str>, Failed> {
    let (db, account) = (writer.db, writer.maker.account());
    let halt = history::halt(&mut db.session().await?, account).await?;
    if halt.state.get("engaged") == Some(&Value::Bool(true)) {
        return Ok(Err("halt_engaged"));
    }
    if asked.revision != target.version || asked.target != target.hash {
        return Ok(Err("policy_changed"));
    }
    if !target.is_one_rule() {
        return Ok(Err("candidate_stale"));
    }
    let run = dry_runs::found(db, account, &asked.run).await?;
    let (run, candidate) = match candidate(target, asked, run.as_ref()) {
        Ok(found) => found,
        Err(reason) => return Ok(Err(reason)),
    };
    let shown = Shown::read(db, account, &asked.run, &run["summary"]).await?;
    Ok(if !shown.is_current {
        Err("candidate_stale")
    } else if shown.floors > 0 || shown.evidence_floors > 0 {
        Err("floor_binding_conflict")
    } else if asked.candidate == target.hash {
        Err("no_change")
    } else {
        Ok((candidate, shown))
    })
}

/// The run that was named, while it is a whole and unused run of the policy with the goal.
fn candidate<'a>(
    target: &Target,
    asked: &Asked,
    run: Option<&'a Value>,
) -> Result<(&'a Value, Value), &'static str> {
    let run = run.ok_or("candidate_not_found")?;
    if run["replacingPolicyId"] != *target.id {
        return Err("candidate_foreign");
    }
    let is_whole = !run["completedAt"].is_null() && !run["summary"].is_null();
    if run["status"] != "completed" || !is_whole || !run["consumedAt"].is_null() {
        return Err("candidate_incomplete");
    }
    let hash = run["body"].as_object().map(|own| sha256(&body(own)));
    if run["bodyHash"] != *asked.candidate || hash.as_ref() != Some(&asked.candidate) {
        return Err("candidate_body_mismatch");
    }
    // Only a goal with its usual parameters is taken up.
    let parameters = js::stringify(&asked.parameters.clone().into());
    let usual = goals::asked(&[]).unwrap_or_default();
    let choice = usual.iter().find(|choice| {
        choice.goal.id == asked.goal
            && Some(f64::from(choice.goal.version)) == asked.version.as_f64()
            && js::stringify(&choice.parameters.clone().into()) == parameters
    });
    let choice = choice.ok_or("adoption_gate_refused")?;
    let candidate = choice.candidate(&target.body).ok_or("candidate_stale")?;
    if sha256(&candidate) != asked.candidate {
        return Err("candidate_stale");
    }
    Ok((run, candidate))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(change: Value) -> Option<Asked> {
        let mut asked = json!({
            "dryRunId": "run_1", "targetRevision": 3, "targetBodyHash": "t", "candidateBodyHash": "c",
            "goalId": "target-horizon", "goalVersion": 1, "parameters": { "horizonDays": 30 },
        });
        for (name, value) in change.as_object().unwrap() {
            asked[name] = value.clone();
        }
        Asked::read(&asked)
    }

    #[test]
    fn a_goal_is_asked_for_in_full() {
        assert!(asked(json!({ "parameters": {}, "note": 1 })).is_some());
        for refused in [
            json!({ "dryRunId": "" }),
            json!({ "targetRevision": 0 }),
            json!({ "targetRevision": 1.5 }),
            json!({ "targetBodyHash": null }),
            json!({ "candidateBodyHash": 1 }),
            json!({ "goalId": "" }),
            json!({ "goalVersion": "1" }),
            json!({ "parameters": [] }),
            json!({ "parameters": null }),
            json!({ "parameters": { "horizonDays": "30" } }),
        ] {
            assert!(asked(refused.clone()).is_none(), "{refused}");
        }
        assert!(Asked::read(&Value::Null).is_none());
    }

    fn policy() -> Target {
        let body = json!({
            "scope": { "kind": "all-listings" }, "excludedListingIds": [], "maxChangesPerDay": 5,
            "rules": [{ "conditions": [], "directive": { "anchorChain": [{ "source": "last-sold" }] } }],
        });
        Target {
            id: "rpp_1".into(),
            name: "A".into(),
            version: 3,
            updated_at: None,
            hash: sha256(&body),
            body,
        }
    }

    #[test]
    fn only_a_whole_run_of_the_policy_with_the_goal_is_taken_up() {
        let target = policy();
        let choice = goals::asked(&[]).unwrap().remove(4);
        let body = choice.candidate(&target.body).unwrap();
        let hash = sha256(&body);
        let of = |change: Value, goal: Value| {
            let mut run = json!({
                "replacingPolicyId": "rpp_1", "status": "completed", "completedAt": "1", "consumedAt": null,
                "summary": {}, "bodyHash": hash, "body": body,
            });
            for (name, value) in change.as_object().unwrap() {
                run[name] = value.clone();
            }
            let mut own = json!({ "candidateBodyHash": run["bodyHash"] });
            for (name, value) in goal.as_object().unwrap() {
                own[name] = value.clone();
            }
            candidate(&target, &asked(own).unwrap(), Some(&run)).map(|(_, body)| body)
        };
        let same = json!({});
        assert_eq!(of(same.clone(), same.clone()), Ok(body.clone()));
        let usual = json!({ "goalVersion": 1.0, "parameters": { "horizonDays": 30.0 } });
        assert_eq!(of(same.clone(), usual), Ok(body.clone()));
        let nothing = candidate(&target, &asked(json!({})).unwrap(), None);
        assert_eq!(nothing, Err("candidate_not_found"));

        let other = goals::asked(&[]).unwrap().remove(0);
        let other = other.candidate(&target.body).unwrap();
        for (change, goal, reason) in [
            (
                json!({ "replacingPolicyId": null }),
                same.clone(),
                "candidate_foreign",
            ),
            (
                json!({ "status": "failed" }),
                same.clone(),
                "candidate_incomplete",
            ),
            (
                json!({ "completedAt": null }),
                same.clone(),
                "candidate_incomplete",
            ),
            (
                json!({ "consumedAt": "2" }),
                same.clone(),
                "candidate_incomplete",
            ),
            (
                json!({ "summary": null }),
                same.clone(),
                "candidate_incomplete",
            ),
            (
                same.clone(),
                json!({ "candidateBodyHash": "x" }),
                "candidate_body_mismatch",
            ),
            (
                json!({ "body": target.body }),
                same.clone(),
                "candidate_body_mismatch",
            ),
            (
                same.clone(),
                json!({ "goalId": "another" }),
                "adoption_gate_refused",
            ),
            (
                same.clone(),
                json!({ "goalVersion": 2 }),
                "adoption_gate_refused",
            ),
            (
                same.clone(),
                json!({ "parameters": { "horizonDays": 31 } }),
                "adoption_gate_refused",
            ),
            (
                json!({ "body": other, "bodyHash": sha256(&other) }),
                same,
                "candidate_stale",
            ),
        ] {
            assert_eq!(
                of(change.clone(), goal.clone()),
                Err(reason),
                "{change} {goal}"
            );
        }
    }

    #[test]
    fn a_goal_that_was_applied_says_what_it_moved() {
        let shown = Shown {
            listings: 9,
            raised: 2,
            lowered: 3,
            floors: 0,
            evidence_floors: 1,
            is_current: true,
        };
        let told = asked(json!({})).unwrap();
        let told = told.applied(json!({ "status": "applied" }), "rpp_1", &shown);
        let expected = json!({
            "status": "applied", "policyId": "rpp_1", "previousRevision": 3, "revision": 4, "bodyHash": "c",
            "dryRunId": "run_1", "goalId": "target-horizon", "goalVersion": 1,
            "parameters": { "horizonDays": 30 }, "movement": { "raised": 2, "lowered": 3, "held": 4 },
            "alerts": { "floorBinding": 0, "evidenceFloorBinding": 1 },
        });
        assert_eq!(js::stringify(&told), js::stringify(&expected));
    }
}
