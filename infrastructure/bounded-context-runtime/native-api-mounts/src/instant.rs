//! The times a change from outside may name: `isIsoInstant`.

use chase_sets_projection_runner::time::{days_from_civil, days_in_month};

const MINUTE: i64 = 60_000;
const DAY: i64 = 24 * 60 * MINUTE;

/// What is left of a text to read.
struct Rest<'a>(&'a [u8]);

impl Rest<'_> {
    /// The next character, where it is one of these.
    fn mark(&mut self, any: &[u8]) -> Option<u8> {
        let (first, rest) = self
            .0
            .split_first()
            .filter(|(first, _)| any.contains(first))?;
        self.0 = rest;
        Some(*first)
    }

    fn digit(&mut self) -> Option<i64> {
        self.mark(b"0123456789")
            .map(|digit| i64::from(digit - b'0'))
    }

    fn pair(&mut self) -> Option<i64> {
        Some(self.digit()? * 10 + self.digit()?)
    }
}

/// `Date.parse` of a text that `isIsoInstant` takes, or none for any other. Without a zone it is in UTC.
/// PostgreSQL reads each of them as the same moment. A day ends at `24:00` and not a part of a second
/// later.
pub fn instant(text: &str) -> Option<i64> {
    let mut rest = Rest(text.as_bytes());
    let year = rest.pair()? * 100 + rest.pair()?;
    rest.mark(b"-")?;
    let month = rest.pair()?;
    rest.mark(b"-")?;
    let day = rest.pair()?;
    let is_day = year >= 1000
        && (1..=12).contains(&month)
        && (1..=days_in_month(year, month)).contains(&day);
    if !is_day {
        return None;
    }
    let midnight = days_from_civil(year, month, day) * DAY;
    if rest.0.is_empty() {
        return Some(midnight);
    }
    rest.mark(b"Tt ")?;
    let hour = rest.pair()?;
    rest.mark(b":")?;
    let minute = rest.pair()?;
    let (mut second, mut nanos) = (0, 0);
    if rest.mark(b":").is_some() {
        second = rest.pair()?;
        if rest.mark(b".").is_some() {
            nanos = rest.digit()?;
            for _ in 1..9 {
                nanos = nanos * 10 + rest.digit().unwrap_or(0);
            }
        }
    }
    let is_time =
        minute < 60 && second < 60 && (hour < 24 || (hour, minute, second, nanos) == (24, 0, 0, 0));
    let ahead = match rest.mark(b"Zz+-") {
        None | Some(b'Z' | b'z') => 0,
        Some(sign) => {
            let hours = rest.pair()?;
            rest.mark(b":");
            let minutes = rest.pair()?;
            if hours > 15 || minutes > 59 {
                return None;
            }
            let ahead = hours * 60 + minutes;
            if sign == b'-' { -ahead } else { ahead }
        }
    };
    let since = (hour * 60 + minute - ahead) * MINUTE + second * 1_000 + nanos / 1_000_000;
    (is_time && rest.0.is_empty()).then_some(midnight + since)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The numbers are Node 24's.
    #[test]
    fn a_time_is_the_moment_it_is_in_javascript() {
        for (text, at) in [
            ("1000-01-01", -30_610_224_000_000),
            ("2024-02-29", 1_709_164_800_000),
            ("9999-12-31T24:00", 253_402_300_800_000),
            ("2026-01-01T24:00:00.000000000Z", 1_767_312_000_000),
            ("2026-12-01 10:00", 1_796_119_200_000),
            ("2026-12-01t10:00z", 1_796_119_200_000),
            ("2026-12-01T10:00:00.5", 1_796_119_200_500),
            ("2026-12-01T10:00:00.1239999Z", 1_796_119_200_123),
            ("2026-12-01T10:00:00.123456789Z", 1_796_119_200_123),
            ("2026-12-01T10:00:00+05:30", 1_796_099_400_000),
            ("2026-12-01 10:00-0530", 1_796_139_000_000),
            ("2026-12-01T10:00-00:00", 1_796_119_200_000),
            ("2026-12-01T10:00:00+15:59", 1_796_061_660_000),
        ] {
            assert_eq!(instant(text), Some(at), "{text}");
        }
    }

    #[test]
    fn any_other_text_is_no_time() {
        for text in [
            "",
            "2026",
            "2026-12",
            "0999-12-31",
            "2026-02-29",
            "2026-13-01",
            "2026-00-01",
            "2026-01-00",
            " 2026-12-01",
            "2026-12-01 ",
            "2026-12-01T",
            "2026-12-01T10",
            "2026-12-01T10:00:",
            "2026-12-01T10:00:00.",
            "2026-12-01T10:00:00.1234567890",
            "2026-12-01T24:01",
            "2026-12-01T24:00:00.0001",
            "2026-12-01 24:00:00.000000001",
            "2026-12-01T25:00",
            "2026-12-01T10:60",
            "2026-12-01T10:00:60",
            "2026-12-01T10:00+16:00",
            "2026-12-01T10:00+05",
            "2026-12-01T10:00+05:60",
            "2026-12-01T10:00 Z",
            "2026-12-01Z",
            "20261201",
            "+002026-12-01",
            "12/01/2026",
            "tomorrow",
        ] {
            assert_eq!(instant(text), None, "{text}");
        }
    }
}
