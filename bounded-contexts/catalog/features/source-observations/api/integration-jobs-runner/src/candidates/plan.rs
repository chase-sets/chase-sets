//! What an import does to the candidates of the scopes it touches, decided before anything of it is
//! written: the rest of `persistCatalogMergeCandidatesFromObservations`.
use super::{
    Proposed, Row,
    matching::{Finish, Finishes, Unplaced, fingerprint, id_for},
    references::References,
    stored::{Candidate, members, observation},
};
use chase_sets_catalog_api::decisions::compare;
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{
    alike, approval::is_sha256, facts::restates_finish, list, text,
};
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::Arc,
};

/// The most candidates that one transaction changes. Every other append of Catalog may wait for it
/// from its first stream until it commits: 4 seconds for these, with 2 ms added to each question.
pub const TOGETHER: usize = 125;

/// The candidates that were read, in the order they were asked for.
#[derive(Debug, Default)]
pub struct Loaded {
    order: Vec<String>,
    held: HashMap<String, Candidate>,
}

impl Loaded {
    pub fn add(&mut self, id: String, candidate: Candidate) {
        if self.held.insert(id.clone(), candidate).is_none() {
            self.order.push(id);
        }
    }

    pub fn of(&self, id: &str) -> Option<&Candidate> {
        self.held.get(id)
    }

    fn all(&self) -> impl Iterator<Item = (&str, &Candidate)> {
        self.order.iter().map(|id| (id.as_str(), &self.held[id]))
    }

    /// Those that were created, with what they say.
    fn created(&self) -> impl Iterator<Item = (&str, &Candidate, &Value)> {
        { self.all() }.filter_map(|(id, of)| Some((id, of, &**of.held()?.1)))
    }

    /// The candidates of these scopes that nobody decided for good.
    pub fn open(&self, scopes: &HashSet<String>) -> Vec<&str> {
        let created = self.created();
        let open = created.filter(|(_, of, held)| !of.is_decided() && is_of(held, scopes));
        open.map(|(id, ..)| id).collect()
    }

    /// `heldReviewedFinishes`: TCGdex can state another finish for a card it already described: the
    /// printed one, once it is known. Its candidate would then get a new identity, which a reviewed
    /// one cannot take. That one keeps its decision and its finish, and the rest of the set goes on.
    pub fn held_finishes(&self, scopes: &HashSet<String>, rows: &HashMap<String, Row>) -> Finishes {
        let mut finishes = Finishes::new();
        for (id, held, snapshot) in self.created() {
            if !is_of(snapshot, scopes) || !held.carries_review() {
                continue;
            }
            let identity = &snapshot["identity"];
            let cards = members(snapshot).iter().filter(|member| {
                text(member, "providerKey") == Some("tcgdex")
                    && observation(member)
                        .and_then(|id| rows.get(id))
                        .is_some_and(|row| restates_finish(identity, &row.normalized))
            });
            let cards: Vec<&str> = cards.filter_map(observation).collect();
            if cards.is_empty() {
                continue;
            }
            let all = members(snapshot).iter().filter_map(observation);
            let finish = Finish {
                candidate: id.to_owned(),
                variant: identity["variantKey"].clone(),
                members: Arc::new(all.map(str::to_owned).collect()),
            };
            finishes.extend(
                cards
                    .iter()
                    .map(|card| ((*card).to_owned(), finish.clone())),
            );
        }
        finishes
    }
}

pub fn scope_of(snapshot: &Value) -> &str {
    text(&snapshot["identity"], "scopeRecordId").unwrap_or_default()
}

fn is_of(snapshot: &Value, scopes: &HashSet<String>) -> bool {
    scopes.contains(scope_of(snapshot))
}

fn fingerprint_of(snapshot: &Value) -> &str {
    text(snapshot, "identityFingerprint").unwrap_or_default()
}

/// `MATCHER_IDENTITY_FINGERPRINT`
fn is_matchers(fingerprint: &str) -> bool {
    fingerprint.strip_prefix("sha256:").is_some_and(is_sha256)
}

/// A member of a reviewed candidate, by the candidate and the observation.
type Seen = (String, String);

