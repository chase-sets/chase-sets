//! Instants as the incumbent handles them: `toISOString` text, whole
//! milliseconds, read back with `Date.parse`.
use chase_sets_projection_runner::postgres::Error;
use chrono::{DateTime, SecondsFormat, Utc};

/// The process clock, as `new Date().toISOString()`.
pub fn now() -> Result<String, Error> {
    iso(Utc::now().timestamp_millis())
}

/// `new Date(ms).toISOString()`. Years outside 0 to 9999 are refused, since
/// the incumbent writes them with a sign.
pub fn iso(ms: i64) -> Result<String, Error> {
    let at = DateTime::<Utc>::from_timestamp_millis(ms).ok_or(Error::State)?;
    let text = at.to_rfc3339_opts(SecondsFormat::Millis, true);
    (text.len() == 24).then_some(text).ok_or(Error::State)
}

/// `Date.parse` of an instant this lane or node-postgres wrote: the 24
/// characters `toISOString` gives. Anything else is refused.
pub fn millis(text: &str) -> Result<i64, Error> {
    if text.len() != 24 || !text.ends_with('Z') {
        return Err(Error::State);
    }
    let at = DateTime::parse_from_rfc3339(text).map_err(|_| Error::State)?;
    let ms = at.timestamp_millis();
    (iso(ms)? == text).then_some(ms).ok_or(Error::State)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instants_round_trip_as_javascript_writes_them() {
        assert_eq!(millis("1970-01-01T00:00:00.000Z"), Ok(0));
        assert_eq!(
            iso(1_700_000_000_123).as_deref(),
            Ok("2023-11-14T22:13:20.123Z")
        );
        assert_eq!(millis("2023-11-14T22:13:20.123Z"), Ok(1_700_000_000_123));
        assert_eq!(millis("2023-11-14T22:13:20Z"), Err(Error::State));
        assert_eq!(millis("2023-11-14T22:13:20.123+00:00"), Err(Error::State));
        assert_eq!(millis("2023-02-30T00:00:00.000Z"), Err(Error::State));
    }
}
