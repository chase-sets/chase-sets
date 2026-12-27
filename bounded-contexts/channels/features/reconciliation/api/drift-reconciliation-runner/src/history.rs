//! What the events of a connection's runs, and those of a seller's answers to
//! its differences, add up to.
use crate::{
    Invalid, age,
    generation::{self, Changes, Generation, Member},
    is_digest,
};
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_projection_runner::{js, time};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub const DUE: &str = "channels.channel-reconciliation.due";
pub const STARTED: &str = "channels.channel-reconciliation.started";
pub const CHANGED: &str = "channels.channel-reconciliation.drift-changed";
pub const FINISHED: &str = "channels.channel-reconciliation.finished";
const ACCEPTED: &str = "channels.channel-drift.accepted";
const REQUESTED: &str = "channels.channel-drift.repush-requested";
pub const ENQUEUED: &str = "channels.channel-drift.repush-enqueued";
/// The longest name of an operation, in characters.
const OPERATION: usize = 512;
/// `EVENT_STORE_MAX_PAYLOAD_BYTES`.
pub(crate) const PAYLOAD: usize = 64 * 1024;
/// `DRIFT_CHANGES_MAX_BYTES`: what one event holds of a run's changes, beside the
/// fields that name the run.
pub(crate) const CHANGES: usize = PAYLOAD - 1_024;

/// One stored event.
#[derive(Clone, Debug)]
pub struct Event {
    pub version: i64,
    pub kind: String,
    pub payload: Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    Idle,
    Due,
    Running,
    Completed,
    BoundedUnknown,
    Held,
}

/// `ChannelReconciliationCounts`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Counts {
    pub listings_reconciled: u64,
    pub in_sync: u64,
    pub repairable: u64,
    pub foreign_edit: u64,
    pub structural: u64,
    pub source_unavailable: u64,
    pub repairs_enqueued: u64,
    pub repairs_succeeded: u64,
    pub missed_sale_gaps: u64,
}