/// What the revisions said that a reviewer saw of each member. None for one that cannot be shown.
pub type Evidence = HashMap<Seen, Option<Vec<Arc<Value>>>>;

/// Why there is no plan yet.
#[derive(Debug, PartialEq)]
pub enum Stop {
    /// These members of these candidates have to be read first.
    Unread(Vec<(String, Value)>),
    /// The import is refused, in these words.
    Refused(String),
}

impl From<String> for Stop {
    fn from(words: String) -> Self {
        Self::Refused(words)
    }
}

/// One event of a candidate, decided on the version it was read at.
#[derive(Debug, Clone, PartialEq)]
pub struct Write {
    pub id: String,
    pub version: i64,
    pub kind: &'static str,
    pub event: Value,
}

/// `ReviewedCatalogItemReferenceRefresh`
#[derive(Debug, Clone, PartialEq)]
pub struct Refresh {
    pub item: String,
    pub references: References,
}

#[derive(Debug, Default, PartialEq)]
pub struct Plan {
    /// Candidates that hand members over and those that take them. Each of these is written at
    /// once, or not at all.
    pub together: Vec<Vec<Write>>,
    pub apart: Vec<Write>,
    /// How many reviewed candidates were kept though what a provider says changed.
    pub changed: usize,
    pub refreshes: Vec<Refresh>,
    /// New references of approved candidates that are not applied yet.
    pub pending: usize,
}

/// What a plan is made of.
pub struct Import<'a> {
    pub loaded: &'a Loaded,
    pub scopes: &'a HashSet<String>,
    /// Every observation that takes part, by its id.
    pub rows: &'a HashMap<String, Row>,
    pub evidence: &'a Evidence,
    /// The finishes the candidates were matched with.
    pub finishes: &'a Finishes,
    pub now: &'a str,
}

