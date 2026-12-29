//! The times a caller filters by, as `Date.parse` reads those a form or a program sends.

use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::Value;

pub const DAY: i64 = 86_400_000;

/// The milliseconds a text stands for: a day, or a day and a time with or without its seconds. One
/// without an offset is in UTC, the zone the API runs in. None for any other text.
pub fn parse(text: &str) -> Option<i64> {
    let (day, clock) = text.split_at_checked(10)?;
    let whole = match clock.strip_prefix(['T', 't']) {
        None if clock.is_empty() => format!("{day}T00:00:00Z"),
        None => text.to_owned(),
        Some(clock) => {
            let zone = clock.find(['Z', 'z', '+', '-']).unwrap_or(clock.len());
            let (clock, zone) = clock.split_at(zone);
            let seconds = if clock.len() == 5 { ":00" } else { "" };
            let zone = if zone.is_empty() { "Z" } else { zone };
            format!("{day}T{clock}{seconds}{zone}")
        }
    };
    match time::parse(&whole) {
        // An offset can move the last day of the year 9999 past what is written with four digits.
        Parsed::Ms(ms) if time::iso(ms).is_some() => Some(ms),
        Parsed::Ms(_) | Parsed::NaN | Parsed::Unknown => None,
    }
}

/// `new Date(ms).toISOString()` of a time in the years an answer can name.
pub fn iso(ms: i64) -> Value {
    time::iso(ms).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The expected values are Node 24's, in UTC.
    #[test]
    fn a_time_is_read_as_javascript_reads_it() {
        for (text, time) in [
            ("2026-12-01", "2026-12-01T00:00:00.000Z"),
            ("2026-12-01T10:00", "2026-12-01T10:00:00.000Z"),
            ("2026-12-01T10:00Z", "2026-12-01T10:00:00.000Z"),
            ("2026-12-01T10:00+05:30", "2026-12-01T04:30:00.000Z"),
            ("2026-12-01T10:00:00", "2026-12-01T10:00:00.000Z"),
            ("2026-12-01T10:00:00.5", "2026-12-01T10:00:00.500Z"),
            ("2026-12-01T10:00:00.123456Z", "2026-12-01T10:00:00.123Z"),
            ("2026-12-01 10:00:00.123456+00", "2026-12-01T10:00:00.123Z"),
        ] {
            assert_eq!(parse(text).map(iso), Some(time.into()), "{text}");
        }
        for text in [
            "",
            "now",
            "2026-13-01",
            "2026-12-32",
            "2026-12-01T10",
            "20261201",
            "2026-12-0\u{e9}",
            // JavaScript reads these: over the end of a month, or in the zone the API runs in.
            "2026",
            "2026-12",
            "2026-02-30",
            "2026-12-01 ",
            "12/01/2026",
            "2026-12-01T24:00:00Z",
            // And tells this one with a sign and six digits.
            "9999-12-31T23:59:59-01:00",
        ] {
            assert_eq!(parse(text), None, "{text}");
        }
    }
}
