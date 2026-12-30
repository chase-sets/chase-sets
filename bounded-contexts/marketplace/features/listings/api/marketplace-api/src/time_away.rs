//! What a seller asks of their own time away: `decideSellerListingAvailability` for the commands of a
//! seller. The sweeps of the worker decide the rest from the same `State`.

use chase_sets_marketplace_seller_availability_sweeps_runner::{
    DISABLED, Decided, ENABLED, OFFERS_DISABLED, OFFERS_ENABLED, Side, State, WINDOW_CANCELLED,
    WINDOW_SCHEDULED,
};
use chase_sets_policy_documents::instant::instant;
use chase_sets_projection_runner::{
    js,
    time::{self, days_in_month},
};
use serde_json::{Value, json};

/// `SellerListingAvailabilityReasonCategory`
pub const REASONS: [&str; 4] = ["travel", "audit", "operations", "other"];

const BOTH: &str = "both";

/// `DisableSellerListingAvailability` of a seller.
#[derive(Debug, PartialEq)]
pub struct Leave {
    pub reason: Option<&'static str>,
    /// The day of the return, which counts where its moment is not given.
    pub on: Option<String>,
    pub until: Option<String>,
    /// None is of the listings alone.
    pub scope: Option<&'static str>,
}

/// `ScheduleSellerAwayWindow`
#[derive(Debug, PartialEq)]
pub struct Plan {
    pub starts: String,
    pub ends: Option<String>,
    pub reason: &'static str,
    pub scope: Option<&'static str>,
}

/// The seller is away from now on. None is refused, as it is of each of these.
pub fn leave(state: &State<'_>, account: &str, ask: &Leave, now: &str) -> Option<Decided> {
    let until = match given(ask.until.as_deref()) {
        Some(until) => Some(later(until, now)?),
        None => None,
    };
    let on = match (&until, given(ask.on.as_deref())) {
        // The day is read from the moment, so the two never differ.
        (Some(until), _) => Some(until[..10].to_owned()),
        (None, Some(on)) => Some(day(on)?.to_owned()),
        (None, None) => None,
    };
    let is_open = on.is_none();
    let (reason, on, until) = (Value::from(ask.reason), Value::from(on), Value::from(until));
    let scope = ask.scope.unwrap_or(Side::Listings.scope());
    let mut events = Vec::new();
    for side in Side::BOTH {
        let current = state.side(side);
        if scope != BOTH && scope != side.scope() {
            if current.is_some() {
                events.push(back(side, account, now));
            }
            continue;
        }
        let may_keep = side == Side::Offers || state.offers.is_some();
        let kept = current.filter(|_| scope != BOTH && may_keep && is_open);
        let (on, until) = match kept {
            Some(kept) => (
                kept.on.unwrap_or(&Value::Null),
                kept.until.unwrap_or(&Value::Null),
            ),
            None => (&on, &until),
        };
        let is_same = current.is_some_and(|away| {
            away.reason == Some(&reason) && away.on == Some(on) && away.until == Some(until)
        });
        if is_same || kept.is_some() && is_past(until, now) {
            continue;
        }
        let kind = match side {
            Side::Listings => DISABLED,
            Side::Offers => OFFERS_DISABLED,
        };
        let away = json!({
            "accountId": account,
            "reasonCategory": reason,
            "availableAgainOn": on,
            "availableAgainAt": until,
            "disabledAt": now,
            "disabledBy": "seller",
        });
        events.push((kind, away));
    }
    events.extend(stay(state, account, now));
    Some(events)
}

/// `EnableSellerListingAvailability` of a seller: whatever is away comes back.
pub fn come_back(state: &State<'_>, account: &str, now: &str) -> Decided {
    let away = Side::BOTH
        .into_iter()
        .filter(|side| state.side(*side).is_some());
    away.map(|side| back(side, account, now)).collect()
}

/// The seller will be away.
pub fn plan(state: &State<'_>, account: &str, ask: &Plan, now: &str) -> Option<Decided> {
    let starts = later(given(Some(&ask.starts))?, now)?;
    let ends = match given(ask.ends.as_deref()) {
        Some(ends) => Some(later(ends, &starts)?),
        None => None,
    };
    if state.listings.is_some() || state.offers.is_some() || state.window.is_some() {
        return None;
    }
    let mut window = json!({
        "accountId": account,
        "startsAt": starts,
        "endsAt": ends,
        "reasonCategory": ask.reason,
        "scheduledAt": now,
    });
    if let Some(scope) = ask.scope {
        window["scope"] = scope.into();
    }
    Some(vec![(WINDOW_SCHEDULED, window)])
}

