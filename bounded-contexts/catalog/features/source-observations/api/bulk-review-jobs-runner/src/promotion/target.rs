//! Which Item a candidate becomes or joins. `acquireCandidateTarget`.
use super::{
    Refusal,
    discovery::{Evidence, Reads},
    item::Item,
    keys::{self, Key, Pair},
    list, text,
};
use chase_sets_catalog_api::decisions::Blueprint;
use chase_sets_projection_runner::js;
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

/// Unchanged imports need no extra reads. A different target must keep every product the import knows.
pub async fn accepts<S: Reads>(
    store: &mut S,
    expected: Option<&str>,
    actual: Option<&str>,
) -> Result<bool, S::Error> {
    if expected == actual {
        return Ok(true);
    }
    let Some((from, to)) = expected.zip(actual) else {
        return Ok(false);
    };
    let read = |events: &[super::Entry]| {
        Blueprint::read(events.iter().map(|e| (e.kind.as_str(), &e.payload)))
    };
    let current = read(&store.stream(&format!("catalog.blueprint-{from}")).await?);
    let next = read(&store.stream(&format!("catalog.blueprint-{to}")).await?);
    Ok(current
        .zip(next)
        .is_some_and(|(a, b)| a.extension(&b, from, to).is_some()))
}

/// How many of the keys an Item holds its refusal names.
const NAMED: usize = 10;

/// What a target is looked for with.
#[derive(Debug, Clone, Copy)]
pub struct Wanted<'a> {
    pub candidate: &'a str,
    pub snapshot: &'a Value,
    /// The Item its plan names.
    pub bound: Option<&'a str>,
    /// Items that something else says are the same card.
    pub reuse: &'a [String],
    pub blueprint: &'a str,
}

