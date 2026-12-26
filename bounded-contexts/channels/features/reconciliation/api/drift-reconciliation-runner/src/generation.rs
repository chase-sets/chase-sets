//! What a connection's open differences are, kept from run to run: the drift
//! generation in its history and in its `channel_reconciliation_state` row.
use crate::{Invalid, SAFE_INTEGER, age, is_digest};
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_projection_runner::js;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// The open listing differences kept for the seller at once. The others are
/// counted, and take their turn as these close.
pub const LISTINGS_KEPT: usize = 5_000;
/// The member an older release kept of whether a channel's sales could be read.
const SALES: &str = "source:sales";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    ForeignEdit,
    Structural,
    Repairable,
    SourceUnavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Settlement {
    Open,
    Accepted,
    Recovered,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Resolution {
    HandledOnChannel,
    RecoveredAutomatically,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Member {
    pub identity: String,
    pub kind: Kind,
    #[serde(deserialize_with = "present")]
    pub expected_fingerprint: Option<String>,
    #[serde(deserialize_with = "present")]
    pub observed_fingerprint: Option<String>,
    pub settlement: Settlement,
    pub decision_revision: i64,
    pub recovery_requested: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Generation {
    pub generation: i64,
    pub fingerprint: String,
    pub members: Vec<Member>,
    #[serde(deserialize_with = "present")]
    pub resolution: Option<Resolution>,
}

/// A member that may be null but not missing.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(from: D) -> Result<Option<T>, D::Error> {
    Option::deserialize(from)
}

impl Member {
    /// A difference that is neither a listing's nor answered by the seller.
    pub fn plain(identity: String, kind: Kind, observed: Option<String>, open: bool) -> Self {
        Self {
            identity,
            kind,
            expected_fingerprint: None,
            observed_fingerprint: observed,
            settlement: match open {
                true => Settlement::Open,
                false => Settlement::Recovered,
            },
            decision_revision: 0,
            recovery_requested: false,
        }
    }

    pub fn open(&self) -> bool {
        self.settlement == Settlement::Open
    }

    /// The seller keeps what the channel shows.
    fn kept(&self) -> bool {
        self.kind == Kind::ForeignEdit
            && self.settlement == Settlement::Accepted
            && !self.recovery_requested
    }

    pub fn same_values(&self, other: &Self) -> bool {
        self.expected_fingerprint == other.expected_fingerprint
            && self.observed_fingerprint == other.observed_fingerprint
    }

    /// What `decodeDriftGenerationMember` asks beyond its shape.
    fn sound(&self) -> bool {
        let digests = [&self.expected_fingerprint, &self.observed_fingerprint];
        (1..=512).contains(&js::length(&self.identity))
            && (0..=SAFE_INTEGER).contains(&self.decision_revision)
            && digests
                .into_iter()
                .flatten()
                .all(|digest| is_digest(digest))
    }
}

impl Generation {
    /// `decodeRetainedDriftGeneration`. None is a connection that never had a
    /// difference.
    pub fn read(stored: &Value) -> Result<Option<Self>, Invalid> {
        let read = Option::<Self>::deserialize(stored).map_err(|_| Invalid)?;
        match read {
            Some(read) if !read.valid()? => Err(Invalid),
            read => Ok(read),
        }
    }

    fn valid(&self) -> Result<bool, Invalid> {
        let identities: HashSet<&str> = self.members.iter().map(|m| m.identity.as_str()).collect();
        let settled = match self.resolution {
            None => !self.members.is_empty(),
            Some(Resolution::RecoveredAutomatically) => !self.members.iter().any(Member::open),
            Some(Resolution::HandledOnChannel) => {
                !self.members.is_empty() && self.members.iter().all(Member::kept)
            }
        };
        Ok((1..=SAFE_INTEGER).contains(&self.generation)
            && self.members.iter().all(Member::sound)
            && identities.len() == self.members.len()
            && settled
            && self.fingerprint == fingerprint(self.generation, &self.members)?)
    }

    pub fn stored(&self) -> Value {
        json!(self)
    }
}

/// `retainDriftGeneration` of a run that compares listings only, as each does that
/// settles anything. `settled` is one that compared everything and left nothing
/// open.
pub fn retain(
    previous: Option<&Generation>,
    observed: &[Member],
    settled: bool,
) -> Result<Option<Generation>, Invalid> {
    let mut previous = previous.cloned();
    if let Some(previous) = &mut previous
        && previous
            .members
            .iter()
            .any(|member| member.identity == SALES)
    {
        previous.members.retain(|member| member.identity != SALES);
        previous.fingerprint = fingerprint(previous.generation, &previous.members)?;
    }
    let before = previous.iter().flat_map(|previous| &previous.members);
    let before: HashMap<&str, &Member> = before.map(|m| (m.identity.as_str(), m)).collect();
    let changed = |member: &&Member| {
        let prior = before.get(member.identity.as_str());
        prior.is_none_or(|prior| {
            prior.settlement == Settlement::Recovered || !prior.same_values(member)
        })
    };
    let open: Vec<&Member> = observed.iter().filter(|member| member.open()).collect();
    let over = previous
        .as_ref()
        .is_none_or(|previous| previous.resolution.is_some());
    if !open.is_empty() && (over || open.iter().any(changed)) {
        let generation = previous.map_or(0, |previous| previous.generation) + 1;
        let members: Vec<Member> = ordered(open)?.into_iter().cloned().collect();
        return Ok(Some(Generation {
            generation,
            fingerprint: fingerprint(generation, &members)?,
            members,
            resolution: None,
        }));
    }
    let mut kept = match previous {
        Some(previous) if !over => previous,
        previous => return Ok(previous),
    };
    let now: HashMap<&str, &Member> = observed.iter().map(|m| (m.identity.as_str(), m)).collect();
    for member in &mut kept.members {
        let Some(now) = now.get(member.identity.as_str()) else {
            if settled {
                member.settlement = Settlement::Recovered;
            }
            continue;
        };
        member.recovery_requested |= now.recovery_requested;
        member.settlement = match now.settlement {
            Settlement::Accepted if member.kind == Kind::ForeignEdit && member.same_values(now) => {
                Settlement::Accepted
            }
            Settlement::Recovered => Settlement::Recovered,
            _ => Settlement::Open,
        };
    }
    let aged = |member: &Member| {
        member.identity == age::MEMBER && member.settlement == Settlement::Recovered
    };
    kept.members.retain(|member| !aged(member));
    kept.fingerprint = fingerprint(kept.generation, &kept.members)?;
    if settled && !kept.members.iter().any(Member::open) {
        let handled = !kept.members.is_empty() && kept.members.iter().all(Member::kept);
        kept.resolution = Some(match handled {
            true => Resolution::HandledOnChannel,
            false => Resolution::RecoveredAutomatically,
        });
    }
    Ok(Some(kept))
}

/// Part of what a run changed in the differences it was handed. A run that changed
/// many records several of these.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Changes {
    pub members: Vec<Member>,
    pub removed: Vec<String>,
}

enum Change<'g> {
    Removed(&'g str),
    Set(&'g Member),
}

/// `driftMemberChanges`: what changed between two generations, in parts whose JSON
/// stays under `most` bytes each.
pub fn changes(previous: Option<&Generation>, next: &Generation, most: usize) -> Vec<Changes> {
    let before = || previous.into_iter().flat_map(|previous| &previous.members);
    let known: HashMap<&str, &Member> = before().map(|m| (m.identity.as_str(), m)).collect();
    let kept: HashSet<&str> = next.members.iter().map(|m| m.identity.as_str()).collect();
    let removed = before()
        .map(|member| member.identity.as_str())
        .filter(|identity| !kept.contains(identity))
        .map(Change::Removed);
    let set = next
        .members
        .iter()
        .filter(|member| known.get(member.identity.as_str()) != Some(member))
        .map(Change::Set);
    let mut parts: Vec<Changes> = Vec::new();
    let mut room = 0;
    for change in removed.chain(set) {
        let value = match change {
            Change::Removed(identity) => json!(identity),
            Change::Set(member) => json!(member),
        };
        let size = js::stringify(&value).len() + 1;
        if size > room {
            parts.push(Changes::default());
            room = most;
        }
        room = room.saturating_sub(size);
        match (parts.last_mut(), change) {
            (Some(part), Change::Removed(identity)) => part.removed.push(identity.to_owned()),
            (Some(part), Change::Set(member)) => part.members.push(member.clone()),
            (None, _) => {}
        }
    }
    parts
}

/// `applyDriftMemberChanges`: the members after one part of a run's changes.
pub fn apply(members: Vec<Member>, changes: Changes) -> Result<Vec<Member>, Invalid> {
    let named = |member: Member| (member.identity.clone(), member);
    let mut after: HashMap<String, Member> = members.into_iter().map(named).collect();
    for identity in &changes.removed {
        after.remove(identity).ok_or(Invalid)?;
    }
    if !changes.members.iter().all(Member::sound) {
        return Err(Invalid);
    }
    after.extend(changes.members.into_iter().map(named));
    Ok(in_identity_order(after.into_values().collect()))
}

/// `inIdentityOrder`: one order for members rebuilt from their changes, whatever
/// order they were recorded in.
pub fn in_identity_order(mut members: Vec<Member>) -> Vec<Member> {
    members.sort_by(|a, b| a.identity.encode_utf16().cmp(b.identity.encode_utf16()));
    members
}

/// `openListingDifferenceKeeper`: which open listing differences a run keeps.
/// Those the seller has already come first, then new ones while they fit.
pub struct Keeper<'g> {
    kept: HashSet<&'g str>,
    room: usize,
}

impl<'g> Keeper<'g> {
    pub fn new(previous: Option<&'g Generation>, limit: usize) -> Self {
        let members = previous.into_iter().flat_map(|previous| &previous.members);
        let listed = |m: &&Member| m.open() && m.identity.starts_with("listing:");
        let kept: HashSet<_> = members
            .filter(listed)
            .map(|m| m.identity.as_str())
            .collect();
        let room = limit.saturating_sub(kept.len());
        Self { kept, room }
    }

    pub fn keeps(&mut self, identity: &str) -> bool {
        if self.kept.contains(identity) {
            return true;
        }
        let fits = self.room > 0;
        self.room = self.room.saturating_sub(1);
        fits
    }
}

/// `generationFingerprint`: which differences it holds and of which values, not
/// what became of them.
fn fingerprint(generation: i64, members: &[Member]) -> Result<String, Invalid> {
    let members = ordered(members.iter().collect())?
        .into_iter()
        .map(|member| {
            json!([
                member.identity,
                member.kind,
                member.expected_fingerprint,
                member.observed_fingerprint
            ])
        });
    let members: Vec<Value> = members.collect();
    Ok(sha256(&js::stringify(&json!([generation, members]))))
}

/// By identity as `localeCompare` orders them.
fn ordered(members: Vec<&Member>) -> Result<Vec<&Member>, Invalid> {
    let place = |member: &Member| place(&member.identity).ok_or(Invalid);
    let placed = members
        .into_iter()
        .map(|member| Ok((place(member)?, member)));
    let mut placed: Vec<_> = placed.collect::<Result<_, Invalid>>()?;
    placed.sort_by(|(a, _), (b, _)| a.cmp(b));
    Ok(placed.into_iter().map(|(_, member)| member).collect())
}

/// The primary order of printable ASCII but its letters in ICU's root
/// collation, which Node's default `en-US` uses unchanged.
const PRIMARY: &[u8] = b" _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789";

/// Where a text stands in `localeCompare`'s order: by its characters, then lower
/// case before upper at the first letter that differs only in case. None beyond
/// printable ASCII, which no identity of a member has.
pub(crate) fn place(text: &str) -> Option<(Vec<usize>, Vec<bool>)> {
    let primary = |byte: u8| match byte.is_ascii_alphabetic() {
        true => Some(PRIMARY.len() + usize::from(byte.to_ascii_lowercase() - b'a')),
        false => PRIMARY.iter().position(|known| *known == byte),
    };
    let places = text.bytes().map(primary).collect::<Option<_>>()?;
    Some((
        places,
        text.bytes().map(|byte| byte.is_ascii_uppercase()).collect(),
    ))
}
