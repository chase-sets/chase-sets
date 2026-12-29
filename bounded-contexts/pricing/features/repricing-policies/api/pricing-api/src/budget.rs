//! How many prices a day's rounds have changed for a seller: `getRepricingBudget` of
//! `repricing-policies/read-model/controls.ts` and `GET /budget` of the feature's `route.ts`.

use crate::invalid;
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use serde_json::{Value, json};

const BUDGET: &str = "SELECT changes_reserved FROM pricing_repricing_daily_change_budgets \
    WHERE seller_account_id = $1 AND budget_day = $2::date";

/// `GET /account/repricing-policies/budget`
pub async fn budget(db: &Pool, account: &str, day: Option<&str>) -> Result<Answer, Failed> {
    let today = now();
    let day = match day {
        Some(day) if is_day(day) => day,
        Some(_) => return Ok(invalid()),
        None => &today[..10],
    };
    let used = used(db, account, day).await?;
    Ok(Answer::ok(json!({ "day": day, "changesUsed": used })))
}

/// How many prices a day has changed.
pub async fn used(db: &Pool, account: &str, day: &str) -> Result<Value, Failed> {
    let binds = [Bind::Text(account), Bind::Text(day)];
    let used = rows::all(db, BUDGET, &binds).await?.pop();
    Ok(used.map_or(Value::from(0), |row| row["changes_reserved"].clone()))
}

/// A day of the calendar, in ten ASCII characters.
fn is_day(text: &str) -> bool {
    let is_written = text.len() == 10
        && text.bytes().enumerate().all(|(at, byte)| match at {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        });
    if !is_written {
        return false;
    }
    let part = |from: usize, to: usize| text[from..to].parse::<u32>().unwrap_or_default();
    let (year, month, day) = (part(0, 4), part(5, 7), part(8, 10));
    let is_leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 => 28 + u32::from(is_leap),
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    };
    (1..=days).contains(&day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_day_is_one_the_calendar_has() {
        for (text, is_one) in [
            ("2026-12-28", true),
            ("2024-02-29", true),
            ("2000-02-29", true),
            ("0000-02-29", true),
            ("2026-02-29", false),
            ("1900-02-29", false),
            ("2026-04-31", false),
            ("2026-13-01", false),
            ("2026-00-10", false),
            ("2026-01-00", false),
            ("2026-1-01", false),
            ("2026-01-01T00:00:00Z", false),
            (" 2026-01-0", false),
            ("20\u{e9}6-01-01", false),
            ("", false),
        ] {
            assert_eq!(is_day(text), is_one, "{text}");
        }
    }
}
