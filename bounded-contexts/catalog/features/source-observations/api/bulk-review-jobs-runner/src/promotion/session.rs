//! The hold a promotion has on its Item: every version it decided on is checked with each thing it
//! writes, and each key is bound to the Item in the append that writes the Item.
//! `promotion-target-exclusion.ts`.
use super::{
    By, Entry, Refusal, alike,
    binding::{self, Binding, Execution},
    discovery::Evidence,
    item::{self, Item, Written},
    source,
};
use serde_json::{Value, json};
use std::collections::HashMap;

/// What is written to a stream if it is still at this version. Without events, only the check.
#[derive(Debug, Clone, PartialEq)]
pub struct Write {
    pub stream: String,
    pub expected: usize,
    pub events: Vec<Written>,
}

/// `PromotionTargetPlan`
#[derive(Debug, Clone, Copy)]
pub struct Plan<'a> {
    pub item: &'a str,
    pub mode: &'a str,
    pub commands: &'a [Value],
    /// Without the name of its hash.
    pub fingerprint: &'a str,
}

/// `PromotionTargetSession`
#[derive(Debug, Clone)]
pub struct Session {
    pub target: String,
    pub evidence: Evidence,
    versions: HashMap<String, usize>,
    operation: String,
    /// The observation that is promoted by itself.
    observation: Option<String>,
    is_prepared: bool,
}

/// What a plan writes to its Item, and how much of it is there.
struct Begun {
    execution: Execution,
    /// How many of its commands the Item holds.
    completed: usize,
    /// Whether another try of it began before.
    is_resumed: bool,
}

impl Session {
    /// Takes hold of an Item of the evidence. Nothing is written for that.
    pub fn open(evidence: Evidence, target: String, operation: String) -> Result<Self, Refusal> {
        let selected = evidence.items.get(&target);
        let selected = selected.ok_or("promotion-target-undiscovered-target")?;
        if selected.id().is_some() && !selected.is_open() {
            return Err("promotion-target-inactive".into());
        }
        const ELSEWHERE: &str = "promotion-target-bound-elsewhere";
        for (id, item) in &evidence.items {
            if *id != target && evidence.owns(item)? {
                return Err(ELSEWHERE.into());
            }
        }
        for source in evidence.sources.values() {
            let recorded = source.revisions.iter().filter_map(|of| of.item.as_ref());
            let mut recorded = recorded.filter(|item| !item.is_empty());
            if recorded.any(|item| evidence.item(item).is_none()) {
                return Err("promotion-target-missing-recorded-target".into());
            }
            let mut located = evidence.located(source)?.into_iter();
            if located.any(|id| id != target && evidence.item(&id).is_some()) {
                return Err(ELSEWHERE.into());
            }
        }
        let mut bound = evidence.keys.keys().filter_map(|key| evidence.bound(key));
        if bound.any(|bound| bound.target != target) {
            return Err(ELSEWHERE.into());
        }
        let versions = evidence.histories.iter();
        let versions = versions.map(|(stream, history)| (stream.clone(), history.len()));
        Ok(Self {
            target,
            versions: versions.collect(),
            operation,
            observation: None,
            is_prepared: false,
            evidence,
        })
    }

    /// The same for the promotion of this observation by itself, whose name the events of its Item
    /// carry.
    pub fn of(self, observation: &str) -> Self {
        Self {
            observation: Some(observation.to_owned()),
            ..self
        }
    }

    /// `bindKeys`: what binds the keys that are not bound yet, and those of a binding that
    /// `binds_again`. It is stored with the Item, so a try that fails leaves no key bound to an
    /// Item that was never written.
    fn bind(
        &self,
        execution: Option<&Execution>,
        binds_again: impl Fn(&Binding) -> bool,
    ) -> Result<Vec<Write>, Refusal> {
        let mut writes = Vec::new();
        for (identity, key) in &self.evidence.keys {
            let mut write = self.write(key.stream()?, Vec::new())?;
            let previous = self.evidence.bound(identity);
            // An earlier release could bind a key as it was written, on a stream of that text.
            if write.expected > 0 && previous.is_some_and(|previous| !binds_again(previous)) {
                continue;
            }
            let execution = execution.or(previous.and_then(|of| of.execution.as_ref()));
            let (target, operation) = (&self.target, &self.operation);
            let generation = write.expected + 1;
            let event = binding::bound(key, target, operation, generation, execution);
            write.events.push(event);
            writes.push(write);
        }
        Ok(writes)
    }

    fn write(&self, stream: String, events: Vec<Written>) -> Result<Write, Refusal> {
        let expected = self.versions.get(&stream).copied();
        let expected = expected.ok_or("promotion-target-unfenced-write")?;
        Ok(Write {
            stream,
            expected,
            events,
        })
    }

    /// Adds a version that a decision rests on.
    pub fn guard(&mut self, stream: &str, version: usize) -> Result<(), Refusal> {
        is_material(stream)?;
        let known = self.versions.entry(stream.to_owned()).or_insert(version);
        let is_same = *known == version;
        let told = "promotion-target-material-version-changed";
        is_same.then_some(()).ok_or(told.into())
    }

