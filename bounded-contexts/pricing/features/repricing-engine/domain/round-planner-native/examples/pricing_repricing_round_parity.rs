//! Answers the requests of `domain/repricing-round-native-parity.test.ts`: one
//! JSON value a line in, one a line out, with numbers written as JavaScript
//! writes them.

use std::{
    error::Error,
    io::{self, BufRead, Write},
};

use chase_sets_pricing_repricing_round_planner::{
    Policy, Refusal, Round, goals, guardrails, js, plan_round, reads_demand_curve,
    requires_goal_economics,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Request {
    /// The goals and guardrails this port knows.
    Registry,
    Plan {
        round: Box<Round>,
        captured_at: String,
        policy: Policy,
    },
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let answer = answer(serde_json::from_str(&line?)?)?;
        writeln!(out, "{}", js::identity(&answer))?;
    }
    Ok(())
}

fn answer(request: Request) -> serde_json::Result<Value> {
    Ok(match request {
        Request::Registry => registry(),
        Request::Plan {
            round,
            captured_at,
            policy,
        } => match plan(&round, &captured_at, &policy) {
            Ok(planned) => planned?,
            Err(Refusal::Thrown(message)) => json!({ "thrown": message }),
            Err(unread) => json!({ "unread": unread.to_string() }),
        },
    })
}

fn plan(
    round: &Round,
    captured_at: &str,
    policy: &Policy,
) -> Result<serde_json::Result<Value>, Refusal> {
    let needs_economics = round
        .listings
        .iter()
        .map(|listing| requires_goal_economics(round, listing, captured_at, policy))
        .collect::<Result<Vec<_>, _>>()?;
    let reads_curve: Vec<_> = round
        .listings
        .iter()
        .map(|listing| reads_demand_curve(&listing.rules))
        .collect();
    let planned = plan_round(round, captured_at, policy)?;
    Ok(
        serde_json::to_value(&planned.evaluations).and_then(|evaluations| {
            Ok(json!({
                "evaluations": evaluations,
                "plans": serde_json::to_value(&planned.plans)?,
                "needsEconomics": needs_economics,
                "readsCurve": reads_curve,
            }))
        }),
    )
}

fn registry() -> Value {
    let goals: Vec<_> = goals()
        .iter()
        .map(|goal| {
            let parameters: Map<_, _> = goal
                .parameters
                .iter()
                .map(|parameter| (parameter.name.to_owned(), json!(parameter)))
                .collect();
            json!({
                "id": goal.id,
                "version": goal.version,
                "parameterSchema": parameters,
                "requiredCurveFeatures": goal.required_curve_features,
                "requiresEconomics": goal.requires_economics,
                "plansPortfolio": goal.plans_a_portfolio(),
            })
        })
        .collect();
    json!({ "goals": goals, "guardrails": guardrails() })
}
