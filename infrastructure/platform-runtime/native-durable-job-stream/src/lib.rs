//! Preserve the cursor and replay contract of existing durable job event streams.

mod history;
mod page;
mod pump;
mod replay;
mod stored_stream;

pub use history::{
    EventHistory, EventHistoryError, InvalidEventTable, ReadEventPage, StoredJobEvent,
};
pub use page::{PageOutcome, ReplayEvent};
pub use pump::{EventPageSource, FrameSink, JobEvent, JobSnapshot, StreamTiming, pump_events};
pub use replay::{Replay, ReplayDecision};
pub use stored_stream::{StoredEventStream, StoredEventStreamError, StoredEventStreamSession};

const MAX_SAFE_CURSOR: u64 = (1 << 53) - 1;

/// Use the normalized Last-Event-ID header, or the first decoded cursor query value.
/// A nonempty but invalid header takes precedence and resumes at the beginning.
pub fn resume_after(last_event_id: Option<&str>, first_query_cursor: Option<&str>) -> u64 {
    last_event_id
        .filter(|value| !value.is_empty())
        .or(first_query_cursor)
        .map_or(0, parse_cursor)
}

fn parse_cursor(value: &str) -> u64 {
    let direct = value.trim_matches(ecmascript_whitespace);
    let direct = match direct.get(..2) {
        Some("0x" | "0X") => digits(&direct[2..], 16),
        Some("0o" | "0O") => digits(&direct[2..], 8),
        Some("0b" | "0B") => digits(&direct[2..], 2),
        _ => direct.parse::<f64>().ok().and_then(|number| {
            (number > 0.0 && number <= MAX_SAFE_CURSOR as f64 && number.fract() == 0.0)
                .then_some(number as u64)
        }),
    };
    if let Some(sequence) = direct {
        return sequence;
    }

    // The incumbent's /(\d+)$/ scans the original string, not the trimmed one.
    let suffix_start = value
        .bytes()
        .rposition(|byte| !byte.is_ascii_digit())
        .map_or(0, |position| position + 1);
    digits(&value[suffix_start..], 10).unwrap_or(0)
}

fn digits(value: &str, radix: u32) -> Option<u64> {
    if value.starts_with('+') {
        return None;
    }
    u64::from_str_radix(value, radix)
        .ok()
        .filter(|&number| number > 0 && number <= MAX_SAFE_CURSOR)
}

fn ecmascript_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'..='\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_incumbent_resume_fixture() {
        for row in include_str!("../../durable-job-cursor-parity.txt").lines() {
            let mut fields = row.split('|');
            let (Some(label), Some(header), Some(query), Some(expected), None) = (
                fields.next(),
                fields.next(),
                fields.next(),
                fields.next(),
                fields.next(),
            ) else {
                panic!("malformed row: {row}");
            };
            assert_eq!(
                resume_after(Some(header), Some(query)),
                expected.parse::<u64>().unwrap(),
                "{label}"
            );
        }
        assert_eq!(resume_after(None, None), 0);
    }

    #[test]
    fn uses_ecmascript_whitespace_and_never_trims_the_suffix() {
        assert_eq!(parse_cursor("\u{feff}+42\u{00a0}"), 42);
        assert_eq!(parse_cursor("\u{0085}+42\u{0085}"), 0);
        assert_eq!(parse_cursor("job:12\n"), 0);
        assert_eq!(parse_cursor("job:12\u{2028}"), 0);
    }
}
