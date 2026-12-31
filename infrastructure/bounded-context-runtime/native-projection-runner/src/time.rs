//! JavaScript's time arithmetic, as incumbent handlers apply it to timestamps:
//! `Date.parse` over the forms they meet (an ISO fact time and PostgreSQL's
//! `::text` rendering), `toISOString` and whole-day addition in UTC. Also how long a fact
//! waits for what another projection writes.
use std::time::{SystemTime, UNIX_EPOCH};

/// `Date.parse` of a text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Parsed {
    /// Milliseconds since the epoch.
    Ms(i64),
    /// V8 returns NaN.
    NaN,
    /// A form this port does not evaluate. The caller stalls rather than
    /// guess V8's legacy parser.
    Unknown,
}

const MS_PER_DAY: i64 = 86_400_000;

pub fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        4 | 6 | 9 | 11 => 30,
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        _ => 31,
    }
}

/// Days from 1970-01-01 to a proleptic Gregorian date.
pub fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

/// `Date.parse`. Evaluated: `YYYY-MM-DD`, then `T`, `t` or a space, then
/// `HH:MM:SS` with an optional fraction of one to nine digits (V8 keeps the
/// first three), then `Z` or `z` after `T`/`t`, or a `+`/`-` offset: `HH:MM`
/// after any separator, `HH` or `HHMM` after the space only. Years 1000-9999, real calendar
/// days and hours below 24 only. NaN: the empty or blank text and the
/// infinities PostgreSQL renders. Everything else is `Unknown`.
pub fn parse(text: &str) -> Parsed {
    if text.chars().all(char::is_whitespace) || text == "infinity" || text == "-infinity" {
        return Parsed::NaN;
    }
    parse_known(text).map_or(Parsed::Unknown, Parsed::Ms)
}