impl Import<'_> {
    pub fn plan(&self, batch: Vec<Proposed>) -> Result<Plan, Stop> {
        let batch = self.continue_unnamed(batch)?;
        let batch = self.continue_established(batch)?;
        let mut plan = Plan::default();
        let (batch, mut kept) = self.keep_decided(batch, &mut plan)?;
        let (batch, superseded) = self.rekeyed(batch, &mut kept)?;
        self.refuse_transfers(&batch, &kept)?;
        self.refuse_leftovers(&batch, &superseded)?;

        let unloaded = "Catalog Merge Candidate refresh could not load its authoritative stream; import failed closed.";
        let loaded = |id: &str| self.loaded.of(id).ok_or(unloaded.to_owned());
        let handed = self.handed_over(&batch);
        let mut places: HashMap<&str, usize> = HashMap::new();
        let mut add = |id: &str, version, (kind, event)| {
            let write = Write {
                id: id.to_owned(),
                version,
                kind,
                event,
            };
            let Some(first) = handed.get(id) else {
                plan.apart.push(write);
                return;
            };
            let place = *places.entry(first).or_insert_with(|| {
                plan.together.push(Vec::new());
                plan.together.len() - 1
            });
            plan.together[place].push(write);
        };
        for one in &batch {
            let held = loaded(&one.id)?;
            if kept.contains(&one.id) {
                continue;
            }
            if let Some(written) = held.refreshed(one, self.now)? {
                add(&one.id, held.version, written);
            }
        }
        for (id, successors) in &superseded {
            let held = loaded(id)?;
            add(id, held.version, held.superseded(successors, self.now)?);
        }
        let most = plan.together.iter().map(Vec::len).max().unwrap_or_default();
        if most > TOGETHER {
            let words = format!(
                "This import would hand Source Observations over between {most} Catalog Merge Candidates at once, and at most {TOGETHER} can change together; import failed closed."
            );
            return Err(words.into());
        }
        Ok(plan)
    }

    /// `continueUnnamedCandidates`: a sealed product recorded before its name was part of its
    /// identity keeps that identity while its candidate still holds one product.
    fn continue_unnamed(&self, batch: Vec<Proposed>) -> Result<Vec<Proposed>, String> {
        let owners = owners(&batch);
        let mut held: HashMap<&str, Vec<&Value>> = HashMap::new();
        for (_, _, snapshot) in self.loaded.created() {
            if !members(snapshot).is_empty() {
                held.entry(fingerprint_of(snapshot))
                    .or_default()
                    .push(snapshot);
            }
        }
        let continued = batch.iter().map(|one| {
            let unnamed = fingerprint(&one.snapshot["identity"], None);
            let own = fingerprint_of(&one.snapshot);
            if own == unnamed {
                return one.clone();
            }
            let held = held.get(unnamed.as_str()).map_or(&[][..], Vec::as_slice);
            let of = held
                .iter()
                .flat_map(|held| members(held))
                .filter_map(observation);
            let of: HashSet<&str> = of.filter_map(|id| owners.get(id).copied()).collect();
            let is_same = match of.len() {
                0 => held.iter().any(|held| {
                    let name = text(&held["proposedCatalogItemFacts"], "name");
                    name.is_some_and(|name| fingerprint(&held["identity"], Some(name)) == own)
                }),
                1 => of.contains(one.id.as_str()),
                _ => false,
            };
            if !is_same {
                return one.clone();
            }
            let mut snapshot = one.snapshot.clone();
            Arc::make_mut(&mut snapshot)["identityFingerprint"] = unnamed.as_str().into();
            Proposed {
                id: id_for(&unnamed),
                snapshot,
            }
        });
        let continued = continued.collect();
        unique_in_order(continued)
    }

    /// `continueEstablishedCandidateStreams`: a candidate that took a new identity over is found
    /// by it.
    fn continue_established(&self, batch: Vec<Proposed>) -> Result<Vec<Proposed>, String> {
        let mut streams: HashMap<&str, &str> = HashMap::new();
        let mut continued: HashMap<&str, &str> = HashMap::new();
        for (id, _, snapshot) in self.loaded.created() {
            let own = fingerprint_of(snapshot);
            let is_moved = !members(snapshot).is_empty()
                && is_of(snapshot, self.scopes)
                && is_matchers(own)
                && id_for(own) != id;
            if !is_moved {
                continue;
            }
            if let Some(other) = streams.insert(own, id) {
                return Err(format!(
                    "Catalog Merge Candidates {other} and {id} both continue one re-keyed identity; a supported review transition is needed before this import can continue; import failed closed."
                ));
            }
            continued.insert(id, own);
        }
        if streams.is_empty() {
            return Ok(batch);
        }
        let mut routed = Vec::with_capacity(batch.len());
        for mut one in batch {
            let own = fingerprint_of(&one.snapshot);
            let there = self.loaded.of(&one.id);
            if let Some(established) = streams.get(own) {
                if there.is_some_and(|there| there.id.is_some() && !there.members().is_empty()) {
                    return Err(format!(
                        "Catalog Merge Candidates {established} and {} both hold one identity; a supported review transition is needed before this import can continue; import failed closed.",
                        one.id
                    ));
                }
                one.id = (*established).to_owned();
            } else if continued
                .get(one.id.as_str())
                .is_some_and(|held| *held != own)
            {
                let status = there.map_or("", |there| &there.status);
                return Err(format!(
                    "Catalog Merge Candidate {} ({status}) continues a re-keyed identity, so this import cannot give its stream to another identity's Source Observations; a supported review transition is needed; import failed closed.",
                    one.id
                ));
            }
            routed.push(one);
        }
        unique_in_order(routed)
    }

    /// The part that `preserveTerminalProviderReplays` asks for: a reviewed candidate whose own
    /// members came again stays as it was decided, and so does one whose card TCGdex states in
    /// another finish. Those are the ones returned too.
    fn keep_decided(
        &self,
        mut batch: Vec<Proposed>,
        plan: &mut Plan,
    ) -> Result<(Vec<Proposed>, HashSet<String>), Stop> {
        let (mut kept, mut unread) = (HashSet::new(), Vec::new());
        let holders = self.finishes.values().map(|held| held.candidate.as_str());
        let holders: HashSet<&str> = holders.collect();
        for one in &mut batch {
            let is_held = holders.contains(one.id.as_str());
            let held = self.loaded.of(&one.id);
            let Some(held) = held.filter(|held| is_held || held.is_decided()) else {
                continue;
            };
            let Some((id, reviewed)) = held.held() else {
                continue;
            };
            let replay = match self.replay(id, reviewed, &one.snapshot) {
                Err(Stop::Unread(more)) => {
                    unread.extend(more);
                    continue;
                }
                replay => replay?,
            };
            let Some(added) = replay else { continue };
            kept.insert(one.id.clone());
            plan.changed += usize::from(added.is_some());
            let added = added.unwrap_or_default();
            let references = References::of(held, &one.snapshot, self.rows, is_held, added);
            match &held.applied {
                Some(item) if !references.is_none() => plan.refreshes.push(Refresh {
                    item: item.clone(),
                    references,
                }),
                Some(_) => {}
                None => plan.pending += references.waiting(),
            }
            one.snapshot = reviewed.clone();
        }
        match unread.is_empty() {
            true => Ok((batch, kept)),
            false => Err(Stop::Unread(unread)),
        }
    }

    /// `terminalProviderReplay`: None unless it is one. With the references that may be linked, if
    /// what its members say changed.
    fn replay(
        &self,
        id: &str,
        reviewed: &Value,
        incoming: &Value,
    ) -> Result<Option<Option<Vec<Value>>>, Stop> {
        if fingerprint_of(reviewed) != fingerprint_of(incoming) {
            return Ok(None);
        }
        let of = |member: &'_ Value, name: &str| text(member, name).map(str::to_owned);
        let ids: HashSet<_> = members(incoming).iter().filter_map(observation).collect();
        let providers: HashSet<_> = { members(incoming).iter() }
            .map(|member| of(member, "providerKey"))
            .collect();
        let is_dropped = |member: &Value| {
            let is_there = observation(member).is_some_and(|id| ids.contains(id));
            providers.contains(&of(member, "providerKey")) && !is_there
        };
        if members(reviewed).iter().any(is_dropped) {
            return Ok(None);
        }
        let seen = by_observation(reviewed);
        let mut asked = Vec::new();
        for member in members(incoming) {
            let id = observation(member).unwrap_or_default();
            let (Some(prior), Some(row)) = (seen.get(id), self.rows.get(id)) else {
                return Ok(None);
            };
            let same = [
                "providerKey",
                "externalKey",
                "sourceProfileKey",
                "sourceProfileVersion",
            ];
            if same.iter().any(|name| prior.get(name) != member.get(name)) {
                return Ok(None);
            }
            asked.push((*prior, row));
        }
        let read = self.read(id, asked.iter().map(|(prior, _)| *prior))?;
        let mut is_changed = false;
        for ((_, row), said) in asked.iter().zip(read) {
            let Some(said) = said else { return Ok(None) };
            is_changed |= said.iter().any(|said| !alike(said, &row.normalized));
        }
        if !is_changed {
            return Ok(Some(None));
        }
        Ok(Some(Some(self.added(id, reviewed, incoming)?)))
    }

    /// `additiveExternalCatalogItemReferences`
    fn added(&self, id: &str, reviewed: &Value, incoming: &Value) -> Result<Vec<Value>, Stop> {
        let key = |of: &Value| {
            let said = |member| Some(js::trim(text(of, member)?).to_lowercase());
            Some(format!("{}:{}", said("providerKey")?, said("externalKey")?))
        };
        let proposed = |of: &'_ Value| list(of, "proposedExternalCatalogItemReferences").to_vec();
        let mut known: HashSet<String> = proposed(reviewed).iter().filter_map(key).collect();
        for said in self
            .read(id, members(reviewed).iter())?
            .into_iter()
            .flatten()
        {
            let told = said
                .iter()
                .flat_map(|said| list(said, "externalCatalogItemReferences"));
            known.extend(told.filter_map(key));
        }
        let incoming = proposed(incoming);
        let sent: HashSet<String> = incoming.iter().filter_map(key).collect();
        if !known.is_subset(&sent) {
            return Ok(Vec::new());
        }
        let is_new = |of: &Value| key(of).is_some_and(|key| !known.contains(&key));
        Ok(incoming.into_iter().filter(is_new).collect())
    }

    /// What the reviewer of a candidate saw of these members of it.
    fn read<'a>(
        &self,
        id: &str,
        of: impl Iterator<Item = &'a Value> + Clone,
    ) -> Result<Vec<Option<&[Arc<Value>]>>, Stop> {
        let seen = |member: &Value| {
            let observation = observation(member).unwrap_or_default();
            self.evidence.get(&(id.to_owned(), observation.to_owned()))
        };
        let unread = of.clone().filter(|member| seen(member).is_none());
        let unread: Vec<_> = unread
            .map(|member| (id.to_owned(), member.clone()))
            .collect();
        if !unread.is_empty() {
            return Err(Stop::Unread(unread));
        }
        Ok(of.map(|member| seen(member)?.as_deref()).collect())
    }

    /// `resolveRekeyedPredecessors`: what becomes of the candidates whose observations have
    /// another identity now. With the candidates that take the place of each superseded one.
    #[expect(
        clippy::type_complexity,
        reason = "what goes on is named by its caller"
    )]
    fn rekeyed(
        &self,
        batch: Vec<Proposed>,
        kept: &mut HashSet<String>,
    ) -> Result<(Vec<Proposed>, BTreeMap<String, Vec<String>>), Stop> {
        let ids: HashSet<&str> = batch.iter().map(|one| one.id.as_str()).collect();
        let owners = owners(&batch);
        let mut sorted: Vec<_> = self.loaded.created().collect();
        sorted.sort_by_key(|(id, ..)| *id);
        let mut predecessors = Vec::new();
        for (id, held, snapshot) in sorted {
            let is_asked = !members(snapshot).is_empty()
                && is_of(snapshot, self.scopes)
                && is_matchers(fingerprint_of(snapshot));
            if !is_asked {
                continue;
            }
            let (mut into, mut is_stranded) = (BTreeSet::new(), false);
            for observation in members(snapshot).iter().filter_map(observation) {
                match owners.get(observation) {
                    Some(owner) if *owner != id => {
                        into.insert(*owner);
                    }
                    Some(_) => {}
                    None => is_stranded |= self.rows.contains_key(observation),
                }
            }
            if ids.contains(id) {
                if !into.is_empty() && held.carries_review() {
                    return Err(would_rekey(id, held, into).into());
                }
            } else if !is_stranded && !into.is_empty() {
                predecessors.push((id, held, snapshot, into));
            }
        }

        let mut claims: HashMap<&str, usize> = HashMap::new();
        for (.., into) in &predecessors {
            if let (1, Some(sole)) = (into.len(), into.first()) {
                *claims.entry(sole).or_default() += 1;
            }
        }
        let mut streams: HashMap<&str, &str> = HashMap::new();
        let mut superseded = Vec::new();
        for (id, held, snapshot, into) in predecessors {
            let is_new = |id: &str| self.loaded.of(id).is_some_and(|of| of.id.is_none());
            let sole = into.first().filter(|_| into.len() == 1).copied();
            let sole = sole.filter(|sole| claims[sole] == 1 && is_new(sole));
            if held.carries_review() {
                // Only its identity may have moved. Anything else is for a reviewer to see.
                let takes = sole.and_then(|sole| batch.iter().find(|one| one.id == sole));
                let takes = takes.filter(|one| are_same(snapshot, &one.snapshot));
                let Some(takes) = takes.filter(|_| self.is_as_seen(snapshot)) else {
                    return Err(would_rekey(id, held, into).into());
                };
                if !self.only_adds(id, snapshot)? {
                    return Err(would_rekey(id, held, into).into());
                }
                streams.insert(&takes.id, id);
                kept.insert(id.to_owned());
                continue;
            }
            if let Some(sole) = sole {
                streams.insert(sole, id);
                continue;
            }
            let decided = into.iter().find_map(|into| {
                let of = self.loaded.of(into).filter(|of| of.is_decided())?;
                (!kept.contains(*into)).then_some((into, of))
            });
            if let Some((into, of)) = decided {
                let words = format!(
                    "Catalog Merge Candidate {id} re-keys into reviewed candidate {into} ({}) with changed facts; a supported review transition is needed; import failed closed.",
                    of.status
                );
                return Err(words.into());
            }
            superseded.push((id, into));
        }

        let superseded = superseded.into_iter().map(|(id, into)| {
            let into = into.into_iter().map(|id| *streams.get(id).unwrap_or(&id));
            let into: BTreeSet<&str> = into.collect();
            (id.to_owned(), into.into_iter().map(str::to_owned).collect())
        });
        let superseded = superseded.collect();
        let routed = batch.iter().map(|one| {
            let Some(id) = streams.get(one.id.as_str()) else {
                return one.clone();
            };
            let reviewed = self.loaded.of(id).filter(|_| kept.contains(*id));
            let reviewed = reviewed.and_then(|of| of.snapshot.as_ref());
            Proposed {
                id: (*id).to_owned(),
                snapshot: reviewed.unwrap_or(&one.snapshot).clone(),
            }
        });
        let routed = unique_in_order(routed.collect())?;
        Ok((routed, superseded))
    }

    /// Whether each member's record is still the one its reviewer saw.
    fn is_as_seen(&self, reviewed: &Value) -> bool {
        members(reviewed).iter().all(|member| {
            let row = observation(member).and_then(|id| self.rows.get(id));
            row.is_some_and(|row| text(member, "sourceRecordHash") == Some(&row.hash))
        })
    }

    /// The rest of `keepsReviewedProviderEvidence`
    fn only_adds(&self, id: &str, reviewed: &Value) -> Result<bool, Stop> {
        let read = self.read(id, members(reviewed).iter())?;
        Ok(members(reviewed).iter().zip(read).all(|(member, said)| {
            let row = observation(member).and_then(|id| self.rows.get(id));
            let Some((said, row)) = said.zip(row) else {
                return false;
            };
            said.iter().all(|said| adds(said, &row.normalized))
        }))
    }

    /// `refuseTransfersIntoReviewedCandidates`
    fn refuse_transfers(&self, batch: &[Proposed], kept: &HashSet<String>) -> Result<(), String> {
        let mut holders: HashMap<&str, &str> = HashMap::new();
        for (id, _, snapshot) in self.loaded.created() {
            let held = members(snapshot).iter().filter_map(observation);
            holders.extend(held.map(|observation| (observation, id)));
        }
        for one in batch {
            let to = self.loaded.of(&one.id).filter(|_| !kept.contains(&one.id));
            let Some((to, (id, snapshot))) = to.and_then(|to| Some((to, to.held()?))) else {
                continue;
            };
            let held: HashSet<_> = members(snapshot).iter().filter_map(observation).collect();
            let moved = members(&one.snapshot).iter().filter_map(observation);
            let moved = moved.filter(|of| !held.contains(of)).filter_map(|of| {
                let holder = holders.get(of).filter(|holder| **holder != id)?;
                Some((of, *holder))
            });
            let moved: BTreeMap<&str, &str> = moved.collect();
            if moved.is_empty() || !to.refuses_members() {
                continue;
            }
            let observations: Vec<&str> = moved.keys().copied().collect();
            let from: BTreeSet<&str> = moved.values().copied().collect();
            let from: Vec<&str> = from.into_iter().collect();
            return Err(format!(
                "Catalog Merge Candidate {id} ({}) carries review state, and this import would move Source Observations {} into it from {}. A supported review transition is needed before this import can continue; import failed closed.",
                to.status,
                observations.join(", "),
                from.join(", ")
            ));
        }
        Ok(())
    }

    /// Refuses to leave a candidate with observations it should not have, or an observation in
    /// two.
    fn refuse_leftovers(
        &self,
        batch: &[Proposed],
        superseded: &BTreeMap<String, Vec<String>>,
    ) -> Result<(), String> {
        let ids: HashSet<&str> = batch.iter().map(|one| one.id.as_str()).collect();
        let is_left = |id: &str| !ids.contains(id) && !superseded.contains_key(id);
        for id in self.loaded.open(self.scopes) {
            let held = &self.loaded.held[id];
            if is_left(id) && !held.members().is_empty() {
                return Err(format!(
                    "Catalog Merge Candidate refresh would leave an existing candidate stale after re-keying: {id} ({}) keeps Source Observations this import no longer places in it; import failed closed.",
                    held.status
                ));
            }
        }
        let untouched = self.loaded.created().filter(|(id, ..)| is_left(id));
        let untouched = untouched.map(|(id, _, snapshot)| (id, snapshot));
        let all = batch.iter().map(|one| (one.id.as_str(), &*one.snapshot));
        let mut owners: HashMap<&str, &str> = HashMap::new();
        for (id, snapshot) in all.chain(untouched) {
            for of in members(snapshot).iter().filter_map(observation) {
                let owner = owners.insert(of, id).filter(|owner| *owner != id);
                let Some(owner) = owner else { continue };
                let holder = self.loaded.of(owner).filter(|holder| holder.id.is_some());
                let holder = holder.map_or("new", |holder| &holder.status);
                return Err(format!(
                    "Catalog Merge Candidate refresh would place an observation in multiple candidates: {of} is held by {owner} ({holder}) and {id}. A supported review transition is needed; import failed closed."
                ));
            }
        }
        Ok(())
    }

    /// `membershipTransferCandidateIds`, each with one that stands for all it has to change with.
    fn handed_over(&self, batch: &[Proposed]) -> HashMap<String, String> {
        let owners = owners(batch);
        let mut pairs = Vec::new();
        for (id, _, snapshot) in self.loaded.created() {
            for of in members(snapshot).iter().filter_map(observation) {
                if let Some(owner) = owners.get(of).filter(|owner| **owner != id) {
                    pairs.push((id, *owner));
                }
            }
        }
        connected(&pairs)
    }
}

