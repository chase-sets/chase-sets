//! What a seller's extension says became of the work of one reservation (`ClaimedSubjectOutcome` and
//! `settleClaimedMember`), once it was read. Reading it is its caller's.
use crate::bound::{Fence, RECHECK, kept};
use serde_json::Value;

/// The reason of a claim whose Staged inventory already showed what was wanted.
pub const SATISFIED: &str = "staged-satisfied";
const SESSION: &str = "staged-session";
const MINUTE_MS: i64 = 60_000;
const DAY_MINUTES: i64 = 1_440;
/// How many times in a row a hold is counted.
const LONGEST_STREAK: i64 = 12;

/// A whole report of a reservation.
#[derive(Debug, Clone, PartialEq)]
pub struct Report {
    pub reservation: String,
    /// The outcomes as they were sent, each number as JavaScript writes it.
    pub outcomes: Value,
    pub listings: Vec<Listing>,
    pub exports: Vec<Export>,
    pub write_backs: Vec<WriteBack>,
    /// How its run ended, of changes that were uploaded together.
    pub run: Option<RunEnd>,
}

/// How an extension says its run ended (`ConnectorRunSettlement`), as the last state it was told of knows it.
#[derive(Debug, Clone, PartialEq)]
pub struct RunEnd {
    pub run: String,
    pub revision: i64,
    pub from: String,
    pub to: String,
    /// What was found in the Staged inventory after the upload, and on sale after the move. Each is well-formed.
    pub staged: Option<Value>,
    pub live: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Listing {
    pub fence: Fence,
    pub end: End,
}

/// What became of a listing's change.
#[derive(Debug, Clone, PartialEq)]
pub enum End {
    /// The result the listing's link is told.
    Applied(Value),
    Rejected(String),
    Unknown,
    /// Nothing was sent, and why.
    Abandoned(String),
}

impl End {
    /// The Staged inventory said why nothing was sent. That holds for all the listings of a report.
    pub fn is_staged(&self) -> bool {
        matches!(self, Self::Abandoned(reason) if reason.starts_with("staged-"))
    }

    pub fn is_abandoned(&self) -> bool {
        matches!(self, Self::Abandoned(_))
    }
}

/// How reading a seller's Live inventory ended.
#[derive(Debug, Clone, PartialEq)]
pub struct Export {
    pub operation: String,
    pub attempt: String,
    pub generation: i64,
    pub export: String,
    pub digest: String,
    /// How many listings it had, of one that is complete.
    pub complete: Option<i64>,
    pub outcome: Value,
}

/// How marking an order shipped ended.
#[derive(Debug, Clone, PartialEq)]
pub struct WriteBack {
    pub operation: String,
    pub attempt: String,
    pub generation: i64,
    pub record: String,
    pub digest: String,
    pub outcome: Value,
}

/// Why a report is not taken. Nothing of it is kept then.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    Membership,
    Expired,
    Stale,
    /// What it says of its run is no proof of how that ended.
    Unproven,
}

impl Refused {
    /// The code of `OutboundSyncError`.
    pub fn code(self) -> &'static str {
        match self {
            Self::Membership => "reservation-membership-mismatch",
            Self::Expired => "reservation-expired",
            Self::Stale => "stale-fence",
            Self::Unproven => "invalid-input",
        }
    }
}

/// What came of a report.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Taken {
    /// It is settled, or was so before with the same words.
    Settled,
    Refused(Refused),
    /// It is for somebody else's run, or about a row nobody can read here. Nothing was changed.
    Elsewhere,
}

/// What a listing keeps of a claim that sent nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hold<'a> {
    /// What the Staged inventory said now.
    pub reason: Option<&'a str>,
    /// What it said before, where it says nothing now.
    pub kept: Option<&'a str>,
    pub streak: i64,
    pub wait_ms: i64,
}

impl<'a> Hold<'a> {
    /// Whether it has to be asked if the extension's sign-in came back meanwhile.
    pub fn asks_session(said: &str, last: Option<&str>) -> bool {
        last != Some(RECHECK) && said == SESSION
    }

