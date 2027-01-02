//! Pricing Health: what a policy comes to, what its seller could have it aim for instead, and what
//! their stock would list for. `pricing-health/api/route.ts`, with `getHealth`, `compute` and
//! `compare` of its `services.ts`.

mod advice;
mod apply;
pub(crate) mod goals;
mod grades;
mod runs;
pub(crate) mod what_if;

use crate::{
    authored, dry_runs, economics::Economics, history, invalid, maker::Maker, policies::is_of,
    policy, refused, text,
};
pub use apply::apply;
use chase_sets_api_mounts::{
    Answer, Body, Caller, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Session, now};
use chase_sets_pricing_repricing_round_planner::sha256;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use runs::Wanted;
use serde_json::{Map, Value, json};

const ACTIVE: &str = "SELECT policy_id, name FROM pricing_repricing_policies \
    WHERE seller_account_id = $1 AND status = 'active' ORDER BY updated_at DESC, policy_id DESC";

pub const UNPARSED: &str = "compare body must be JSON";
pub const ONLY_GOALS: &str = "compare body must contain only a goals array";

/// The policy a seller looks at, as its stream has it.
struct Target {
    id: String,
    name: Value,
    version: i64,
    updated_at: Option<String>,
    body: Value,
    hash: String,
}

impl Target {
    fn told(&self) -> Value {
        json!({
            "policyId": self.id, "name": self.name, "version": self.version, "bodyHash": self.hash,
        })
    }

    fn rules(&self) -> &[Value] {
        self.body["rules"].as_array().map_or(&[], Vec::as_slice)
    }

    /// Whether it is one rule for every listing, which is what goals can be compared for.
    fn is_one_rule(&self) -> bool {
        let is_for_all = |rule: &Value| rule["conditions"].as_array().is_some_and(Vec::is_empty);
        matches!(self.rules(), [rule] if is_for_all(rule))
    }
}

/// `GET /account/pricing-health`
pub async fn health(
    economics: Economics<'_>,
    caller: &Caller,
    query: &Query,
) -> Result<Answer, Failed> {
    let named = query.get("policyId");
    let is_known = |name: &str| ["policyId", "goals"].contains(&name);
    let is_read = query.names().all(is_known);
    let asked = query.get("goals").map(serde_json::from_str::<Vec<Value>>);
    let (true, Ok(asked)) = (
        is_read && named.is_none_or(goals::is_named),
        asked.transpose(),
    ) else {
        return Ok(invalid());
    };
    let account = &caller.account_id;
    let told = found(economics, account, named, &asked.unwrap_or_default()).await?;
    Ok(match told {
        Told::Health(mut health) => {
            health["canCompute"] = caller.may("pricing.manage").into();
            Answer::ok(health)
        }
        Told::Missing => refused(StatusCode::NOT_FOUND, "not_found"),
        Told::Refused(details) => unasked(&details),
    })
}

/// What cannot be compared.
fn unasked<T: AsRef<str>>(details: &[T]) -> Answer {
    let details = details.iter().map(|own| json!({ "message": own.as_ref() }));
    let details: Vec<Value> = details.collect();
    let error = json!({ "code": "validation_failed", "details": details });
    Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }))
}

/// `POST /account/pricing-health/{policyId}/compute`: a dry run of a policy as it is in force.
pub async fn compute(db: &Pool, maker: &Maker, id: &str) -> Result<Answer, Failed> {
    let Some(target) = target(db, maker.account(), id).await? else {
        return Ok(dry_runs::missing());
    };
    let run = run(&mut db.session().await?, maker, id, &target.body).await?;
    Ok(run.map_or_else(dry_runs::missing, |run| {
        Answer::new(StatusCode::ACCEPTED, run)
    }))
}

/// `POST /account/pricing-health/{policyId}/compare`: a dry run of a policy with each goal it can have.
pub async fn compare(db: &Pool, maker: &Maker, id: &str, body: Body) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let asked = match compared(&body) {
        Ok(asked) => asked,
        Err(message) => return Ok(unasked(&[message])),
    };
    let target = target(db, maker.account(), id).await?;
    let Some(target) = target.filter(Target::is_one_rule) else {
        return Ok(dry_runs::missing());
    };
    let choices = match goals::asked(&asked) {
        Ok(choices) => choices,
        Err(details) => return Ok(unasked(&details)),
    };
    let mut session = db.session().await?;
    let mut runs = Vec::with_capacity(choices.len());
    for choice in &choices {
        let candidate = choice.candidate(&target.body).ok_or_else(rows::unread)?;
        let Some(run) = run(&mut session, maker, id, &candidate).await? else {
            return Ok(refused(StatusCode::CONFLICT, "candidate_enqueue_refused"));
        };
        runs.push(json!({
            "goalId": choice.goal.id, "goalVersion": choice.goal.version, "dryRunId": run["dryRunId"],
        }));
    }
    Ok(Answer::new(StatusCode::ACCEPTED, json!({ "runs": runs })))
}

