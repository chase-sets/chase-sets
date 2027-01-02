//! The Catalog count ledger's Scrydex billing-period decision.

use serde::Serialize;
use serde_json::{from_str, value::RawValue};

use crate::{
    fingerprint::Fields,
    preparation::{SAFE_INTEGER, bounded_integer},
    schema::{instant_millis, shape, string, utc_millis_iso},
};

pub(crate) const PERIOD_CAP: u64 = 50_000;
const FRESH_MS: i64 = 900_000;

pub struct CountPeriodGate<'a> {
    /// The run bound by the host to the dispatch-log reserve.
    pub run_id: &'a str,
    pub reserve: &'a RawValue,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CountPeriodDecision {
    pub admitted: bool,
    reason: Option<&'static str>,
    run_id: String,
    observed_at: Option<String>,
    period: Option<BillingPeriod>,
    consumed_credits: Option<u64>,
    unreflected_credits: Option<u64>,
    planned_credits: u64,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BillingPeriod {
    pub(crate) starts_at: String,
    pub(crate) ends_at: String,
    pub(crate) overage_credits_consumed: u64,
}

pub(crate) fn billing_period(raw: &RawValue) -> Option<BillingPeriod> {
    let fields: Fields<'_> = from_str(raw.get()).ok()?;
    if !shape(
        &fields,
        &["startsAt", "endsAt", "overageCreditsConsumed"],
        &[],
    ) {
        return None;
    }
    Some(BillingPeriod {
        starts_at: date(fields["startsAt"])?,
        ends_at: date(fields["endsAt"])?,
        overage_credits_consumed: bounded_integer(
            fields["overageCreditsConsumed"],
            0,
            SAFE_INTEGER,
        )?,
    })
}

fn date(raw: &RawValue) -> Option<String> {
    let value = string(raw)?;
    instant_millis(&value).map(|_| value)
}

#[derive(Default, PartialEq, Eq)]
pub(crate) struct PeriodSnapshot {
    pub(crate) allowance: Option<u64>,
    pub(crate) balance: Option<u64>,
    pub(crate) observed_at: Option<String>,
    pub(crate) period: Option<BillingPeriod>,
}

pub(crate) fn decide_period(
    snapshot: PeriodSnapshot,
    gate: &CountPeriodGate<'_>,
    durable_credits: Option<u64>,
    planned_credits: u64,
    now: i64,
) -> CountPeriodDecision {
    // Require the clock to have an ISO representation, just as the incumbent
    // requires a valid ISO string for both freshness comparisons.
    let clock_valid = utc_millis_iso(now).is_some();
    let fresh = |value: &str| {
        clock_valid
            && instant_millis(value)
                .and_then(|seen| now.checked_sub(seen))
                .is_some_and(|age| (0..=FRESH_MS).contains(&age))
    };
    let consumed = (|| {
        let period = snapshot.period.as_ref()?;
        let observed = snapshot.observed_at.as_deref()?;
        if !fresh(observed)
            || instant_millis(&period.starts_at)? > instant_millis(observed)?
            || instant_millis(&period.ends_at)? <= now
            || period.overage_credits_consumed != 0
        {
            return None;
        }
        let allowance = snapshot.allowance.filter(|value| *value <= SAFE_INTEGER)?;
        let balance = snapshot.balance.filter(|value| *value <= SAFE_INTEGER)?;
        allowance.checked_sub(balance)
    })();
    let unreflected = (|| {
        let period = snapshot.period.as_ref()?;
        let reserve = reserve_credits(gate, period, fresh)?;
        let durable = durable_credits.filter(|value| *value <= SAFE_INTEGER)?;
        reserve
            .checked_add(durable)
            .filter(|sum| *sum <= SAFE_INTEGER)
    })();
    let admitted = fits_period(consumed, unreflected, planned_credits);
    CountPeriodDecision {
        admitted,
        reason: (!admitted).then_some("usage-period-cap"),
        run_id: gate.run_id.to_owned(),
        observed_at: snapshot.observed_at,
        period: snapshot.period,
        consumed_credits: consumed,
        unreflected_credits: unreflected,
        planned_credits,
    }
}

pub(crate) fn fits_period(consumed: Option<u64>, unreflected: Option<u64>, planned: u64) -> bool {
    matches!((consumed, unreflected), (Some(consumed), Some(unreflected))
        if planned <= SAFE_INTEGER && consumed + unreflected + planned <= PERIOD_CAP)
}

