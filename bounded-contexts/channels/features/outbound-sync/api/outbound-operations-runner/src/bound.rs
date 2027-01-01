//! What becomes of a reservation whose claim ran out while a TCGplayer sync run
//! was bound to it: `assertExpiredBoundRunSettlement`, what
//! `deriveClaimedOperationOutcomes` says of the run's members, and
//! `assertChannelSyncRunSettlement` for a claim that lapsed without evidence.
//!
//! A run that never reached TCGplayer is abandoned. One that may have is
//! `application-unknown`. Everything the incumbent throws for is `None`, which
//! ends the pass with nothing written.
use chase_sets_channels_live_export_snapshot_runner::links::external;
use serde_json::{Value, json};
use std::collections::HashMap;

/// The states a run ends in (`channelSyncRunTerminalStates`).
const ENDED: [&str; 7] = [
    "applied",
    "validation-rejected",
    "application-unknown",
    "superseded",
    "stale-basis",
    "abandoned",
    "staged-applied",
];

/// The operation and the attempt a run's member, or an operation, was claimed for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fence {
    pub operation: String,
    pub attempt: String,
    pub generation: i64,
    /// The desired state's sequence.
    pub sequence: i64,
}

/// One member of a run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Member {
    pub fence: Fence,
    pub kind: String,
    /// The TCGplayer SKU, which only a refused member may lack.
    pub key: Option<String>,
    pub condition: Option<String>,
}

/// A run as it is stored. Instants are in milliseconds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    pub id: String,
    pub revision: i64,
    pub reservation: String,
    pub claimant: Claimant,
    pub lease_expires: i64,
    pub state: String,
    pub basis: String,
    pub uploaded: Option<i64>,
    /// Its one move to Live was recorded.
    pub moved: bool,
    /// What reading Live after the move proved: `Some(true)` that it applied.
    pub live: Option<bool>,
    /// It has the members it was recorded with.
    pub whole: bool,
    pub members: Vec<Member>,
}

/// Who claimed: `connector` or `manual`, and its id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Claimant {
    pub kind: String,
    pub id: String,
}

impl Claimant {
    /// `claimantFromRow`.
    pub fn of(kind: Option<&str>, id: Option<&str>) -> Option<Self> {
        let kind = kind.filter(|kind| ["connector", "manual"].contains(kind))?;
        let id = id.filter(|id| !id.is_empty())?;
        Some(Self {
            kind: kind.into(),
            id: id.into(),
        })
    }

    pub fn json(&self) -> Value {
        json!({ "claimantKind": self.kind, "claimantId": self.id })
    }
}

/// One operation of the reservation that is still in flight.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Held {
    pub fence: Fence,
    pub reservation: String,
    pub claimant: Claimant,
    pub until: i64,
}

/// What became of one member.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// TCGplayer already has what was wanted, as this listing.
    Applied(String),
    /// TCGplayer could not take it (`validation`).
    Refused,
    Unknown,
    /// Nothing was sent.
    Abandoned,
}

impl Outcome {
    /// The `outcome` of a `ClaimedOperationOutcome`.
    pub fn json(&self) -> Value {
        match self {
            Self::Applied(_) => json!({ "kind": "applied", "result": self.result() }),
            Self::Abandoned => json!({ "kind": "abandoned", "reason": "released" }),
            Self::Refused | Self::Unknown => self.result(),
        }
    }

    /// What the listing's link is told. An abandoned member's is told nothing.
    pub fn result(&self) -> Value {
        match self {
            Self::Applied(listing) => json!({ "kind": "succeeded", "externalListingId": listing }),
            Self::Refused => json!({ "kind": "rejected", "code": "validation" }),
            Self::Unknown | Self::Abandoned => json!({ "kind": "outcome-unknown" }),
        }
    }
}

/// How a bound reservation ends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Expiry {
    /// Its run had ended already. The incumbent leaves its operations as they are.
    Ended,
    /// Its run moves to this state, and its members end so, in the run's order.
    Settled {
        to: &'static str,
        outcomes: Vec<(Fence, Outcome)>,
    },
}

/// `recoverExpiredReservationsWithBoundRuns` for one run at `at`. `clock` is the
/// time when the run is settled, which the incumbent reads again there.
pub fn expire(run: &Run, held: &[Held], at: i64, clock: i64) -> Option<Expiry> {
    let submitted = ["awaiting-verification", "awaiting-live-verification"];
    let submitted = submitted.contains(&run.state.as_str());
    let ended = ENDED.contains(&run.state.as_str());
    let to = if submitted {
        "application-unknown"
    } else {
        "abandoned"
    };
    // A run that cannot say what became of its members is refused before it is
    // asked whether it ended.
    let outcomes = outcomes(run, if ended { &run.state } else { to })?;
    if ended {
        return Some(Expiry::Ended);
    }
    let whose = &held.first()?.claimant;
    let until = held.iter().map(|operation| operation.until).min()?;
    let uploaded = match run.uploaded {
        Some(uploaded) => submitted && uploaded <= until,
        None => !submitted,
    };
    let fits = !run.id.is_empty()
        && run.claimant == *whose
        && same_members(run, held, &outcomes)
        && until <= at
        && uploaded
        && lapses(run, submitted, clock);
    fits.then_some(Expiry::Settled { to, outcomes })
}