/// The goals a request names. One without a body names none.
fn compared(body: &[u8]) -> Result<Vec<Value>, &'static str> {
    if js::trim(&String::from_utf8_lossy(body)).is_empty() {
        return Ok(Vec::new());
    }
    match coerce::parse(body).ok_or(UNPARSED)? {
        Value::Object(mut body) if body.len() == 1 => match body.remove("goals") {
            Some(Value::Array(goals)) => Ok(goals),
            _ => Err(ONLY_GOALS),
        },
        _ => Err(ONLY_GOALS),
    }
}

/// A dry run of what is in force. What could not be saved today is no error of the caller.
async fn run(
    session: &mut Session,
    maker: &Maker,
    policy: &str,
    body: &Value,
) -> Result<Option<Value>, Failed> {
    let kept = authored::stored(body).map_err(|why| Failed(format!("a policy in force: {why:?}")))?;
    Ok(dry_runs::ask(session, maker, &kept, Some(policy)).await?)
}

enum Told {
    Health(Value),
    Missing,
    /// What is wrong with the goals asked for.
    Refused(Vec<String>),
}

async fn found(
    economics: Economics<'_>,
    account: &str,
    named: Option<&str>,
    asked: &[Value],
) -> Result<Told, Failed> {
    let (db, now) = (economics.db, now());
    let active = rows::all(db, ACTIVE, &[Bind::Text(account)]).await?;
    let ids: Vec<&str> = active
        .iter()
        .map(|row| text(row, "policy_id"))
        .collect::<Result<_, _>>()?;
    let policies: Vec<Value> = active
        .iter()
        .map(|row| json!({ "policyId": row["policy_id"], "name": row["name"] }))
        .collect();
    let id = match (named, ids.as_slice()) {
        (Some(named), ids) if ids.contains(&named) => named,
        (Some(_), _) => return Ok(Told::Missing),
        (None, [only]) => *only,
        (None, _) => {
            return Ok(Told::Health(json!({
                "policies": policies, "target": null, "health": null, "run": null, "grades": [],
                "computing": false, "goals": [], "comparison": [], "branch": "create-editor", "whatIf": null,
            })));
        }
    };
    let Some(target) = target(db, account, id).await? else {
        return Ok(Told::Missing);
    };
    let stored = runs::completed(db, account, id, &target.hash).await?;
    let is_computing = runs::is_computing(db, account, id, &target.hash).await?;
    let grading = policy::grading(db, &now).await?;
    let grades = grades::latest(db, target.rules(), &grading, &now[..10]).await?;
    if !target.is_one_rule() {
        let branch = if target.rules().is_empty() {
            "create-editor"
        } else {
            "advanced-editor"
        };
        return Ok(Told::Health(json!({
            "policies": policies,
            "target": target.told(),
            "health": stored.health(),
            "run": stored.run(),
            "computing": is_computing,
            "grades": grades,
            "goals": [],
            "comparison": [],
            "branch": branch,
            "whatIf": what_if::told(economics, account, &now).await,
        })));
    }

    let provenance = goals::economics(db, economics, account, &target.body, &now).await?;
    let choices = match goals::asked(asked) {
        Ok(choices) => choices,
        Err(details) => return Ok(Told::Refused(details)),
    };
    let facts = match stored.id() {
        Some(run) => Some((run, runs::facts(db, account, run, &now).await?)),
        None => None,
    };
    let is_current = match (&facts, &target.updated_at) {
        (Some((_, facts)), _) if !facts.is_current => false,
        (Some(_), Some(updated)) => {
            let (requested, updated) = (instant(stored.requested_at())?, instant(updated)?);
            requested
                .zip(updated)
                .is_some_and(|(requested, updated)| requested >= updated)
        }
        (Some(_), None) => true,
        (None, _) => false,
    };
    let current = if is_current {
        stored.health()
    } else {
        &Value::Null
    };
    let wanted = Wanted {
        account,
        policy: id,
        revision: target.version,
        updated_at: target.updated_at.as_deref(),
        body: &target.body,
        now: &now,
        basis_at: current["capturedAt"].as_str(),
        basis: facts.as_ref().map(|(run, facts)| (*run, facts)),
    };
    let mut comparison = Vec::new();
    for choice in &choices {
        comparison.extend(runs::candidate(db, &wanted, choice).await?);
    }
    let halt = history::halt(&mut db.session().await?, account).await?;
    let recommendation = advice::recommended(&advice::Basis {
        health: current,
        facts: facts.as_ref().map(|(_, facts)| facts),
        candidates: &comparison,
        expected: choices.len(),
        is_halted: halt.state.get("engaged") == Some(&Value::Bool(true)),
    })?;
    let is_waiting = |own: &Value| ["queued", "running"].iter().any(|it| own["status"] == *it);
    let is_computing = is_computing || comparison.iter().any(is_waiting);
    let choices: Vec<Value> = choices.iter().map(|own| own.told(&provenance)).collect();
    Ok(Told::Health(json!({
        "policies": policies,
        "target": target.told(),
        "goals": choices,
        "comparison": comparison,
        "recommendation": recommendation,
        "branch": "comparison",
        "health": current,
        "run": if is_current { stored.run() } else { Value::Null },
        "computing": is_computing,
        "grades": grades,
        "whatIf": what_if::told(economics, account, &now).await,
    })))
}

