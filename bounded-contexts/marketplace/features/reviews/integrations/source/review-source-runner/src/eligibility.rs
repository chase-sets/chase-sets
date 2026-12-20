//! `syncReviewEligibilityForOrder`'s decisions over the rows it reads:
//! `decideDirectionalReviewDisposition` as `applyDirection` observes it, and
//! `transitionReviewClock`. Timestamps stay the strings the incumbent holds
//! (node-postgres `::text` or the fact's own text) and are compared by
//! `Date.parse`, as it compares them.
use crate::time::{self, Parsed};
use chase_sets_projection_runner::js;

/// `REVIEW_WINDOW_DAYS`.
pub const REVIEW_WINDOW_DAYS: i64 = 60;
/// `REVIEW_RESUME_MINIMUM_DAYS` in milliseconds.
pub const RESUME_MINIMUM_MS: i64 = 14 * 86_400_000;
/// `ResolvedResponsibility`.
pub const RESPONSIBILITIES: [&str; 6] = [
    "seller",
    "buyer",
    "carrier",
    "platform",
    "shared",
    "undetermined",
];

#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// The incumbent throws.
    Throw,
    /// A timestamp `time::parse` does not evaluate, or a value this port does
    /// not reproduce.
    Unknown,
}

/// One support row: its status, responsibility, resolution type and
/// `resolved_at::text`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Support {
    pub status: String,
    pub responsibility: Option<String>,
    pub resolution_type: Option<String>,
    pub resolved_at: Option<String>,
}

/// What `applyDirection` does for one direction: upsert the clock from this
/// eligibility time, or delete the row.
#[derive(Debug, PartialEq, Eq)]
pub enum Direction {
    Eligible(String),
    Delete,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Decision {
    pub buyer_to_seller: Direction,
    pub seller_to_buyer: Direction,
}

fn ms(text: &str) -> Result<i64, Refused> {
    match time::parse(text) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN => Err(Refused::Throw),
        Parsed::Unknown => Err(Refused::Unknown),
    }
}

/// Every check throws or passes, so a NaN anywhere throws even when another
/// timestamp is a form this port does not evaluate.
fn all<const N: usize>(checks: [Result<(), Refused>; N]) -> Result<(), Refused> {
    if checks.contains(&Err(Refused::Throw)) {
        return Err(Refused::Throw);
    }
    checks.into_iter().collect()
}

/// `decideDirectionalReviewDisposition`. A direction is kept when it is
/// eligible and not held for an unrecognized fact: an open request holds it
/// (`support-request-open`) but keeps the row; whether its window has
/// expired does not change the write.
pub fn decide(
    evaluated_at: Option<&str>,
    delivered_at: Option<&str>,
    cancelled_at: Option<&str>,
    supports: &[Support],
) -> Result<Decision, Refused> {
    let valid = |text: Option<&str>| text.map_or(Err(Refused::Throw), |t| ms(t).map(drop));
    all([
        valid(evaluated_at),
        delivered_at.map_or(Ok(()), |t| valid(Some(t))),
        cancelled_at.map_or(Ok(()), |t| valid(Some(t))),
    ])?;
    // normalizeResolvedFacts: an absent responsibility is undetermined; an
    // unknown one is unrecognized. A resolution time V8 cannot read is null.
    let mut facts = Vec::new();
    for row in supports.iter().filter(|r| r.status == "resolved") {
        let responsibility = match row.responsibility.as_deref() {
            None => Some("undetermined"),
            Some(r) => RESPONSIBILITIES.iter().copied().find(|known| *known == r),
        };
        let resolved_at = match row.resolved_at.as_deref().map(time::parse) {
            None | Some(Parsed::NaN) => None,
            Some(Parsed::Ms(_)) => row.resolved_at.clone(),
            Some(Parsed::Unknown) => return Err(Refused::Unknown),
        };
        facts.push((responsibility, resolved_at, row.resolution_type.as_deref()));
    }
    let unrecognized = supports
        .iter()
        .any(|r| !["open", "resolved", "cancelled"].contains(&r.status.as_str()))
        || facts.iter().any(|(r, at, _)| r.is_none() || at.is_none());
    let cancellation =
        cancelled_at.is_some() || facts.iter().any(|(_, _, t)| *t == Some("cancel-order"));
    // The earliest such resolution by `Array.prototype.sort`.
    let mut established: Vec<String> = facts
        .iter()
        .filter(|(r, _, t)| *r == Some("seller") && *t == Some("cancel-order"))
        .filter_map(|(_, at, _)| at.clone())
        .collect();
    js::sort(&mut established);
    let established = established.into_iter().next();
    let seller_responsible = cancelled_at.is_some()
        && established.is_some()
        && facts.iter().all(|(r, _, _)| *r == Some("seller"));
    let buyer_eligible_at = if cancellation {
        match (seller_responsible, cancelled_at, established) {
            (true, Some(cancelled), Some(established)) => {
                // laterTimestamp: both were read with Date.parse above.
                Some(if ms(cancelled)? >= ms(&established)? {
                    cancelled.to_owned()
                } else {
                    established
                })
            }
            _ => None,
        }
    } else {
        delivered_at.map(str::to_owned)
    };
    let seller_eligible_at = if cancellation {
        None
    } else {
        delivered_at.map(str::to_owned)
    };
    let direction = |eligible: Option<String>| match eligible {
        Some(at) if !unrecognized => Direction::Eligible(at),
        _ => Direction::Delete,
    };
    Ok(Decision {
        buyer_to_seller: direction(buyer_eligible_at),
        seller_to_buyer: direction(seller_eligible_at),
    })
}

