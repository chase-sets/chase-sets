//! `response-policy.ts`: a report's severity and the business-hour deadlines
//! of the one policy revision. Coverage is 09:00 to 17:00 America/Chicago on
//! federal business days. The incumbent reads the zone through `Intl`; this
//! port carries the rule in force since 2007 and refuses an earlier start
//! rather than guess the older ones.

/// `REPORTED_CONTENT_REPEAT_OWNER_PRIOR_DISPOSITIONS` and `..._WINDOW_DAYS`.
pub const REPEAT_OWNER_PRIOR_DISPOSITIONS: i32 = 2;
pub const REPEAT_OWNER_WINDOW_DAYS: i32 = 180;
pub const REVISION: &str = "reported-content-response/2026-11-14";
pub const ROLE: &str = "Founder";
pub const INCOMPLETE: &str = "policy-incomplete";

const OPEN_HOUR: i64 = 9;
const CLOSE_HOUR: i64 = 17;
const SECOND: i64 = 1000;
const MINUTE: i64 = 60 * SECOND;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;
/// 2007-01-01T00:00:00Z, still winter in Chicago under the older rule too.
const RULES_FROM: i64 = 1_167_609_600_000;
/// 9999-01-01T00:00:00Z: every deadline still renders a four-digit year.
const RULES_UNTIL: i64 = 253_370_764_800_000;

/// In rank order, the most severe first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Severity {
    Critical,
    High,
    Standard,
}

impl Severity {
    pub fn text(self) -> &'static str {
        match self {
            Severity::Critical => "critical",
            Severity::High => "high",
            Severity::Standard => "standard",
        }
    }
}

/// `REPORTED_CONTENT_REASON_POLICY`'s severities; `None` is a reason the
/// policy does not name, which is critical and marks the policy incomplete.
pub fn reason_severity(reason: &str) -> Option<Severity> {
    Some(match reason {
        "counterfeit-concern"
        | "stolen-photos"
        | "prohibited-item"
        | "pricing-scam"
        | "spam-or-manipulation"
        | "other" => Severity::Standard,
        "harassment-or-abuse" | "hate-or-discrimination" | "impersonation-or-deception" => {
            Severity::High
        }
        "sexual-exploitation" | "personal-information" => Severity::Critical,
        _ => return None,
    })
}

/// `reportedContentSeverity`.
pub fn severity<'a>(reasons: impl Iterator<Item = &'a str>, prior_dispositions: i32) -> Severity {
    let least = if prior_dispositions >= REPEAT_OWNER_PRIOR_DISPOSITIONS {
        Severity::High
    } else {
        Severity::Standard
    };
    reasons
        .map(|reason| reason_severity(reason).unwrap_or(Severity::Critical))
        .fold(least, Ord::min)
}

/// `reportedContentDueTimes`' result, times in milliseconds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Due {
    By {
        acknowledge: i64,
        disposition: i64,
    },
    /// The fallback for a start or a deadline the policy cannot place:
    /// critical, with no revision and no deadlines.
    Incomplete,
}

/// A start outside the years this port carries the zone's rule for.
#[derive(Debug, PartialEq, Eq)]
pub struct Unread;

/// `reportedContentDueTimes`; `start` is `None` where `Date.parse` is NaN.
pub fn due_times(start: Option<i64>, severity: Severity) -> Result<Due, Unread> {
    // The one revision is effective from the epoch.
    let Some(start) = start.filter(|start| *start >= 0) else {
        return Ok(Due::Incomplete);
    };
    if !(RULES_FROM..RULES_UNTIL).contains(&start) {
        return Err(Unread);
    }
    let staffed_day = CLOSE_HOUR - OPEN_HOUR;
    let disposition = match severity {
        Severity::Critical => staffed_hours(start, 4),
        Severity::High => {
            let local = local_seconds(start);
            local_instant(
                local.div_euclid(DAY) + 1,
                local.rem_euclid(DAY),
                start % SECOND,
            )
        }
        Severity::Standard => staffed_hours(start, 3 * staffed_day),
    };
    let acknowledge = match severity {
        Severity::Critical => staffed_hours(start, 1),
        Severity::High => staffed_hours(start, 4),
        Severity::Standard => staffed_hours(start, staffed_day),
    };
    Ok(match (acknowledge, disposition) {
        (Some(acknowledge), Some(disposition)) => Due::By {
            acknowledge,
            disposition,
        },
        _ => Due::Incomplete,
    })
}