    /// These and a check of every other version, in the order their streams are locked in.
    pub fn fenced(&self, writes: Vec<Write>) -> Result<Vec<Write>, Refusal> {
        self.fenced_beside(writes, None)
    }

    /// `fenced`, with a write to a stream that no version here is of.
    fn fenced_beside(
        &self,
        writes: Vec<Write>,
        beside: Option<Write>,
    ) -> Result<Vec<Write>, Refusal> {
        let mut all: HashMap<&str, Write> = HashMap::new();
        for (stream, version) in &self.versions {
            is_material(stream)?;
            let check = Write {
                stream: stream.clone(),
                expected: *version,
                events: Vec::new(),
            };
            all.insert(stream, check);
        }
        for write in writes {
            let known = self.versions.get_key_value(&write.stream);
            let known = known.filter(|(_, version)| **version == write.expected);
            let (stream, _) = known.ok_or("promotion-target-unfenced-write")?;
            all.insert(stream, write);
        }
        let mut all: Vec<Write> = all.into_values().chain(beside).collect();
        all.sort_by(|left, right| left.stream.encode_utf16().cmp(right.stream.encode_utf16()));
        Ok(all)
    }

    /// Once all of these are stored.
    pub fn stored(&mut self, writes: &[Write]) {
        for write in writes {
            let version = write.expected + write.events.len();
            self.versions.insert(write.stream.clone(), version);
        }
    }

    pub fn item_stream(&self) -> String {
        format!("{}{}", item::STREAM, self.target)
    }

    /// `preparePlan` with the Item's stream as it is now: how many of the commands it holds
    /// already, and the bindings that say what the others will write.
    pub fn prepare(
        &mut self,
        plan: Plan<'_>,
        history: &[Entry],
    ) -> Result<(usize, Vec<Write>), Refusal> {
        let begun = self.begun(plan, history)?;
        Ok((
            begun.completed,
            self.bind(Some(&begun.execution), |_| true)?,
        ))
    }

    /// `bindPlan`
    fn begun(&mut self, plan: Plan<'_>, history: &[Entry]) -> Result<Begun, Refusal> {
        if self.is_prepared || plan.item != self.target {
            return Err("promotion-target-plan-conflict".into());
        }
        let bindings = self.evidence.bindings.values().flatten();
        let previous: Vec<&Execution> = bindings.filter_map(|of| of.execution.as_ref()).collect();
        let (baseline, is_resumed) = baseline(plan, history, &previous)?;
        let item = Item::read(&history[..baseline])?;
        let batches = item.decide_all(plan.commands)?;
        let batches = batches.into_iter().map(|one| one.into_iter().collect());
        let execution = Execution::new(plan.fingerprint, baseline, batches.collect());
        let completed = completed(plan, &history[baseline..], &execution.batches);
        let completed = completed.ok_or("promotion-target-partial-command-or-unrelated-suffix")?;
        let poisoned = previous.iter().any(|previous| {
            previous.fingerprint == plan.fingerprint
                && previous.baseline == baseline
                && !alike(&previous.told["batches"], &execution.told["batches"])
        });
        if poisoned {
            return Err("promotion-target-poisoned-plan".into());
        }
        self.is_prepared = true;
        Ok(Begun {
            execution,
            completed,
            is_resumed,
        })
    }

    /// `applyPlan`: all that a plan made of this evidence still changes, which is stored in one append
    /// or not at all: the bindings of its keys, the Item's events, and those of the stream that keeps
    /// the plan. Bindings stored on their own would name a history that someone else can still add to,
    /// and then no later plan for the same keys is admitted.
    pub fn apply(&mut self, plan: Plan<'_>, keeper: Option<Write>) -> Result<Vec<Write>, Refusal> {
        let history = self.evidence.item_history(&self.target).to_vec();
        let Begun {
            execution,
            completed,
            is_resumed,
        } = self.begun(plan, &history)?;
        let left = execution.batches[completed..].iter().flatten().cloned();
        let mut events: Vec<Written> = left.collect();
        let is_new = plan.mode == "create";
        if let Some(observation) = &self.observation {
            // What is compared with a plan later, or goes on with one, is written whole.
            if keeper.is_none() && !is_resumed && !is_new {
                events = changes(&Item::read(&history)?, &history, events, observation)?;
            }
            let by = || By::Observation(observation.clone());
            events = events.into_iter().map(|event| event.by(by())).collect();
        }
        // An observation promoted by itself is marked after this append, so another try still has to
        // read from a binding what made the Item. A kept plan and a refresh are complete once stored.
        let mut writes = if is_new && keeper.is_none() {
            self.bind(Some(&execution), |previous| previous.execution.is_none())?
        } else {
            self.bind(None, |_| false)?
        };
        writes.push(self.write(self.item_stream(), events)?);
        self.fenced_beside(writes, keeper)
    }

