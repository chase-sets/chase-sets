//! What a seller sets for the whole account: how many open orders it takes at once, and its time away. The
//! routes of `route.ts` and the commands of `runtime.ts` behind them.

use crate::{
    NAME,
    changes::{Maker, REJECTED, Stop, fields, odd, text_of},
    commands::{self, Name},
    time_away::{self, Leave, Plan, REASONS},
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_event_store::{
    AppendIdentified, Expected, Pool, StoreError, Stored, append_identified, now,
};
use chase_sets_marketplace_listing_command_runner::{
    Key,
    attempt::{AVAILABILITY, AWAY, Attempt, Mutation, ORDER_CAPACITY},
};
use chase_sets_marketplace_seller_availability_sweeps_runner::{
    Decided, State, stream as away_stream,
};
use chase_sets_projection_runner::{Fact, js};
use http::{HeaderMap, StatusCode};
use serde_json::{Value, json};

const CAPACITY_INVALID: &str = "Enter a whole number from 1 to 2,147,483,647.";
const REASON_INVALID: &str = "Choose a valid availability reason.";
const REASON_REQUIRED: &str = "Choose a reason for the away window.";
const START_REQUIRED: &str = "Choose a start time for the away window.";
const SET: &str = "marketplace.seller-order-capacity.set";
const CLEARED: &str = "marketplace.seller-order-capacity.cleared";

/// What a route does.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    Limit,
    Unlimit,
    Leave,
    Return,
    Plan,
    Stay,
}

/// What its caller asks for.
#[derive(Debug, PartialEq)]
enum Asked {
    Limit(i64),
    Unlimit,
    Leave(Leave),
    Return,
    Plan(Plan),
    Stay,
}

/// `listingErrorContract`, for what these routes refuse.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Refused {
    Capacity,
    Reason,
    NoReason,
    NoStart,
    Rejected,
}

impl Refused {
    fn told(self) -> Answer {
        let (code, words) = match self {
            Self::Capacity => ("order_capacity_invalid", CAPACITY_INVALID),
            Self::Reason => ("listing_availability_reason_invalid", REASON_INVALID),
            Self::NoReason => ("away_window_reason_required", REASON_REQUIRED),
            Self::NoStart => ("away_window_instant_required", START_REQUIRED),
            Self::Rejected => ("listing_command_rejected", REJECTED),
        };
        Answer::error(StatusCode::BAD_REQUEST, code, words)
    }
}

/// One of the changes. Those that take something back have no body.
pub async fn change(
    db: &Pool,
    maker: &Maker,
    step: Step,
    headers: &HeaderMap,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match step {
        Step::Unlimit | Step::Stay => json!({}),
        _ => match fields(body).await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        },
    };
    let asked = match Asked::read(step, &body) {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused.told()),
    };
    let account = maker.account();
    let of = |key: &Key| Attempt::seller(asked.mutation(), account, key, &asked.request());
    let named = Name::read(headers, &body).map(|name| (of(&name.key), name));
    match named {
        Ok((None, _)) => Err(Failed("an account no attempt can name".into())),
        Ok((Some(attempt), name)) => match name.is_of(&attempt) {
            Ok(()) => made(db, maker, &asked, &name.key, &attempt).await,
            Err(misnamed) => Ok(misnamed.told()),
        },
        Err(misnamed) => Ok(misnamed.told()),
    }
}