/// America/Chicago's offset since 2007: daylight time from 02:00 standard on
/// March's second Sunday to 02:00 daylight on November's first.
fn offset(instant: i64) -> i64 {
    let (year, ..) = civil(instant.div_euclid(DAY));
    let starts = nth_weekday(year, 3, 0, 2) * DAY + 8 * HOUR;
    let ends = nth_weekday(year, 11, 0, 1) * DAY + 7 * HOUR;
    if (starts..ends).contains(&instant) {
        -5 * HOUR
    } else {
        -6 * HOUR
    }
}

/// `localParts` as one local time in milliseconds, whole seconds.
fn local_seconds(instant: i64) -> i64 {
    (instant + offset(instant)).div_euclid(SECOND) * SECOND
}

/// `localInstant`: the instant of a local day and time of day, corrected at
/// most three times. `None` where it throws, a time the zone skips.
fn local_instant(day: i64, time_of_day: i64, millis: i64) -> Option<i64> {
    let wall = day * DAY + time_of_day;
    let mut instant = wall + millis;
    for _ in 0..3 {
        instant += wall - local_seconds(instant);
    }
    (local_seconds(instant) == wall).then_some(instant)
}

/// `staffedHours`. `None` where it throws.
fn staffed_hours(start: i64, hours: i64) -> Option<i64> {
    let mut cursor = start;
    let mut remaining = hours * HOUR;
    for _ in 0..370 {
        let day = local_seconds(cursor).div_euclid(DAY);
        if business_day(day) {
            let open = local_instant(day, OPEN_HOUR * HOUR, 0)?;
            let close = local_instant(day, CLOSE_HOUR * HOUR, 0)?;
            cursor = cursor.max(open);
            if cursor < close {
                let available = close - cursor;
                if remaining <= available {
                    return Some(cursor + remaining);
                }
                remaining -= available;
            }
        }
        cursor = local_instant(day + 1, OPEN_HOUR * HOUR, 0)?;
    }
    None
}

/// `isReportedContentBusinessDay` of a day since the epoch.
pub fn business_day(day: i64) -> bool {
    if matches!(weekday(day), 0 | 6) {
        return false;
    }
    let (y, ..) = civil(day);
    let last_of_may = days(y, 5, 31);
    ![
        observed(y, 1, 1),
        observed(y + 1, 1, 1),
        nth_weekday(y, 1, 1, 3),
        nth_weekday(y, 2, 1, 3),
        last_of_may - (weekday(last_of_may) + 6) % 7,
        observed(y, 6, 19),
        observed(y, 7, 4),
        nth_weekday(y, 9, 1, 1),
        nth_weekday(y, 10, 1, 2),
        observed(y, 11, 11),
        nth_weekday(y, 11, 4, 4),
        observed(y, 12, 25),
    ]
    .contains(&day)
}

/// The weekday of a day since the epoch, Sunday 0.
fn weekday(day: i64) -> i64 {
    (day + 4).rem_euclid(7)
}

fn nth_weekday(year: i64, month: i64, day_of_week: i64, nth: i64) -> i64 {
    let first = days(year, month, 1);
    first + (day_of_week - weekday(first)).rem_euclid(7) + (nth - 1) * 7
}

/// A Saturday holiday is kept on Friday and a Sunday one on Monday.
fn observed(year: i64, month: i64, day: i64) -> i64 {
    let date = days(year, month, day);
    match weekday(date) {
        6 => date - 1,
        0 => date + 1,
        _ => date,
    }
}

fn days(year: i64, month: i64, day: i64) -> i64 {
    crate::time::days_from_civil(year, month, day)
}

fn civil(day: i64) -> (i64, i64, i64) {
    crate::time::civil_from_days(day)
}
