//! `POST /account/purchases/{id}/cleanup-authority`: whether the stock that a cancelled purchase held was
//! given back. `cleanup-authority.ts` of Ordering, and the one of Inventory it asks.
//!
//! The answer comes from whole histories alone, never from a projection. A history that is not as it must
//! be is no permission to take the stock for given back, so whatever cannot be read is one refusal.

mod order;
mod stock;

#[cfg(test)]
pub use stock::HOLDS;

use crate::changes::Stop;
use chase_sets_api_mounts::Answer;
use chase_sets_event_store::{Pool, Recorded};
use chase_sets_projection_runner::{js, time::days_in_month};
use http::StatusCode;
use order::Order;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use stock::{Hold, Status};

pub const INVALID: &str = "Cleanup authority request is invalid.";
pub const NOT_FOUND: &str = "Cleanup authority is unavailable.";
pub const INCOMPLETE: &str = "Cleanup authority is incomplete.";

/// `ORDER_CLEANUP_AUTHORITY_MAX_HOLDS`, and `INVENTORY_HOLD_SOURCE_LOOKUP_MAX_HOLDS`
const MOST_HOLDS: usize = 64;

/// Why there is nothing to tell.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Untold {
    /// The buyer has no such order.
    NotFound,
    /// Something is not as it must be, or cannot be read.
    Incomplete,
}

/// Goes on only where something is as it must be.
fn must(is_so: bool) -> Result<(), Untold> {
    is_so.then_some(()).ok_or(Untold::Incomplete)
}

pub struct Asked<'a> {
    pub order: &'a str,
    pub buyer: &'a str,
    pub tenant: &'a str,
}

pub async fn observe(
    ordering: &Pool,
    inventory: &Pool,
    asked: &Asked<'_>,
    body: Result<Value, Stop>,
) -> Result<Answer, Stop> {
    let body = body?;
    let since = window(&body).filter(|_| !js::trim(asked.order).is_empty());
    let Some(since) = since else {
        let code = "ordering_cleanup_authority_input_invalid";
        return Ok(Answer::error(StatusCode::BAD_REQUEST, code, INVALID));
    };
    let observed = async {
        let order = order::read(ordering, asked, &since).await?;
        let holds = held(inventory, asked, &order).await?;
        report(&order, &holds)
    };
    Ok(match observed.await {
        Ok(report) => Answer::ok(report),
        Err(Untold::NotFound) => {
            let code = "ordering_cleanup_authority_not_found";
            Answer::error(StatusCode::NOT_FOUND, code, NOT_FOUND)
        }
        Err(Untold::Incomplete) => {
            let code = "ordering_cleanup_authority_incomplete";
            Answer::error(StatusCode::CONFLICT, code, INCOMPLETE)
        }
    })
}

/// `parseCleanupAuthorityWindow` with `isStrictUtcInstant`: the time as events have theirs, to the
/// millisecond, so that two of them are compared as texts.
fn window(body: &Value) -> Option<String> {
    let body = body.as_object().filter(|body| body.len() == 1)?;
    let (whole, part) = body
        .get("windowOpenedAt")?
        .as_str()?
        .strip_suffix('Z')?
        .split_at_checked(19)?;
    let is_shaped = whole.bytes().enumerate().all(|(at, byte)| match at {
        4 | 7 => byte == b'-',
        10 => byte == b'T',
        13 | 16 => byte == b':',
        _ => byte.is_ascii_digit(),
    });
    if !is_shaped {
        return None;
    }
    let digits = match part.strip_prefix('.') {
        Some(digits) if (1..=9).contains(&digits.len()) => digits,
        None if part.is_empty() => "0",
        _ => return None,
    };
    let number = |at: std::ops::Range<usize>| whole[at].parse::<i64>().ok();
    let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
    let is_time = number(11..13)? <= 23 && number(14..16)? <= 59 && number(17..19)? <= 59;
    let is_day = (1..=12).contains(&month) && (1..=days_in_month(year, month)).contains(&day);
    let is_part = digits.bytes().all(|byte| byte.is_ascii_digit());
    (is_time && is_day && is_part)
        .then(|| format!("{whole}.{:0<3}Z", &digits[..digits.len().min(3)]))
}