/// A connection's newest run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Run {
    pub version: i64,
    pub generation: i64,
    pub state: State,
    pub fingerprint: Option<String>,
    /// Until when nobody else may take it, in milliseconds since the epoch.
    pub lease: Option<i64>,
    pub policy: i64,
    pub drift: Option<Generation>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Due {
    cadence_policy_revision: i64,
    connection_id: String,
    due_at: String,
    generation: i64,
    run_fingerprint: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Started {
    cadence_policy_revision: i64,
    connection_id: String,
    generation: i64,
    lease_expires_at: String,
    run_fingerprint: String,
    started_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Changed {
    connection_id: String,
    generation: i64,
    members: Vec<Member>,
    removed: Vec<String>,
    run_fingerprint: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Finished {
    clean: bool,
    completed_at: String,
    connection_id: String,
    #[serde(rename = "counts")]
    _counts: Counts,
    #[serde(default, deserialize_with = "given")]
    drift_generation: Option<Value>,
    #[serde(default, deserialize_with = "given")]
    drift_summary: Option<Value>,
    generation: i64,
    run_fingerprint: String,
    state: State,
}

/// What the aggregate snapshot of a run holds.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Snapshot {
    #[serde(default)]
    drift_generation: Value,
    generation: i64,
    lease_expires_at: Value,
    policy_revision: i64,
    run_fingerprint: Value,
    state: State,
}

/// A member that may be missing, which is not the same as null.
fn given<'de, D: Deserializer<'de>, T: Deserialize<'de>>(from: D) -> Result<Option<T>, D::Error> {
    T::deserialize(from).map(Some)
}

/// `RUN_SNAPSHOT_SCHEMA_VERSION`.
pub const SNAPSHOT_SCHEMA: i32 = 1;

impl Default for Run {
    fn default() -> Self {
        Self {
            version: 0,
            generation: 0,
            state: State::Idle,
            fingerprint: None,
            lease: None,
            policy: 0,
            drift: None,
        }
    }
}

impl Run {
    /// `loadRunSnapshot`. None is a stored state that is not used, so the whole
    /// history is read instead.
    pub fn from_snapshot(connection: &str, version: i64, state: &Value) -> Option<Self> {
        let stored = Snapshot::deserialize(state).ok()?;
        let lease = match &stored.lease_expires_at {
            Value::Null => None,
            lease => Some(instant(lease.as_str()?)?),
        };
        let expected = (stored.generation > 0)
            .then(|| fingerprint(connection, stored.generation, stored.policy_revision));
        let sound = stored.generation >= 0
            && stored.policy_revision >= 0
            && (stored.state == State::Running) == lease.is_some()
            && stored.run_fingerprint == json!(expected);
        sound.then_some(Self {
            version,
            generation: stored.generation,
            state: stored.state,
            fingerprint: expected,
            lease,
            policy: stored.policy_revision,
            drift: Generation::read(&stored.drift_generation).ok()?,
        })
    }

    /// The state `saveRunSnapshot` stores. None is a lease past the year 9999.
    pub fn snapshot(&self) -> Option<Value> {
        let lease = match self.lease {
            None => None,
            Some(lease) => Some(time::iso(lease)?),
        };
        Some(json!({
            "generation": self.generation,
            "state": self.state,
            "runFingerprint": self.fingerprint,
            "leaseExpiresAt": lease,
            "policyRevision": self.policy,
            "driftGeneration": self.drift,
        }))
    }

    /// `loadRunHistory`: the run after `events`, which follow it.
    pub fn after(
        mut self,
        connection: &str,
        provider: &str,
        events: &[Event],
    ) -> Result<Self, Invalid> {
        // What the run changed in the differences before it, so far.
        let mut changed = None;
        for event in events {
            match event.kind.as_str() {
                DUE => self.due(connection, read(event)?),
                STARTED => self.started(connection, read(event)?),
                CHANGED => self.changed(connection, &mut changed, read(event)?),
                FINISHED => self.finished(connection, provider, changed.take(), read(event)?),
                _ => None,
            }
            .ok_or(Invalid)?;
            self.version = event.version;
        }
        Ok(self)
    }

    fn due(&mut self, connection: &str, due: Due) -> Option<()> {
        let next = self.generation + 1;
        let revision = due.cadence_policy_revision;
        instant(&due.due_at)?;
        let follows = !matches!(self.state, State::Running | State::Due)
            && due.connection_id == connection
            && due.generation == next
            && revision >= 0
            && due.run_fingerprint == fingerprint(connection, next, revision);
        follows.then(|| {
            self.generation = next;
            self.fingerprint = Some(due.run_fingerprint);
            self.lease = None;
            self.policy = revision;
            self.state = State::Due;
        })
    }

    fn started(&mut self, connection: &str, started: Started) -> Option<()> {
        let revision = started.cadence_policy_revision;
        let lease = instant(&started.lease_expires_at)?;
        let follows = self.state == State::Due
            && started.connection_id == connection
            && started.generation == self.generation
            && revision >= 0
            && started.run_fingerprint == fingerprint(connection, self.generation, revision)
            && lease > instant(&started.started_at)?;
        follows.then(|| {
            self.lease = Some(lease);
            self.state = State::Running;
        })
    }

    fn changed(
        &self,
        connection: &str,
        changed: &mut Option<Vec<Member>>,
        change: Changed,
    ) -> Option<()> {
        let follows = self.state == State::Running
            && change.connection_id == connection
            && change.generation == self.generation
            && Some(&change.run_fingerprint) == self.fingerprint.as_ref();
        let before = follows.then(|| changed.take().unwrap_or_else(|| self.members()))?;
        let changes = Changes {
            members: change.members,
            removed: change.removed,
        };
        *changed = Some(generation::apply(before, changes).ok()?);
        Some(())
    }

    fn members(&self) -> Vec<Member> {
        self.drift
            .as_ref()
            .map_or_else(Vec::new, |drift| drift.members.clone())
    }

    fn finished(
        &mut self,
        connection: &str,
        provider: &str,
        changed: Option<Vec<Member>>,
        finished: Finished,
    ) -> Option<()> {
        instant(&finished.completed_at)?;
        let ended = [State::Completed, State::BoundedUnknown, State::Held];
        let follows = self.state == State::Running
            && finished.connection_id == connection
            && finished.generation == self.generation
            && Some(&finished.run_fingerprint) == self.fingerprint.as_ref()
            && ended.contains(&finished.state);
        if !follows {
            return None;
        }
        // It says which differences it leaves, or that they are those it changed the
        // ones before it to. One that says neither leaves them as they were.
        let left = match (finished.drift_generation, finished.drift_summary) {
            (Some(drift), None) if changed.is_none() => Some(drift),
            (None, None) if changed.is_none() => None,
            (None, Some(Value::Object(mut drift))) => {
                let members = changed.unwrap_or_else(|| self.members());
                let members = generation::in_identity_order(members);
                drift.insert("members".to_owned(), json!(members));
                Some(Value::Object(drift))
            }
            _ => return None,
        };
        if let Some(drift) = &left {
            let next = Generation::read(drift).ok()?;
            // A TCGplayer run compares listings only, so it settles differences
            // without ever being clean, even while its connection is held.
            let settles = match provider {
                "tcgplayer" => finished.state != State::BoundedUnknown,
                _ => finished.clean && finished.state == State::Completed,
            };
            if !follows_drift(self.drift.as_ref(), next.as_ref(), self.generation, settles) {
                return None;
            }
            self.drift = next;
        }
        self.lease = None;
        self.state = finished.state;
        Some(())
    }
}

/// The events a run ends with, and the differences it leaves as its row and its
/// snapshot keep them.
pub struct Ending {
    pub events: Vec<(&'static str, Value)>,
    pub drift: Option<Generation>,
}

impl Ending {
    /// What `finishRun` records. A seller can have more differences than one event
    /// holds. Such a run records what it changed instead.
    pub fn of(
        connection: &str,
        run: &Run,
        state: State,
        counts: &Counts,
        completed_at: &str,
        drift: Option<Generation>,
    ) -> Self {
        let mut finished = json!({
            "connectionId": connection, "generation": run.generation,
            "runFingerprint": run.fingerprint, "state": state, "counts": counts,
            "clean": false, "completedAt": completed_at,
        });
        let mut whole = finished.clone();
        whole["driftGeneration"] = json!(drift);
        let fits = js::stringify(&whole).len() <= PAYLOAD;
        let mut drift = match drift {
            Some(drift) if !fits => drift,
            drift => {
                return Self {
                    events: vec![(FINISHED, whole)],
                    drift,
                };
            }
        };
        let before = run.drift.as_ref();
        let parts = generation::changes(before, &drift, CHANGES);
        let same = |before: &&Generation| {
            parts.is_empty()
                && before.generation == drift.generation
                && before.resolution == drift.resolution
        };
        if let Some(before) = before.filter(same) {
            return Self {
                events: vec![(FINISHED, finished)],
                drift: Some(before.clone()),
            };
        }
        finished["driftSummary"] = json!({
            "generation": drift.generation, "fingerprint": drift.fingerprint,
            "resolution": drift.resolution,
        });
        let changed = |part: Changes| {
            json!({
                "connectionId": connection, "generation": run.generation,
                "runFingerprint": run.fingerprint, "members": part.members,
                "removed": part.removed,
            })
        };
        let changed = parts.into_iter().map(|part| (CHANGED, changed(part)));
        let events = changed.chain([(FINISHED, finished)]).collect();
        drift.members = generation::in_identity_order(drift.members);
        Self {
            events,
            drift: Some(drift),
        }
    }
}

/// Whether a run of this generation can have left `next` of `previous`. `settles`
/// is one that may end differences.
fn follows_drift(
    previous: Option<&Generation>,
    next: Option<&Generation>,
    generation: i64,
    settles: bool,
) -> bool {
    let Some(next) = next else {
        return previous.is_none();
    };
    let last = previous.map_or(0, |previous| previous.generation);
    if next.generation > generation || !(last..=last + 1).contains(&next.generation) {
        return false;
    }
    if let Some(previous) = previous.filter(|previous| previous.generation == next.generation) {
        if previous.resolution.is_some() && previous != next {
            return false;
        }
        let before = previous.members.iter();
        let before: HashMap<&str, &Member> = before.map(|m| (m.identity.as_str(), m)).collect();
        let prior = |member: &Member| before.get(member.identity.as_str()).copied();
        // The exports can be compared with again. The same run may have found what
        // the seller answered.
        let renewed = before.contains_key(age::MEMBER)
            && next.members.len() + 1 == before.len()
            && next.members.iter().all(|member| {
                member.identity != age::MEMBER
                    && prior(member)
                        .is_some_and(|prior| member.kind == prior.kind && member.same_values(prior))
            });
        let kept = |member: &Member| {
            prior(member).is_some_and(|prior| {
                member.decision_revision == prior.decision_revision
                    && (member.recovery_requested || !prior.recovery_requested)
            })
        };
        if (next.fingerprint != previous.fingerprint && !renewed) || !next.members.iter().all(kept)
        {
            return false;
        }
    }
    let settled = previous.and_then(|previous| previous.resolution);
    next.resolution.is_none() || next.resolution == settled || settles
}

/// What a seller last decided of a listing's difference, as its row in
/// `channel_drift_decisions` has it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Decision {
    pub revision: i64,
    /// What the channel showed and what Chase Sets wanted when the seller chose to
    /// keep the channel's, and the run that had found it.
    pub observed: Option<String>,
    pub expected: Option<String>,
    pub found_by: Option<i64>,
    /// The seller chose Chase Sets' own, which is not sent yet.
    pub repush: bool,
    pub operation: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Decided {
    pub decision: Decision,
    /// The revision of the newest choice of Chase Sets' own values.
    pub requested: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Said {
    #[serde(default, deserialize_with = "given")]
    accepted_at_run_generation: Option<i64>,
    channel_listing_id: String,
    connection_id: String,
    expected_decision_revision: i64,
    #[serde(default, deserialize_with = "given")]
    expected_material_fingerprint: Option<String>,
    #[serde(default, deserialize_with = "given")]
    observed_fingerprint: Option<String>,
    operation_id: String,
}

impl Decided {
    /// `loadDecisionHistory` of a listing's whole stream.
    pub fn of(connection: &str, listing: &str, events: &[Event]) -> Result<Self, Invalid> {
        let mut decided = Self::default();
        let mut operations = HashSet::new();
        for event in events {
            decided
                .say(connection, listing, event, &mut operations)
                .ok_or(Invalid)?;
        }
        Ok(decided)
    }

    fn say(
        &mut self,
        connection: &str,
        listing: &str,
        event: &Event,
        operations: &mut HashSet<String>,
    ) -> Option<()> {
        let said: Said = read(event).ok()?;
        let operation = said.operation_id;
        let named = !operation.is_empty() && operation.chars().count() <= OPERATION;
        if event.version != self.decision.revision + 1
            || said.connection_id != connection
            || said.channel_listing_id != listing
            || said.expected_decision_revision != event.version - 1
            || !named
        {
            return None;
        }
        let values = (
            said.observed_fingerprint,
            said.expected_material_fingerprint,
            said.accepted_at_run_generation,
        );
        let decision = &mut self.decision;
        match (event.kind.as_str(), values) {
            (ACCEPTED, (Some(observed), Some(expected), Some(found_by)))
                if is_digest(&observed) && is_digest(&expected) && found_by >= 1 =>
            {
                *decision = Decision {
                    observed: Some(observed),
                    expected: Some(expected),
                    found_by: Some(found_by),
                    ..Decision::default()
                };
            }
            (REQUESTED, (None, None, None)) => {
                self.requested = event.version;
                *decision = Decision {
                    repush: true,
                    ..Decision::default()
                };
            }
            (ENQUEUED, (None, None, None))
                if decision.repush && decision.operation.as_ref() == Some(&operation) =>
            {
                decision.repush = false;
                decision.revision = event.version;
                return Some(());
            }
            _ => return None,
        }
        decision.revision = event.version;
        decision.operation = Some(operation.clone());
        operations.insert(operation).then_some(())
    }
}

/// The digest a run goes by.
pub fn fingerprint(connection: &str, generation: i64, policy: i64) -> String {
    sha256(&format!("{connection}\0{generation}\0{policy}"))
}

fn read<'e, T: Deserialize<'e>>(event: &'e Event) -> Result<T, Invalid> {
    T::deserialize(&event.payload).map_err(|_| Invalid)
}

/// An instant as `toISOString` writes it.
fn instant(text: &str) -> Option<i64> {
    match time::parse(text) {
        time::Parsed::Ms(at) if time::iso(at).as_deref() == Some(text) => Some(at),
        _ => None,
    }
}
