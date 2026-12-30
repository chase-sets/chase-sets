//! When a seller says a lot was bought: `parseOccurrenceInstant` and `normalizeAcquisitionOccurrence`
//! of `domain.ts`, `acquisition-date.ts` and `instant` of `mutation-intent.ts`.

use crate::mutations::Stop;
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::now;
use chase_sets_projection_runner::time::{
    self, civil_from_days, days_from_civil, days_in_month, iso,
};
use serde_json::{Value, json};

pub const NO_TEXT: &str = "acquisitionOccurredAt must be a string instant.";
pub const NO_INSTANT: &str = "Inventory mutation time must be a timezone-bearing RFC3339 instant.";
pub const TOO_EARLY: &str = "Purchase date is before 1900. Check the year.";
pub const NO_DAY: &str = "Purchase date isn't a real date. Check the day and month.";
pub const NO_ZONE: &str =
    "Purchase date has a time zone that doesn't exist. Check the end of the date.";
pub const TOO_LATE: &str = "Purchase date is in the future. Check the date.";

/// The year a purchase can be of at the earliest.
const EARLIEST: i64 = 1900;
const DAY_MS: i64 = 86_400_000;

/// A date and time with its zone, as it was written.
#[derive(Clone, Debug, PartialEq)]
struct Instant {
    text: String,
    /// `Date.parse` of it.
    ms: i64,
    date: (i64, i64, i64),
    zone_hours: i64,
    /// The digits of the fraction that say something.
    fraction: String,
}

impl Instant {
    /// `YYYY-MM-DDTHH:MM:SS`, up to nine digits of a fraction, and `Z` or an offset. A day past the
    /// end of its month is one of the next, and an hour 24 the first of the next day.
    fn read(text: &str) -> Option<Self> {
        let digits = |from: usize, len: usize| -> Option<i64> {
            let part = text.as_bytes().get(from..from + len)?;
            let is_number = part.iter().all(u8::is_ascii_digit);
            is_number.then(|| {
                part.iter()
                    .fold(0, |n, digit| n * 10 + i64::from(digit - b'0'))
            })
        };
        let marks = [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')];
        let is_marked = |&(at, mark): &(usize, u8)| text.as_bytes().get(at) == Some(&mark);
        if !marks.iter().all(is_marked) {
            return None;
        }
        let (year, month, day) = (digits(0, 4)?, digits(5, 2)?, digits(8, 2)?);
        let (hour, minute, second) = (digits(11, 2)?, digits(14, 2)?, digits(17, 2)?);
        let rest = text.get(19..)?;
        let (fraction, zone) = match rest.strip_prefix('.') {
            Some(rest) => rest.split_at(rest.bytes().take_while(u8::is_ascii_digit).count()),
            None => ("0", rest),
        };
        let from = text.len() - zone.len();
        let (zone_hours, zone_minutes, sign) = match zone.as_bytes() {
            b"Z" => (0, 0, 1),
            [sign @ (b'+' | b'-'), _, _, b':', _, _] => {
                let sign = if *sign == b'+' { 1 } else { -1 };
                (digits(from + 1, 2)?, digits(from + 4, 2)?, sign)
            }
            _ => return None,
        };
        if !(1..=9).contains(&fraction.len()) {
            return None;
        }
        let is_midnight = minute == 0 && second == 0 && fraction.bytes().all(|digit| digit == b'0');
        let is_time = (hour < 24 || hour == 24 && is_midnight) && minute < 60 && second < 60;
        let is_date = (1..=12).contains(&month) && (1..=31).contains(&day);
        if !is_time || !is_date || zone_hours > 23 || zone_minutes > 59 {
            return None;
        }
        let minutes = hour * 60 + minute - sign * (zone_hours * 60 + zone_minutes);
        let ms: i64 = format!("{fraction:0<3}")[..3].parse().ok()?;
        let days = days_from_civil(year, month, 1) + day - 1;
        Some(Self {
            text: text.to_owned(),
            ms: days * DAY_MS + (minutes * 60 + second) * 1000 + ms,
            date: (year, month, day),
            zone_hours,
            fraction: fraction.trim_end_matches('0').to_owned(),
        })
    }

    /// The same moment in the one way an intent writes it.
    fn canonical(&self) -> String {
        // No change is ever made for one in a year that has no four digits.
        let Some(whole) = iso(self.ms) else {
            return self.text.clone();
        };
        let point = if self.fraction.is_empty() { "" } else { "." };
        format!("{}{point}{}Z", &whole[..19], self.fraction)
    }

    /// `acquisitionDateRefusal`
    fn refusal(&self, now: i64) -> Option<&'static str> {
        let (year, month, day) = self.date;
        let (year_there, ..) = civil_from_days(self.ms.div_euclid(DAY_MS));
        if year_there < EARLIEST {
            Some(TOO_EARLY)
        } else if day > days_in_month(year, month) {
            Some(NO_DAY)
        } else if self.zone_hours > 15 {
            Some(NO_ZONE)
        } else {
            (self.ms > now).then_some(TOO_LATE)
        }
    }
}

/// An instant as an intent writes it, whose fraction has no zeros at its end.
pub fn intended(instant: &str) -> String {
    let read = Instant::read(instant);
    read.map_or_else(|| instant.to_owned(), |instant| instant.canonical())
}

/// What time it is.
pub fn clock() -> Result<i64, Failed> {
    match time::parse(&now()) {
        time::Parsed::Ms(ms) => Ok(ms),
        _ => Err(Failed("a clock that tells no time".into())),
    }
}

