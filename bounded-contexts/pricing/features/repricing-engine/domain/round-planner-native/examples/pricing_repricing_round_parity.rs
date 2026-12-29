//! Answers the requests of `domain/repricing-round-native-parity.test.ts`: one
//! JSON value a line in, one a line out, with numbers written as JavaScript
//! writes them.

use std::{
    error::Error,
    io::{self, BufRead, Write},
};

use chase_sets_pricing_repricing_round_planner::{
    ConditionSales, CurvePoint, DemandCurve, Document, Economics, ForecastCurve, ForecastStatus,
    GoalTrace, Policy, Refusal, Round, forecasts, goals, guardrails, js, plan_round,
    preview::{PreviewCurve, PreviewListing, horizon_model, sweep, sweep_hash},
    reads_demand_curve, requires_goal_economics,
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
    /// What `withForecasts` records beside a goal's price.
    Forecast {
        price: String,
        priced_at: i64,
        median_sell_days: Option<f64>,
        status: ForecastStatus,
        curve: Option<Curve>,
    },
    /// What a portfolio would list for under other horizons and hurdles.
    Preview {
        currency_code: String,
        listings: Vec<Previewed>,
        daily_return_hurdles: Vec<f64>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Previewed {
    listing_id: String,
    current_price_amount: String,
    curve: Option<DemandCurve>,
    economics: Option<Document<Economics>>,
}

#[derive(Deserialize)]
struct Curve {
    model: String,
    points: Vec<CurvePoint>,
    /// When each week began and how many sales it had.
    sales: Vec<(i64, i64)>,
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
        Request::Forecast {
            price,
            priced_at,
            median_sell_days,
            status,
            curve,
        } => {
            let goal = GoalTrace {
                goal_id: "fixed-percentile",
                goal_version: 1,
                curve_version: 1,
                equivalent_percentile: 50.0,
                forecast_median_sell_days: median_sell_days,
                forecast_status: status,
                unprofitable: false,
            };
            let sales: Vec<_> = curve
                .iter()
                .flat_map(|curve| &curve.sales)
                .map(|&(week_start, transactions)| ConditionSales {
                    week_start,
                    transactions,
                })
                .collect();
            let curve = curve.as_ref().map(|curve| ForecastCurve {
                model: &curve.model,
                points: &curve.points,
                sales: &sales,
            });
            match forecasts(&goal, &price, priced_at, curve.as_ref()) {
                Ok(forecasts) => serde_json::to_value(forecasts)?,
                Err(refusal) => json!({ "refused": refusal.to_string() }),
            }
        }
        Request::Preview {
            currency_code,
            listings,
            daily_return_hurdles,
        } => preview(&currency_code, &listings, &daily_return_hurdles)
            .unwrap_or_else(|refusal| json!({ "thrown": refusal.to_string() })),
    })
}

fn preview(currency: &str, listings: &[Previewed], hurdles: &[f64]) -> Result<Value, Refusal> {
    let curves = listings
        .iter()
        .map(|own| own.curve.as_ref().map(PreviewCurve::new).transpose())
        .collect::<Result<Vec<_>, _>>()?;
    let listings = listings
        .iter()
        .zip(&curves)
        .map(|(own, curve)| {
            PreviewListing::new(
                &own.listing_id,
                &own.current_price_amount,
                curve.as_ref(),
                own.economics.as_ref(),
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    let listings: Vec<_> = listings.iter().collect();
    let model = horizon_model(&listings)?;
    Ok(json!({
        "samples": model.samples,
        "kneeDays": model.knee_days,
        "scenarios": sweep(&listings, hurdles)?,
        "snapshotHash": sweep_hash(currency, &listings)?,
    }))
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