/// Those that these pairs connect, directly or through others, each with the same one of them.
fn connected(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    let mut beside: HashMap<&str, Vec<&str>> = HashMap::new();
    for (one, other) in pairs {
        beside.entry(one).or_default().push(other);
        beside.entry(other).or_default().push(one);
    }
    let mut found = HashMap::new();
    for (first, _) in pairs {
        let mut open = vec![*first];
        while let Some(one) = open.pop() {
            if !found.contains_key(one) {
                found.insert(one.to_owned(), (*first).to_owned());
                open.extend(&beside[one]);
            }
        }
    }
    found
}

/// Which candidate each observation is placed in.
fn owners(batch: &[Proposed]) -> HashMap<&str, &str> {
    let owners = batch.iter().flat_map(|one| {
        let of = members(&one.snapshot).iter().filter_map(observation);
        of.map(|observation| (observation, one.id.as_str()))
    });
    owners.collect()
}

fn by_observation(snapshot: &Value) -> HashMap<&str, &Value> {
    let members = members(snapshot).iter();
    members
        .filter_map(|member| Some((observation(member)?, member)))
        .collect()
}

/// `sameSourceObservations`
fn are_same(reviewed: &Value, incoming: &Value) -> bool {
    let seen = by_observation(reviewed);
    let is_same = |member: &Value| {
        let prior = observation(member).and_then(|id| seen.get(id));
        prior.is_some_and(|prior| {
            let same = ["providerKey", "externalKey", "sourceRecordHash"];
            same.iter().all(|name| prior.get(name) == member.get(name))
        })
    };
    members(reviewed).len() == members(incoming).len() && members(incoming).iter().all(is_same)
}