    /// `has_recovered` is what was asked. A hold seen before the sign-in came back is over, and so is any told of a
    /// run that was refused for a higher quantity.
    pub fn of(said: &'a str, last: Option<&'a str>, held: i64, has_recovered: bool) -> Self {
        let has_recovered = has_recovered || last == Some(RECHECK);
        let reason = Some(said).filter(|said| !has_recovered && said.starts_with("staged-"));
        let streak = match reason {
            None => 0,
            Some(_) if last == reason => (held + 1).min(LONGEST_STREAK),
            Some(_) => 1,
        };
        let (first, longest) = match reason {
            Some("staged-overflow") => (DAY_MINUTES, 7 * DAY_MINUTES),
            Some("staged-unlinked" | SATISFIED) => (60, 360),
            _ => (5, 360),
        };
        let minutes = match streak {
            0 => 0,
            _ => longest.min(first << (streak - 1).clamp(0, LONGEST_STREAK)),
        };
        Self {
            reason,
            kept: match reason {
                None if !has_recovered => kept(last),
                _ => None,
            },
            streak,
            wait_ms: minutes * MINUTE_MS,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hold<'a>(said: &'a str, last: Option<&'a str>, held: i64) -> (Option<&'a str>, i64, i64) {
        let hold = Hold::of(said, last, held, false);
        assert_eq!(hold.kept, None);
        (hold.reason, hold.streak, hold.wait_ms / MINUTE_MS)
    }

    #[test]
    fn a_hold_is_looked_at_again_later_each_time() {
        let batch = Some("staged-batch");
        assert_eq!(hold("staged-batch", None, 0), (batch, 1, 5));
        assert_eq!(
            hold("staged-batch", Some("staged-absent"), 7),
            (batch, 1, 5)
        );
        for (held, streak, minutes) in [
            (1, 2, 10),
            (6, 7, 320),
            (7, 8, 360),
            (11, 12, 360),
            (12, 12, 360),
        ] {
            assert_eq!(hold("staged-batch", batch, held), (batch, streak, minutes));
        }
        let satisfied = Some(SATISFIED);
        assert_eq!(hold(SATISFIED, None, 0), (satisfied, 1, 60));
        assert_eq!(hold(SATISFIED, satisfied, 2), (satisfied, 3, 240));
        let overflow = Some("staged-overflow");
        assert_eq!(hold("staged-overflow", None, 0), (overflow, 1, 1_440));
        assert_eq!(hold("staged-overflow", overflow, 3), (overflow, 4, 10_080));
    }

    #[test]
    fn what_was_said_before_stays_where_nothing_is_said_now() {
        let hold = Hold::of("released", Some("staged-absent"), 3, false);
        assert_eq!(
            (hold.reason, hold.kept, hold.streak, hold.wait_ms),
            (None, Some("staged-absent"), 0, 0)
        );
        assert_eq!(
            Hold::of("released", Some("validation"), 3, false).kept,
            None
        );
        assert_eq!(Hold::of("released", None, 0, false).kept, None);
    }

    #[test]
    fn a_hold_from_before_the_sign_in_came_back_is_over() {
        assert!(Hold::asks_session(SESSION, None));
        assert!(!Hold::asks_session("staged-signIn", None));
        assert!(!Hold::asks_session(SESSION, Some(RECHECK)));
        for hold in [
            Hold::of(SESSION, Some(SESSION), 4, true),
            Hold::of("staged-batch", Some(RECHECK), 4, false),
            Hold::of("released", Some(RECHECK), 4, false),
        ] {
            assert_eq!(
                (hold.reason, hold.kept, hold.streak, hold.wait_ms),
                (None, None, 0, 0)
            );
        }
    }

    #[test]
    fn what_the_staged_inventory_said_is_told_by_its_name() {
        let abandoned = |reason: &str| End::Abandoned(reason.into());
        assert!(abandoned(SATISFIED).is_staged() && abandoned("staged-batch").is_staged());
        assert!(abandoned("released").is_abandoned() && !abandoned("released").is_staged());
        assert!(!End::Unknown.is_abandoned() && !End::Rejected("staged-batch".into()).is_staged());
    }
}