fn reserve_credits(
    gate: &CountPeriodGate<'_>,
    period: &BillingPeriod,
    fresh: impl FnOnce(&str) -> bool,
) -> Option<u64> {
    let fields = period_reserve_fields(gate.reserve)?;
    if string(fields["runId"])?.as_str() != gate.run_id
        || string(fields["startsAt"]).as_deref() != Some(&period.starts_at)
        || string(fields["endsAt"]).as_deref() != Some(&period.ends_at)
        || !fresh(&string(fields["observedAt"])?)
    {
        return None;
    }
    bounded_integer(fields["credits"], 0, SAFE_INTEGER)
}

/// The run that a reserve was made in. None where it is no reserve, whose credits nobody knows then.
pub fn period_run(reserve: &RawValue) -> Option<String> {
    string(period_reserve_fields(reserve)?["runId"])
}

pub(crate) fn period_reserve_fields(raw: &RawValue) -> Option<Fields<'_>> {
    let fields: Fields<'_> = from_str(raw.get()).ok()?;
    if !shape(
        &fields,
        &["runId", "startsAt", "endsAt", "observedAt", "credits"],
        &[],
    ) {
        return None;
    }
    let run_id = string(fields["runId"])?;
    if !(1..=200).contains(&run_id.chars().count()) {
        return None;
    }
    date(fields["startsAt"])?;
    date(fields["endsAt"])?;
    date(fields["observedAt"])?;
    if fields["credits"].get() != "null" {
        bounded_integer(fields["credits"], 0, SAFE_INTEGER)?;
    }
    Some(fields)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json, value::to_raw_value};

    fn overlay(base: &Value, patch: &Value) -> Value {
        let mut fields = base.as_object().unwrap().clone();
        if let Some(patch) = patch.as_object() {
            fields.extend(patch.clone());
        }
        Value::Object(fields)
    }

    #[test]
    fn a_run_is_named_by_what_a_reserve_says() {
        let fixtures: Value = from_str(include_str!("../tests/count-period-cases.json")).unwrap();
        let run = |patch: &Value| {
            period_run(&to_raw_value(&overlay(&fixtures["base"]["reserve"], patch)).unwrap())
        };
        // Its length is counted in characters, as zod counts it.
        let long = "\u{1f600}".repeat(200);
        assert_eq!(run(&json!({ "runId": long })), Some(long.clone()));
        for refused in [
            json!({ "runId": long + "a" }),
            json!({ "runId": "" }),
            json!({ "runId": null }),
            json!({ "credits": -1 }),
            json!({ "other": 1 }),
        ] {
            assert_eq!(run(&refused), None, "{refused}");
        }
    }

    #[test]
    fn shared_incumbent_billing_period_decisions() {
        let fixtures: Value = from_str(include_str!("../tests/count-period-cases.json")).unwrap();
        let base = &fixtures["base"];
        for case in fixtures["cases"].as_array().unwrap() {
            let input = overlay(base, &case["input"]);
            let snapshot = overlay(&base["snapshot"], &case["snapshot"]);
            let reserve = to_raw_value(&overlay(&base["reserve"], &case["reserve"])).unwrap();
            let expected = &case["expected"];
            let actual = decide_period(
                PeriodSnapshot {
                    allowance: snapshot["allowance"].as_u64(),
                    balance: snapshot["balance"].as_u64(),
                    observed_at: date(&to_raw_value(&snapshot["observedAt"]).unwrap()),
                    period: billing_period(&to_raw_value(&snapshot["period"]).unwrap()),
                },
                &CountPeriodGate {
                    run_id: input["runId"].as_str().unwrap(),
                    reserve: &reserve,
                },
                input["durableCredits"].as_u64(),
                input["plannedCredits"].as_u64().unwrap(),
                instant_millis(input["now"].as_str().unwrap()).unwrap(),
            );
            assert_eq!(
                json!(actual),
                json!({
                    "admitted": expected[0],
                    "reason": (!expected[0].as_bool().unwrap()).then_some("usage-period-cap"),
                    "runId": input["runId"],
                    "observedAt": if case.get("invalidObservation").is_some() { &Value::Null } else { &snapshot["observedAt"] },
                    "period": snapshot["period"],
                    "consumedCredits": expected[1],
                    "unreflectedCredits": expected[2],
                    "plannedCredits": input["plannedCredits"],
                }),
                "{}",
                case["name"]
            );
        }
    }
}
