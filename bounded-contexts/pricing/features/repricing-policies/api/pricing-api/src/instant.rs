//! A time that comes with a request, before it is recorded: `isIsoInstant`.

use chase_sets_projection_runner::time::days_in_month;

/// What is left of a text to read.
struct Rest<'a>(&'a [u8]);

impl Rest<'_> {
    /// The next character, where it is one of these.
    fn mark(&mut self, any: &[u8]) -> Option<u8> {
        let (first, rest) = self.0.split_first()?;
        if !any.contains(first) {
            return None;
        }
        self.0 = rest;
        Some(*first)
    }

    fn digit(&mut self) -> Option<i64> {
        let digit = self.mark(b"0123456789")?;
        Some(i64::from(digit - b'0'))
    }

    fn pair(&mut self) -> Option<i64> {
        Some(self.digit()? * 10 + self.digit()?)
    }
}

/// Whether a text is a day of the calendar from the year 1000 on, alone or with a time of it that both
/// `Date.parse` and PostgreSQL read. A day ends at `24:00` and not a part of a second later.
pub fn is_iso(text: &str) -> bool {
    read(text).unwrap_or(false)
}

fn read(text: &str) -> Option<bool> {
    let mut rest = Rest(text.as_bytes());
    let year = rest.pair()? * 100 + rest.pair()?;
    rest.mark(b"-")?;
    let month = rest.pair()?;
    rest.mark(b"-")?;
    let day = rest.pair()?;
    let is_day = year >= 1000
        && (1..=12).contains(&month)
        && (1..=days_in_month(year, month)).contains(&day);
    if rest.0.is_empty() {
        return Some(is_day);
    }
    rest.mark(b"Tt ")?;
    let hour = rest.pair()?;
    rest.mark(b":")?;
    let minute = rest.pair()?;
    let (mut second, mut has_part) = (0, false);
    if rest.mark(b":").is_some() {
        second = rest.pair()?;
        if rest.mark(b".").is_some() {
            has_part = rest.digit()? > 0;
            for _ in 1..9 {
                has_part |= rest.digit().is_some_and(|digit| digit > 0);
            }
        }
    }
    let is_time = minute < 60
        && second < 60
        && (hour < 24 || (hour, minute, second, has_part) == (24, 0, 0, false));
    if rest.mark(b"+-").is_some() {
        let hours = rest.pair()?;
        rest.mark(b":");
        if hours > 15 || rest.pair()? > 59 {
            return None;
        }
    } else {
        rest.mark(b"Zz");
    }
    Some(is_day && is_time && rest.0.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each is what `isIsoInstant` says in Node 24.
    #[test]
    fn a_time_is_one_that_can_be_recorded() {
        for text in [
            "1000-01-01",
            "2024-02-29",
            "9999-12-31T24:00",
            "2026-01-01T24:00:00.000000000Z",
            "2026-12-01 10:00",
            "2026-12-01t10:00z",
            "2026-12-01T10:00:00.5",
            "2026-12-01T10:00:00.123456789Z",
            "2026-12-01T10:00:00+05:30",
            "2026-12-01 10:00-0530",
            "2026-12-01T10:00:00+15:59",
        ] {
            assert!(is_iso(text), "{text}");
        }
        for text in [
            "",
            "2026",
            "2026-12",
            "0999-12-31",
            "2026-02-29",
            "2026-13-01",
            "2026-01-00",
            " 2026-12-01",
            "2026-12-01 ",
            "2026-12-01T10",
            "2026-12-01T10:00:",
            "2026-12-01T10:00:00.",
            "2026-12-01T10:00:00.1234567890",
            "2026-12-01T24:01",
            "2026-12-01T24:00:00.0001",
            "2026-12-01T10:60",
            "2026-12-01T10:00:60",
            "2026-12-01T10:00+16:00",
            "2026-12-01T10:00+05",
            "2026-12-01T10:00+05:60",
            "2026-12-01T10:00 Z",
            "2026-12-01Z",
            "12/01/2026",
        ] {
            assert!(!is_iso(text), "{text}");
        }
    }
}