/// `onlyAddsEvidence`
fn adds(reviewed: &Value, next: &Value) -> bool {
    match (reviewed, next) {
        (Value::Object(reviewed), Value::Object(next)) => reviewed
            .iter()
            .all(|(name, value)| next.get(name).is_some_and(|next| adds(value, next))),
        (Value::Object(_), _) => false,
        _ => alike(reviewed, next),
    }
}

/// `reviewedCandidateRekeyed`
fn would_rekey(id: &str, held: &Candidate, into: BTreeSet<&str>) -> String {
    let into: Vec<&str> = into.into_iter().collect();
    format!(
        "Catalog Merge Candidate {id} ({}) carries review state, and this import re-keys its Source Observations into {}, which would leave it stale after re-keying. A supported review transition is needed before this import can continue; import failed closed.",
        held.status,
        into.join(", ")
    )
}

/// `assertUniqueCandidateIds`, and the order of a batch.
fn unique_in_order(mut batch: Vec<Proposed>) -> Result<Vec<Proposed>, String> {
    let mut seen = HashSet::new();
    if let Some(twice) = batch.iter().find(|one| !seen.insert(one.id.as_str())) {
        return Err(format!(
            "Catalog Merge Candidate {} would receive two identities in one import; a supported review transition is needed; import failed closed.",
            twice.id
        ));
    }
    batch.sort_by(|left, right| compare(&left.id, &right.id));
    Ok(batch)
}

