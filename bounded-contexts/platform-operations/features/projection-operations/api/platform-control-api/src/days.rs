//! The days a report is asked for. `insights-dashboards/api/ops-http.ts` and
//! `offer-economics/api/offer-economics-http.ts`.

use chase_sets_api_mounts::{Answer, Query};
use chase_sets_event_store::now;
use chase_sets_projection_runner::time::{civil_from_days, days_from_civil, days_in_month};
use http::StatusCode;

pub const NO_DAYS: &str =
    "from and to must be real dates written as YYYY-MM-DD, for example 2026-12-28.";

/// The first and the last day, both of them in it.
#[derive(Debug, Eq, PartialEq)]
pub struct Days {
    pub from: String,
    pub to: String,
}

impl Days {
    /// Until today and from `usual` days before, unless the query says otherwise.
    pub fn asked(query: &Query, usual: i64) -> Result<Self, Answer> {
        let today = now();
        let to = query.get("to").unwrap_or(&today[..10]);
        let refused = || Answer::error(StatusCode::BAD_REQUEST, "validation_failed", NO_DAYS);
        let last = read(to).ok_or_else(refused)?;
        let from = match query.get("from") {
            Some(from) => read(from).map(|_| from.to_owned()).ok_or_else(refused)?,
            None => written(last - usual),
        };
        Ok(Self {
            from,
            to: to.to_owned(),
        })
    }

    /// The day after the last.
    pub fn end(&self) -> Option<String> {
        read(&self.to).map(|last| written(last + 1))
    }
}

/// `isCalendarDate`
pub fn is_day(text: &str) -> bool {
    read(text).is_some()
}

/// Which day a date is, if it is one.
fn read(text: &str) -> Option<i64> {
    let is_written = text.len() == 10
        && text.bytes().enumerate().all(|(at, byte)| match at {
            0 => (b'1'..=b'9').contains(&byte),
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        });
    if !is_written {
        return None;
    }
    let number = |part: &str| part.parse::<i64>().ok();
    let (year, month, day) = (
        number(&text[..4])?,
        number(&text[5..7])?,
        number(&text[8..])?,
    );
    let is_day = (1..=12).contains(&month) && (1..=days_in_month(year, month)).contains(&day);
    is_day.then(|| days_from_civil(year, month, day))
}

fn written(day: i64) -> String {
    let (year, month, day) = civil_from_days(day);
    format!("{year:04}-{month:02}-{day:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(query: &str, usual: i64) -> Option<(String, String)> {
        let days = Days::asked(&Query::parse(Some(query)), usual).ok()?;
        Some((days.from, days.to))
    }

    #[test]
    fn a_report_is_of_real_days() {
        let days = |from: &str, to: &str| Some((from.to_owned(), to.to_owned()));
        for (query, usual, told) in [
            ("to=2026-03-01", 29, days("2026-01-31", "2026-03-01")),
            ("to=2024-03-01", 1, days("2024-02-29", "2024-03-01")),
            ("to=1000-01-01", 1, days("0999-12-31", "1000-01-01")),
            (
                "from=2026-05-02&to=2026-05-01",
                29,
                days("2026-05-02", "2026-05-01"),
            ),
            ("to=2026-02-29", 29, None),
            ("to=2026-13-01", 29, None),
            ("to=2026-00-10", 29, None),
            ("to=0999-01-01", 29, None),
            ("to=2026-1-01", 29, None),
            ("to=2026-01-01T00:00:00Z", 29, None),
            ("to=", 29, None),
            ("from=&to=2026-01-01", 29, None),
            ("from=2026-02-30&to=2026-03-01", 29, None),
            ("to=2026-01-\u{661}", 29, None),
        ] {
            assert_eq!(asked(query, usual), told, "{query}");
        }
    }

    #[test]
    fn it_ends_today_unless_it_is_said() {
        let days = Days::asked(&Query::default(), 0).unwrap();
        assert_eq!(days.from, days.to);
        assert_eq!(days.to.len(), 10);
        let days = Days {
            from: String::new(),
            to: "2026-12-31".into(),
        };
        assert_eq!(days.end().as_deref(), Some("2027-01-01"));
    }
}