impl Asked {
    fn read(step: Step, body: &Value) -> Result<Self, Refused> {
        // A text without the spaces around it, or none.
        let text = |name: &str| {
            let text = text_of(body, name).map(js::trim);
            text.filter(|text| !text.is_empty())
        };
        let reason = || {
            let reason = text("reasonCategory");
            let known = reason.map(|reason| REASONS.into_iter().find(|known| *known == reason));
            known.map(|known| known.ok_or(Refused::Reason)).transpose()
        };
        let scope = || match body.get("scope") {
            None => Ok(None),
            Some(scope) => match scope.as_str() {
                Some("listings") => Ok(None),
                Some("offers") => Ok(Some("offers")),
                Some("both") => Ok(Some("both")),
                _ => Err(Refused::Rejected),
            },
        };
        let owned = |text: Option<&str>| text.map(str::to_owned);
        Ok(match step {
            Step::Limit => {
                let given = |name| body.get(name).filter(|value: &&Value| !value.is_null());
                let most = given("maxOpenOrders").or_else(|| given("max_open_orders"));
                let most = most.and_then(coerce::number);
                Self::Limit(most.and_then(whole).ok_or(Refused::Capacity)?)
            }
            Step::Unlimit => Self::Unlimit,
            Step::Leave => Self::Leave(Leave {
                reason: reason()?,
                on: owned(text("availableAgainOn")),
                until: owned(text("availableAgainAt")),
                scope: scope()?,
            }),
            Step::Return => Self::Return,
            Step::Plan => Self::Plan(Plan {
                starts: owned(text("startsAt")).ok_or(Refused::NoStart)?,
                ends: owned(text("endsAt")),
                reason: reason()?.ok_or(Refused::NoReason)?,
                scope: scope()?,
            }),
            Step::Stay => Self::Stay,
        })
    }

    fn mutation(&self) -> &'static Mutation {
        match self {
            Self::Limit(_) | Self::Unlimit => &ORDER_CAPACITY,
            Self::Leave(_) | Self::Return => &AVAILABILITY,
            Self::Plan(_) | Self::Stay => &AWAY,
        }
    }

    /// `marketplaceListingCanonicalRequest`
    fn request(&self) -> Value {
        let (mut request, scope) = match self {
            Self::Limit(most) => (json!({ "maxOpenOrders": most }), None),
            Self::Unlimit => (json!({ "maxOpenOrders": null }), None),
            Self::Leave(leave) => (
                json!({
                    "status": "unavailable",
                    "reasonCategory": leave.reason,
                    "availableAgainOn": leave.on,
                    "availableAgainAt": leave.until,
                }),
                leave.scope,
            ),
            Self::Return => (
                json!({
                    "status": "available",
                    "reasonCategory": null,
                    "availableAgainOn": null,
                    "availableAgainAt": null,
                }),
                None,
            ),
            Self::Plan(plan) => (
                json!({
                    "action": "schedule",
                    "startsAt": plan.starts,
                    "endsAt": plan.ends,
                    "reasonCategory": plan.reason,
                }),
                plan.scope,
            ),
            Self::Stay => (
                json!({ "action": "cancel", "startsAt": null, "endsAt": null, "reasonCategory": null }),
                None,
            ),
        };
        if let Some(scope) = scope {
            request["scope"] = scope.into();
        }
        request
    }

    fn stream(&self, account: &str) -> String {
        match self {
            Self::Limit(_) | Self::Unlimit => {
                format!("marketplace.seller-order-capacity-{account}")
            }
            _ => away_stream(account),
        }
    }

    /// The events of it, none where it is so already. The inner none is refused.
    fn decide(&self, facts: &[Fact], account: &str, now: &str) -> Result<Option<Decided>, Stop> {
        let most = match self {
            Self::Limit(most) => Some(*most),
            Self::Unlimit => None,
            _ => {
                let state = State::of(facts).map_err(|_| odd())?;
                return Ok(match self {
                    Self::Leave(ask) => time_away::leave(&state, account, ask, now),
                    Self::Plan(ask) => time_away::plan(&state, account, ask, now),
                    Self::Return => Some(time_away::come_back(&state, account, now)),
                    _ => Some(time_away::stay(&state, account, now)),
                });
            }
        };
        if limit(facts)? == most.map(|most| most as f64) {
            return Ok(Some(Vec::new()));
        }
        Ok(Some(vec![match most {
            Some(most) => (SET, json!({ "accountId": account, "maxOpenOrders": most })),
            None => (CLEARED, json!({ "accountId": account })),
        }]))
    }

    fn told(&self, account: &str, version: i64) -> Answer {
        let mut told = json!({ "accountId": account, "version": version });
        match self {
            Self::Limit(most) => told["maxOpenOrders"] = (*most).into(),
            Self::Unlimit => told["maxOpenOrders"] = Value::Null,
            Self::Leave(_) => told["status"] = "unavailable".into(),
            Self::Return => told["status"] = "available".into(),
            Self::Plan(_) | Self::Stay => {}
        }
        Answer::ok(told)
    }
}