impl Wanted<'_> {
    /// `candidateTargetKeys`
    pub fn keys(&self) -> Result<Vec<Key>, Refusal> {
        let members = list(self.snapshot, "membership").iter();
        let members = members.map(|of| {
            let id = text(of, "observationId").ok_or(keys::INVALID)?;
            Ok(Key::Member(id.to_owned()))
        });
        let of = |member, key: fn(Pair) -> Key| {
            let references = list(self.snapshot, member).iter();
            references.map(move |of| Ok(key(Pair::of(of).ok_or(keys::INVALID)?)))
        };
        members
            .chain(of("proposedExternalCatalogItemReferences", Key::Item))
            .chain(of("proposedExternalProductReferences", Key::Product))
            .collect()
    }

    /// The Items to look at besides those the keys lead to.
    pub fn targets(&self) -> Vec<String> {
        let mut targets = IndexSet::from([keys::candidate_target(self.candidate)]);
        targets.extend(self.bound.map(str::to_owned));
        targets.extend(self.reuse.iter().cloned());
        targets.into_iter().collect()
    }

    /// `selectTarget`
    pub async fn select<S: Reads>(
        &self,
        store: &mut S,
        evidence: &Evidence,
    ) -> Result<String, S::Error> {
        let owners = self.owners(evidence)?;
        if let Some(bound) = self.bound {
            let elsewhere = owners.iter().filter(|owner| *owner != bound);
            let elsewhere: Vec<&str> = elsewhere.map(String::as_str).collect();
            if !elsewhere.is_empty() {
                return Err(Refusal::refused("bound-elsewhere", &elsewhere.join(", ")).into());
            }
            return Ok(bound.to_owned());
        }
        if owners.len() > 1 {
            return Err(ambiguous(owners).into());
        }
        let Some(owner) = owners.into_iter().next() else {
            let own = keys::candidate_target(self.candidate);
            if evidence.item(&own).is_some() {
                return Err(Refusal::refused("unplanned-target-history", &own).into());
            }
            return Ok(self.unless_moved(evidence, own)?);
        };
        let item = &evidence.items[&owner];
        if !item.is_open() {
            return Err(Refusal::blocked("inactive-target", &owner).into());
        }
        let is_one = accepts(store, Some(self.blueprint), item.blueprint()).await?;
        if !is_one || !same_language(item, self.language()) {
            let detail = self.incompatible(evidence, &owner, item)?;
            return Err(Refusal::blocked("incompatible-target", &detail).into());
        }
        Ok(self.unless_moved(evidence, owner)?)
    }

    fn language(&self) -> &str {
        text(&self.snapshot["identity"], "languageCode").unwrap_or_default()
    }

    /// `refuseMovedReference`: an operator has to take an id off the Item that had it before its
    /// provider gave it to this card.
    fn unless_moved(&self, evidence: &Evidence, target: String) -> Result<String, Refusal> {
        let mut holders = IndexSet::new();
        for of in list(self.snapshot, "proposedExternalCatalogItemReferences") {
            let key = Key::Item(Pair::of(of).ok_or(keys::INVALID)?);
            let shared = evidence.shared.get(&key.identity()?);
            if let Some(shared) = shared.filter(|shared| !shared.current) {
                holders.extend(shared.holders.iter().cloned());
            }
        }
        holders.shift_remove(&target);
        if holders.is_empty() {
            return Ok(target);
        }
        holders.insert(target);
        Err(ambiguous(holders))
    }

    /// `completeTargetOwners`
    fn owners(&self, evidence: &Evidence) -> Result<IndexSet<String>, Refusal> {
        let mut owners = IndexSet::new();
        let mut nominate = |id: &str| {
            if evidence.item(id).is_some() {
                owners.insert(id.to_owned());
            }
        };
        for binding in evidence.bindings.values().flatten() {
            nominate(&binding.target);
        }
        for (id, item) in &evidence.items {
            if item.id().is_some() && evidence.owns(item)? {
                nominate(id);
            }
        }
        for source in evidence.sources.values() {
            for id in evidence.located(source)? {
                nominate(&id);
            }
        }
        for id in self.reuse {
            nominate(id);
        }
        let members = evidence.sources.iter();
        let members = members.map(|(id, source)| (keys::source_target(id), source));
        let members: IndexMap<String, _> = members.collect();
        for owner in &owners {
            if self.bound == Some(owner) {
                continue;
            }
            let is_partial = evidence.bindings.values().flatten().any(|binding| {
                let mut execution = binding.execution.iter();
                binding.target == *owner
                    && execution.any(|of| !of.is_complete(evidence.item_history(owner)))
            });
            let is_unsaid = members.get(owner).is_some_and(|source| {
                let mut items = source.revisions.iter().map(|of| of.item.as_ref());
                !items.any(|item| item == Some(owner))
            });
            if is_partial || is_unsaid {
                return Err(Refusal::refused("partial-target", owner));
            }
        }
        Ok(owners)
    }

    /// `incompatibleTargetDetail`
    fn incompatible(
        &self,
        evidence: &Evidence,
        owner: &str,
        item: &Item,
    ) -> Result<String, Refusal> {
        let mut own = IndexMap::new();
        for key in self.keys()? {
            own.insert(key.identity()?, key);
        }
        let label = |identity: &String| match &own[identity] {
            Key::Member(id) => format!("member {id}"),
            Key::Item(pair) | Key::Product(pair) => {
                format!("{}:{}", pair.provider, pair.external)
            }
        };
        let named = |identities: IndexSet<String>| {
            let mut labels: Vec<String> = identities.iter().map(label).collect();
            js::sort(&mut labels);
            let more = labels.len().saturating_sub(NAMED);
            labels.truncate(NAMED);
            match more {
                0 => labels.join(", "),
                more => format!("{} and {more} more", labels.join(", ")),
            }
        };
        let mut held = IndexSet::new();
        for key in item.keys() {
            held.insert(key.identity()?);
        }
        held.retain(|identity| own.contains_key(identity));
        let bound = evidence.bindings.iter().filter(|(identity, binding)| {
            let binding = binding.as_ref();
            binding.is_some_and(|of| of.target == owner) && own.contains_key(*identity)
        });
        let bound: IndexSet<String> = bound.map(|(identity, _)| identity.clone()).collect();
        let mut claims = Vec::new();
        if !held.is_empty() {
            claims.push(format!("holds {}", named(held)));
        }
        if !bound.is_empty() {
            claims.push(format!("is bound to {}", named(bound)));
        }
        let claims = match claims.is_empty() {
            true => "it was nominated as a retained member target or duplicate".to_owned(),
            false => format!("it {}", claims.join(" and ")),
        };
        Ok(format!(
            "{owner} (language {}, blueprint {}, {}) cannot take this candidate (language {}, blueprint {}); {claims}",
            item.language().unwrap_or("none"),
            item.blueprint().unwrap_or("none"),
            item.status().unwrap_or_default(),
            self.language(),
            self.blueprint,
        ))
    }
}

/// `sameLanguage`
pub fn same_language(item: &Item, language: &str) -> bool {
    let own = item.language().map(str::to_lowercase);
    own.is_some_and(|own| own == language.to_lowercase())
}

fn ambiguous(items: IndexSet<String>) -> Refusal {
    let mut items: Vec<String> = items.into_iter().collect();
    js::sort(&mut items);
    Refusal::blocked("ambiguous-target", &items.join(", "))
}

#[cfg(test)]
mod tests;
