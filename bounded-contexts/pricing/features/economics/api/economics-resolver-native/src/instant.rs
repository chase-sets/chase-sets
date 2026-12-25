use std::ops::Range;

use chase_sets_pricing_economics_override_runner::rfc3339_instant;
use chase_sets_projection_runner::time::{self, Parsed};
use serde::{Serialize, Serializer};

/// A time as the TypeScript holds one: a text, compared by its `Date.parse`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Instant {
    text: String,
    ms: i64,
}

impl Instant {
    /// `requireRfc3339Instant`.
    pub fn parse(text: &str) -> Option<Self> {
        rfc3339_instant(text).then(|| Self {
            text: text.to_owned(),
            ms: millis(text),
        })
    }

    /// `databaseInstant`: a `timestamptz` as PostgreSQL writes it, cut to the
    /// whole milliseconds a JavaScript date holds.
    pub fn stored(text: &str) -> Option<Self> {
        let Parsed::Ms(ms) = time::parse(text) else {
            return None;
        };
        time::iso(ms).map(|text| Self { text, ms })
    }

    /// Milliseconds since the epoch.
    pub fn ms(&self) -> i64 {
        self.ms
    }
}

impl Serialize for Instant {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.text)
    }
}

/// `Date.parse` of a text `rfc3339_instant` accepts. The hour 24 and a day past
/// the end of its month roll over, and digits below the millisecond are dropped.
fn millis(text: &str) -> i64 {
    let bytes = text.as_bytes();
    let number = |digits: Range<usize>| decimal(&bytes[digits]);
    let zone = bytes[19..]
        .iter()
        .position(|byte| matches!(byte, b'Z' | b'+' | b'-'))
        .map_or(bytes.len(), |at| 19 + at);
    let fraction: Vec<_> = bytes[19..zone]
        .iter()
        .skip(1)
        .chain(b"000")
        .copied()
        .take(3)
        .collect();
    let offset = match bytes.get(zone) {
        Some(sign @ (b'+' | b'-')) => {
            let minutes = number(zone + 1..zone + 3) * 60 + number(zone + 4..zone + 6);
            if *sign == b'-' { -minutes } else { minutes }
        }
        _ => 0,
    };
    let days = time::days_from_civil(number(0..4), number(5..7), number(8..10));
    let minutes = (days * 24 + number(11..13)) * 60 + number(14..16) - offset;
    (minutes * 60 + number(17..19)) * 1000 + decimal(&fraction)
}

fn decimal(digits: &[u8]) -> i64 {
    digits
        .iter()
        .fold(0, |value, digit| value * 10 + i64::from(digit - b'0'))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each text's `Date.parse` in Node 24.
    #[test]
    fn a_time_is_read_as_date_parse_reads_it() {
        for (text, ms) in [
            ("2026-12-01T10:00:00Z", 1_796_119_200_000),
            ("2026-12-01T10:00:00.5Z", 1_796_119_200_500),
            ("2026-12-01T10:00:00.1239999Z", 1_796_119_200_123),
            ("2026-12-01T10:00:00+05:30", 1_796_099_400_000),
            ("2026-12-01T10:00:00.25-06:00", 1_796_140_800_250),
            // Rolled over: 3 March, and the next midnight.
            ("2026-02-31T00:00:00Z", 1_772_496_000_000),
            ("2026-12-01T24:00:00Z", 1_796_169_600_000),
            ("0099-01-01T00:00:00Z", -59_042_995_200_000),
        ] {
            let read = Instant::parse(text).unwrap();
            assert_eq!((read.text.as_str(), read.ms()), (text, ms));
        }
        for text in [
            "",
            " 2026-12-01T10:00:00Z",
            "2026-12-01",
            "2026-12-01 10:00:00+00",
        ] {
            assert_eq!(Instant::parse(text), None, "{text}");
        }
        let stored = Instant::stored("2026-12-01 10:00:00.123999+00").unwrap();
        assert_eq!(stored.text, "2026-12-01T10:00:00.123Z");
        assert_eq!(Instant::stored("infinity"), None);
    }
}