/// `parseMaxOpenOrders`. The columns of it are `integer`.
fn whole(number: f64) -> Option<i64> {
    let is_one = number.fract() == 0.0 && (1.0..=f64::from(i32::MAX)).contains(&number);
    is_one.then_some(number as i64)
}

/// `evolveSellerOrderCapacity`: how many open orders the seller takes, none for any number.
fn limit(facts: &[Fact]) -> Result<Option<f64>, Stop> {
    let mut limit = None;
    for fact in facts {
        limit = match fact.kind.as_str() {
            SET => Some(fact.payload["maxOpenOrders"].as_f64().ok_or_else(odd)?),
            CLEARED => None,
            _ => return Err(odd()),
        };
    }
    Ok(limit)
}

/// `runBoundListingAttempt` of `appendAttemptCommand`
async fn made(
    db: &Pool,
    maker: &Maker,
    asked: &Asked,
    name: &Key,
    attempt: &Attempt,
) -> Result<Answer, Failed> {
    let account = maker.account();
    let stream = asked.stream(account);
    let repeated = |last: Stored| {
        let answer = asked.told(account, last.version);
        maker.commits.record(NAME, &[last]);
        answer
    };
    let begun = commands::begun(db, account, name, account, attempt, &stream).await;
    let history = match begun {
        Ok((history, None)) => history,
        Ok((_, Some(last))) => return Ok(repeated(last)),
        Err(misnamed) => return Ok(misnamed.told()),
    };
    let events = match asked.decide(&history.facts, account, &now()) {
        Ok(Some(events)) => events,
        Ok(None) => return Ok(Refused::Rejected.told()),
        Err(Stop::Failed(failed)) => return Err(failed),
        Err(_) => return Err(Failed("a seller's setting has no such refusal".into())),
    };
    let version = history.facts.len() as i64;
    if events.is_empty() {
        return Ok(asked.told(account, version));
    }
    match stored(db, maker, &stream, version, attempt, events).await {
        Ok(stored) => {
            maker.commits.record(NAME, &stored);
            Ok(asked.told(account, version + stored.len() as i64))
        }
        Err(error) => {
            let first = commands::stored_after_all(db, &stream, attempt).await;
            match (first, error) {
                (Some(last), _) => Ok(repeated(last)),
                (None, StoreError::Conflict) => Ok(commands::overtaken()),
                (None, error) => Err(error.into()),
            }
        }
    }
}

async fn stored(
    db: &Pool,
    maker: &Maker,
    stream: &str,
    version: i64,
    attempt: &Attempt,
    events: Decided,
) -> Result<Vec<Stored>, StoreError> {
    let events = commands::identified(attempt, events);
    let append = AppendIdentified {
        stream,
        expected: Expected::Version(version),
        context: &maker.context,
        events: &events,
    };
    let mut session = db.session().await?;
    let stored = append_identified(&mut session, &[append]).await?;
    Ok(stored.into_iter().flatten().collect())
}