/// What became of the references that reviewed candidates' Items lacked.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Linked {
    pub linked: usize,
    pub already: usize,
    pub refused: usize,
}

/// `withoutMergeCandidateReason`, of so many products that were imported.
pub fn without(of: usize, unplaced: &HashMap<String, Unplaced>) -> Option<String> {
    let causes = [
        (
            Unplaced::Unmapped,
            "matches no accepted scope mapping",
            "match no accepted scope mapping",
        ),
        (
            Unplaced::Ambiguous,
            "matches more than one Catalog scope",
            "match more than one Catalog scope",
        ),
        (Unplaced::Nameless, "has no language", "have no language"),
        (
            Unplaced::Held,
            "has a finish that a reviewed card already holds",
            "have a finish that a reviewed card already holds",
        ),
    ];
    let causes = causes.iter().filter_map(|(why, one, several)| {
        match unplaced.values().filter(|found| *found == why).count() {
            0 => None,
            1 => Some(format!("1 {one}")),
            count => Some(format!("{count} {several}")),
        }
    });
    let causes: Vec<String> = causes.collect();
    (!causes.is_empty()).then(|| {
        format!(
            "{} of {of} imported products got no merge candidate: {}.",
            unplaced.len(),
            causes.join("; ")
        )
    })
}

/// `reviewedEvidenceChangedReason`
pub fn reason(changed: usize, of: Linked, pending: usize) -> Option<String> {
    let counted = |count: usize, one: &str, several: &str| match count {
        1 => format!("1 {one}"),
        count => format!("{count} {several}"),
    };
    if changed == 0 {
        return None;
    }
    let kept = counted(
        changed,
        "reviewed Catalog Merge Candidate kept its decision",
        "reviewed Catalog Merge Candidates kept their decisions",
    );
    if (of.linked, pending, of.refused) == (0, 0, 0) {
        return Some(format!(
            "{kept} although provider evidence changed. No reviewed Catalog Item facts or identity were rewritten; non-additive evidence remains preserved under the reviewed decision."
        ));
    }
    let details = [
        (
            of.linked,
            "additive external Catalog Item reference was linked to its promoted Catalog Item",
            "additive external Catalog Item references were linked to promoted Catalog Items",
        ),
        (
            of.already,
            "external Catalog Item reference was already linked to its promoted Catalog Item",
            "external Catalog Item references were already linked to promoted Catalog Items",
        ),
        (
            pending,
            "new external Catalog Item reference will be linked on the next import after its candidate promotion is applied",
            "new external Catalog Item references will be linked on the next import after their candidate promotions are applied",
        ),
        (
            of.refused,
            "external Catalog Item reference could not be linked because its Catalog Item cannot be modified",
            "external Catalog Item references could not be linked because their Catalog Items cannot be modified",
        ),
    ];
    let details = details.iter().filter(|(count, ..)| *count > 0);
    let details: Vec<String> = details
        .map(|(count, one, several)| counted(*count, one, several))
        .collect();
    Some(format!(
        "{kept} although provider evidence changed. {}; reviewed Catalog Item facts and identity were not rewritten.",
        details.join("; ")
    ))
}