/// What Inventory held for the order, for one that was cancelled before it was paid. It has to be what
/// both sides say, and nothing else.
async fn held(inventory: &Pool, asked: &Asked<'_>, order: &Order) -> Result<Vec<Hold>, Untold> {
    let Some(reason) = order.releases_for() else {
        return Ok(Vec::new());
    };
    let mut session = inventory.session().await.map_err(|_| Untold::Incomplete)?;
    let mut confirmed = Vec::new();
    for declared in &order.declared {
        let answered = stock::reservation(&mut session, asked, declared).await?;
        must(declared.agrees(answered.as_ref()))?;
        let Some(answered) = answered else {
            // Nothing was ever held for it.
            continue;
        };
        must(answered.released_for.is_none_or(|told| told == reason))?;
        confirmed.push((declared, answered.hold));
    }
    let expected: BTreeSet<&str> = confirmed.iter().map(|(_, hold)| hold.as_str()).collect();
    must(expected.len() == confirmed.len())?;
    let found = stock::holds_of(&mut session, asked).await?;
    let is_same = found.len() == expected.len();
    must(is_same && found.iter().all(|hold| expected.contains(hold.as_str())))?;

    let mut holds = Vec::new();
    for (declared, id) in &confirmed {
        holds.push(stock::hold(&mut session, asked, declared, id).await?);
    }
    Ok(holds)
}

/// What the holds come to: `observeOrderCleanupAuthority`, from where it looks at them.
fn state(order: &Order, holds: &[Hold]) -> Result<&'static str, Untold> {
    if order.is_paid {
        return Ok("captured-remedy-required");
    }
    let Some(cancelled) = &order.cancelled else {
        return Ok("live-cancelable");
    };
    let reason = order.releases_for().ok_or(Untold::Incomplete)?;
    let is_given_back = |hold: &Hold| match &hold.status {
        Status::Active => true,
        Status::Released { why, at } => why == reason && *at >= cancelled.at,
        Status::Consumed | Status::Expired => false,
    };
    Ok(if !holds.iter().all(is_given_back) {
        "cancelled-cleanup-blocked"
    } else if holds.iter().any(|hold| hold.status == Status::Active) {
        "cancelled-release-pending"
    } else {
        "cleanup-complete"
    })
}

fn report(order: &Order, holds: &[Hold]) -> Result<Value, Untold> {
    let state = state(order, holds)?;
    let may_change = matches!(state, "live-cancelable" | "cancelled-release-pending");
    let count =
        |is_one: fn(&Status) -> bool| holds.iter().filter(|hold| is_one(&hold.status)).count();
    Ok(json!({
        "schemaVersion": "ordering-cleanup-authority/v1",
        "state": state,
        "retryable": may_change,
        "orderStatus": order.status(),
        "cancellationStatusBefore": order.cancelled.as_ref().map(|cancelled| cancelled.status_before),
        "holdCounts": {
            "total": holds.len(),
            "active": count(|status| *status == Status::Active),
            "released": count(|status| matches!(status, Status::Released { .. })),
            "consumed": count(|status| *status == Status::Consumed),
            "expired": count(|status| *status == Status::Expired),
        },
        "orderStreamVersion": order.version,
        "holdStreamVersions": holds.iter().map(|hold| hold.version).collect::<Vec<_>>(),
    }))
}

/// `readString`: a text with something in it.
fn text<'a>(of: &'a Value, name: &str) -> Option<&'a str> {
    let text = of.get(name)?.as_str()?;
    (!js::trim(text).is_empty()).then_some(text)
}

/// `readPositiveInteger`
fn count(of: &Value, name: &str) -> Option<i64> {
    let number = of.get(name)?.as_f64()?;
    let is_count = number.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&number);
    is_count.then_some(number as i64)
}

/// Whether the caller's tenant wrote all of a history. No stream says whose it is.
fn is_of(tenant: &str, history: &[Recorded]) -> bool {
    history.iter().all(|event| event.tenant_id == tenant)
}

#[cfg(test)]
mod tests;