/// `currentTarget`: the policy, while its stream has it in force and whole.
async fn target(db: &Pool, account: &str, id: &str) -> Result<Option<Target>, Failed> {
    let loaded = history::policy(&mut db.session().await?, id).await?;
    if !is_of(&loaded, account) {
        return Ok(None);
    }
    let own = |name: &str| loaded.state.get(name).filter(|value| !value.is_null());
    let is_whole = ["scope", "maxChangesPerDay", "name"]
        .iter()
        .all(|name| own(name).is_some());
    if own("status") != Some(&json!("active")) || !is_whole {
        return Ok(None);
    }
    let body = body(&loaded.state);
    Ok(Some(Target {
        id: id.to_owned(),
        name: own("name").cloned().unwrap_or_default(),
        version: loaded.version,
        updated_at: own("updatedAt").and_then(Value::as_str).map(str::to_owned),
        hash: sha256(&body),
        body,
    }))
}

/// What `hashRepricingDryRunBody` hashes of a policy or of the body of a dry run.
pub(crate) fn body(of: &Map<String, Value>) -> Value {
    let mut body = Map::new();
    for name in ["scope", "excludedListingIds", "rules", "maxChangesPerDay"] {
        if let Some(value) = of.get(name) {
            body.insert(name.into(), value.clone());
        }
    }
    if body.get("excludedListingIds").is_none_or(Value::is_null) {
        body.insert("excludedListingIds".into(), json!([]));
    }
    body.into()
}

/// `Date.parse`, where none is NaN.
fn instant(at: &str) -> Result<Option<i64>, Failed> {
    match time::parse(at) {
        Parsed::Ms(ms) => Ok(Some(ms)),
        Parsed::NaN => Ok(None),
        Parsed::Unknown => Err(rows::unread()),
    }
}

/// Whether one time is before another, which none is that is no time.
fn is_before(left: &str, right: &str) -> Result<bool, Failed> {
    let both = instant(left)?.zip(instant(right)?);
    Ok(both.is_some_and(|(left, right)| left < right))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_body_is_hashed_by_what_prices_and_nothing_else() {
        let policy = json!({
            "name": "A", "rules": [], "scope": { "kind": "all-listings" }, "maxChangesPerDay": 5, "status": "active",
        });
        let mut whole = policy.as_object().unwrap().clone();
        let bare = body(&whole);
        let expected = json!({
            "maxChangesPerDay": 5, "rules": [], "scope": { "kind": "all-listings" }, "excludedListingIds": [],
        });
        assert_eq!(bare, expected);
        whole.insert("excludedListingIds".into(), json!(["lst_1"]));
        assert_ne!(sha256(&body(&whole)), sha256(&bare));
    }

    #[test]
    fn no_time_is_before_one_that_cannot_be_told() {
        for (left, right, told) in [
            (
                "2026-01-01 10:00:00.123456+00",
                "2026-01-01T10:00:00.124Z",
                true,
            ),
            (
                "2026-01-01 10:00:00.123999+00",
                "2026-01-01T10:00:00.123Z",
                false,
            ),
            ("infinity", "2026-01-01T10:00:00.124Z", false),
        ] {
            assert_eq!(is_before(left, right).unwrap(), told, "{left}");
        }
        assert!(is_before("yesterday", "today").is_err());
    }

    #[test]
    fn a_comparison_names_goals_or_nothing() {
        for (body, asked) in [
            ("", Ok(vec![])),
            (" \n\u{feff}", Ok(vec![])),
            (r#"{"goals":[]}"#, Ok(vec![])),
            (r#"{"goals":[1]}"#, Ok(vec![json!(1)])),
            ("{", Err(UNPARSED)),
            ("null", Err(ONLY_GOALS)),
            ("[]", Err(ONLY_GOALS)),
            ("{}", Err(ONLY_GOALS)),
            (r#"{"goals":null}"#, Err(ONLY_GOALS)),
            (r#"{"goals":[],"a":1}"#, Err(ONLY_GOALS)),
            (r#"{"a":[]}"#, Err(ONLY_GOALS)),
        ] {
            assert_eq!(compared(body.as_bytes()), asked, "{body}");
        }
    }
}
