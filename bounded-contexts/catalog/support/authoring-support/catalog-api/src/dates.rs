//! A date or a time that exists, as the Catalog writes one: `isCatalogDate`. The shared runner's
//! `time::parse` is for times that are stored, and leaves some of these forms to its caller.

use chase_sets_projection_runner::time::days_in_month;
use std::time::{SystemTime, UNIX_EPOCH};

/// `Date.now()`
pub fn now() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| since.as_millis() as i64)
}

/// Whether a text is a day from the year 1000 on, or a time of one, in ISO 8601. A day alone may be
/// written with slashes.
pub fn exists(text: &str) -> bool {
    read(text.as_bytes()).is_some()
}

/// What is left to read of a text.
struct Rest<'a>(&'a [u8]);

impl Rest<'_> {
    fn one_of(&mut self, wanted: &[u8]) -> Option<u8> {
        let (first, rest) = self.0.split_first()?;
        wanted.contains(first).then(|| self.0 = rest)?;
        Some(*first)
    }

    fn digit(&mut self) -> Option<i64> {
        self.one_of(b"0123456789")
            .map(|digit| i64::from(digit - b'0'))
    }

    fn number(&mut self, digits: usize) -> Option<i64> {
        (0..digits).try_fold(0, |number, _| Some(number * 10 + self.digit()?))
    }
}

fn read(text: &[u8]) -> Option<()> {
    let mut rest = Rest(text);
    let year = rest.number(4)?;
    let between = rest.one_of(b"-/")?;
    let month = rest.number(2)?;
    rest.one_of(&[between])?;
    let day = rest.number(2)?;
    let is_month = year >= 1000 && (1..=12).contains(&month);
    if !is_month || !(1..=days_in_month(year, month)).contains(&day) {
        return None;
    }
    if rest.0.is_empty() {
        return Some(());
    }
    if between == b'/' {
        return None;
    }
    // `Date.parse` counts three digits of a fraction after a space, and all of them after a T.
    let counted = if rest.one_of(b"Tt ")? == b' ' { 3 } else { 9 };
    let hour = rest.number(2)?;
    rest.one_of(b":")?;
    let minute = rest.number(2)?;
    let (mut second, mut fraction) = (0, 0);
    if rest.one_of(b":").is_some() {
        second = rest.number(2)?;
        if rest.one_of(b".").is_some() {
            fraction = rest.digit()?;
            for place in 1..9 {
                let digit = rest.digit().unwrap_or(0);
                fraction += if place < counted { digit } else { 0 };
            }
        }
    }
    // A day ends at 24:00.
    let is_time = hour < 24 || (hour == 24 && minute + second + fraction == 0);
    if !is_time || minute > 59 || second > 59 {
        return None;
    }
    if rest.one_of(b"+-").is_some() {
        let hours = rest.number(2)?;
        rest.one_of(b":");
        let minutes = rest.number(2)?;
        if hours > 15 || minutes > 59 {
            return None;
        }
    } else {
        rest.one_of(b"Zz");
    }
    rest.0.is_empty().then_some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What Node 24 says of each with `isCatalogDate`.
    #[test]
    fn a_date_exists_when_javascript_and_the_calendar_say_so() {
        for text in [
            "2024-01-26",
            "2024/01/26",
            "2024-02-29",
            "2000-02-29",
            "1000-01-01",
            "9999-12-31",
            "2024-01-26T10:00",
            "2024-01-26t10:00z",
            "2024-01-26 10:00Z",
            "2024-01-26 23:59:59",
            "2024-01-26T10:00:00.1Z",
            "2024-01-26T10:00:00.123456789-0530",
            "2024-01-26T10:00+15:59",
            "2024-01-26 10:00:00-00:00",
            "2024-01-26T24:00",
            "2024-01-26T24:00:00.000Z",
            "2024-01-26 24:00:00.000999999z",
        ] {
            assert!(exists(text), "{text}");
        }
        for text in [
            "",
            " 2024-01-26",
            "2024-01-26\n",
            "2024",
            "2024-01",
            "TBA",
            "0",
            "20240126",
            "2024-1-26",
            "2024-01/26",
            "2024/01-26",
            "02024-01-26",
            "+2024-01-26",
            "\u{ff12}024-01-26",
            "2024-00-26",
            "2024-13-26",
            "2024-01-00",
            "2024-02-30",
            "2023/02/29",
            "1900-02-29",
            "2024-04-31",
            "0999-12-31",
            "2024/01/26T10:00",
            "2024-01-26T",
            "2024-01-26Z",
            "2024-01-26T10",
            "2024-01-26T10:0",
            "2024-01-26  10:00",
            "2024-01-26T10:60",
            "2024-01-26T10:00:60",
            "2024-01-26T25:00",
            "2024-01-26T24:01",
            "2024-01-26T24:00:01",
            "2024-01-26T24:00:00.0001",
            "2024-01-26 24:00:00.001",
            "2024-01-26T10:00:00.",
            "2024-01-26T10:00:00.1234567890",
            "2024-01-26T10:00:00,1",
            "2024-01-26T10:00 Z",
            "2024-01-26T10:00Z+00:00",
            "2024-01-26T10:00+16:00",
            "2024-01-26T10:00+05:60",
            "2024-01-26T10:00+05",
            "2024-01-26T10:00+5:30",
        ] {
            assert!(!exists(text), "{text}");
        }
    }
}