/// What a body says of it, if anything.
pub fn written(given: Option<&Value>) -> Result<Option<&str>, Stop> {
    match given {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.as_str()).filter(|text| !text.is_empty())),
        Some(_) => Err(Stop::refused(NO_TEXT)),
    }
}

/// When a lot was bought, where its seller says so.
#[derive(Clone, Debug, PartialEq)]
pub struct Acquired(Option<Instant>);

impl Acquired {
    pub fn read(written: Option<&str>) -> Result<Self, Stop> {
        let read = |text| Instant::read(text).ok_or(Stop::refused(NO_INSTANT));
        written.map(read).transpose().map(Self)
    }

    pub fn intent(&self) -> Value {
        self.told(Instant::canonical)
    }

    /// The same as an event says it, in the seller's own text, unless it cannot be so.
    pub fn fact(&self, now: i64) -> Result<Value, Stop> {
        match self.0.as_ref().and_then(|at| at.refusal(now)) {
            Some(refusal) => Err(Stop::refused(refusal)),
            None => Ok(self.told(|at| at.text.clone())),
        }
    }

    fn told(&self, text: impl Fn(&Instant) -> String) -> Value {
        match &self.0 {
            None => json!({ "kind": "unknown" }),
            Some(at) => {
                json!({ "kind": "occurred", "occurredAt": text(at), "source": "seller-supplied" })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-27T12:00:00Z
    const NOW: i64 = 1_798_372_800_000;

    /// Each time is `Date.parse` of the text in Node 24.
    #[test]
    fn a_time_is_read_as_javascript_reads_it() {
        for (text, ms, canonical) in [
            (
                "2026-02-01T10:00:00Z",
                1_769_940_000_000,
                "2026-02-01T10:00:00Z",
            ),
            (
                "2026-02-01T10:00:00.120Z",
                1_769_940_000_120,
                "2026-02-01T10:00:00.12Z",
            ),
            (
                "2026-02-01T10:00:00.123456789+05:30",
                1_769_920_200_123,
                "2026-02-01T04:30:00.123456789Z",
            ),
            (
                "2026-02-30T00:00:00-01:00",
                1_772_413_200_000,
                "2026-03-02T01:00:00Z",
            ),
            (
                "2026-02-01T24:00:00.000Z",
                1_769_990_400_000,
                "2026-02-02T00:00:00Z",
            ),
            (
                "2026-02-01T00:00:00.9999+23:59",
                1_769_817_660_999,
                "2026-01-31T00:01:00.9999Z",
            ),
        ] {
            let at = Instant::read(text).unwrap();
            assert_eq!((at.ms, at.canonical().as_str()), (ms, canonical), "{text}");
        }
        let far = "9999-12-31T23:00:00-05:00";
        assert_eq!(Instant::read(far).unwrap().canonical(), far);
        for text in [
            "2026-02-01",
            "2026-02-01T10:00Z",
            "2026-02-01T10:00:00",
            "2026-02-01 10:00:00Z",
            "2026-02-01T10:00:00z",
            "2026-02-01T10:00:00.Z",
            "2026-02-01T10:00:00.1234567890Z",
            "2026-02-01T10:00:00+0530",
            "2026-02-01T10:00:00+24:00",
            "2026-02-01T10:00:00+10:60",
            "2026-02-01T24:00:01Z",
            "2026-02-01T24:00:00.0001Z",
            "2026-02-01T25:00:00Z",
            "2026-02-01T10:60:00Z",
            "2026-13-01T10:00:00Z",
            "2026-00-01T10:00:00Z",
            "2026-01-00T10:00:00Z",
            "2026-01-32T10:00:00Z",
            "2026-01-01T10:00:00Z ",
            "2026-01-01T10:00:00\u{e9}",
            "\u{e9}26-01-01T10:00:00Z",
        ] {
            let refused = Acquired::read(Some(text));
            assert_eq!(refused, Err(Stop::refused(NO_INSTANT)), "{text}");
        }
    }

    #[test]
    fn a_purchase_is_of_a_day_that_was() {
        for (text, refusal) in [
            ("1900-01-01T00:00:00Z", None),
            ("1900-01-01T00:00:00+01:00", Some(TOO_EARLY)),
            ("0026-02-30T00:00:00+16:00", Some(TOO_EARLY)),
            ("2026-02-30T00:00:00+16:00", Some(NO_DAY)),
            ("2024-02-29T00:00:00+16:00", Some(NO_ZONE)),
            ("2026-01-01T00:00:00-15:59", None),
            ("2026-12-27T12:00:00Z", None),
            ("2026-12-27T12:00:00.0009Z", None),
            ("2026-12-27T12:00:00.001Z", Some(TOO_LATE)),
        ] {
            let told = Acquired::read(Some(text)).unwrap().fact(NOW);
            let fact =
                json!({ "kind": "occurred", "occurredAt": text, "source": "seller-supplied" });
            let expected = refusal.map_or(Ok(fact), |why| Err(Stop::refused(why)));
            assert_eq!(told, expected, "{text}");
        }
    }

    #[test]
    fn a_purchase_nobody_dates_is_unknown() {
        for given in [None, Some(json!(null)), Some(json!(""))] {
            let told = Acquired::read(written(given.as_ref()).unwrap()).unwrap();
            assert_eq!(told.intent(), json!({ "kind": "unknown" }));
            assert_eq!(told.fact(NOW), Ok(json!({ "kind": "unknown" })));
        }
        assert_eq!(written(Some(&json!(5))), Err(Stop::refused(NO_TEXT)));
        assert_eq!(written(Some(&json!(" "))), Ok(Some(" ")));
    }
}