    /// `append`: these events of the Item as it was found, and the keys that are not bound yet.
    pub fn append(&self, events: Vec<Written>) -> Result<Vec<Write>, Refusal> {
        let mut writes = self.bind(None, |_| false)?;
        writes.push(self.write(self.item_stream(), events)?);
        self.fenced(writes)
    }

    /// What one command of the plan writes to the Item as it is now.
    pub fn command(&self, command: &Value, history: &[Entry]) -> Result<Vec<Write>, Refusal> {
        if !self.is_prepared {
            return Err("promotion-target-plan-not-bound".into());
        }
        let events = Item::read(history)?.decide(command)?;
        Ok(vec![Write {
            stream: self.item_stream(),
            expected: history.len(),
            events: events.into_iter().collect(),
        }])
    }
}

/// `changesOf`: what changes the Item, or says again what another writer said last. A candidate
/// corrects only a value it wrote last, so this observation takes over those it repeats. The address
/// and the sizes of a picture stay together, because an address alone counts as an operator's.
fn changes(
    item: &Item,
    history: &[Entry],
    events: Vec<Written>,
    observation: &str,
) -> Result<Vec<Written>, Refusal> {
    let last: HashMap<String, Option<&By>> = history
        .iter()
        .map(|entry| (part(&entry.kind, &entry.payload), entry.by.as_ref()))
        .collect();
    let is_own = |by: &Option<&By>| matches!(by, Some(By::Observation(id)) if id == observation);
    let mut now = item.clone();
    let mut told = Vec::new();
    for event in events {
        let before = now.told.clone();
        now.follow(&event)?;
        let writer = last.get(&part(&event.kind, &event.payload));
        let is_needed = writer.is_some_and(|by| !is_own(by)) || !alike(&before, &now.told);
        told.push((event, is_needed));
    }
    let is_picture = |event: &Written| [item::IMAGES_SET, item::ASSETS_SET].contains(&&*event.kind);
    let mut needed = told.iter().filter(|(_, is_needed)| *is_needed);
    let has_picture = needed.any(|(event, _)| is_picture(event));
    told.retain(|(event, is_needed)| *is_needed || (has_picture && is_picture(event)));
    Ok(told.into_iter().map(|(event, _)| event).collect())
}

/// `writtenPart`: one field, category or reference, or the only value of its kind. An Item is made
/// with the texts that a revision replaces.
fn part(kind: &str, payload: &Value) -> String {
    let kind = match kind {
        item::CREATED => item::REVISED,
        kind => kind,
    };
    let of = |member| payload.get(member);
    let named = ["fieldId", "categoryId", "providerKey", "externalKey"].map(of);
    json!([kind, named]).to_string()
}

/// After which of the Item's events this plan began, and whether another try of it did before and
/// did not end.
fn baseline(
    plan: Plan<'_>,
    history: &[Entry],
    previous: &[&Execution],
) -> Result<(usize, bool), Refusal> {
    let is_new = plan.mode == "create";
    let mut is_resumed = false;
    let mut baseline = if is_new { 0 } else { history.len() };
    for one in previous {
        let suffix = history.get(one.baseline..);
        let suffix = suffix.ok_or("promotion-target-invalid-execution-baseline")?;
        let expected: Vec<&Written> = one.expected().collect();
        let is_complete = one.is_complete(history);
        let is_own = one.fingerprint == plan.fingerprint;
        if is_complete && is_new && is_own {
            baseline = one.baseline;
        } else if !is_complete || (is_own && suffix.len() == expected.len()) {
            let is_begun = suffix.len() <= expected.len()
                && expected.iter().zip(suffix).all(|(one, held)| one.is(held));
            if !is_own || !is_begun {
                return Err("promotion-target-resume-conflict".into());
            }
            baseline = one.baseline;
            is_resumed = true;
        }
    }
    Ok((baseline, is_resumed))
}

/// How many commands these events are what they wrote, if they are.
fn completed(plan: Plan<'_>, suffix: &[Entry], batches: &[Vec<Written>]) -> Option<usize> {
    let mut completed = suffix.is_empty().then_some(0);
    let mut expected: Vec<&Written> = Vec::new();
    let begins = |expected: &[&Written]| {
        suffix.len() >= expected.len()
            && expected.iter().zip(suffix).all(|(one, held)| one.is(held))
    };
    for (at, batch) in batches.iter().enumerate() {
        expected.extend(batch);
        if suffix.len() == expected.len() && begins(&expected) {
            completed = Some(at + 1);
        }
    }
    if plan.mode == "create" && begins(&expected) {
        completed = Some(batches.len());
    }
    completed
}

/// `promotionMaterialCategory`
fn is_material(stream: &str) -> Result<(), Refusal> {
    let known = [
        source::STREAM,
        item::STREAM,
        super::keys::STREAM,
        "catalog.reference-type-",
        "catalog.reference-record-",
    ];
    let is_known = known.iter().any(|prefix| stream.starts_with(prefix));
    let told = || Refusal::plain(format!("promotion-target-outside-material-set:{stream}"));
    is_known.then_some(()).ok_or_else(told)
}
