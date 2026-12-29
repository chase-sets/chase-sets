//! What a seller is told to do next: `recommendGoalChange` of `goal-comparison.ts`.

use super::runs::Facts;
use chase_sets_api_mounts::Failed;
use serde_json::{Value, json};
use std::cmp::Ordering;

/// `attentionOrder`
const ATTENTION: [&str; 4] = ["economics", "value-at-risk", "floor-binding", "stale-curve"];

/// The currencies `Intl.NumberFormat` does not write with two digits after the point, in Node 24 with
/// ICU 78.3.
const WITHOUT_CENTS: &str = "ADP AFN ALL BIF BYR CLP COP DJF ESP GNF HUF IDR IQD IRR ISK ITL JPY KMF KPW KRW \
    LAK LBP LUF MGA MGF MMK MRO PKR PYG RWF SLL SOS STD SYP TMM TRL UGX UYI VND VUV XAF XOF XPF YER ZMK ZWD";
const IN_THOUSANDTHS: &str = "BHD JOD KWD LYD OMR TND";
const IN_TEN_THOUSANDTHS: &str = "CLF UYW";

/// What the advice is about.
pub struct Basis<'a> {
    /// What the policy comes to now, or null.
    pub health: &'a Value,
    pub facts: Option<&'a Facts>,
    /// In the order of the ids of their goals.
    pub candidates: &'a [Value],
    /// How many goals there are to compare.
    pub expected: usize,
    pub is_halted: bool,
}

pub fn recommended(basis: &Basis<'_>) -> Result<Value, Failed> {
    let kind = |kind: &str| Ok(json!({ "kind": kind }));
    let Some(currencies) = basis.health["currencies"].as_object() else {
        return kind("compute-verdict");
    };
    if basis.is_halted {
        return kind("halted");
    }
    let is_complete = |own: &&Value| own["status"] == "completed" && !own["value"].is_null();
    let complete: Vec<&Value> = basis.candidates.iter().filter(is_complete).collect();
    let known = basis.facts.map(|facts| &facts.economics);
    let is_of_the_same = |own: &&Value| known.is_some_and(|known| own["economicsSet"] == *known);
    if !complete.iter().all(is_of_the_same) {
        return kind("refresh");
    }
    // Amounts in different currencies are never added or ranked against one another.
    let mut codes = currencies.iter();
    if let (Some((currency, health)), None) = (codes.next(), codes.next()) {
        if let Some(better) = switch(currency, health, &complete)? {
            return Ok(better);
        }
        if let Some(facts) = basis.facts
            && let Some(told) = attention(currency, &facts.attention)
        {
            return Ok(told);
        }
    }
    let is_whole = !complete.is_empty() && complete.len() >= basis.expected;
    kind(if is_whole {
        "no-change"
    } else {
        "compare-goals"
    })
}

/// The goal that earns the most a day, when it earns more than the policy does.
fn switch(currency: &str, health: &Value, complete: &[&Value]) -> Result<Option<Value>, Failed> {
    let Some(now) = health["profitPerDay"]["value"].as_f64() else {
        return Ok(None);
    };
    let mut better: Option<(f64, &Value)> = None;
    for own in complete {
        let values = own["value"].as_object();
        let is_alike = values.is_some_and(|all| all.len() == 1 && all.contains_key(currency));
        let Some(next) = own["profitPerDay"][currency].as_f64().filter(|_| is_alike) else {
            continue;
        };
        let next = rounded(next, currency)?;
        let is_best = |(best, other)| ranked(currency, (next, own), (best, other)).is_lt();
        if next > rounded(now, currency)? && better.is_none_or(is_best) {
            better = Some((next, own));
        }
    }
    let Some((next, better)) = better else {
        return Ok(None);
    };
    let wait = health["expectedWait"]["medianDays"].as_f64();
    let wait = better["medianWaitDays"][currency].as_f64().zip(wait);
    let count = |name: &str| better[name].as_i64().unwrap_or_default();
    Ok(Some(json!({
        "kind": "switch",
        "goalId": better["goalId"],
        "goalVersion": better["goalVersion"],
        "currency": currency,
        "delta": next - rounded(now, currency)?,
        "waitDelta": wait.map(|(next, now)| next - now),
        "raised": count("raised"),
        "lowered": count("lowered"),
        "held": count("held"),
    })))
}