/// `deriveClaimedOperationOutcomes` of the run in `state`.
pub fn outcomes(run: &Run, state: &str) -> Option<Vec<(Fence, Outcome)>> {
    if !run.whole {
        return None;
    }
    let outcome = |member: &Member| {
        if member.kind == "refused" {
            return Some(Outcome::Refused);
        }
        let applied = || {
            Some(Outcome::Applied(external(
                member.key.as_deref()?,
                member.condition.as_deref(),
            )))
        };
        if run.basis == "connector-readback" {
            return match state {
                "applied" if run.live == Some(true) => applied(),
                "application-unknown" | "staged-applied" => Some(Outcome::Unknown),
                _ => None,
            };
        }
        if member.kind == "already-satisfied" {
            return applied();
        }
        match state {
            "applied" => applied(),
            "validation-rejected" => Some(Outcome::Refused),
            "application-unknown" => Some(Outcome::Unknown),
            "superseded" | "stale-basis" | "abandoned" => Some(Outcome::Abandoned),
            _ => None,
        }
    };
    let members = run.members.iter();
    members
        .map(|member| Some((member.fence.clone(), outcome(member)?)))
        .collect()
}

/// `assertBoundRunIdentity`: the run's members are the reservation's operations,
/// each on the attempt it was claimed for.
fn same_members(run: &Run, held: &[Held], outcomes: &[(Fence, Outcome)]) -> bool {
    let members: HashMap<&str, &Fence> = outcomes
        .iter()
        .map(|(fence, _)| (fence.operation.as_str(), fence))
        .collect();
    members.len() == outcomes.len()
        && outcomes.len() == held.len()
        && held.iter().all(|operation| {
            members.get(operation.fence.operation.as_str()) == Some(&&operation.fence)
                && operation.claimant == run.claimant
                && operation.reservation == run.reservation
        })
}

/// `assertChannelSyncRunSettlement` for a settlement without any evidence.
fn lapses(run: &Run, submitted: bool, clock: i64) -> bool {
    let expired = clock >= run.lease_expires;
    let connector = run.claimant.kind == "connector";
    if run.basis == "connector-readback" {
        // Only a move that has no answer yet leaves its run awaiting one.
        let moved = run.state != "awaiting-live-verification" || (run.moved && run.live.is_none());
        return connector && submitted && expired && moved;
    }
    let live = run.state == "awaiting-live-verification";
    !live && (!connector || !submitted || expired)
}

/// How many members a readback told of, and whether it found what was wanted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Found {
    pub is_applied: bool,
    pub members: i64,
}

/// `assertConnectorReadbackSettlement`: whether an extension's run may end as `to` on what it found in the Staged
/// inventory or, after its one move, on sale. Without a readback it may only end unknown, once its lease is over.
pub fn proves(
    run: &Run,
    to: &str,
    staged: Option<Found>,
    live: Option<Found>,
    has_lapsed: bool,
) -> bool {
    let counted = |counts: fn(&str) -> bool| {
        let members = run.members.iter();
        members.filter(|member| counts(&member.kind)).count() as i64
    };
    let lapses = has_lapsed && to == "application-unknown";
    let ends = |found: Found, applied: &str, members: i64| {
        let is = if found.is_applied {
            applied
        } else {
            "application-unknown"
        };
        found.members == members && to == is
    };
    let is_theirs = run.basis == "connector-readback"
        && run.claimant.kind == "connector"
        && run.uploaded.is_some()
        && run.whole;
    is_theirs
        && match (run.state.as_str(), staged, live) {
            ("awaiting-verification", None, None) => lapses,
            ("awaiting-verification", Some(staged), None) => {
                ends(staged, "staged-applied", counted(|kind| kind == "composed"))
            }
            ("awaiting-live-verification", None, live) if run.moved && run.live.is_none() => live
                .map_or(lapses, |live| {
                    ends(live, "applied", counted(|kind| kind != "refused"))
                }),
            _ => false,
        }
}

/// `raiseRecheckReason`: its run was refused for a higher quantity that has to wait.
pub const RECHECK: &str = "staged-raise-recheck";
/// `heldRaiseReason`: a higher quantity waits, and nothing is sent for it.
pub const RAISE_HELD: &str = "staged-raise-held";

/// The hold an abandoned listing keeps: what the seller's Staged inventory last
/// said of it, since a claim that lapsed says nothing about that. A higher quantity
/// that was refused is sorted out by the next claim, so nothing is kept of it.
pub fn kept(last: Option<&str>) -> Option<&str> {
    last.filter(|code| code.starts_with("staged-") && *code != RECHECK)
}

/// Whether what a person says of their run fits it: `assertBoundRunIdentity`,
/// `deriveClaimedOperationOutcomes` of the run in the state `to`, and
/// `assertChannelSyncRunSettlement` for a run of a file that a person imported.
/// None where the incumbent throws.
pub fn end(run: &Run, held: &[Held], to: &str) -> Option<()> {
    let by_hand = run.claimant.kind == "manual"
        && run.basis != "connector-readback"
        && !ENDED.contains(&run.state.as_str())
        && run.state != "awaiting-live-verification";
    let fits = by_hand && same_members(run, held, &outcomes(run, to)?);
    fits.then_some(())
}