fn parse_known(text: &str) -> Option<i64> {
    let b = text.as_bytes();
    let digits = |from: usize, len: usize| -> Option<i64> {
        let part = b.get(from..from + len)?;
        part.iter()
            .all(u8::is_ascii_digit)
            .then(|| part.iter().fold(0i64, |n, d| n * 10 + i64::from(d - b'0')))
    };
    let (year, month, day) = (digits(0, 4)?, digits(5, 2)?, digits(8, 2)?);
    let (hour, minute, second) = (digits(11, 2)?, digits(14, 2)?, digits(17, 2)?);
    let separator = *b.get(10)?;
    if b.get(4) != Some(&b'-')
        || b.get(7) != Some(&b'-')
        || !matches!(separator, b'T' | b't' | b' ')
        || b.get(13) != Some(&b':')
        || b.get(16) != Some(&b':')
        || !(1000..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || !(1..=days_in_month(year, month)).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let mut at = 19;
    let mut millis = 0;
    if b.get(at) == Some(&b'.') {
        let count = b[at + 1..]
            .iter()
            .take_while(|c| c.is_ascii_digit())
            .count();
        if !(1..=9).contains(&count) {
            return None;
        }
        for i in 0..3 {
            millis = millis * 10
                + if i < count {
                    i64::from(b[at + 1 + i] - b'0')
                } else {
                    0
                };
        }
        at += 1 + count;
    }
    let rest = b.get(at..)?;
    let offset_minutes = match rest {
        [b'Z' | b'z'] if separator != b' ' => 0,
        [sign @ (b'+' | b'-'), ..] => {
            let (h, m) = match rest.len() {
                3 => (digits(at + 1, 2)?, 0),
                5 => (digits(at + 1, 2)?, digits(at + 3, 2)?),
                6 if rest[3] == b':' => (digits(at + 1, 2)?, digits(at + 4, 2)?),
                _ => return None,
            };
            if h > 23 || m > 59 {
                return None;
            }
            // Only the space form was observed with a bare hour or no colon.
            if separator != b' ' && rest.len() != 6 {
                return None;
            }
            let minutes = h * 60 + m;
            if *sign == b'+' { minutes } else { -minutes }
        }
        _ => return None,
    };
    let days = days_from_civil(year, month, day);
    Some(days * MS_PER_DAY + ((hour * 60 + minute - offset_minutes) * 60 + second) * 1000 + millis)
}

/// `new Date(ms).toISOString()` for years 0-9999; `None` beyond, where it
/// renders a six-digit signed year this port does not write.
pub fn iso(ms: i64) -> Option<String> {
    let days = ms.div_euclid(MS_PER_DAY);
    let of_day = ms.rem_euclid(MS_PER_DAY);
    let (year, month, day) = civil_from_days(days);
    (0..=9999).contains(&year).then(|| {
        format!(
            "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
            of_day / 3_600_000,
            of_day / 60_000 % 60,
            of_day / 1000 % 60,
            of_day % 1000
        )
    })
}

/// `setUTCDate(getUTCDate() + days)`: a whole number of UTC days.
pub fn add_days(ms: i64, days: i64) -> i64 {
    ms + days * MS_PER_DAY
}

/// `projectionInputWaitMs`: 15 minutes.
const INPUT_WAIT_MS: i64 = 15 * 60 * 1_000;

/// `isProjectionInputWithinWaitWindow`: whether what a fact needs of another projection may
/// still be on its way. It counts from when the fact was recorded, so a new pass or a restarted
/// host does not begin the wait again. The handler ends a wait with `Error::Source`: the page
/// rolls back, the group's next pass applies the fact again, and nothing is quarantined.
pub fn input_may_follow(recorded_at: &str) -> bool {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok();
    now.and_then(|since| i64::try_from(since.as_millis()).ok())
        .is_some_and(|now| within_wait(recorded_at, now))
}

fn within_wait(recorded_at: &str, now: i64) -> bool {
    matches!(parse(recorded_at), Parsed::Ms(at) if now - at <= INPUT_WAIT_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The incumbent's rule, by the FNV-1a hash of its text. A change to it fails here: port
    /// it, then pin its new hash.
    #[test]
    fn a_fact_waits_15_minutes_from_when_it_was_recorded() {
        let rule = include_str!("../../../../contracts/primitives/projection-input-wait.ts");
        let hash = rule
            .replace('\r', "")
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
        assert_eq!(hash, 0xf954_b25b_1737_0763, "{hash:#018x}");
        let recorded = "2026-12-01T10:00:00.000Z";
        let at = 1_796_119_200_000;
        for (now, waits) in [
            // Recorded by a clock ahead of this one.
            (at - 60_000, true),
            (at, true),
            (at + 900_000, true),
            (at + 900_001, false),
        ] {
            assert_eq!(within_wait(recorded, now), waits, "{now}");
        }
        assert!(!within_wait("infinity", at));
        assert!(!input_may_follow("2020-01-01T00:00:00.000Z"));
    }

    /// Each case's `Date.parse` from Node 24 (V8).
    #[test]
    fn parses_as_v8_does_or_refuses() {
        for (text, expected) in [
            ("2026-12-01 10:00:00+00", Parsed::Ms(1796119200000)),
            ("2026-12-01 10:00:00.123+00", Parsed::Ms(1796119200123)),
            ("2026-12-01 10:00:00.123456+00", Parsed::Ms(1796119200123)),
            ("2026-12-01 10:00:00.1239+00", Parsed::Ms(1796119200123)),
            ("2026-12-01 10:00:00.5+00", Parsed::Ms(1796119200500)),
            ("2026-12-01 10:00:00-06", Parsed::Ms(1796140800000)),
            ("2026-12-01 10:00:00+05:30", Parsed::Ms(1796099400000)),
            ("2026-12-01 10:00:00+0530", Parsed::Ms(1796099400000)),
            ("2026-12-01 10:00:00-00", Parsed::Ms(1796119200000)),
            ("2026-12-01 10:00:00+14", Parsed::Ms(1796068800000)),
            ("2026-12-01T10:00:00.123456Z", Parsed::Ms(1796119200123)),
            ("2026-12-01T10:00:00.1234567Z", Parsed::Ms(1796119200123)),
            ("2026-12-01T10:00:00Z", Parsed::Ms(1796119200000)),
            ("2026-12-01t10:00:00z", Parsed::Ms(1796119200000)),
            ("2026-12-01T10:00:00+14:00", Parsed::Ms(1796068800000)),
            ("2026-12-01T10:00:00-00:00", Parsed::Ms(1796119200000)),
            ("2024-02-29 10:00:00+00", Parsed::Ms(1709200800000)),
            ("2026-02-29 10:00:00+00", Parsed::Unknown),
            ("2026-12-01t10:00:00+05:30", Parsed::Ms(1796099400000)),
            ("2026-12-01T10:00:00.5+05:30", Parsed::Ms(1796099400500)),
            (
                "2026-12-01 10:00:00.123456789+00",
                Parsed::Ms(1796119200123),
            ),
            ("1970-01-01T00:00:00.000Z", Parsed::Ms(0)),
            ("", Parsed::NaN),
            ("  ", Parsed::NaN),
            ("infinity", Parsed::NaN),
            ("-infinity", Parsed::NaN),
            // V8 accepts these (rolling over, reading local time or through its
            // legacy parser); outside the evaluated subset, so refused.
            ("2026-02-30T10:00:00Z", Parsed::Unknown),
            ("2026-12-01T24:00:00Z", Parsed::Unknown),
            ("2026-12-01 10:00:00+24", Parsed::Unknown),
            ("0099-01-01 00:00:00+00", Parsed::Unknown),
            ("2026-12-01", Parsed::Unknown),
            ("2026-12-01T10:00:00", Parsed::Unknown),
            ("2026-12-01T10:00Z", Parsed::Unknown),
            ("2026-12-01 10:00:00 +00", Parsed::Unknown),
            ("2026-12-01T10:00:00.1234567891Z", Parsed::Unknown),
            // NaN in V8, refused here all the same.
            ("2026-12-01T10:00:00.Z", Parsed::Unknown),
            ("2026-12-01T10:00:60Z", Parsed::Unknown),
            (" 2026-12-01T10:00:00Z", Parsed::Unknown),
            ("now", Parsed::Unknown),
        ] {
            assert_eq!(parse(text), expected, "{text}");
        }
    }

    #[test]
    fn renders_and_adds_days_as_javascript_does() {
        assert_eq!(
            iso(1796119200123).as_deref(),
            Some("2026-12-01T10:00:00.123Z")
        );
        assert_eq!(iso(0).as_deref(), Some("1970-01-01T00:00:00.000Z"));
        assert_eq!(iso(-1).as_deref(), Some("1969-12-31T23:59:59.999Z"));
        assert_eq!(
            iso(253402300799999).as_deref(),
            Some("9999-12-31T23:59:59.999Z")
        );
        assert_eq!(iso(253402300800000), None);
        // 2024-03-01T10:00:00.000Z plus the 60-day review window.
        assert_eq!(
            iso(add_days(1709287200000, 60)).as_deref(),
            Some("2024-04-30T10:00:00.000Z")
        );
        for days in [-800_000, -1, 0, 59, 60, 365, 10_957, 2_932_896] {
            let (y, m, d) = civil_from_days(days);
            assert_eq!(days_from_civil(y, m, d), days);
        }
    }
}