/// The one that earns more comes first, then the one that turns its money over faster, then the one that
/// waits less.
fn ranked(currency: &str, left: (f64, &Value), right: (f64, &Value)) -> Ordering {
    let of = |own: &Value, name: &str, none: f64| own[name][currency].as_f64().unwrap_or(none);
    let turn = |own: &Value| of(own, "capitalTurn", f64::NEG_INFINITY);
    let wait = |own: &Value| of(own, "medianWaitDays", f64::INFINITY);
    right
        .0
        .total_cmp(&left.0)
        .then(turn(right.1).total_cmp(&turn(left.1)))
        .then(wait(left.1).total_cmp(&wait(right.1)))
}

/// What the most listed value has wrong with it.
fn attention(currency: &str, all: &Value) -> Option<Value> {
    let mut most: Option<(f64, &str)> = None;
    for reason in ATTENTION {
        let value = all[currency][reason]["value"].as_f64().unwrap_or_default();
        if value > most.map_or(0.0, |(most, _)| most) {
            most = Some((value, reason));
        }
    }
    let (value, reason) = most?;
    Some(json!({
        "kind": "attention",
        "currency": currency,
        "reason": reason,
        "count": all[currency][reason]["count"],
        "affectedListedValue": value,
    }))
}

/// `roundedProfit`
fn rounded(value: f64, currency: &str) -> Result<f64, Failed> {
    let is_code = currency.len() == 3 && currency.bytes().all(|it| it.is_ascii_alphabetic());
    if !is_code {
        return Err(Failed("a listing is priced in what is no currency".into()));
    }
    let code = currency.to_ascii_uppercase();
    let has = |codes: &str| codes.split_whitespace().any(|own| own == code);
    let scale = if has(WITHOUT_CENTS) {
        1.0
    } else if has(IN_THOUSANDTHS) {
        1_000.0
    } else if has(IN_TEN_THOUSANDTHS) {
        10_000.0
    } else {
        100.0
    };
    // `Math.round`: a half goes up.
    let scaled = value * scale;
    let up = scaled.ceil();
    let whole = if up - 0.5 <= scaled { up } else { up - 1.0 };
    Ok(whole / scale)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn health(profit: Value) -> Value {
        json!({ "currencies": { "USD": { "profitPerDay": { "value": profit }, "expectedWait": { "medianDays": 9 } } } })
    }

    fn candidate(goal: &str, profit: Value) -> Value {
        json!({
            "goalId": goal, "goalVersion": 1, "status": "completed", "value": { "USD": "1.00" },
            "profitPerDay": { "USD": profit }, "capitalTurn": { "USD": 1 }, "medianWaitDays": { "USD": 5 },
            "economicsSet": { "digest": "d", "size": 1 }, "raised": 1, "lowered": 2, "held": 3,
        })
    }

    fn facts(attention: Value) -> Facts {
        Facts {
            raised: 0,
            lowered: 0,
            economics: json!({ "digest": "d", "size": 1 }),
            attention,
            is_current: true,
        }
    }

    fn told(health: &Value, facts: &Facts, candidates: &[Value]) -> Value {
        let basis = Basis {
            health,
            facts: Some(facts),
            candidates,
            expected: 2,
            is_halted: false,
        };
        recommended(&basis).unwrap()
    }

    #[test]
    fn a_goal_is_advised_only_when_it_earns_more() {
        let (own, none) = (health(json!(1)), facts(json!({})));
        let advised = |candidates: &[Value]| told(&own, &none, candidates);
        let best = advised(&[candidate("a", json!(1.5)), candidate("b", json!(2.25))]);
        let expected = json!({
            "kind": "switch", "goalId": "b", "goalVersion": 1, "currency": "USD", "delta": 1.25,
            "waitDelta": -4.0, "raised": 1, "lowered": 2, "held": 3,
        });
        assert_eq!(best, expected);
        // Less than a cent more is as much.
        let same = [candidate("a", json!(1.004)), candidate("b", json!(null))];
        assert_eq!(advised(&same), json!({ "kind": "no-change" }));
        assert_eq!(advised(&same[..1]), json!({ "kind": "compare-goals" }));
        assert_eq!(advised(&[]), json!({ "kind": "compare-goals" }));

        let mut other = candidate("a", json!(9));
        other["economicsSet"]["size"] = 2.into();
        assert_eq!(advised(&[other]), json!({ "kind": "refresh" }));
        let mut mixed = candidate("a", json!(9));
        mixed["value"]["EUR"] = "1.00".into();
        assert_eq!(advised(&[mixed]), json!({ "kind": "compare-goals" }));
        let mut waiting = candidate("a", json!(9));
        waiting["status"] = "running".into();
        assert_eq!(advised(&[waiting]), json!({ "kind": "compare-goals" }));
    }

    #[test]
    fn goals_that_earn_the_same_are_told_apart_by_turn_wait_and_id() {
        let (own, none) = (health(json!(1)), facts(json!({})));
        let first = |change: &[(&str, Value)]| {
            let mut later = candidate("b", json!(2));
            for (name, value) in change {
                later[*name] = json!({ "USD": value });
            }
            told(&own, &none, &[candidate("a", json!(2)), later])["goalId"].clone()
        };
        assert_eq!(first(&[]), "a");
        assert_eq!(first(&[("capitalTurn", json!(1.1))]), "b");
        assert_eq!(
            first(&[("capitalTurn", json!(null)), ("medianWaitDays", json!(1))]),
            "a"
        );
        assert_eq!(first(&[("medianWaitDays", json!(4))]), "b");
        assert_eq!(first(&[("medianWaitDays", json!(null))]), "a");
    }

    #[test]
    fn the_most_listed_value_is_what_needs_attention() {
        let of = |economics: f64, risk: f64| {
            json!({ "USD": {
                "economics": { "value": economics, "count": 1 }, "value-at-risk": { "value": risk, "count": 2 },
                "floor-binding": { "value": 0, "count": 0 }, "stale-curve": { "value": 0, "count": 0 },
            } })
        };
        let own = health(json!(null));
        let advised = |attention: Value| told(&own, &facts(attention), &[]);
        let expected = json!({
            "kind": "attention", "currency": "USD", "reason": "economics", "count": 1, "affectedListedValue": 3.0,
        });
        assert_eq!(advised(of(3.0, 3.0)), expected);
        assert_eq!(advised(of(3.0, 4.0))["reason"], "value-at-risk");
        assert_eq!(advised(of(0.0, 0.0)), json!({ "kind": "compare-goals" }));

        let mut basis = Basis {
            health: &Value::Null,
            facts: None,
            candidates: &[],
            expected: 5,
            is_halted: true,
        };
        assert_eq!(recommended(&basis).unwrap()["kind"], "compute-verdict");
        basis.health = &own;
        assert_eq!(recommended(&basis).unwrap()["kind"], "halted");
    }

    #[test]
    fn a_profit_is_rounded_as_its_currency_is_written() {
        for (value, currency, told) in [
            (1.005, "USD", 1.0),
            (1.015, "usd", 1.01),
            (-0.125, "EUR", -0.12),
            (1.5, "JPY", 2.0),
            (1.0005, "KWD", 1.001),
            (1.00005, "CLF", 1.0001),
        ] {
            assert_eq!(
                rounded(value, currency).unwrap(),
                told,
                "{value} {currency}"
            );
        }
        assert!(rounded(1.0, "US").is_err());
        assert!(rounded(1.0, "U1D").is_err());
    }
}
