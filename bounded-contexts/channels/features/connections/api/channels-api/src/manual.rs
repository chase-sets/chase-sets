//! A sync by hand, for a seller who moves TCGplayer's files themselves: `manual-sync/api/route.ts` over its
//! `runtime.ts`. A file is what the seller sends. Nothing here asks TCGplayer for anything.

mod attempt;
pub mod bind;
pub mod compose;
mod composition;
mod download;
mod end;
mod ingest;
mod listings;
mod panel;
pub mod run;
mod sheet;
pub mod snapshot;
pub mod step;
mod verify;

pub use attempt::attempted;
use bind::Said;
#[cfg(test)]
pub use compose::{FRESH, LINKS, OUTSTANDING, SEQUENCE, dials};
#[cfg(test)]
pub use composition::PLACEHOLDER;
#[cfg(test)]
pub use download::{NEEDLESS, RECORD, REOPEN};
pub use end::Theirs;
pub use ingest::{LARGEST, ingest};
#[cfg(test)]
pub use listings::{PAUSED, STATUS};
pub use panel::Shown;
#[cfg(test)]
pub use panel::{ANY, CANDIDATE, ENDS, HOLDING, LATEST, PAUSE};
#[cfg(test)]
pub use run::RUN;
#[cfg(test)]
pub use sheet::{LIVE, STAGED};
#[cfg(test)]
pub use snapshot::{ENDED, HELD, LOCK, NEXT, PIN, PINNED, ROWS, SNAPSHOT};

use crate::{configuration::Which, connections, refused, safe};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{DbError, Pool, StoreError, room::changes_only_databases};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::Value;

const TCGPLAYER: &str = "tcgplayer";

/// `ManualSyncError`
const INVALID: Stop = Stop::Refused(StatusCode::BAD_REQUEST, "invalid-input");
const ACTION: Stop = Stop::Refused(StatusCode::BAD_REQUEST, "invalid-action");
const LARGE: Stop = Stop::Refused(StatusCode::PAYLOAD_TOO_LARGE, "export-too-large");
const RECORDS: Stop = Stop::Refused(StatusCode::BAD_REQUEST, "export-record-limit-exceeded");
const UNAVAILABLE: Stop = Stop::Refused(StatusCode::BAD_REQUEST, "manual-sync-unavailable");
const ABSENT: Stop = Stop::Refused(StatusCode::NOT_FOUND, "channel-connection-not-found");
/// `ChannelSyncRunError`
const STALE: Stop = Stop::Refused(StatusCode::CONFLICT, "stale-fence");
const UNPROVEN: Stop = Stop::Refused(StatusCode::CONFLICT, "staged-basis-unavailable");

/// Why a request does not come to what it asked for.
#[derive(Debug, PartialEq)]
pub enum Stop {
    Refused(StatusCode, &'static str),
    /// Somebody else changed the run first.
    Overtaken,
    /// The TypeScript API can say what this host cannot. Nothing was stored.
    Left,
    Failed(Failed),
}

impl Stop {
    /// `execute`
    fn answer(self) -> Result<Answer, Failed> {
        match self {
            Self::Refused(status, code) => Ok(refused(status, code)),
            Self::Overtaken => Ok(Answer::error(
                StatusCode::CONFLICT,
                "conflict",
                "Expected stream version does not match current version.",
            )),
            Self::Left => {
                changes_only_databases();
                Ok(Answer::relayed())
            }
            Self::Failed(failed) => Err(failed),
        }
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            error => Self::Failed(error.into()),
        }
    }
}

/// `authorize`: the connection, where the caller syncs it by hand.
async fn authorized(db: &Pool, which: Which<'_>) -> Result<Value, Stop> {
    let found = connections::projected(db, which.account, which.id).await?;
    let found = found.ok_or(ABSENT)?;
    let is_open = found["providerKey"] == TCGPLAYER && found["status"] == "active";
    is_open.then_some(found).ok_or(UNAVAILABLE)
}

/// `requiredText`: 1 to 512 UTF-16 units.
fn required(text: Option<&str>) -> Result<&str, Stop> {
    text.filter(|text| (1..=512).contains(&js::length(text)))
        .ok_or(INVALID)
}

/// `safeRevision`
fn revision(value: &Value) -> Result<i64, Stop> {
    let number = match value {
        Value::String(text) if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) => {
            text.parse().ok()
        }
        value => value.as_f64(),
    };
    let number = number.and_then(safe).filter(|number| *number >= 0);
    number.ok_or(INVALID)
}

/// `assertTimezoneInstant`: what `Date.parse` makes of a text that says its zone.
fn instant(text: &str) -> Result<i64, Stop> {
    let is_offset = |text: &[u8]| {
        matches!(text, [.., b'+' | b'-', a, b, b':', c, d]
            if [a, b, c, d].iter().all(|digit| digit.is_ascii_digit()))
    };
    match time::parse(text) {
        _ if !text.ends_with('Z') && !is_offset(text.as_bytes()) => Err(untimed()),
        Parsed::Ms(at) => Ok(at),
        Parsed::NaN => Err(untimed()),
        Parsed::Unknown => Err(Stop::Left),
    }
}

fn untimed() -> Stop {
    Failed("a time is none, or does not say its zone".into()).into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_revision_is_a_whole_number_also_as_a_text() {
        for (value, right) in [
            (json!(0), Some(0)),
            (json!(7.0), Some(7)),
            (json!("007"), Some(7)),
            (json!("9007199254740991"), Some(9_007_199_254_740_991)),
            (json!("9007199254740992"), None),
            (json!("9".repeat(400)), None),
            (json!(-1), None),
            (json!(1.5), None),
            (json!(""), None),
            (json!("+1"), None),
            (json!("1.0"), None),
            (json!(null), None),
            (json!([1]), None),
        ] {
            assert_eq!(revision(&value).ok(), right, "{value}");
        }
    }

    #[test]
    fn a_time_says_its_zone() {
        for (text, right) in [
            ("2026-07-01T10:00:00Z", Some(1_782_900_000_000)),
            ("2026-07-01T12:00:00.000+02:00", Some(1_782_900_000_000)),
        ] {
            assert_eq!(instant(text).ok(), right, "{text}");
        }
        for text in ["", "Z", "2026-07-01T10:00:00", "2026-07-01", "never+02:00"] {
            assert_ne!(instant(text).ok(), Some(1_782_900_000_000), "{text}");
            assert!(instant(text).is_err(), "{text}");
        }
        assert_eq!(instant("2026-07-01T10:00:00"), Err(untimed()));
        // Whether these are times is the TypeScript's to say.
        for text in ["2026-13-01T10:00:00Z", "Jul 1, 2026 10:00 GMT+00:00"] {
            assert_eq!(instant(text), Err(Stop::Left), "{text}");
        }
    }

    #[test]
    fn a_text_is_as_long_as_the_typescript_counts() {
        assert_eq!(required(Some("a")), Ok("a"));
        assert!(required(Some(&"\u{1f409}".repeat(256))).is_ok());
        for text in [None, Some(""), Some(&*"\u{1f409}a".repeat(256))] {
            assert_eq!(required(text), Err(INVALID));
        }
    }
}