/// What each refusal is called in `listingErrorContract`, and how it is told.
#[cfg(test)]
pub fn told() -> [(&'static str, Answer); 5] {
    [
        ("order-capacity-invalid", Refused::Capacity),
        ("availability-reason-invalid", Refused::Reason),
        ("away-window-reason-required", Refused::NoReason),
        ("away-window-instant-required", Refused::NoStart),
        ("command-rejected", Refused::Rejected),
    ]
    .map(|(name, refused)| (name, refused.told()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::tests::{ACCOUNT, history};

    const NOW: &str = "2026-12-01T10:00:00.000Z";

    fn asked(step: Step, body: Value) -> Result<Asked, Refused> {
        Asked::read(step, &body)
    }

    fn refused(step: Step, body: Value) -> Option<Refused> {
        asked(step, body).err()
    }

    #[test]
    fn a_limit_is_a_whole_number_as_javascript_reads_it() {
        for (body, most) in [
            (json!({ "maxOpenOrders": 7 }), 7),
            (json!({ "maxOpenOrders": " 0x10 " }), 16),
            (json!({ "maxOpenOrders": null, "max_open_orders": "3" }), 3),
            (json!({ "maxOpenOrders": 2_147_483_647 }), 2_147_483_647),
        ] {
            assert_eq!(asked(Step::Limit, body).unwrap(), Asked::Limit(most));
        }
        for body in [
            json!({}),
            json!({ "maxOpenOrders": 0 }),
            json!({ "maxOpenOrders": 1.5 }),
            json!({ "maxOpenOrders": "", "max_open_orders": 3 }),
            json!({ "maxOpenOrders": 2_147_483_648_i64 }),
        ] {
            assert_eq!(refused(Step::Limit, body), Some(Refused::Capacity));
        }
    }

    #[test]
    fn what_is_wrong_first_is_told_first() {
        for (step, body, why) in [
            (
                Step::Leave,
                json!({ "reasonCategory": "sun", "scope": 1 }),
                Refused::Reason,
            ),
            (Step::Leave, json!({ "scope": null }), Refused::Rejected),
            (
                Step::Plan,
                json!({ "reasonCategory": "sun" }),
                Refused::NoStart,
            ),
            (
                Step::Plan,
                json!({ "startsAt": "x", "reasonCategory": " " }),
                Refused::NoReason,
            ),
            (
                Step::Plan,
                json!({ "startsAt": "x", "reasonCategory": "sun" }),
                Refused::Reason,
            ),
        ] {
            assert_eq!(refused(step, body.clone()), Some(why), "{body}");
        }
    }

    #[test]
    fn a_change_is_asked_for_in_one_form() {
        for (step, body, request) in [
            (Step::Unlimit, json!({}), json!({ "maxOpenOrders": null })),
            (
                Step::Leave,
                json!({ "reasonCategory": " travel ", "availableAgainOn": " ", "scope": "listings" }),
                json!({ "status": "unavailable", "reasonCategory": "travel", "availableAgainOn": null, "availableAgainAt": null }),
            ),
            (
                Step::Plan,
                json!({ "startsAt": "x", "reasonCategory": "audit", "scope": "both" }),
                json!({ "action": "schedule", "startsAt": "x", "endsAt": null, "reasonCategory": "audit", "scope": "both" }),
            ),
        ] {
            assert_eq!(asked(step, body).unwrap().request(), request);
        }
    }

    #[test]
    fn a_limit_that_is_so_already_stores_nothing() {
        let decided = |step, body, events: &[(&'static str, Value)]| {
            let asked = asked(step, body).unwrap();
            asked.decide(&history(None, events).facts, ACCOUNT, NOW)
        };
        let set = (SET, json!({ "accountId": ACCOUNT, "maxOpenOrders": 7 }));
        let cleared = (CLEARED, json!({ "accountId": ACCOUNT }));
        let (seven, none) = (json!({ "maxOpenOrders": 7 }), json!({}));
        for (step, body, events, stored) in [
            (Step::Limit, &seven, vec![], vec![set.clone()]),
            (Step::Limit, &seven, vec![set.clone()], vec![]),
            (Step::Unlimit, &none, vec![], vec![]),
            (
                Step::Unlimit,
                &none,
                vec![set.clone()],
                vec![cleared.clone()],
            ),
            (
                Step::Unlimit,
                &none,
                vec![set.clone(), cleared.clone()],
                vec![],
            ),
        ] {
            assert_eq!(decided(step, body.clone(), &events), Ok(Some(stored)));
        }
        assert!(decided(Step::Unlimit, none, &[("other", json!({}))]).is_err());
    }
}