/// `CancelScheduledAwayWindow`
pub fn stay(state: &State<'_>, account: &str, now: &str) -> Decided {
    let cancelled = json!({ "accountId": account, "cancelledAt": now });
    let window = state.window.iter();
    window
        .map(|_| (WINDOW_CANCELLED, cancelled.clone()))
        .collect()
}

fn back(side: Side, account: &str, now: &str) -> (&'static str, Value) {
    let kind = match side {
        Side::Listings => ENABLED,
        Side::Offers => OFFERS_ENABLED,
    };
    let back = json!({ "accountId": account, "enabledAt": now, "enabledBy": "seller" });
    (kind, back)
}

/// A text that says something.
fn given(text: Option<&str>) -> Option<&str> {
    text.map(js::trim).filter(|text| !text.is_empty())
}

/// A moment after another, as it is stored.
fn later(text: &str, than: &str) -> Option<String> {
    let at = instant(text)?;
    time::iso(at).filter(|_| instant(than).is_some_and(|than| at > than))
}

fn is_past(moment: &Value, now: &str) -> bool {
    let at = moment.as_str().and_then(instant);
    at.zip(instant(now)).is_some_and(|(at, now)| at <= now)
}

/// `normalizeIsoDate`: a day there is.
fn day(text: &str) -> Option<&str> {
    let number = |from: usize, to: usize| {
        let digits = text.get(from..to)?;
        let is_one = digits.bytes().all(|digit| digit.is_ascii_digit());
        is_one.then(|| digits.parse::<i64>().ok())?
    };
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let is_day = text.len() == 10
        && text.as_bytes()[4] == b'-'
        && text.as_bytes()[7] == b'-'
        && (1..=12).contains(&month)
        && (1..=days_in_month(year, month)).contains(&day);
    is_day.then_some(text)
}
#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::Fact;

    const ACCOUNT: &str = "acc_1";
    const NOW: &str = "2026-12-01T10:00:00.000Z";
    const LATER: &str = "2026-12-05T08:00:00.000Z";

    fn history(events: &[(&str, Value)]) -> Vec<Fact> {
        let fact = |(at, (kind, payload)): (usize, &(&str, Value))| Fact {
            id: format!("evt_{at}"),
            stream: "s".into(),
            version: at as i64 + 1,
            position: at as i64 + 1,
            kind: (*kind).into(),
            payload: payload.clone(),
            recorded_at: NOW.into(),
            occurred_at: NOW.into(),
            trace_id: None,
        };
        events.iter().enumerate().map(fact).collect()
    }

    fn away(on: Value, until: Value, at: &str) -> Value {
        json!({
            "accountId": ACCOUNT, "reasonCategory": "travel", "availableAgainOn": on,
            "availableAgainAt": until, "disabledAt": at, "disabledBy": "seller",
        })
    }

    fn window() -> (&'static str, Value) {
        let window = json!({ "startsAt": LATER, "endsAt": null, "reasonCategory": "audit" });
        (WINDOW_SCHEDULED, window)
    }

    fn ask(on: Option<&str>, until: Option<&str>, scope: Option<&'static str>) -> Leave {
        Leave {
            reason: Some("travel"),
            on: on.map(str::to_owned),
            until: until.map(str::to_owned),
            scope,
        }
    }

    fn left(events: &[(&str, Value)], ask: &Leave) -> Option<Decided> {
        let history = history(events);
        let state = State::of(&history).unwrap();
        leave(&state, ACCOUNT, ask, NOW)
    }

    #[test]
    fn a_seller_leaves_until_a_moment_or_a_day_or_for_good() {
        let day = json!("2026-12-05");
        for (on, until, stored_on, stored_until) in [
            (None, None, Value::Null, Value::Null),
            (Some("2026-12-05"), None, day.clone(), Value::Null),
            (
                Some("no day"),
                Some("2026-12-05T08:00Z"),
                day.clone(),
                json!(LATER),
            ),
        ] {
            let stored = left(&[], &ask(on, until, None));
            assert_eq!(
                stored,
                Some(vec![(DISABLED, away(stored_on, stored_until, NOW))])
            );
        }
        for (on, until) in [
            (Some("2026-02-29"), None),
            (Some("2026-12-5"), None),
            (Some("2026-12-05T"), None),
            (None, Some(NOW)),
            (None, Some("soon")),
        ] {
            assert_eq!(left(&[], &ask(on, until, None)), None, "{on:?} {until:?}");
        }
    }

    #[test]
    fn a_side_that_is_not_meant_comes_back_and_a_window_is_dropped() {
        let gone = away(Value::Null, Value::Null, NOW);
        let both = [
            (DISABLED, gone.clone()),
            (OFFERS_DISABLED, gone.clone()),
            window(),
        ];
        let offers = left(&both, &ask(None, None, Some("offers"))).unwrap();
        let back = json!({ "accountId": ACCOUNT, "enabledAt": NOW, "enabledBy": "seller" });
        let dropped = json!({ "accountId": ACCOUNT, "cancelledAt": NOW });
        assert_eq!(
            offers,
            [(ENABLED, back.clone()), (WINDOW_CANCELLED, dropped.clone())]
        );
        let listings = left(&both, &ask(None, None, None)).unwrap();
        assert_eq!(
            listings,
            [(OFFERS_ENABLED, back.clone()), (WINDOW_CANCELLED, dropped)]
        );
        assert_eq!(
            left(&both[..2], &ask(None, None, Some("both"))),
            Some(vec![])
        );

        let history = history(&both);
        let state = State::of(&history).unwrap();
        let all = come_back(&state, ACCOUNT, NOW);
        assert_eq!(all, [(ENABLED, back.clone()), (OFFERS_ENABLED, back)]);
    }

    /// Who changes only the reason or the sides keeps the day of the return.
    #[test]
    fn a_return_that_is_not_given_is_kept() {
        let until = |at: &str| away(json!(at[..10]), json!(at), "2026-11-01T00:00:00.000Z");
        let other = Leave {
            reason: Some("audit"),
            ..ask(None, None, Some("offers"))
        };
        let kept = left(&[(OFFERS_DISABLED, until(LATER))], &other).unwrap();
        assert_eq!(kept[0].1["availableAgainAt"], LATER);
        assert_eq!(kept[0].1["reasonCategory"], "audit");
        let past = until("2026-11-30T00:00:00.000Z");
        assert_eq!(left(&[(OFFERS_DISABLED, past)], &other), Some(vec![]));

        // Of listings alone it is not, unless the offers are away too.
        let other = Leave {
            scope: None,
            ..other
        };
        let listings = (DISABLED, until(LATER));
        let alone = left(std::slice::from_ref(&listings), &other).unwrap();
        assert_eq!(alone[0].1["availableAgainAt"], Value::Null);
        let both = left(&[listings, (OFFERS_DISABLED, until(LATER))], &other).unwrap();
        assert_eq!(both[0].1["availableAgainAt"], LATER);
        assert_eq!(both[1].0, OFFERS_ENABLED);
    }

    #[test]
    fn a_window_is_planned_ahead_and_one_at_a_time() {
        let ask = |starts: &str, ends: Option<&str>, scope| Plan {
            starts: starts.into(),
            ends: ends.map(str::to_owned),
            reason: "audit",
            scope,
        };
        let planned = |events: &[(&str, Value)], ask: &Plan| {
            let history = history(events);
            let state = State::of(&history).unwrap();
            plan(&state, ACCOUNT, ask, NOW)
        };
        let mut stored = json!({
            "accountId": ACCOUNT, "startsAt": LATER, "endsAt": null,
            "reasonCategory": "audit", "scheduledAt": NOW,
        });
        let usual = ask("2026-12-05T09:00+01:00", None, None);
        assert_eq!(
            planned(&[], &usual),
            Some(vec![(WINDOW_SCHEDULED, stored.clone())])
        );
        stored["endsAt"] = json!("2026-12-06T00:00:00.000Z");
        stored["scope"] = json!("both");
        let whole = ask(LATER, Some("2026-12-06"), Some("both"));
        assert_eq!(planned(&[], &whole), Some(vec![(WINDOW_SCHEDULED, stored)]));
        for ask in [
            ask(NOW, None, None),
            ask("soon", None, None),
            ask(LATER, Some(LATER), None),
            ask(LATER, Some("never"), None),
        ] {
            assert_eq!(planned(&[], &ask), None, "{ask:?}");
        }
        let gone = away(Value::Null, Value::Null, NOW);
        for event in [(DISABLED, gone.clone()), (OFFERS_DISABLED, gone), window()] {
            assert_eq!(planned(&[event], &usual), None);
        }
    }

    #[test]
    fn a_window_is_cancelled_once() {
        let events = history(&[window(), (WINDOW_CANCELLED, json!({}))]);
        let cancelled = json!({ "accountId": ACCOUNT, "cancelledAt": NOW });
        let state = State::of(&events[..1]).unwrap();
        assert_eq!(stay(&state, ACCOUNT, NOW), [(WINDOW_CANCELLED, cancelled)]);
        assert!(stay(&State::of(&events).unwrap(), ACCOUNT, NOW).is_empty());
    }
}
