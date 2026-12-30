//! How well the forecasts behind a policy's goals have held: `listForecastGrades` of
//! `forecast-ledger/read-model/queries.ts` and `grades.ts` of Pricing Health.

use crate::policy::Grading;
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value, json};

const MOST_SAFE: f64 = 9_007_199_254_740_991.0;

/// The newest day of each forecast of a goal, model and horizon.
const LATEST: &str = "SELECT DISTINCT ON (forecast_kind, horizon_days, model) \
        closed_on::text, forecast_kind, model, horizon_days, grade \
    FROM pricing_forecast_grades \
    WHERE goal_id = $1 AND goal_version = $2 AND role = 'incumbent' AND rules_version = $3 \
        AND closed_on <= $4::date AND horizon_days = ANY($5::text[]::integer[]) \
    ORDER BY forecast_kind, horizon_days, model, closed_on DESC LIMIT 100";

/// The grades of every goal some rules name, in the order they name them first.
pub async fn latest(
    db: &Pool,
    rules: &[Value],
    grading: &Grading,
    day: &str,
) -> Result<Vec<Value>, Failed> {
    let version = version(grading);
    let horizons: Vec<String> = grading.horizons.iter().map(i64::to_string).collect();
    let horizons: Vec<&str> = horizons.iter().map(String::as_str).collect();
    let mut told = Vec::new();
    for (id, number) in named(rules) {
        let (Some(goal), Some(whole)) = (id.as_str(), number.as_f64().and_then(rows::whole)) else {
            return Err(rows::unread());
        };
        let of = [
            Bind::Text(goal),
            Bind::Whole(whole),
            Bind::Text(&version),
            Bind::Text(day),
            Bind::Texts(&horizons),
        ];
        for row in rows::all(db, LATEST, &of).await? {
            let mut grade = json!({
                "goalId": id,
                "goalVersion": number,
                "closedOn": row["closed_on"],
                "forecastKind": row["forecast_kind"],
                "model": row["model"],
                "horizonDays": row["horizon_days"],
            });
            disclose(&mut grade, &row["grade"], grading.minimum);
            told.push(grade);
        }
    }
    Ok(told)
}

/// `gradingRulesVersion`
pub fn version(grading: &Grading) -> String {
    let horizons: Vec<String> = grading.horizons.iter().map(i64::to_string).collect();
    let horizons = horizons.join(",");
    format!("grading-v1;grace={};horizons={horizons}", grading.grace)
}

/// The id and the version of each goal.
fn named(rules: &[Value]) -> Vec<(&Value, &Value)> {
    let mut goals = Vec::new();
    for rule in rules {
        let anchors = rule["directive"]["anchorChain"].as_array();
        for anchor in anchors.into_iter().flatten() {
            let goal = (&anchor["goalId"], &anchor["goalVersion"]);
            if anchor["source"] == "curve-objective" && !goals.contains(&goal) {
                goals.push(goal);
            }
        }
    }
    goals
}

/// `discloseForecastGrade`: a grade of too few listings is not told.
fn disclose(told: &mut Value, grade: &Value, minimum: i64) {
    let count = grade["count"].as_f64();
    let count = count.filter(|own| own.fract() == 0.0 && own.abs() <= MOST_SAFE);
    if count.is_none_or(|count| count < minimum as f64) {
        told["status"] = "undisclosed".into();
        return;
    }
    let values: Map<String, Value> = ["soldShare", "expectedShare", "brier", "baseRateBrier"]
        .into_iter()
        .filter_map(|name| Some((name.to_owned(), grade.get(name)?.clone())))
        .collect();
    told["status"] = "disclosed".into();
    told["values"] = values.into();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_goal_is_named_once() {
        let anchor =
            |id: &str| json!({ "source": "curve-objective", "goalId": id, "goalVersion": 1 });
        let rules = json!([
            { "directive": { "anchorChain": [{ "source": "last-sold" }, anchor("hold-value"), anchor("a")] } },
            { "directive": { "anchorChain": [anchor("a"), anchor("b")] } },
        ]);
        let ids: Vec<&Value> = named(rules.as_array().unwrap())
            .into_iter()
            .map(|it| it.0)
            .collect();
        assert_eq!(ids, ["hold-value", "a", "b"]);
        assert_eq!(
            version(&Grading::default()),
            "grading-v1;grace=2;horizons=14,21,28"
        );
    }

    #[test]
    fn a_grade_of_few_listings_is_not_told() {
        let grade = json!({
            "count": 30, "soldShare": 0.5, "expectedShare": 0.4, "brier": 0.2, "baseRateBrier": 0.25, "sold": 15,
        });
        let told = |grade: &Value, minimum: i64| {
            let mut told = json!({});
            disclose(&mut told, grade, minimum);
            told
        };
        let values =
            json!({ "soldShare": 0.5, "expectedShare": 0.4, "brier": 0.2, "baseRateBrier": 0.25 });
        assert_eq!(
            told(&grade, 30),
            json!({ "status": "disclosed", "values": values })
        );
        let undisclosed = json!({ "status": "undisclosed" });
        assert_eq!(told(&grade, 31), undisclosed);
        for count in [json!("30"), json!(30.5), json!(1e300), json!(null)] {
            assert_eq!(told(&json!({ "count": count }), 1), undisclosed);
        }
    }
}