/// A clock as the upsert binds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Clock {
    pub eligible_at: String,
    pub effective_deadline_at: String,
    pub submission_state: String,
    pub hold_started_at: Option<String>,
    pub paused_remaining_ms: Option<i64>,
    pub reminder_armed_at: String,
    pub reminder_notified_at: Option<String>,
    pub hold_cycle: i64,
}

/// `Number.MAX_SAFE_INTEGER`: a stored bigint beyond it would round.
const SAFE: i64 = (1 << 53) - 1;

fn iso(ms: i64) -> Result<String, Refused> {
    time::iso(ms).ok_or(Refused::Unknown)
}

/// `transitionReviewClock(existing, { eligibleAt, directionHeld,
/// transitionedAt })`. The existing clock's stored times must read; the
/// incumbent would carry NaN arithmetic into its write.
pub fn transition(
    existing: Option<&Clock>,
    eligible_at: &str,
    held: bool,
    transitioned_at: &str,
) -> Result<Clock, Refused> {
    let now = ms(transitioned_at)?;
    let Some(existing) = existing else {
        let deadline = time::add_days(ms(eligible_at)?, REVIEW_WINDOW_DAYS);
        let remaining = (deadline - now).max(0);
        let fresh = |state: &str,
                     hold: Option<String>,
                     paused: Option<i64>,
                     cycle|
         -> Result<Clock, Refused> {
            Ok(Clock {
                eligible_at: eligible_at.to_owned(),
                effective_deadline_at: iso(deadline)?,
                submission_state: state.to_owned(),
                hold_started_at: hold,
                paused_remaining_ms: paused,
                reminder_armed_at: eligible_at.to_owned(),
                reminder_notified_at: None,
                hold_cycle: cycle,
            })
        };
        return if held && remaining > 0 {
            fresh("held", Some(transitioned_at.to_owned()), Some(remaining), 1)
        } else {
            fresh(
                if remaining == 0 { "expired" } else { "allowed" },
                None,
                None,
                0,
            )
        };
    };
    if existing
        .paused_remaining_ms
        .is_some_and(|p| !(-SAFE..=SAFE).contains(&p))
    {
        return Err(Refused::Unknown);
    }
    let deadline = || match time::parse(&existing.effective_deadline_at) {
        Parsed::Ms(ms) => Ok(ms),
        _ => Err(Refused::Unknown),
    };
    let expired = || Clock {
        submission_state: "expired".into(),
        hold_started_at: None,
        paused_remaining_ms: None,
        ..existing.clone()
    };
    if held {
        if existing.submission_state == "held" || existing.submission_state == "expired" {
            return Ok(existing.clone());
        }
        let remaining = (deadline()? - now).max(0);
        if remaining == 0 {
            return Ok(expired());
        }
        return Ok(Clock {
            submission_state: "held".into(),
            hold_started_at: Some(transitioned_at.to_owned()),
            paused_remaining_ms: Some(remaining),
            hold_cycle: existing.hold_cycle + 1,
            ..existing.clone()
        });
    }
    if existing.submission_state != "held" {
        return Ok(if now >= deadline()? {
            Clock {
                submission_state: "expired".into(),
                ..existing.clone()
            }
        } else {
            existing.clone()
        });
    }
    let remaining = existing.paused_remaining_ms.unwrap_or(0);
    if remaining == 0 {
        return Ok(expired());
    }
    Ok(Clock {
        effective_deadline_at: iso(now + remaining.max(RESUME_MINIMUM_MS))?,
        submission_state: "allowed".into(),
        hold_started_at: None,
        paused_remaining_ms: None,
        reminder_armed_at: transitioned_at.to_owned(),
        reminder_notified_at: None,
        ..existing.clone()
    })
}
